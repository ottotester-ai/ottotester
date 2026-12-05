/**
 * /api/test-scripts — direct CRUD on TestScript collection.
 *
 * Unlike /api/test-cases (which is a merge shim for backward compatibility),
 * this route returns raw TestScript documents. Use this for new code that
 * understands the split between TestScript (Playwright code) and TestPlan
 * (English specs).
 */
import { Router } from 'express'
import { getCredentialSecretValues, maskSecretValues } from '@server/domain/credentials/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { specFileFor } from '@server/domain/testScripts/scriptWriter.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { saveAppAddressesAsPaths } from '@server/application/scriptProcessing/index.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { buildUserCommit } from '@server/infrastructure/git/userCommit.js'
import { firstNonFieldKey, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'

const router = Router({ mergeParams: true })

// List test scripts for an application + variant
router.get('/', async (req, res) => {
  try {
    const { applicationId, variantId } = req.query
    const scripts = await testScriptRepo.listByWorkspace({
      workspaceId: req.workspaceId!,
      applicationId: typeof applicationId === 'string' ? applicationId : undefined,
      variantId: typeof variantId === 'string' ? variantId : undefined,
    })
    res.json(scripts)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test scripts' })
  }
})


// Get single test script.
//
// `?maskCredentials=true` is the copy for a reader outside OttoTester, such
// as a coding agent: every password, token and one-time-code secret saved
// for the script's variant is masked in the code, and the fix history,
// which holds full earlier copies of the code, is left out. A generated
// script reads sign-in values from settings rather than holding them, but
// nothing stops a literal one, and no pattern can tell a password typed
// into `.fill()` from any other text. Matching the saved values exactly
// can. The screens edit the code, so they read it unmasked.
router.get('/:id', async (req, res) => {
  try {
    const script = await testScriptRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!script) return res.status(404).json({ error: 'Test script not found' })
    if (req.query.maskCredentials === 'true') {
      const secrets = await getCredentialSecretValues(script.variantId)
      // The repository returns a live document, not plain data. Spreading
      // one copies its internals (the unmasked code among them), so take
      // the same JSON the unmasked answer sends, then change it.
      const sent = JSON.parse(JSON.stringify(script)) as Record<string, unknown>
      delete sent.healingHistory
      return res.json({ ...sent, scriptCode: maskSecretValues(script.scriptCode ?? '', secrets) })
    }
    res.json(script)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test script' })
  }
})

// Every attempt to fix this script, newest first, for the Fix history panel.
// A separate read rather than GET /:id, which returns the whole document
// with a full earlier copy of the script per attempt.
router.get('/:id/fixes', async (req, res) => {
  try {
    const tries = await testScriptRepo.listFixTries(String(req.params.id), req.workspaceId!)
    if (!tries) return res.status(404).json({ error: 'Test script not found' })
    res.json(tries)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch fix history' })
  }
})

/** A script's new code without its variant's address, by the step every
 * script is saved with, so a saved test never holds it. Not a sign-in
 * helper from the library, whose stored fingerprint is taken from its
 * source. The code as it is when the script, its test or its variant isn't
 * this workspace's. */
async function withoutAppAddress(scriptId: string, workspaceId: string, code: string): Promise<string> {
  const script = await testScriptRepo.findOneByIdInWorkspace(scriptId, workspaceId)
  const testCase = script ? await testCaseRepo.findById(script.testCaseId) : null
  if (!script || testCase?.workspaceId !== workspaceId || testCase.sourceLibraryId) return code
  const variant = await variantRepo.findOneByIdInWorkspace(script.variantId, workspaceId)
  return saveAppAddressesAsPaths(code, specFileFor(testCase.name, testCase.file), [variant?.baseUrl]).code
}

// Update test script (its code and its name)
router.put('/:id', requireWorkspacePermission('testScripts.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    const commitInput = buildUserCommit(req.body, req.user)
    if (commitInput.kind === 'invalid') {
      return res.status(400).json({ error: commitInput.reason })
    }

    // `req.body` may carry `commitMessage` / `commitDetails` alongside
    // the script fields; strip them so they don't land as stray
    // properties on the TestScript document.
    const { commitMessage: _cm, commitDetails: _cd, ...scriptPatch } = req.body ?? {}
    // Only the code and the name are a person's to change. Which test the
    // script belongs to decides where runs load it and which app repository
    // the sync below commits into, so it, and every other field, is refused
    // rather than dropped. The repository writes only these two as well.
    const notEditable = Object.keys(scriptPatch).find(
      (key) => !(testScriptRepo.SCRIPT_EDITABLE_FIELDS as readonly string[]).includes(key),
    )
    if (notEditable) {
      return res.status(400).json({ error: `'${notEditable}' can't be changed. Only a script's code and name can be edited.` })
    }
    if (typeof scriptPatch.scriptCode === 'string') {
      scriptPatch.scriptCode = await withoutAppAddress(String(req.params.id), req.workspaceId!, scriptPatch.scriptCode)
    }
    const script = await testScriptRepo.updateOneByIdInWorkspace(
      String(req.params.id),
      req.workspaceId!,
      scriptPatch,
    )
    if (!script) return res.status(404).json({ error: 'Test script not found' })
    // Eager git sync: mirror the Mongo edit into the
    // per-app repo's canonical layer so a subsequent run's worktree
    // checks out the new content rather than the stale generator/healer
    // version. Failures are logged inside the repo helper, not rethrown.
    // When the caller supplied a commit message, attribute the commit
    // to the signed-in user and use their message verbatim.
    const commit = commitInput.kind === 'override'
      ? { author: commitInput.author, message: commitInput.message }
      : undefined
    await testCaseRepo.syncCanonicalById(script.testCaseId, 'UI edit', commit, req.workspaceId!)
    res.json(script)
  } catch (error) {
    res.status(500).json({ error: 'Failed to update test script' })
  }
})

// Delete one test script and keep its test. The case repository clears the
// test's link to the script and removes the spec from git with it.
router.delete('/:id', requireWorkspacePermission('testScripts.write'), async (req, res) => {
  try {
    const found = await testCaseRepo.deleteScriptById(req.workspaceId!, String(req.params.id))
    if (!found) return res.status(404).json({ error: 'Test script not found' })
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete test script' })
  }
})

// Delete every test script for an application, or for one of its variants,
// and keep the tests. Same cascade as the single delete.
router.delete('/', requireWorkspacePermission('testScripts.write'), async (req, res) => {
  try {
    const { applicationId, variantId } = req.query
    if (!applicationId) return res.status(400).json({ error: 'applicationId required' })
    const deleted = await testCaseRepo.deleteScriptsByVariant({
      workspaceId: req.workspaceId!,
      applicationId: String(applicationId),
      variantId: typeof variantId === 'string' ? variantId : undefined,
    })
    res.json({ success: true, deleted })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete test scripts' })
  }
})

export default router
