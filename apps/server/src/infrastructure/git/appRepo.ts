/**
 * appRepo — public API for the per-app git repo plumbing.
 *
 * Lifecycle:
 *   1. Application created       → initOnAppCreate(app)
 *   2. Run starts                 → checkoutWorktree({ appId, variantId, runId })
 *   3. Each phase finishes        → commitPhase({ handle, phase })
 *   4. Run finishes (success)     → relocateArtifacts(handle); finalizeSuccessfulRun(handle)
 *   5. Run finishes (fail/cancel) → relocateArtifacts(handle); abandonRun(handle, reason)
 *
 * Mongo stays canonical. Git is a downstream mirror; every commit
 * re-serializes Mongo state into the worktree. Empty diffs do not produce
 * commits — the on-disk view matches Mongo so there's nothing to record.
 */
import { pipeline } from 'node:stream/promises'
import { walkArtifactTree } from '../runArtifacts/artifactTree.js'
import { runOutputDir } from '../playwright/runFolderNames.js'
import { ARTIFACT_FILE_LIMIT_BYTES, boundedReadStream, removeUnder, writeFileInFolder } from '../pathSafety.js'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as path from 'path'
import mongoose from 'mongoose'
import {
  Application,
  TestCase,
  Workspace,
  type IApplication,
} from '@server/db/models/index.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as workspaceRepo from '@server/domain/workspaces/workspaceRepository.js'
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { findRowsByTestCaseIds, listForSet } from '@server/domain/dataBindings/dataBindingRepository.js'
import { findById as findTestDataSetById, secretValuesOf } from '@server/domain/testDataSets/index.js'
import { credentialSecretValues, getCredentialsEachRead } from '@server/domain/credentials/index.js'
import type { ITestScript } from '@server/domain/testScripts/scriptRepository.js'
import { serializeTestScript } from '@server/domain/testScripts/canonicalSerializer.js'
import { appRepoSlug } from './canonicalNames.js'

/** A folder under the repository copy's `tests/` that held a team's
 * files while OttoTester ran imported tests as they were. Nothing writes
 * it now; each sync removes it from a copy made back then. */
const LEFTOVER_SHARED_FOLDER = '_shared'
import {
  serializeTestCase,
  serializeTestCaseMarkdown,
  canonicalRelpath,
  dataLinkFromRow,
  serializeTestDataSet,
} from './serializers.js'
import {
  getRepoPath,
  getWorktreePath,
  getArtifactsPath,
  getWorktreesRoot,
  getWorktreeRetentionDays,
  getReposRoot,
} from './stateLayout.js'
import {
  git,
  authorIdentity,
  worktreeAdd,
  worktreeRemove,
  worktreeList,
  type PhaseAuthor,
  type CommitAuthor,
} from './gitClient.js'

export interface AppRepoHandle {
  appId: string
  variantId: string
  repoPath: string
  worktreePath: string
  artifactsPath: string
  branchName: string
  slug: string
}

/** In-process mutex per app slug. Defense-in-depth against two callers
 * racing initOnAppCreate / ensureRepoExists for the same app. simpleGit
 * itself is async-safe, but the "is it initialized?" check + init is not. */
const initLocks = new Map<string, Promise<void>>()

/** The save each app's repository is on, or last finished. Every save to
 * an app's `main` waits for the one before it, so two writers never mix
 * their files into one commit. Unlike `withInitLock`, which hands a second
 * caller the first one's promise and skips its work, this runs every save,
 * in the order asked for. Keyed by app id. */
const saveQueues = new Map<string, Promise<void>>()

/**
 * Run one save to an app's repository after the saves already queued for
 * it. A save that fails doesn't stop the next one: its error goes to its
 * own caller only. In-process, like `withInitLock`: one server writes an
 * app's repository.
 *
 * A save must not queue another save for the same app from inside itself,
 * or it would wait for itself.
 */
export function inSaveQueue<T>(appId: string, save: () => Promise<T>): Promise<T> {
  const before = saveQueues.get(appId) ?? Promise.resolve()
  const run = before.then(save)
  const settled = run.then(() => undefined, () => undefined)
  saveQueues.set(appId, settled)
  void settled.then(() => {
    if (saveQueues.get(appId) === settled) saveQueues.delete(appId)
  })
  return run
}

/** A full sync asked for by a Test Data change that hasn't started yet, per
 * app. Another change made before it starts joins it, since it reads the
 * database when it starts: a burst of cell edits costs one sync. */
const waitingTestDataSyncs = new Map<string, Promise<{ committed: boolean; sha?: string }>>()

/** Queue a full sync of an app's `main` for a Test Data change, or join
 * the one already waiting. */
function requestTestDataSync(
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
  reason: string,
): Promise<{ committed: boolean; sha?: string }> {
  const appId = String(app._id)
  const waiting = waitingTestDataSyncs.get(appId)
  if (waiting) return waiting
  const run = inSaveQueue(appId, async () => {
    waitingTestDataSyncs.delete(appId)
    return reconcileMainToDatabaseNow({
      appId,
      repoPath: getRepoPath(await resolveSlug(app)),
      message: `ui-edit: test data (${reason})`,
      author: 'ui-edit',
    })
  })
  waitingTestDataSyncs.set(appId, run)
  return run
}

/**
 * Keep the repositories current after a Test Data change: a Set's content,
 * or a test's data link. Finds the apps whose tests read the given Sets,
 * or that hold the given tests, and queues a full sync of each, joining one
 * already waiting. Returns at once; a failure is logged, never thrown,
 * because the change itself is already saved and the next sync catches up.
 *
 * Called by the Set and link repositories after each write that changes
 * what an export holds, without waiting for it. Row use (claiming,
 * picking, resetting) doesn't call it: which rows were used up is never
 * written. The returned promise settles when the syncs it queued have,
 * and never rejects.
 */
export function keepTestDataCurrent(
  workspaceId: string,
  refs: { setIds?: readonly string[]; testCaseIds?: ReadonlyArray<string | null | undefined> },
  reason: string,
): Promise<void> {
  return (async () => {
    const testIds = new Set<string>()
    for (const id of refs.testCaseIds ?? []) if (id) testIds.add(id)
    for (const setId of refs.setIds ?? []) {
      for (const link of await listForSet(workspaceId, setId)) if (link.testCaseId) testIds.add(link.testCaseId)
    }
    if (testIds.size === 0) return
    const appIds: string[] = await TestCase.distinct('applicationId', { _id: { $in: [...testIds] }, workspaceId })
    const syncs: Array<Promise<unknown>> = []
    for (const appId of appIds) {
      const app = await Application.findById(appId)
        .select('_id name workspaceId')
        .lean<{ _id: string; name: string; workspaceId: string } | null>()
      if (!app) continue
      syncs.push(requestTestDataSync(app, reason).catch((err) => {
        console.error(`[appRepo] test data sync failed for app ${appId} (${reason}):`, err instanceof Error ? err.message : err)
      }))
    }
    await Promise.all(syncs)
  })().catch((err) => {
    console.error(`[appRepo] finding the apps a test data change touches failed (${reason}):`, err instanceof Error ? err.message : err)
  })
}

// ── Public lifecycle ────────────────────────────────────────────────

export async function initOnAppCreate(app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>): Promise<void> {
  const slug = await resolveSlug(app)
  await withInitLock(slug, () => initRepoIfMissing(slug, app))
}

export async function checkoutWorktree(opts: {
  appId: string
  variantId: string
  runId: string
}): Promise<AppRepoHandle> {
  const app = await Application.findById(opts.appId).lean()
  if (!app) throw new Error(`[appRepo] application ${opts.appId} not found`)

  const slug = await resolveSlug(app)
  await ensureRepoExists(slug, app)

  const repoPath = getRepoPath(slug)
  const worktreePath = getWorktreePath(slug, opts.runId)
  const artifactsPath = getArtifactsPath(slug, opts.variantId, opts.runId)
  const branchName = `run-${opts.runId}`

  // Idempotency: if the worktree already exists from a prior crash on
  // the same runId, fail loudly, by design.
  if (fs.existsSync(worktreePath)) {
    throw new Error(
      `[appRepo] worktree already exists at ${worktreePath} — likely a previous crashed run with the same runId. Manual cleanup: git -C ${repoPath} worktree remove --force ${worktreePath}`,
    )
  }

  await addRunCheckout({ repoPath, worktreePath, branch: branchName })
  await fsp.mkdir(artifactsPath, { recursive: true })

  // Materialize current Mongo state for ALL variants of the app — the
  // run's baseline. Skipped if no diff vs main (issue Q4).
  await materializeAppIntoWorktree({ appId: opts.appId, worktreePath })
  await commitIfChanged({
    repoPath: worktreePath,
    message: `run start: from Mongo (run ${opts.runId})`,
    author: 'system',
  })

  return {
    appId: opts.appId,
    variantId: opts.variantId,
    repoPath,
    worktreePath,
    artifactsPath,
    branchName,
    slug,
  }
}

/**
 * Make a run's checkout of `main` at `worktreePath`, private from the
 * start. It lives outside the saved state, in a folder test code may pass
 * through but not list, so the folder is made closed to everyone but the
 * server before git writes anything in it: a checkout opened only after
 * git filled it could be read by another run in between. The run's first
 * launch shares it with the run's own user (`prepareRunFolder` in
 * `infrastructure/playwright/testUser.ts`). The one place a run checkout
 * is made, so the container proof makes its checkouts the same way.
 */
export async function addRunCheckout(opts: { repoPath: string; worktreePath: string; branch: string }): Promise<void> {
  await fsp.mkdir(path.dirname(opts.worktreePath), { recursive: true, mode: 0o711 })
  // git checks out into an empty folder that is already there.
  await fsp.mkdir(opts.worktreePath, { mode: 0o700 })
  await fsp.chmod(opts.worktreePath, 0o700)
  await worktreeAdd({ repoPath: opts.repoPath, worktreePath: opts.worktreePath, branch: opts.branch, ref: 'main' })
}

/**
 * Throw unless the run folder's `.git` is still the plain file git wrote,
 * pointing into this app's own repository. A team's test code runs in the
 * run folder, and git reads its settings from wherever `.git` points, so a
 * `.git` swapped for one of the test's own would have the server run
 * commands it names. The run folder is the server's and test code can't
 * write it (`infrastructure/playwright/testUser.ts`); this check is the
 * second layer, made just before the server runs git there.
 */
export function assertWorktreeGitPointer(handle: Pick<AppRepoHandle, 'repoPath' | 'worktreePath'>): void {
  const pointer = path.join(handle.worktreePath, '.git')
  const st = fs.lstatSync(pointer)
  const own = typeof process.getuid === 'function' ? st.uid === process.getuid() : true
  if (!st.isFile() || st.nlink !== 1 || !own) {
    throw new Error(`The run folder's git pointer was changed, so no commit was made there (${handle.worktreePath})`)
  }
  const target = fs.readFileSync(pointer, 'utf8').trim().replace(/^gitdir:\s*/, '')
  const worktrees = path.join(fs.realpathSync(handle.repoPath), '.git', 'worktrees') + path.sep
  const resolved = path.resolve(handle.worktreePath, target)
  if (!resolved.startsWith(worktrees) || resolved.slice(worktrees.length).includes(path.sep)) {
    throw new Error(`The run folder's git pointer was changed, so no commit was made there (${handle.worktreePath})`)
  }
}

export async function commitPhase(opts: {
  handle: AppRepoHandle
  phase: PhaseAuthor
}): Promise<{ committed: boolean; sha?: string }> {
  assertWorktreeGitPointer(opts.handle)
  await materializeAppIntoWorktree({
    appId: opts.handle.appId,
    worktreePath: opts.handle.worktreePath,
  })
  return commitIfChanged({
    repoPath: opts.handle.worktreePath,
    message: `${opts.phase}: ${opts.handle.branchName.replace(/^run-/, '')}`,
    author: opts.phase,
  })
}

/**
 * Copy a finished run's reports out of its output folder into the run's
 * artifacts folder, then remove them from the output folder. The output
 * folder is test code's to write, so a report folder there may be a link,
 * or hold links to server files: the copy goes through the checked walker
 * (`walkArtifactTree`), which reads only plain single-name files really
 * inside it, and the removal through `removeUnder`. A rename, as before,
 * would carry a planted link into the server's own folder.
 */
export async function relocateArtifacts(handle: AppRepoHandle): Promise<void> {
  await fsp.mkdir(handle.artifactsPath, { recursive: true })
  const out = runOutputDir(handle.worktreePath)
  for (const dir of ['test-results', 'html-report', 'traces']) {
    const src = path.join(out, dir)
    const dest = path.join(handle.artifactsPath, dir)
    await fsp.rm(dest, { recursive: true, force: true })
    await walkArtifactTree(src, '', async (key, fd) => {
      const target = path.join(dest, ...key.split('/'))
      await fsp.mkdir(path.dirname(target), { recursive: true })
      try {
        await pipeline(boundedReadStream(fd, ARTIFACT_FILE_LIMIT_BYTES), fs.createWriteStream(target))
      } catch {
        await fsp.rm(target, { force: true }) // grew past its limit: not kept
      }
    })
    removeUnder(out, src)
  }
}

/** Merge a finished run's branch into `main`, in the app's save queue. */
export function finalizeSuccessfulRun(handle: AppRepoHandle): Promise<{ mergeSha: string }> {
  return inSaveQueue(handle.appId, () => finalizeSuccessfulRunNow(handle))
}

async function finalizeSuccessfulRunNow(
  handle: AppRepoHandle,
): Promise<{ mergeSha: string }> {
  const repo = git(handle.repoPath)
  const sysAuthor = authorIdentity('system')
  await repo
    .env('GIT_AUTHOR_NAME', sysAuthor.name)
    .env('GIT_AUTHOR_EMAIL', sysAuthor.email)
    .env('GIT_COMMITTER_NAME', sysAuthor.name)
    .env('GIT_COMMITTER_EMAIL', sysAuthor.email)
    .checkout('main')
  await repo
    .env('GIT_AUTHOR_NAME', sysAuthor.name)
    .env('GIT_AUTHOR_EMAIL', sysAuthor.email)
    .env('GIT_COMMITTER_NAME', sysAuthor.name)
    .env('GIT_COMMITTER_EMAIL', sysAuthor.email)
    // `-X theirs` resolves merge conflicts in favor of the merged-in
    // branch (the run's branch). The run's branch IS the canonical
    // state for everything it touches — each phase commit serializes
    // Mongo into the worktree, and Mongo is canonical (the header
    // comment of this file). When two parallel runs against the same
    // TestCase race to merge, both forked from the same main sha,
    // both add the same testCase-scoped path with different content:
    // git can't auto-resolve and aborts with
    //   `CONFLICTS: tests/_cases/<id>/...:add/add`
    // which surfaces as "Run finalize failed" in the activity log
    // and marks an otherwise-successful run as failed.
    // Last-writer-wins is correct here because (a) each run's branch
    // re-serializes the full Mongo state and (b) the audit trail
    // lives in the per-phase commits, not in main's tree.
    .merge(['--no-ff', '--no-edit', '-X', 'theirs', handle.branchName])

  const mergeSha = (await repo.revparse(['HEAD'])).trim()
  await repo.addTag(`run-${handle.branchName.replace(/^run-/, '')}`)
  // Worktree removal must precede branch delete: git refuses to delete
  // a branch that's checked out by an existing worktree, even with -D.
  await worktreeRemove({ repoPath: handle.repoPath, worktreePath: handle.worktreePath })
  await repo.raw(['branch', '-D', handle.branchName]).catch(() => undefined)
  return { mergeSha }
}

/**
 * Remove canonical files for the given TestCases from the per-app
 * repo's main branch and commit. Called from the
 * `testCaseRepo` delete paths so a UI delete propagates to git
 * within ms — no lingering orphans until the next run materializes.
 *
 * Idempotent: missing repo, missing files, or empty input → no-op.
 *
 * Operates on main's working tree directly. Per-run worktrees are
 * separate working trees, so an in-flight run is unaffected. The
 * race window between this commit and a concurrent run merge is
 * documented; v1 = last-writer-wins (audit retained in history).
 */
export function removeCanonicalFromMain(opts: RemoveCanonicalInput): Promise<{ committed: boolean; sha?: string; removedCount: number }> {
  return inSaveQueue(String(opts.app._id), () => removeCanonicalFromMainNow(opts))
}

interface RemoveCanonicalInput {
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>
  items: ReadonlyArray<Pick<TestCaseRow, '_id' | 'name' | 'file' | 'variantId'>>
  reason: string
}

async function removeCanonicalFromMainNow(opts: RemoveCanonicalInput): Promise<{ committed: boolean; sha?: string; removedCount: number }> {
  if (opts.items.length === 0) return { committed: false, removedCount: 0 }

  const slug = await resolveSlug(opts.app)
  const repoPath = getRepoPath(slug)
  // Repo may not exist yet (app created but no run materialized) —
  // nothing to delete from git in that case.
  if (!fs.existsSync(path.join(repoPath, '.git'))) {
    return { committed: false, removedCount: 0 }
  }

  // Compute repo-relative paths for each TestCase's spec + yaml.
  // Same `canonicalRelpath` used by the writer side, so the delete
  // can never address a path the writer would not have produced.
  const candidatePaths: string[] = []
  for (const tc of opts.items) {
    const variantDir = path.posix.join('tests', '_cases', tc.variantId)
    candidatePaths.push(path.posix.join(variantDir, canonicalRelpath(tc, 'spec')))
    candidatePaths.push(path.posix.join(variantDir, canonicalRelpath(tc, 'yaml')))
    candidatePaths.push(path.posix.join('tests', '_docs', tc.variantId, canonicalRelpath(tc, 'md')))
  }

  // Filter to paths that actually exist on disk (idempotent: a delete
  // for a TestCase whose canonical was never written is fine).
  const existing = candidatePaths.filter(rp =>
    fs.existsSync(path.join(repoPath, rp)),
  )
  if (existing.length === 0) return { committed: false, removedCount: 0 }

  const repo = git(repoPath)
  // Explicit checkout of main: the per-app repo's
  // working tree SHOULD be on main between runs (per-run worktrees
  // live under .worktrees/<runId>/), but a crashed run, manual
  // intervention, or future code path could leave it on a different
  // branch. Without this, the delete would land on the wrong branch
  // and `main` HEAD would stay stale.
  await repo.checkout('main')

  await repo.rm(existing)
  // `repo.rm` already stages the deletions; no `git add` needed
  // (and `add ['tests/_cases']` would fail when the dir is empty
  // after a full-variant cleanup). Commit with the system identity
  // for parity with other appRepo-emitted commits.
  const message =
    opts.items.length === 1
      ? `delete: ${opts.items[0].name} (${opts.reason})`
      : `delete: ${opts.items.length} TestCase(s) (${opts.reason})`
  const id = authorIdentity('system')
  await repo
    .env('GIT_AUTHOR_NAME', id.name)
    .env('GIT_AUTHOR_EMAIL', id.email)
    .env('GIT_COMMITTER_NAME', id.name)
    .env('GIT_COMMITTER_EMAIL', id.email)
    .commit(message)
  const sha = (await repo.revparse(['HEAD'])).trim()
  return { committed: true, sha, removedCount: existing.length }
}

/** Each test's data link by test id, read in one query per workspace. A
 * test with no link has no entry. */
async function loadDataLinks(cases: readonly TestCaseRow[]): Promise<Map<string, Record<string, unknown>>> {
  const idsByWorkspace = new Map<string, string[]>()
  for (const tc of cases) {
    const ids = idsByWorkspace.get(tc.workspaceId) ?? []
    ids.push(tc._id)
    idsByWorkspace.set(tc.workspaceId, ids)
  }
  const linkByTest = new Map<string, Record<string, unknown>>()
  for (const [workspaceId, ids] of idsByWorkspace) {
    for (const row of await findRowsByTestCaseIds(workspaceId, ids)) linkByTest.set(row.testCaseId, row)
  }
  return linkByTest
}

/** Name, once, a source a build could not read, never with a value. */
function warnUnreadable(source: string, err?: unknown): void {
  const why = err === undefined ? '' : `: ${err instanceof Error ? err.message : String(err)}`
  console.warn(`[appRepo] could not read ${source}, so this build goes on without it${why}`)
}

type TestDataSetRow = Awaited<ReturnType<typeof findTestDataSetById>>

/** How one build reads a Test Data Set (`setReaderForBuild`). */
type SetReader = (workspaceId: string, setId: string) => Promise<TestDataSetRow>

/**
 * One build's reads of Test Data Sets. Each Set is read once and shared by
 * the secret check (`secretsByTest`) and the Set files (`writeSetFiles`).
 * A Set that can't be read counts as missing: it is named once in the log,
 * the test files are built without its secrets, and no files are written
 * for it. Failing instead would stop every run on the app and every save of
 * its repository, for a reason unrelated to its tests.
 */
function setReaderForBuild(): SetReader {
  const reads = new Map<string, Promise<TestDataSetRow>>()
  return (workspaceId, setId) => {
    const key = `${workspaceId}:${setId}`
    if (!reads.has(key)) {
      reads.set(key, findTestDataSetById(workspaceId, setId).catch((err: unknown) => {
        warnUnreadable(`Test Data Set ${setId}`, err)
        return null
      }))
    }
    return reads.get(key)!
  }
}

/**
 * Write the Sets each variant's tests read, under
 * `tests/_sets/<variantId>/<folder>/`: `data.csv` and `settings.yaml`,
 * written without secrets (a secret column's values, default and file
 * cells are left out). A Set read by two variants' tests is written under
 * both. No uploaded file's bytes: the settings name each file, and only an
 * export, which reads each Set itself, adds the bytes. Each Set is read
 * once, through the build's `readSet`, which skips one it can't read.
 */
async function writeSetFiles(
  testsRoot: string,
  cases: readonly TestCaseRow[],
  links: ReadonlyMap<string, Record<string, unknown>>,
  readSet: SetReader,
): Promise<void> {
  const setIdsByVariant = new Map<string, Map<string, string>>()
  for (const tc of cases) {
    const setId = links.get(tc._id)?.setId
    if (typeof setId !== 'string' || setId === '') continue
    const sets = setIdsByVariant.get(tc.variantId) ?? new Map<string, string>()
    sets.set(setId, tc.workspaceId)
    setIdsByVariant.set(tc.variantId, sets)
  }
  const written = new Map<string, ReturnType<typeof serializeTestDataSet> | null>()
  for (const [variantId, sets] of setIdsByVariant) {
    for (const [setId, workspaceId] of sets) {
      if (!written.has(setId)) {
        const set = await readSet(workspaceId, setId)
        written.set(setId, set ? serializeTestDataSet(set, { secrets: 'blank' }) : null)
      }
      const files = written.get(setId)
      if (!files) continue
      const dir = path.join(testsRoot, '_sets', variantId, files.folder)
      await fsp.mkdir(dir, { recursive: true })
      await fsp.writeFile(path.join(dir, 'data.csv'), files.csv, 'utf8')
      await fsp.writeFile(path.join(dir, 'settings.yaml'), files.settings, 'utf8')
      // A Set made from a form schema keeps its uploaded files beside it,
      // as text the Set already holds.
      for (const f of files.formSchemaFiles) {
        await fsp.mkdir(path.dirname(path.join(dir, f.path)), { recursive: true })
        await fsp.writeFile(path.join(dir, f.path), f.text, 'utf8')
      }
    }
  }
}

/** Whether any of a test's planned fields carries a value to check. */
function hasPlannedValue(tc: TestCaseRow): boolean {
  return (tc.plannedDataFields ?? []).some((f) => typeof f.value === 'string' && f.value !== '')
}

/**
 * The secrets a test's file must not hold as a planned value: every value
 * in its Set's secret columns (the Set its data link reads, and the Set it
 * was planned with), and every secret of its variant's logins, a wider net
 * than its own role's login. Read only for tests with a planned value,
 * since that is the one place in the file they are checked, and each Set
 * and variant is read once per build.
 *
 * A source that can't be read gives no secrets, and the build goes on
 * with the ones that could be read. A login saved under another
 * `MASTER_KEY`, such as data copied from another install, fails to
 * decrypt. Each login is decrypted on its own (`getCredentialsEachRead`),
 * so only that login's secrets are missing and the variant's other logins
 * are still left out. When the read of the logins fails as a whole, the
 * variant gives none. Failing the build instead would stop every run on
 * the app and every save of its repository, for a reason unrelated to its
 * tests. Each unreadable source is named once in the log, never with a
 * value; the run that needs that login still fails at sign-in, where the
 * cause is visible. Sets come through the build's `readSet`, which does
 * the same for a Set.
 */
async function secretsByTest(
  cases: readonly TestCaseRow[],
  linkByTest: ReadonlyMap<string, Record<string, unknown>>,
  readSet: SetReader,
): Promise<Map<string, ReadonlySet<string>>> {
  const loginSecrets = new Map<string, Promise<string[]>>()
  const readSetSecrets = async (workspaceId: string, setId: string) => {
    const set = await readSet(workspaceId, setId)
    return set ? secretValuesOf(set) : []
  }
  const readableLoginSecrets = async (variantId: string): Promise<string[]> => {
    const { credentials, unreadable } = await getCredentialsEachRead(variantId)
    if (unreadable.length > 0) {
      const names = unreadable.map((name) => `"${name}"`).join(', ')
      warnUnreadable(`the saved login${unreadable.length === 1 ? '' : 's'} ${names} of variant ${variantId}`)
    }
    return credentialSecretValues(credentials)
  }
  const readLogins = (variantId: string) => {
    if (!loginSecrets.has(variantId)) {
      loginSecrets.set(variantId, readableLoginSecrets(variantId).catch((err: unknown) => {
        warnUnreadable(`the saved logins of variant ${variantId}`, err)
        return []
      }))
    }
    return loginSecrets.get(variantId)!
  }
  const out = new Map<string, ReadonlySet<string>>()
  for (const tc of cases) {
    if (!hasPlannedValue(tc)) continue
    const linkedSet = linkByTest.get(tc._id)?.setId
    const setIds = [...new Set([linkedSet, tc.chosenDataSetId].filter((id): id is string => typeof id === 'string' && id !== ''))]
    const lists = await Promise.all([readLogins(tc.variantId), ...setIds.map((id) => readSetSecrets(tc.workspaceId, id))])
    out.set(tc._id, new Set(lists.flat()))
  }
  return out
}

/**
 * Build each test's file, with its data link: the one way a test's file is
 * built. The full sync, a single test's write and the boot re-sweep all
 * call it, so a single test's edit writes the same file the full sync
 * does, data link included. Returns the file by test id.
 *
 * Loads every link in one read per workspace. A test with no link gets a
 * file with none. A planned value equal to one of the test's secrets
 * (`secretsByTest`) is left out of its file. `readSet` is the build's Set
 * reader, passed in when the caller also writes the Set files, so each Set
 * is read once.
 */
export async function buildTestCaseFiles(
  cases: readonly TestCaseRow[],
  links?: ReadonlyMap<string, Record<string, unknown>>,
  readSet: SetReader = setReaderForBuild(),
): Promise<Map<string, string>> {
  const linkByTest = links ?? await loadDataLinks(cases)
  const secrets = await secretsByTest(cases, linkByTest, readSet)
  const files = new Map<string, string>()
  for (const tc of cases) {
    const link = linkByTest.get(tc._id)
    files.set(tc._id, serializeTestCase(tc, link ? dataLinkFromRow(link) : null, secrets.get(tc._id)))
  }
  return files
}

/**
 * Write/update the canonical files for the given TestCase (yaml) and
 * optionally its TestScript (spec) on the per-app repo's main branch
 * and commit. Called from the `testCaseRepo` UI-edit
 * path so a UI edit lands in git within ms — no lingering stale
 * canonical until the next run rematerializes from Mongo.
 *
 * Mirrors `removeCanonicalFromMain` for the upsert side of the same
 * contract: Mongo is source of truth, canonical layer is the rendered
 * view, sync points are explicit.
 *
 * Idempotent: missing repo (app created but no run yet) → no-op.
 * No content change → no commit (handled by `commitIfChanged`).
 *
 * Operates on main's working tree directly. Per-run worktrees are
 * separate working trees, so an in-flight run is unaffected. The
 * race window between this commit and a concurrent run merge is
 * documented; v1 = last-writer-wins (audit retained in history).
 */
/**
 * `commit` overrides let the save-with-commit-message UI flow attribute
 * the commit to the signed-in user and embed their message verbatim:
 *
 *   - `author` defaults to the `'ui-edit'` PhaseAuthor (anonymous system
 *     identity, the legacy behavior). When the caller passes a
 *     `UserAuthor`, the commit's author/committer is set to the real
 *     user's name + email and `git log` / `git blame` attribute the
 *     change to them.
 *
 *   - `message` defaults to the auto-generated `ui-edit: <name>
 *     (<reason>)` line. When the caller passes a message, that string
 *     is used as the commit message verbatim — subject on the first
 *     line, optional details after a blank line (standard git convention).
 *
 * The `reason` parameter remains required because it's used by the
 * auto-message AND retained as a free-form audit breadcrumb when the
 * caller-supplied message doesn't fully capture context.
 */
export function upsertCanonicalOnMain(opts: UpsertCanonicalInput): Promise<{ committed: boolean; sha?: string }> {
  return inSaveQueue(String(opts.app._id), () => upsertCanonicalOnMainNow(opts))
}

interface UpsertCanonicalInput {
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>
  testCase: TestCaseRow
  testScript?: Pick<ITestScript, 'scriptCode'> | null
  reason: string
  commit?: { author?: CommitAuthor; message?: string }
}

async function upsertCanonicalOnMainNow(opts: UpsertCanonicalInput): Promise<{ committed: boolean; sha?: string }> {
  const slug = await resolveSlug(opts.app)
  const repoPath = getRepoPath(slug)
  // Repo may not exist yet (app created but no run materialized) —
  // nothing to write to in that case. The next run's
  // finalizeSuccessfulRun will materialize from Mongo and pick up the
  // edit naturally; no work is lost.
  if (!fs.existsSync(path.join(repoPath, '.git'))) {
    return { committed: false }
  }

  const tc = opts.testCase
  const repo = git(repoPath)
  // Explicit checkout of main BEFORE any writes. If the
  // working tree was left on a stray branch by a crashed run or manual
  // intervention, writing first then checking out can either fail (when
  // the canonical paths exist on main with different content — git
  // refuses the checkout) or silently carry the writes onto main. Either
  // way, ordering checkout-then-write makes the behavior deterministic:
  // we land on main first, then mutate, then commit. Same rationale as
  // `removeCanonicalFromMain`'s explicit checkout.
  await repo.checkout('main')

  const variantCasesDir = path.join(repoPath, 'tests', '_cases', tc.variantId)

  // YAML — always rewritten from the TestCase row, since UI edits to
  // name/description/mcpSteps all flow through this path.
  const yamlAbs = path.join(variantCasesDir, canonicalRelpath(tc, 'yaml'))
  await fsp.mkdir(path.dirname(yamlAbs), { recursive: true })
  const yaml = (await buildTestCaseFiles([tc])).get(tc._id)!
  await fsp.writeFile(yamlAbs, yaml, 'utf8')

  // Human-readable Markdown mirror, refreshed on every UI edit so the
  // doc reflects name/description/step changes. Fixtures get no doc; if a test
  // became a fixture, remove any stale doc from a prior edit.
  const mdAbs = path.join(repoPath, 'tests', '_docs', tc.variantId, canonicalRelpath(tc, 'md'))
  if (!hasReadableDoc(tc)) {
    await fsp.rm(mdAbs, { force: true }).catch(() => undefined)
  } else {
    await fsp.mkdir(path.dirname(mdAbs), { recursive: true })
    await fsp.writeFile(mdAbs, serializeTestCaseMarkdown(tc), 'utf8')
  }

  // Spec — written when a TestScript is supplied. `null` means the
  // database has no script for this test, so a spec left on main from
  // before is removed; otherwise the next run's checkout would still have
  // a script the database says was deleted. `undefined` leaves the spec
  // as it is.
  const specAbs = path.join(variantCasesDir, canonicalRelpath(tc, 'spec'))
  if (opts.testScript) {
    await fsp.mkdir(path.dirname(specAbs), { recursive: true })
    await fsp.writeFile(specAbs, serializeTestScript(opts.testScript), 'utf8')
  } else if (opts.testScript === null) {
    await fsp.rm(specAbs, { force: true })
  }

  const message = opts.commit?.message ?? `ui-edit: ${tc.name} (${opts.reason})`
  const author: CommitAuthor = opts.commit?.author ?? 'ui-edit'
  return commitIfChanged({ repoPath, message, author })
}

/**
 * reconcileMainToDatabase — shared core for the two main-reconcile entry
 * points below. Checks out `main`, re-serializes the whole app from the
 * database into the top-level working tree (all variants, healed scripts,
 * README; stale `_cases` wiped so deletes are represented), and commits once
 * if anything changed. No-op when the repo was never materialized. The caller
 * owns the commit author + message and the judgment that `main` is safe to
 * write (clean working tree; accepted last-writer-wins posture).
 */
interface ReconcileInput {
  appId: string
  repoPath: string
  message: string
  author: CommitAuthor
}

/** The full sync, in the app's save queue. */
function reconcileMainToDatabase(opts: ReconcileInput): Promise<{ committed: boolean; sha?: string }> {
  return inSaveQueue(opts.appId, () => reconcileMainToDatabaseNow(opts))
}

async function reconcileMainToDatabaseNow(opts: ReconcileInput): Promise<{ committed: boolean; sha?: string }> {
  if (!fs.existsSync(path.join(opts.repoPath, '.git'))) {
    return { committed: false }
  }
  // Land on main before writing — same determinism rationale as
  // upsertCanonicalOnMain (a crashed run could have left a stray branch).
  await git(opts.repoPath).checkout('main')
  await materializeAppIntoWorktree({ appId: opts.appId, worktreePath: opts.repoPath })
  return commitIfChanged({ repoPath: opts.repoPath, message: opts.message, author: opts.author })
}

/**
 * syncAppToMain — reconcile an app's `main` to the current database state at
 * run end on the ordinary failure/cancel path.
 *
 * Run-generated tests otherwise reach `main` only via
 * `finalizeSuccessfulRun`'s merge, so a failed/canceled run leaves `main`
 * empty even though the database has the tests — the repo download
 * and the history panel then show nothing. Authored `generator` so the commit
 * surfaces in the history panel (which filters out planner/system).
 *
 * Only safe on the ordinary failure/cancel path, where the run never touched
 * the top-level working tree so `main` is clean. NOT for the finalize-failed
 * path (a failed success-merge can leave a conflicted index) — that repair is
 * out of scope (left to the operator). Best-effort; no-op on a missing repo
 * (first-run case); unlocked (last-writer-wins).
 */
export async function syncAppToMain(
  handle: AppRepoHandle,
): Promise<{ committed: boolean; sha?: string }> {
  const runId = handle.branchName.replace(/^run-/, '')
  return reconcileMainToDatabase({
    appId: handle.appId,
    repoPath: handle.repoPath,
    message: `generator: save tests to main (run ${runId})`,
    author: 'generator',
  })
}

/**
 * syncApplicationToMain — app-based main reconcile for callers that have no
 * run handle (e.g. the flattenTestFilePaths migration). Resolves the
 * repo from the application and reuses the same materialize+commit core as
 * syncAppToMain. Caller supplies the commit message + author. Best-effort +
 * no-op on a missing repo, same as syncAppToMain; unlocked (last-writer-wins).
 */
export async function syncApplicationToMain(
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
  message: string,
  author: CommitAuthor = 'system',
): Promise<{ committed: boolean; sha?: string }> {
  const slug = await resolveSlug(app)
  return reconcileMainToDatabase({
    appId: String(app._id),
    repoPath: getRepoPath(slug),
    message,
    author,
  })
}

/**
 * Save the whole app to its git history and return the version `main` is
 * at afterwards, whether or not anything changed.
 *
 * Unlike {@link syncApplicationToMain}, this one never skips: an app with
 * no repository yet gets one first, so the save always lands, and the
 * version is returned even when there was nothing new to commit. A copy
 * of tests between variants calls it before writing, and refuses to start
 * when it throws, so the target's earlier tests are always in history. It
 * calls it again afterwards, with the person who copied as the author.
 */
export async function saveApplicationHistory(
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
  message: string,
  author: CommitAuthor,
): Promise<{ version: string; committed: boolean }> {
  await initOnAppCreate(app)
  const appId = String(app._id)
  const repoPath = getRepoPath(await resolveSlug(app))
  // The save and the version it leaves are read in one turn of the queue,
  // so another save can't commit in between and hand back its version.
  return inSaveQueue(appId, async () => {
    const saved = await reconcileMainToDatabaseNow({ appId, repoPath, message, author })
    if (saved.sha) return { version: saved.sha, committed: saved.committed }
    const version = (await git(repoPath).revparse(['main'])).trim()
    return { version, committed: false }
  })
}

export async function abandonRun(handle: AppRepoHandle, _reason: string): Promise<void> {
  const retention = getWorktreeRetentionDays()
  if (retention === 0) {
    if (fs.existsSync(handle.worktreePath)) {
      await worktreeRemove({ repoPath: handle.repoPath, worktreePath: handle.worktreePath })
    }
    // Branch is dangling once the worktree is gone; delete it so
    // subsequent worktree adds against the same runId can re-use the name.
    await git(handle.repoPath).deleteLocalBranch(handle.branchName, true).catch(() => undefined)
  }
  // retention > 0: leave worktree + branch for sweepStaleWorktrees().
}

/**
 * Remove the run checkouts versions before this one kept inside each app's
 * repo (`repos/<app>/.worktrees`). Live checkouts now live outside the
 * saved state (`getWorktreesRoot`), so nothing reads or sweeps the old
 * folder any more; left alone it would hold its disk space for good. Runs
 * once per start before any run, and finds nothing after the first. Never
 * throws: a folder it can't remove is logged and left, closed to test code
 * with the rest of the saved state.
 */
export async function removeCheckoutsFromBeforeTheMove(): Promise<{ removed: number }> {
  let removed = 0
  const reposRoot = getReposRoot()
  let slugs: string[] = []
  try { slugs = await fsp.readdir(reposRoot) } catch { return { removed } }
  for (const slug of slugs) {
    const repoPath = getRepoPath(slug)
    const old = path.join(repoPath, '.worktrees')
    try {
      if (!(await fsp.lstat(old)).isDirectory()) continue
    } catch { continue }
    try {
      // `fsp.rm` removes a node_modules link without following it.
      await fsp.rm(old, { recursive: true, force: true })
      await git(repoPath).raw(['worktree', 'prune']).catch(() => undefined)
      removed++
    } catch (err) {
      console.warn(`[appRepo] Couldn't remove the old run checkouts in ${old}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { removed }
}

/** Walk every per-app repo on disk and remove worktrees older than
 * the applicable retention. Per-org retention wins; orgs
 * without an override fall through to `OTTOTESTER_WORKTREE_RETENTION_DAYS`.
 * Orphan repos on disk (their Application was deleted; the directory
 * lingers) ALSO use the env default — they can't resolve to an org
 * but should still be subject to cleanup. */
export async function sweepStaleWorktrees(): Promise<{ removed: string[] }> {
  const removed: string[] = []
  const envRetentionDays = getWorktreeRetentionDays()

  const reposRoot = getReposRoot()
  if (!fs.existsSync(reposRoot)) return { removed }

  // Pre-compute slug → retentionDays map via three batched Mongo
  // queries (apps, workspaces, org-settings) plus one raw read of
  // the Better Auth organizations collection for org names (slug
  // derivation needs them). Cheaper than N+1 per-app lookups during
  // the walk. An app without an org override (and any app whose
  // org/workspace lookup fails) is simply absent from the map →
  // the walk uses `envRetentionDays`.
  const slugRetentionMap = await buildSlugRetentionMap()

  // If the env default is `0` (the in-tree default — sweep disabled
  // unless explicitly enabled) AND no org has set its own positive
  // override, there's literally nothing to do. Cheapest path.
  if (envRetentionDays === 0 && allRetentionsZero(slugRetentionMap)) {
    return { removed }
  }

  const slugs = await fsp.readdir(reposRoot)
  for (const slug of slugs) {
    const repoPath = getRepoPath(slug)
    const worktreesRoot = getWorktreesRoot(slug)
    if (!fs.existsSync(worktreesRoot)) continue

    // Per-org override > env default. `0` (either source) means
    // "no retention window — sweep at run-end only" so skip the
    // mtime-based cleanup entirely for that slug.
    const retentionDays = slugRetentionMap.get(slug) ?? envRetentionDays
    if (retentionDays === 0) continue
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000

    let entries: string[] = []
    try {
      entries = await fsp.readdir(worktreesRoot)
    } catch { continue }
    for (const entry of entries) {
      const wp = path.join(worktreesRoot, entry)
      let mtimeMs = 0
      try {
        const stat = await fsp.stat(wp)
        if (!stat.isDirectory()) continue
        mtimeMs = stat.mtimeMs
      } catch { continue }
      if (mtimeMs > cutoff) continue
      try {
        await worktreeRemove({ repoPath, worktreePath: wp })
        removed.push(wp)
      } catch {
        // Manual cleanup if git refuses; keep going. Safe even when
        // worktreeRemove failed to remove the folder's links: unlike git on
        // Windows, `fsp.rm` removes a junction without following it, so the
        // server's packages behind `node_modules` are never reached.
        await fsp.rm(wp, { recursive: true, force: true }).catch(() => undefined)
        removed.push(wp)
      }
    }
    // Prune any branches whose worktrees are gone.
    try {
      await git(repoPath).raw(['worktree', 'prune'])
    } catch { /* best effort */ }
  }
  return { removed }
}

/** Build the per-slug retention map. Bypasses the per-app
 * `resolveSlug` to keep the sweep to 3 batched queries instead of
 * 3N point lookups. Apps the lookup can't resolve simply don't appear
 * in the map → the walk falls back to env-default. */
async function buildSlugRetentionMap(): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  try {
    const apps = await applicationRepo.listAllForSweep()
    if (apps.length === 0) return map

    const workspaceIds = Array.from(new Set(apps.map(a => a.workspaceId).filter(Boolean)))
    const workspaces = await workspaceRepo.getWorkspacesByIdsIncludingDeleted(workspaceIds)
    const wsToOrg = new Map<string, string>()
    for (const w of workspaces) {
      if (w.orgId) wsToOrg.set(w._id, w.orgId)
    }

    const orgIds = Array.from(new Set([...wsToOrg.values()]))
    // Org NAMES are no longer needed for slug composition since v2
    // (id-only formula — see canonicalNames.ts). Dropping the
    // loadOrgNamesByIds call saves one Mongo query per sweep
    // run. The README + admin-preview endpoints that DO need names
    // still call loadOrgNamesByIds at their own sites.
    const orgSettings = await orgSettingsRepo.findByOrgIds(orgIds)
    const orgRetention = new Map<string, number>()
    for (const s of orgSettings) {
      if (typeof s.artifactRetentionDays === 'number') {
        orgRetention.set(s.orgId, s.artifactRetentionDays)
      }
    }

    for (const app of apps) {
      const orgId = wsToOrg.get(app.workspaceId)
      if (!orgId) continue
      const slug = appRepoSlug({ orgId, appId: app._id })
      const r = orgRetention.get(orgId)
      if (typeof r === 'number') map.set(slug, r)
    }
  } catch (err) {
    // A failure here means we lose per-org overrides for this sweep
    // pass and fall back to env-default for every repo. Logged so
    // an operator can investigate; never thrown — the sweep is a
    // best-effort daily cron, not a strict-mode operation.
    console.warn('[sweepStaleWorktrees] buildSlugRetentionMap failed:', err)
  }
  return map
}

/** Resolve the on-disk slugs for every Application in an org. Same
 * derivation path the sweeper uses (apps → workspaces → org id →
 * appRepoSlug) but scoped to one org. Used by the `retention-impact`
 * admin endpoint so the preview is computed by the same
 * logic the sweep will actually use — slug derivation changes in
 * `appRepoSlug` automatically reach both call sites. */
async function listOrgSlugs(orgId: string): Promise<string[]> {
  const workspaces = await workspaceRepo.listWorkspacesInOrg(orgId)
  if (workspaces.length === 0) return []
  const wsIds = new Set(workspaces.map(w => w._id))
  const allApps = await applicationRepo.listAllForSweep()
  const apps = allApps.filter(a => wsIds.has(a.workspaceId))
  if (apps.length === 0) return []
  return apps.map(app => appRepoSlug({ orgId, appId: app._id }))
}

/** Preview: how many worktrees across this org's repos would be
 * swept if retention dropped to `days`. Matches the sweeper's
 * mtime-based decision (`stat.mtimeMs <= cutoff`) so the count
 * the admin UI displays equals the count the next sweep will
 * actually delete. Returns `0` when the org has no apps, no
 * worktrees on disk, or the state directory doesn't exist. */
export async function previewSweepCount(orgId: string, days: number): Promise<number> {
  if (!Number.isInteger(days) || days < 0) {
    throw new Error('days must be a non-negative integer')
  }
  const reposRoot = getReposRoot()
  if (!fs.existsSync(reposRoot)) return 0
  const slugs = await listOrgSlugs(orgId)
  if (slugs.length === 0) return 0

  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  let affected = 0
  for (const slug of slugs) {
    const worktreesRoot = getWorktreesRoot(slug)
    if (!fs.existsSync(worktreesRoot)) continue
    let entries: string[] = []
    try { entries = await fsp.readdir(worktreesRoot) } catch { continue }
    for (const entry of entries) {
      const wp = path.join(worktreesRoot, entry)
      try {
        const stat = await fsp.stat(wp)
        if (!stat.isDirectory()) continue
        if (stat.mtimeMs <= cutoff) affected++
      } catch { /* skip */ }
    }
  }
  return affected
}

/** Batch-load org names by id from Better Auth's `organizations`
 * collection (which Better Auth owns; not a Mongoose model in our
 * tree). Returns Map<orgId, name>; missing orgs simply absent. */
async function loadOrgNamesByIds(orgIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (orgIds.length === 0) return out
  const handle = mongoose.connection.db
  if (!handle) return out
  const ids = orgIds.map(id => coerceOrgId(id))
  const docs = await handle.collection('organizations').find(
    { _id: { $in: ids as never[] } },
    { projection: { _id: 1, name: 1 } },
  ).toArray()
  for (const d of docs) {
    const id = String(d._id)
    const name = typeof d.name === 'string' ? d.name : ''
    if (name) out.set(id, name)
  }
  return out
}

function allRetentionsZero(map: Map<string, number>): boolean {
  for (const v of map.values()) {
    if (v > 0) return false
  }
  return true
}

// ── Internal helpers ───────────────────────────────────────────────

/** Slug resolution: `<orgId-hex8>-<appId-hex8>`. v2 — locked id-only
 * shape so renames at any tier (workspace, org, app) leave the slug
 * stable. The v1 derivation embedded org and app NAMES and broke
 * silently on rename; see `canonicalNames.ts` for the full rationale.
 *
 * Resolves orgId by walking Workspace.orgId (we don't store it on
 * the Application doc directly). When the workspace lookup blips
 * we fall back to an empty orgId, which `appRepoSlug` materializes
 * as `noid-<appId8>` — appId alone is still a unique disambiguator,
 * just at the cost of the org grouping in the slug. Fail-soft so
 * app creation never blocks on transient Mongo state.
 *
 * Exported so `resolveRunArtifactsDir` in index.ts can re-derive the
 * same slug from a TestRun → Application lookup without duplicating
 * this algorithm (drift would cause silent 404s on artifact
 * serving). */
export async function resolveSlug(app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>): Promise<string> {
  let orgId = ''
  try {
    const ws = await Workspace.findById(app.workspaceId).select('orgId').lean()
    if (ws?.orgId) {
      orgId = String(ws.orgId)
    }
  } catch { /* fall back to noid-prefixed slug */ }
  return appRepoSlug({ orgId, appId: app._id })
}

/** Re-derive the absolute worktree path for an in-progress run by
 * `(applicationId, runId)` — used by the runtime
 * claim route to hand a `runDir` to the file-cell materializer
 * without the route having to thread the path through from where
 * the orchestrator first computed it.
 *
 * Same slug + path computation `checkoutWorktree` used at run
 * start (`resolveSlug` → `getWorktreePath`) so the answer is
 * stable across the run's lifecycle. Returns `null` when the
 * application doc is missing (a deleted-after-the-run-started
 * race the route can degrade to a 404 on rather than crashing). */
export async function resolveRunWorktreePath(opts: {
  applicationId: string
  runId: string
}): Promise<string | null> {
  const app = await Application.findById(opts.applicationId).lean()
  if (!app) return null
  const slug = await resolveSlug(app)
  return getWorktreePath(slug, opts.runId)
}

/** ObjectId-vs-string coercion for org id lookups against the
 * `organizations` collection (Better Auth's adapter stores 24-hex-
 * char ids as ObjectId; Phase-4 bootstrap rows use string UUIDs).
 * Used by `loadOrgNamesByIds` below for the README + retention map
 * lookups — those still need the org NAME, even though the slug no
 * longer does. */
function coerceOrgId(id: string): mongoose.Types.ObjectId | string {
  if (/^[a-f0-9]{24}$/i.test(id)) return new mongoose.Types.ObjectId(id)
  return id
}

async function ensureRepoExists(
  slug: string,
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
): Promise<void> {
  await withInitLock(slug, () => initRepoIfMissing(slug, app))
}

async function initRepoIfMissing(
  slug: string,
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
): Promise<void> {
  const repoPath = getRepoPath(slug)
  const dotGit = path.join(repoPath, '.git')
  if (fs.existsSync(dotGit)) return

  await fsp.mkdir(repoPath, { recursive: true })
  const repo = git(repoPath)
  await repo.init(['-b', 'main'])

  // The README is self-describing (org + workspace names) so anyone who
  // clones the repo has the human-readable context the opaque v2 slug no
  // longer carries. Shared with materializeAppIntoWorktree so the README
  // refreshes on later runs, not only at init.
  const naming = await loadRepoNaming(app)

  const sysAuthor = authorIdentity('system')
  await fsp.writeFile(path.join(repoPath, '.gitignore'), GITIGNORE_CONTENT, 'utf8')
  await fsp.writeFile(
    path.join(repoPath, 'README.md'),
    readmeContent(app, naming),
    'utf8',
  )

  await repo.add(['.gitignore', 'README.md'])
  await repo
    .env('GIT_AUTHOR_NAME', sysAuthor.name)
    .env('GIT_AUTHOR_EMAIL', sysAuthor.email)
    .env('GIT_COMMITTER_NAME', sysAuthor.name)
    .env('GIT_COMMITTER_EMAIL', sysAuthor.email)
    .commit('init: bootstrap appRepo')
}

/** Load the human-readable org + workspace names for an app's README.
 * Fail-soft — a lookup failure leaves the names empty (README shows
 * '(unknown)') and never blocks repo init or materialization. Shared by
 * initRepoIfMissing and materializeAppIntoWorktree so the README stays
 * accurate across renames and template changes. */
async function loadRepoNaming(
  app: Pick<IApplication, 'workspaceId'>,
): Promise<{ orgName: string; workspaceName: string }> {
  let orgName = ''
  let workspaceName = ''
  try {
    const ws = await Workspace.findById(app.workspaceId)
      .select('name orgId')
      .lean()
    if (ws) {
      workspaceName = ws.name ?? ''
      if (ws.orgId) {
        const orgMap = await loadOrgNamesByIds([String(ws.orgId)])
        orgName = orgMap.get(String(ws.orgId)) ?? ''
      }
    }
  } catch { /* keep names empty; README falls through to '(unknown)' */ }
  return { orgName, workspaceName }
}

function withInitLock(slug: string, fn: () => Promise<void>): Promise<void> {
  const existing = initLocks.get(slug)
  if (existing) return existing
  const p = fn().finally(() => initLocks.delete(slug))
  initLocks.set(slug, p)
  return p
}

/** Re-serializes every TestCase + TestScript for the app into the
 * worktree under `tests/_cases/`. Cleans `tests/_cases/` of stale
 * entries first so a deletion in Mongo shows up as a deletion in git.
 *
 * Important: scope is `tests/_cases/` only — NOT all of `tests/`. The
 * worktree is also the live runDir during a run; runtime-emitted
 * specs and fixtures (`tests/<name>.spec.ts`, `tests/_fixtures/`,
 * the run's seed, `totp.ts`) are NOT canonical and must be preserved
 * across phase commits. Wiping all of `tests/` would delete the
 * generator's output before the executor phase runs against it. */
/** Fixtures (sign-in/setup scripts) are not user-facing tests, so they get no
 * human-readable doc — only real tests appear in tests/_docs/. The one
 * predicate shared by the full materializer AND the UI-edit writer. */
function hasReadableDoc(tc: { type?: string }): boolean {
  return tc.type !== 'fixture'
}

async function materializeAppIntoWorktree(opts: {
  appId: string
  worktreePath: string
}): Promise<void> {
  const testsRoot = path.join(opts.worktreePath, 'tests')
  const casesRoot = path.join(testsRoot, '_cases')
  const docsRoot = path.join(testsRoot, '_docs')
  const setsRoot = path.join(testsRoot, '_sets')
  await fsp.mkdir(casesRoot, { recursive: true })
  await fsp.mkdir(docsRoot, { recursive: true })
  await fsp.mkdir(setsRoot, { recursive: true })

  // Wipe the derived mirrors (_cases YAML+spec, _docs Markdown, _sets Test
  // Data) so a deleted test or link disappears from all three.
  // Runtime-emitted specs/fixtures stay.
  for (const root of [casesRoot, docsRoot, setsRoot]) {
    for (const child of await safeReadDir(root)) {
      await fsp.rm(path.join(root, child), { recursive: true, force: true })
    }
  }
  await fsp.rm(path.join(testsRoot, LEFTOVER_SHARED_FOLDER), { recursive: true, force: true })

  const cases = await TestCase.find({ applicationId: opts.appId }).lean<TestCaseRow[]>()
  const scripts = await testScriptRepo.findByApplication(opts.appId)

  // tests/_cases/<variantId>/<test-name>.yaml — serialized TestCase
  // tests/_cases/<variantId>/<test-name>.spec.ts — serialized TestScript
  // tests/_docs/<variantId>/<test-name>.md — human-readable doc (real
  //   tests only, fixtures excluded via hasReadableDoc)
  //
  // Both live under tests/_cases/ instead of tests/<variant>/ (issue's
  // aspirational layout) so Playwright's runtime `testDir: 'tests'`
  // discovery doesn't pick them up alongside the runtime-emitted
  // tests/<name>.spec.ts files and double-execute. _cases is excluded
  // by an existing testIgnore-style pattern in the runtime config.
  // Index cases by id so the script loop can resolve `tc.file` for its
  // canonical-path derivation. Scripts don't carry `file` themselves —
  // it lives on the TestCase row.
  const caseById = new Map<string, typeof cases[number]>()
  for (const tc of cases) caseById.set(tc._id, tc)
  const links = await loadDataLinks(cases)
  const readSet = setReaderForBuild()
  const caseFiles = await buildTestCaseFiles(cases, links, readSet)
  await writeSetFiles(testsRoot, cases, links, readSet)

  for (const tc of cases) {
    const variantCasesDir = path.join(testsRoot, '_cases', tc.variantId)
    const filepath = path.join(variantCasesDir, canonicalRelpath(tc, 'yaml'))
    await fsp.mkdir(path.dirname(filepath), { recursive: true })
    await fsp.writeFile(filepath, caseFiles.get(tc._id)!, 'utf8')

    // Human-readable Markdown mirror — same basename under _docs/,
    // for real tests only (fixtures excluded via hasReadableDoc).
    if (hasReadableDoc(tc)) {
      const docPath = path.join(testsRoot, '_docs', tc.variantId, canonicalRelpath(tc, 'md'))
      await fsp.mkdir(path.dirname(docPath), { recursive: true })
      await fsp.writeFile(docPath, serializeTestCaseMarkdown(tc), 'utf8')
    }
  }
  for (const script of scripts) {
    const tc = caseById.get(script.testCaseId)
    // An orphaned script (its TestCase was deleted) must NEVER be
    // materialized: its spec carries a dead testCaseId whose `readData(...)`
    // can't resolve at run time. The repository now cascades script deletes and
    // a boot backfill clears legacy orphans, but skip here too — the final seam
    // so a straggler is never resurrected onto the worktree and run.
    if (!tc) continue
    const variantCasesDir = path.join(testsRoot, '_cases', script.variantId)
    const relpath = canonicalRelpath(tc, 'spec')
    const filepath = path.join(variantCasesDir, relpath)
    await fsp.mkdir(path.dirname(filepath), { recursive: true })
    await fsp.writeFile(filepath, serializeTestScript(script), 'utf8')
  }

  // The README is part of the canonical render: rewrite it here so
  // it refreshes on existing repos through the normal run flow — success
  // via the run-start materialize -> merge, failure via syncAppToMain — not
  // only at repo init. Fail-soft: a missing app leaves the tree's existing
  // README untouched rather than blocking materialization.
  //
  // The ignore list is rewritten for the same reason. A repo keeps the list
  // it was created with, so a file name added to the template later (the
  // run reporter's, say) would never be ignored there, and
  // `commitIfChanged` counts an unignored new file as a change.
  writeFileInFolder(opts.worktreePath, '.gitignore', GITIGNORE_CONTENT)

  const app = await Application.findById(opts.appId).lean()
  if (app) {
    const naming = await loadRepoNaming(app)
    // Through `writeFileInFolder`: the folder may be a run folder, where
    // test code can leave a link at this name.
    writeFileInFolder(opts.worktreePath, 'README.md', readmeContent(app, naming))
  }
}

async function safeReadDir(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir)
  } catch {
    return []
  }
}

async function commitIfChanged(opts: {
  repoPath: string
  message: string
  author: CommitAuthor
}): Promise<{ committed: boolean; sha?: string }> {
  const repo = git(opts.repoPath)
  // Scope `git add` to canonical paths only. The worktree is also the
  // live runDir; `git add -A` would capture runtime-emitted specs,
  // fixtures, .auth/, traces/, etc. — even though .gitignore catches
  // most of them, restricting the staging set keeps phase commits
  // truly canonical and immune to drift in runtime output paths.
  // Each path on its own: one that matches nothing, on disk or in git (an
  // app with no Test Data has no `tests/_sets`), is skipped rather than
  // failing the whole commit.
  for (const p of ['tests/_cases', 'tests/_docs', 'tests/_sets', `tests/${LEFTOVER_SHARED_FOLDER}`, 'README.md', '.gitignore']) {
    try {
      await repo.add([p])
    } catch (err) {
      if (!/did not match any files/.test(err instanceof Error ? err.message : String(err))) throw err
    }
  }
  const status = await repo.status()
  const dirty =
    status.created.length + status.modified.length + status.deleted.length +
    status.renamed.length + status.staged.length + status.not_added.length
  if (dirty === 0) return { committed: false }

  const id = authorIdentity(opts.author)
  await repo
    .env('GIT_AUTHOR_NAME', id.name)
    .env('GIT_AUTHOR_EMAIL', id.email)
    .env('GIT_COMMITTER_NAME', id.name)
    .env('GIT_COMMITTER_EMAIL', id.email)
    .commit(opts.message)
  const sha = (await repo.revparse(['HEAD'])).trim()
  return { committed: true, sha }
}


// ── .gitignore + README templates ──────────────────────────────────

const GITIGNORE_CONTENT = `# Ephemeral worktrees per active run
.worktrees/

# Persistent execution artifacts (kept on disk, not versioned)
runs/

# Node + Playwright leftovers
node_modules/
*.log
.env*
.auth/
.auth-env-keys.txt
streaming-reporter.cjs
results-reporter.cjs
# The results reporter's old name: a run folder from before the rename may still hold it
mongo-reporter.cjs
token-usage.log
playwright-report/
test-results/
html-report/
traces/
`

function readmeContent(
  app: Pick<IApplication, '_id' | 'name' | 'workspaceId'>,
  context: { orgName: string; workspaceName: string },
): string {
  // Ships inside the customer download, so this is a user-facing surface:
  // plain language, the OttoTester brand, no internal vocabulary.
  return [
    `# ${app.name} — automated tests`,
    '',
    `These are the automated tests for **${app.name}**, exported from OttoTester.`,
    '',
    `- App: \`${app.name}\` (id: \`${app._id}\`)`,
    `- Workspace: \`${context.workspaceName || '(unknown)'}\` (id: \`${app.workspaceId}\`)`,
    `- Organization: \`${context.orgName || '(unknown)'}\``,
    '',
    "## What's in here",
    '',
    'Your tests live under `tests/_cases/`, grouped into a folder per variant (environment) of your app. Each test is saved two ways:',
    '',
    '- `<name>.yaml` — the test written out as plain, readable steps.',
    '- `<name>.spec.ts` — the same test written as a Playwright script.',
    '',
    'This repository keeps the full history, so you can see how every test changed over time.',
    '',
  ].join('\n')
}

// Re-export for tests + sweepers
export { worktreeList } from './gitClient.js'
