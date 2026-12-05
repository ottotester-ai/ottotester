/**
 * /api/test-cases — TestCase-scoped routes.
 *
 * This is no longer a "merged TestScript + TestCase" shim — the
 * legacy merged-shape GET/list/delete handlers have been retired. What
 * remains:
 *
 *   - PUT /:id           — update a TestCase row + its TestScript's
 *                          scriptCode in a single transaction, with an
 *                          atomic per-app git commit. Body shape: a
 *                          `Partial<TestCaseRow>` (name, description,
 *                          mcpSteps) plus optional `scriptCode` and
 *                          `commitMessage` / `commitDetails`.
 *   - GET /:id/history   — per-test-case git-log via the per-app repo.
 *   - GET /:id/revisions/:sha — yaml + spec content at a commit.
 *   - POST /:id/restore/:sha — restore the script content from a
 *                          previous revision.
 *
 * Frontend callers list/identity needs are served by
 * `testPlansAPI.getTestCases` (English content) +
 * `testScriptsAPI.list` (script content + health). The merged-shape
 * endpoint existed because the original schema embedded TestCases
 * under TestPlan; once the standalone testcases + testscripts
 * collections shipped, the merged response was duplicate plumbing
 * with no consumer reading the legacy step content from it.
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import { randomUUID } from 'crypto'
import multer from 'multer'
import { hasWorkspacePermission } from '@ottotester/permissions'
import { Application } from '@server/db/models/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { buildUserCommit } from '@server/infrastructure/git/userCommit.js'
import {
  listHistoryForTestCase,
  readRevisionForTestCase,
} from '@server/infrastructure/git/historyRead.js'
import { canRetrySignInBlock } from '@server/application/fixtures/signInPreflight.js'
import { findSignInBlocksForTests } from '@server/application/fixtures/service.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import { auditedAction, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@server/infrastructure/audit/index.js'
import type { UserAuthor } from '@server/infrastructure/git/gitClient.js'
import {
  previewCopy,
  copyTests,
  undoCopy,
  copiesForHistory,
  CopyBlockedError,
  HistoryNotSavedError,
  CopyRolledBackError,
  CopyNotUndoableError,
  CopyUndoInterruptedError,
  CopyTooLargeError,
  type CopyScope,
} from '@server/application/testCopy/copyTests.js'
import {
  importLimits,
  openImport,
  ExportTooLargeError,
  NotAnExportError,
  NotATestsExportError,
  WrongPassphraseError,
  PLAYWRIGHT_TESTS_NOT_AN_EXPORT,
  isPlaywrightTestsZip,
  type OpenedImport,
} from '@server/application/testCopy/importTests.js'
import { withZipTurn } from './zipRequestTurn.js'

const router = Router({ mergeParams: true })

// ── Version history (read-only) ─────────────────────────────────────
// Surfaces `git log --follow` over the test case's canonical .yaml +
// .spec.ts paths on the per-app repo. Workspace-member gating only;
// readers don't need testCases.write.

// GET /api/test-cases/:id/history — list of commits that touched this
// test case (newest first). Empty array when the repo doesn't exist
// yet (app created but no run materialized) — the UI renders an
// empty-history state rather than an error.
router.get('/:id/history', async (req, res) => {
  try {
    const tc = await testCaseRepo.findById(String(req.params.id))
    if (!tc || tc.workspaceId !== req.workspaceId) {
      return res.status(404).json({ error: 'Test case not found' })
    }
    const app = await Application.findById(tc.applicationId)
      .select('_id name workspaceId')
      .lean<{ _id: string; name: string; workspaceId: string } | null>()
    if (!app) return res.status(404).json({ error: 'Application not found' })
    const history = await listHistoryForTestCase(app, tc)
    // An entry a copy of tests saved carries that copy's id, so the panel
    // can offer to undo the copy while its record is kept.
    const copies = await copiesForHistory(req.workspaceId!, String(app._id), history.map(h => h.fullSha))
    res.json(history.map(h => {
      const copy = copies.get(h.fullSha)
      return copy ? { ...h, copyId: copy.copyId, copyUndoable: copy.undoable, copyKind: copy.kind } : h
    }))
  } catch (error) {
    console.error('Failed to fetch test case history:', error)
    res.status(500).json({ error: 'Failed to fetch test case history' })
  }
})

// POST /api/test-cases/:id/restore/:sha — restore the script content
// from the given revision and land it on main as a new commit
// authored by the operator. Script-only by design: the English plan
// (.yaml) is left untouched. Workspace permission gate is testCases.write
// because this is a write path (mirrors the PUT route below).
//
// Body: { commitMessage: string, commitDetails?: string }. commitMessage
// is required; the frontend pre-fills a `restore: <phase> @ <short-sha>`
// suggestion.
//
// 404 cases: test case not in this workspace; application missing;
// revision sha not in the per-app repo, or made before this test was
// created (an earlier test with the same file name made it, so restoring
// it would copy that test's script into this one); spec file did not exist at
// that revision (operator picked a planner-era row — we filter those
// out of /history but keep this guard for direct API hits).
router.post('/:id/restore/:sha', requireWorkspacePermission('testCases.write'), async (req, res) => {
  try {
    const commitInput = buildUserCommit(req.body, req.user)
    if (commitInput.kind === 'invalid') {
      return res.status(400).json({ error: commitInput.reason })
    }
    if (commitInput.kind !== 'override') {
      // Restore MUST carry a commit message — the operator is doing a
      // destructive-feeling action and needs to leave a forensic trail.
      // Reject the no-override case explicitly rather than letting it
      // fall through to the anonymous `ui-edit` author.
      return res.status(400).json({ error: 'commitMessage is required for restore' })
    }

    const tc = await testCaseRepo.findById(String(req.params.id))
    if (!tc || tc.workspaceId !== req.workspaceId) {
      return res.status(404).json({ error: 'Test case not found' })
    }
    const app = await Application.findById(tc.applicationId)
      .select('_id name workspaceId')
      .lean<{ _id: string; name: string; workspaceId: string } | null>()
    if (!app) return res.status(404).json({ error: 'Application not found' })

    let revision
    try {
      revision = await readRevisionForTestCase(app, tc, String(req.params.sha))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === 'unknown sha' || msg === 'invalid sha format') {
        return res.status(404).json({ error: msg })
      }
      throw err
    }
    if (revision.scriptCode === null) {
      return res.status(404).json({ error: 'no script at this revision' })
    }

    const script = await testScriptRepo.findByTestCaseOrId(tc._id, req.workspaceId!)
    if (!script) return res.status(404).json({ error: 'Test script not found' })

    script.scriptCode = revision.scriptCode
    script.updatedAt = new Date()
    await script.save()

    await testCaseRepo.syncCanonicalById(tc._id, `restore from ${revision.sha.slice(0, 7)}`, {
      author: commitInput.author,
      message: commitInput.message,
    })

    res.json({ testCase: tc, scriptCode: script.scriptCode })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error('Failed to restore test case revision:', error)
    res.status(500).json({ error: `Failed to restore revision: ${msg}` })
  }
})

// GET /api/test-cases/:id/revisions/:sha — yaml + spec contents at the
// given commit. 404 on unknown sha so the UI can react cleanly to a
// stale history list (e.g. after a force-rebase, though we don't do
// those today).
router.get('/:id/revisions/:sha', async (req, res) => {
  try {
    const tc = await testCaseRepo.findById(String(req.params.id))
    if (!tc || tc.workspaceId !== req.workspaceId) {
      return res.status(404).json({ error: 'Test case not found' })
    }
    const app = await Application.findById(tc.applicationId)
      .select('_id name workspaceId')
      .lean<{ _id: string; name: string; workspaceId: string } | null>()
    if (!app) return res.status(404).json({ error: 'Application not found' })
    const revision = await readRevisionForTestCase(app, tc, String(req.params.sha))
    res.json(revision)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg === 'unknown sha' || msg === 'invalid sha format') {
      return res.status(404).json({ error: msg })
    }
    console.error('Failed to fetch revision:', error)
    res.status(500).json({ error: 'Failed to fetch revision' })
  }
})

// ── Copying tests to another variant ────────────────────────────────
//
// Preview and copy run from the variant that has the tests, toward another
// variant of the same app. Undo is by the copy's id, since it starts from
// the message after a copy or from a test's history on the target.
//
// Both variants are checked against the caller's workspace AND the app in
// the path, the same checks the plan copy route makes. One 404 answers
// every not-found case, so a caller learns nothing about other workspaces.
// Refusals are answered before `auditedAction`, so only an attempted copy
// leaves an audit row.

/** Read the copy's scope from the request, or answer with why not. */
async function copyScopeFrom(req: any, res: any): Promise<CopyScope | null> {
  const applicationId = String(req.params.applicationId)
  const sourceId = String(req.params.variantId)
  const targetId = String(req.params.targetVariantId)
  const workspaceId = String(req.workspaceId)
  if (sourceId === targetId) {
    res.status(400).json({ error: 'Pick a different variant to copy to. That is the one the tests come from.' })
    return null
  }
  const body = (req.body ?? {}) as { testCaseIds?: unknown; replaceSignInHelpers?: unknown }
  if (body.testCaseIds !== undefined
    && (!Array.isArray(body.testCaseIds) || body.testCaseIds.some(id => typeof id !== 'string'))) {
    res.status(400).json({ error: 'Send the picked tests as a list of test ids.' })
    return null
  }
  const [app, source, target] = await Promise.all([
    applicationRepo.findOneByIdInWorkspace(applicationId, workspaceId),
    variantRepo.findOneByIdInWorkspace(sourceId, workspaceId),
    variantRepo.findOneByIdInWorkspace(targetId, workspaceId),
  ])
  if (!app || !source || !target || source.applicationId !== applicationId || target.applicationId !== applicationId) {
    res.status(404).json({ error: 'Variant not found' })
    return null
  }
  return {
    workspaceId,
    application: { _id: String(app._id), name: app.name, workspaceId: app.workspaceId },
    source: { _id: String(source._id), name: source.name, baseUrl: source.baseUrl },
    target: { _id: String(target._id), name: target.name, status: target.status },
    ...(Array.isArray(body.testCaseIds) ? { testCaseIds: body.testCaseIds as string[] } : {}),
    replaceSignInHelpers: body.replaceSignInHelpers === true,
  }
}

function personFrom(req: any): { userId: string; author: UserAuthor } {
  const user = req.user as { id: string; email: string; name?: string }
  return { userId: user.id, author: { kind: 'user', name: user.name || user.email, email: user.email, userId: user.id } }
}

// POST …/:applicationId/:variantId/copy-to/:targetVariantId/preview — what a
// copy would do and what blocks it. Changes nothing.
router.post(
  '/:applicationId/:variantId/copy-to/:targetVariantId/preview',
  requireWorkspacePermission('testCases.write'),
  async (req, res) => {
    try {
      const scope = await copyScopeFrom(req, res)
      if (!scope) return
      res.json(await previewCopy(scope))
    } catch (error) {
      console.error('Failed to preview a copy of tests:', error)
      res.status(500).json({ error: 'Could not work out what the copy would do' })
    }
  },
)

// POST …/:applicationId/:variantId/copy-to/:targetVariantId — copy the tests.
// A production target needs its name typed, sent as `confirmName`.
router.post(
  '/:applicationId/:variantId/copy-to/:targetVariantId',
  requireWorkspacePermission('testCases.write'),
  async (req, res) => {
    try {
      const scope = await copyScopeFrom(req, res)
      if (!scope) return
      if (scope.target.status === 'production' && (req.body as { confirmName?: unknown })?.confirmName !== scope.target.name) {
        return res.status(400).json({ error: `Type ${scope.target.name} to confirm copying into it.` })
      }
      const preview = await previewCopy(scope)
      if (preview.blocks.length > 0) return res.status(409).json({ error: 'The copy is blocked', blocks: preview.blocks })

      const person = personFrom(req)
      const copyId = randomUUID()
      const result = await auditedAction(
        {
          action: AUDIT_ACTIONS.testCases.copied,
          actorUserId: person.userId,
          targetType: AUDIT_TARGET_TYPES.test_copy,
          targetId: copyId,
          meta: { sourceVariantId: scope.source._id, targetVariantId: scope.target._id },
        },
        () => copyTests(scope, person, copyId),
        r => ({
          copyId: r.copyId,
          beforeVersion: r.beforeVersion,
          addedTestCaseIds: r.addedTestCaseIds,
          replacedTestCaseIds: r.replacedTestCaseIds,
        }),
      )
      res.json({ copyId: result.copyId, added: result.added, replaced: result.replaced })
    } catch (error) {
      if (answerCopyFailure(res, error, COPY_WORDS)) return
      console.error('Failed to copy tests:', error)
      res.status(500).json({ error: 'Could not copy the tests' })
    }
  },
)

/** How a failed copy or import is told, in its own words. */
const COPY_WORDS = { blocked: 'The copy is blocked', did: 'copied', doing: 'copy', Doing: 'The copy' }
const IMPORT_WORDS = { blocked: 'The import is blocked', did: 'imported', doing: 'import', Doing: 'The import' }

/** Answer a copy engine's refusal or failure, for a copy between variants
 * and an import alike. False when the error is none of them. */
function answerCopyFailure(res: Response, error: unknown, words: typeof COPY_WORDS): boolean {
  if (error instanceof CopyBlockedError) {
    res.status(409).json({ error: words.blocked, blocks: error.blocks })
    return true
  }
  if (error instanceof HistoryNotSavedError) {
    res.status(503).json({
      code: 'historyNotSaved',
      error: `The tests couldn't be saved to version history, so nothing was ${words.did}. Try again in a minute.`,
    })
    return true
  }
  if (error instanceof CopyTooLargeError) {
    res.status(413).json({ code: 'tooLarge', error: error.message })
    return true
  }
  if (error instanceof CopyRolledBackError) {
    console.error(`A ${words.doing} of tests failed and was rolled back:`, error, error.rollbackError ?? '')
    res.status(500).json({
      code: error.rollbackError ? 'rollbackFailed' : 'rolledBack',
      error: error.rollbackError
        ? `${words.Doing} failed partway, and putting the tests back failed too. OttoTester puts them back when it next starts, or before the next copy or import into this variant.`
        : `${words.Doing} failed partway, so nothing was ${words.did}. The tests are as they were.`,
    })
    return true
  }
  return false
}

// ── Importing tests from an export ──────────────────────────────────
//
// The export comes as an upload (`file`) with its passphrase in the same
// form, never the address. Both routes read it again: nothing from an
// upload is kept between the summary and the import. The rights are the
// ones an import's writes need: tests, Test Data and logins. Refusals of
// the file itself are answered before any audit row.

/** Take one upload in memory, refusing one larger than the import takes
 * before it is all read. */
function exportUpload(req: Request, res: Response, next: NextFunction): void {
  const { maxPackedBytes } = importLimits()
  multer({ storage: multer.memoryStorage(), limits: { fileSize: maxPackedBytes, files: 1 } }).single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        code: 'tooLarge',
        error: `This export is larger than ${Math.round(maxPackedBytes / (1024 * 1024))} MB, more than this install takes.`,
      })
      return
    }
    if (err) {
      res.status(400).json({ error: 'Send the export as one file, with its passphrase.' })
      return
    }
    next()
  })
}

/** A zip request that got no turn in time, in this route's error shape. */
const answerImportBusy = (res: Response, message: string) => { res.json({ code: 'busy', error: message }) }

/** Unlock and read the upload against the target variant, or answer why
 * not. */
async function importFrom(req: Request, res: Response): Promise<OpenedImport | null> {
  const applicationId = String(req.params.applicationId)
  const targetId = String(req.params.targetVariantId)
  const workspaceId = String(req.workspaceId)
  const passphrase = (req.body as { passphrase?: unknown } | undefined)?.passphrase
  if (!req.file) {
    res.status(400).json({ error: 'Pick an export to import.' })
    return null
  }
  // Said before the passphrase is asked for, since a zip of Playwright
  // tests has none: the dialog asks as soon as a file is dropped.
  if (await isPlaywrightTestsZip(new Uint8Array(req.file.buffer))) {
    res.status(400).json({ code: 'playwrightTests', error: PLAYWRIGHT_TESTS_NOT_AN_EXPORT })
    return null
  }
  if (typeof passphrase !== 'string' || passphrase === '') {
    res.status(400).json({ code: 'needsPassphrase', error: "Type the export's passphrase." })
    return null
  }
  const [app, target] = await Promise.all([
    applicationRepo.findOneByIdInWorkspace(applicationId, workspaceId),
    variantRepo.findOneByIdInWorkspace(targetId, workspaceId).catch(() => null),
  ])
  if (!app || !target || target.applicationId !== applicationId) {
    res.status(404).json({ error: 'Variant not found' })
    return null
  }
  try {
    return await openImport({
      workspaceId,
      orgId: String(req.org!._id),
      actorUserId: req.user!.id,
      application: { _id: String(app._id), name: app.name, workspaceId: app.workspaceId },
      target: { _id: String(target._id), name: target.name, status: target.status, baseUrl: target.baseUrl },
      zip: new Uint8Array(req.file.buffer),
      passphrase,
    })
  } catch (err) {
    if (err instanceof WrongPassphraseError) {
      res.status(400).json({ code: 'wrongPassphrase', error: err.message })
      return null
    }
    if (err instanceof NotAnExportError || err instanceof NotATestsExportError) {
      res.status(400).json({ code: 'notAnExport', error: err.message })
      return null
    }
    if (err instanceof ExportTooLargeError) {
      res.status(413).json({ code: 'tooLarge', error: err.message })
      return null
    }
    throw err
  }
}

const IMPORT_RIGHTS = [
  requireWorkspacePermission('testCases.write'),
  requireWorkspacePermission('testData.write'),
  requireWorkspacePermission('credentials.write'),
]

// POST …/:applicationId/import-to/:targetVariantId/preview — what importing
// the uploaded export would do, what it adds and keeps, which tests it
// holds back and why, and what blocks it. Changes nothing.
router.post('/:applicationId/import-to/:targetVariantId/preview', ...IMPORT_RIGHTS, withZipTurn(exportUpload, async (req, res) => {
  try {
    const opened = await importFrom(req, res)
    if (!opened) return
    res.json(await opened.preview())
  } catch (error) {
    console.error('Failed to read an export of tests:', error)
    res.status(500).json({ error: 'Could not read the export' })
  }
}, answerImportBusy))

// POST …/:applicationId/import-to/:targetVariantId — import the uploaded
// export. A production target needs its name typed, sent as `confirmName`.
router.post('/:applicationId/import-to/:targetVariantId', ...IMPORT_RIGHTS, withZipTurn(exportUpload, async (req, res) => {
  try {
    const opened = await importFrom(req, res)
    if (!opened) return
    const target = await variantRepo.findOneByIdInWorkspace(String(req.params.targetVariantId), String(req.workspaceId))
    if (target?.status === 'production' && (req.body as { confirmName?: unknown })?.confirmName !== target.name) {
      return res.status(400).json({ error: `Type ${target.name} to confirm importing into it.` })
    }
    const preview = await opened.preview()
    if (preview.blocks.length > 0) return res.status(409).json({ error: IMPORT_WORDS.blocked, blocks: preview.blocks })

    const person = personFrom(req)
    const copyId = randomUUID()
    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.testCases.imported,
        actorUserId: person.userId,
        targetType: AUDIT_TARGET_TYPES.test_copy,
        targetId: copyId,
        meta: {
          targetVariantId: String(req.params.targetVariantId),
          export: {
            applicationId: opened.about.application.id,
            applicationName: opened.about.application.name,
            variantId: opened.about.variant.id,
            variantName: opened.about.variant.name,
            exportedAt: opened.about.exportedAt,
            ottotesterVersion: opened.about.ottotesterVersion,
          },
        },
      },
      () => opened.run(person, copyId),
      r => ({
        copyId: r.copyId,
        beforeVersion: r.beforeVersion,
        addedTestCaseIds: r.addedTestCaseIds,
        replacedTestCaseIds: r.replacedTestCaseIds,
        addedSetIds: r.addedSetIds,
        addedLoginIds: r.addedLoginIds,
        heldBack: r.heldBack.map(h => h.name),
      }),
    )
    res.json({
      copyId: result.copyId,
      added: result.added,
      replaced: result.replaced,
      heldBack: result.heldBack,
      setsAdded: result.addedSetIds.length,
      loginsAdded: result.addedLoginIds.length,
    })
  } catch (error) {
    if (answerCopyFailure(res, error, IMPORT_WORDS)) return
    console.error('Failed to import tests:', error)
    res.status(500).json({ error: 'Could not import the tests' })
  }
}, answerImportBusy))

// POST /copies/:copyId/undo — undo a copy into a variant of this workspace.
router.post('/copies/:copyId/undo', requireWorkspacePermission('testCases.write'), async (req, res) => {
  try {
    const workspaceId = String(req.workspaceId)
    const copyId = String(req.params.copyId)
    const person = personFrom(req)
    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.testCases.copy_undone,
        actorUserId: person.userId,
        targetType: AUDIT_TARGET_TYPES.test_copy,
        targetId: copyId,
      },
      () => undoCopy(copyId, workspaceId, person, {
        mayRemoveTestData: hasWorkspacePermission(req.workspaceRole, 'testData.write')
          && hasWorkspacePermission(req.workspaceRole, 'credentials.write'),
      }),
      r => ({
        sourceVariantId: r.sourceVariantId,
        targetVariantId: r.targetVariantId,
        restoredTestCaseIds: r.restoredTestCaseIds,
        removedTestCaseIds: r.removedTestCaseIds,
        keptTestCaseIds: r.kept.map(k => k.id),
      }),
    )
    res.json({ restored: result.restored, removed: result.removed, kept: result.kept.map(k => k.name), ...(result.kind ? { kind: result.kind } : {}) })
  } catch (error) {
    if (error instanceof CopyNotUndoableError) {
      if (error.reason === 'runGoing') {
        return res.status(409).json({ error: 'A run is going on that variant. Undo the copy when it finishes.' })
      }
      if (error.reason === 'copyGoing') {
        return res.status(409).json({ error: 'Another copy into that variant is still going. Undo when it finishes.' })
      }
      if (error.reason === 'notCopied') return res.status(409).json({ error: 'That copy was already undone.' })
      if (error.reason === 'notAllowed') {
        return res.status(403).json({ error: 'Undoing this import removes the Test Data and logins it added, which your role can\'t change.' })
      }
      return res.status(404).json({ error: 'That copy can no longer be undone.' })
    }
    if (error instanceof CopyUndoInterruptedError) {
      console.error('Undoing a copy of tests failed partway:', error)
      return res.status(500).json({
        error: 'Undoing the copy failed partway. OttoTester finishes it when it next starts, or before the next copy into that variant.',
      })
    }
    console.error('Failed to undo a copy of tests:', error)
    res.status(500).json({ error: 'Could not undo the copy' })
  }
})

// POST /api/test-cases/:id/retry — re-check a sign-in-blocked test right
// now. Recomposes the same sign-in inputs a run uses (credential
// env + fixture login-url overlay + sign-in-setup roles) and runs the one
// preflight; clears the block if it passes, refreshes the reason if it
// still can't. Refuses anything that isn't a sign-in block — a
// generation-failure block is never revived here. No run is launched.
router.post('/:id/retry', requireWorkspacePermission('testCases.write'), async (req, res) => {
  try {
    const tc = await testCaseRepo.findById(String(req.params.id))
    if (!tc || tc.workspaceId !== req.workspaceId) {
      return res.status(404).json({ error: 'Test case not found' })
    }
    if (!canRetrySignInBlock(tc)) {
      return res.status(409).json({ error: "There's nothing to try again on here — this test isn't waiting on a sign-in." })
    }
    // No prepared logins: the check loads the variant's current ones, so a
    // login fixed a moment ago is seen.
    const stillBlocked = await findSignInBlocksForTests(tc.variantId, [tc])
    if (stillBlocked.length === 0) {
      await testCaseRepo.clearBlock(tc._id)
      // Signing in works now, but a test cut off by a deleted prerequisite
      // test is blocked for that instead, or runs would drop it silently.
      await testCaseRepo.syncDeletedPrerequisiteBlocks(tc.variantId, [tc._id])
    } else {
      await testCaseRepo.markBlocked(tc._id, stillBlocked[0].reason, 'sign-in')
    }
    const updated = await testCaseRepo.findById(tc._id)
    res.json({
      testCase: updated,
      canRetrySignInBlock: updated ? canRetrySignInBlock(updated) : false,
    })
  } catch (error) {
    // Log the detail server-side; return a stable, non-detailed message so
    // internal errors don't leak to the client (matches the file's other
    // generic handlers).
    console.error('Failed to re-check sign-in block:', error)
    res.status(500).json({ error: 'Something went wrong checking the sign-in. Please try again.' })
  }
})

// Update a TestCase + its associated TestScript in one shot, with a
// single atomic git commit on the per-app repo's main branch. Body
// shape:
//   { name?, description?, mcpSteps?, scriptCode?, commitMessage?, commitDetails? }
//
// - name / description / mcpSteps: TestCase fields. Patched via
//   `testCaseRepo.applyEdit`; unspecified fields are left alone. A
//   material step change on a written test sets it back to 'planned' so
//   the next run that writes tests writes a new script, unless
//   `scriptCode` is also sent.
// - scriptCode: optional. When supplied, the associated TestScript
//   (looked up by testCaseId) gets its scriptCode rewritten. A 404
//   surfaces if the caller passes scriptCode but no script exists yet
//   for the test case (status='planned' → never generated).
// - commitMessage / commitDetails: optional git attribution override.
//   Without them the commit falls back to the anonymous `ui-edit`
//   author + auto-message.
//
// Response: `{ testCase: TestCaseRow, scriptCode: string | null }` —
// the updated source-of-truth records, NOT a merged "TestCase"
// composite. Callers who want both English content and script content
// fetch them separately (testPlansAPI for English, testScriptsAPI
// for script).
router.put('/:id', requireWorkspacePermission('testCases.write'), async (req, res) => {
  try {
    // Parse + validate the optional commit override BEFORE touching
    // Mongo. If the caller sent a blank message, we want to 400 without
    // a partial write hitting the DB.
    const commitInput = buildUserCommit(req.body, req.user)
    if (commitInput.kind === 'invalid') {
      return res.status(400).json({ error: commitInput.reason })
    }

    const tc = await testCaseRepo.findById(String(req.params.id))
    if (!tc || tc.workspaceId !== req.workspaceId) {
      return res.status(404).json({ error: 'Test case not found' })
    }

    // TestCase patch through the repository, which owns the rule that a
    // step change on a written test asks for a new script (unless the
    // same save sends script text, which wins). A bad `mcpSteps` shape
    // surfaces as a ValidationError (-> 400 below).
    await testCaseRepo.applyEdit(
      tc._id,
      req.workspaceId!,
      { name: req.body.name, description: req.body.description, mcpSteps: req.body.mcpSteps },
      { scriptSent: req.body.scriptCode !== undefined },
    )

    // TestScript patch — only when scriptCode is supplied. The frontend's
    // Save handler sends scriptCode only when a script row exists
    // AND its text was changed, so a step-only edit omits it: the script row
    // is left untouched and `applyEdit` above asks for a new script.
    let scriptCode: string | null = null
    if (req.body.scriptCode !== undefined) {
      const script = await testScriptRepo.findByTestCaseOrId(tc._id, req.workspaceId!)
      if (!script) {
        return res.status(404).json({ error: 'Test script not found — generate first before editing the spec' })
      }
      script.scriptCode = req.body.scriptCode
      script.updatedAt = new Date()
      await script.save()
      scriptCode = script.scriptCode
    } else {
      // No scriptCode in the body — still try to read it for the
      // response so the caller can re-render without an extra fetch.
      const script = await testScriptRepo.findScriptCodeByTestCaseId(tc._id)
      scriptCode = script?.scriptCode ?? null
    }

    // Eager git sync: mirror the Mongo edits into the
    // per-app repo's canonical layer so a subsequent run's worktree
    // checks out the new content rather than the stale generator/healer
    // version. Failures are logged inside the repo helper, not rethrown.
    const commit = commitInput.kind === 'override'
      ? { author: commitInput.author, message: commitInput.message }
      : undefined
    await testCaseRepo.syncCanonicalById(tc._id, 'UI edit', commit)

    // Re-fetch the TestCase to capture the post-update state.
    const refreshed = await testCaseRepo.findById(tc._id)
    res.json({ testCase: refreshed, scriptCode })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error('Failed to update test case:', error)
    const status = (error as { name?: string })?.name === 'ValidationError' ? 400 : 500
    res.status(status).json({ error: `Failed to update test case: ${msg}` })
  }
})

// Bulk-delete every TestCase + cascaded TestScript for an application
// (optionally narrowed to a single variant). Wipes the suite-membership
// pointers + per-app repo canonical files in the same pass. This is
// the only DELETE handler retained on /api/test-cases —
// the per-id delete lives on the testPlans route (which is the
// authoritative API surface for test-case CRUD; deletion mirrors
// creation's home).
router.delete('/', requireWorkspacePermission('testCases.write'), async (req, res) => {
  try {
    const { applicationId, variantId } = req.query
    if (!applicationId) return res.status(400).json({ error: 'applicationId required' })

    // The case repository owns the script cascade: deleteByVariant
    // deletes the scripts too, so there is no separate (previously two-owner)
    // script-delete here.
    // Route the TestCase delete through the repo so the cascade fires
    // — suite-membership cleanup AND per-app repo canonical-file
    // removal (orphan YAML/spec files on `main` would otherwise leave
    // stale history/restore targets). The direct `TestCase.deleteMany`
    // we used before bypassed the git cleanup.
    const deleted = await testCaseRepo.deleteByVariant({
      applicationId: String(applicationId),
      variantId: typeof variantId === 'string' ? variantId : undefined,
      workspaceId: req.workspaceId!,
    })

    res.json({ success: true, deleted })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error('Failed to bulk-delete test cases:', error)
    res.status(500).json({ error: `Failed to delete test cases: ${msg}` })
  }
})

export default router
