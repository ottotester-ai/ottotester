/**
 * Resume-batch selection helper.
 *
 * The resume path picks up incomplete test cases from a prior plan and
 * batches a slice of them into the current pass. "Incomplete" means
 * `status: 'planned'` (never scripted), `status: 'blocked'` (silent-
 * failure-exhausted), OR `status: 'scripted'` with the linked
 * TestScript's `healthStatus: 'failing'` (script exists but does not
 * pass). The third branch is what makes a real-world "redo what didn't
 * pass" workflow work — pure planned/blocked filtering misses every
 * case where the generator emitted code but execution rejected it.
 *
 * Generator semantics on resume re-pickup of failing-scripted: the
 * agent regenerates the script from scratch from the test plan + live
 * MCP exploration, overwriting the prior script. Heal works on the
 * script-as-text and is comparatively constrained; a fresh generator
 * run picks up whatever new prompt rules / persona / variant settings
 * have evolved since the original attempt.
 *
 * Order: oldest first by `createdAt` so repeated resume runs chip away
 * at the backlog FIFO. Predictable; no surprise pickup.
 *
 * Cap: sliced to `maxBatchSize` so a single resume run processes at
 * most N cases. The validator enforces `maxBatchSize >= 1` upstream;
 * this helper defends with a floor of 1 anyway. A Resume pass itself
 * (`planResumePass`) applies its limit with `pickTestsWithChains`
 * instead, the rule the generator's cap uses, so prerequisite tests ride
 * along with the tests that need them rather than taking slots (ADR 0041).
 */
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { SignInPreflightBlock } from '@server/application/fixtures/signInPreflight.js'
import type { ITestScript, FailingScriptRow } from '@server/domain/testScripts/scriptRepository.js'
import { pickTestsWithChains } from '@server/domain/testCases/stateFixtureGraph.js'

/** Single source of truth for "what counts as incomplete on resume."
 * Exported so the orchestrator can reuse it for `totalIncomplete`
 * counting without re-stating the predicate (the prior duplication
 * caused drift when the spec was widened). Both `selectResumeBatch`
 * and the orchestrator's progress-log path call this. */
export function isIncompleteForResume(
  tc: TestCaseRow,
  failingScriptCaseIds: ReadonlySet<string>,
): boolean {
  return (
    tc.status === 'planned'
    || tc.status === 'blocked'
    || (tc.status === 'scripted' && failingScriptCaseIds.has(tc._id))
  )
}

/**
 * Whether a failing script's current code has passed, and it has not yet
 * used its one retry. `lastPassedAt` is cleared whenever the code is
 * rewritten, so it means "this code has passed"; `rerunFailedAt` is when a
 * Resume ran the script again and it still failed. A later pass makes the
 * script eligible for a retry again.
 *
 * A past pass does not prove what broke today's run. It is the evidence
 * Resume has without reading error text, which cannot tell a server error
 * during sign-in from a broken script: both end as a timeout or a
 * wrong-page check.
 */
export function hasPassedWithCurrentCode(
  script: Pick<FailingScriptRow, 'lastPassedAt' | 'rerunFailedAt'>,
): boolean {
  if (!script.lastPassedAt) return false
  if (!script.rerunFailedAt) return true
  return toTimestamp(script.rerunFailedAt) < toTimestamp(script.lastPassedAt)
}

/** A Resume's cases, split by what the pass does with each. */
export interface ResumeSplit<T> {
  /** Sent to the generator: everything not in `toRetry`. */
  toWrite: T[]
  /** Scripted tests whose failing script gets one retry instead of being
   * rewritten. Their saved scripts run in this Resume. */
  toRetry: T[]
}

/**
 * Split a Resume's cases into those the generator writes and those whose
 * saved script is run again first.
 *
 * Only a `scripted` test is retried. A test a person set back to `planned`
 * by changing its steps is always written: its old script checks the old
 * steps, which is why the generator rewrites it whatever its health
 * (`casesBlockedByExistingScript`). Everything else passes through to
 * `toWrite` untouched, so this can run on the whole candidate list as
 * well as on a picked batch.
 */
export function splitResumeBatch<T extends Pick<TestCaseRow, '_id' | 'status'>>(
  cases: readonly T[],
  failingScripts: ReadonlyArray<Pick<FailingScriptRow, 'testCaseId' | 'lastPassedAt' | 'rerunFailedAt'>>,
): ResumeSplit<T> {
  const retryable = new Set(failingScripts.filter(hasPassedWithCurrentCode).map(s => s.testCaseId))
  const toRetry = cases.filter(tc => tc.status === 'scripted' && retryable.has(tc._id))
  const retryIds = new Set(toRetry.map(tc => tc._id))
  return { toWrite: cases.filter(tc => !retryIds.has(tc._id)), toRetry }
}

/** What one Resume pass does with its unfinished tests. */
export interface ResumePass {
  /** The tests left to pick from. Without the execute step, the tests that
   * would be retried are taken out first, so they hold no slot. */
  candidates: TestCaseRow[]
  /** The batch: the oldest tests nothing requires, up to the pass's limit,
   * each with the unfinished tests of its chain (`pickTestsWithChains`). */
  picked: TestCaseRow[]
  /** The tests from the batch sent to the generator. */
  toWrite: TestCaseRow[]
  /** The tests from the batch whose saved script runs again instead. */
  toRetry: TestCaseRow[]
  /** The tests taken out because this pass does not run tests. */
  leftOut: TestCaseRow[]
  /** How many tests the generator may write. The generator adds the
   * plan's other unwritten tests to its list and then caps it, so it must
   * be told the slots the retries already took, or a pass with a limit of
   * two could write two and retry a third. Only a retried test that was
   * counted takes a slot; a retried prerequisite test rides along with the
   * test that needs it, as sign-in steps do. */
  generationAllowance: number
  /** The links of the retried tests. Handed to the generator's cap, so a
   * retried test's unwritten prerequisite there is written without a slot,
   * the same count the pick used. */
  retriedNeeds: string[]
}

/**
 * Plan a Resume pass: pick the batch, then split it into the tests to
 * write and the tests to retry (`splitResumeBatch`).
 *
 * The retry needs the execute step. When the pass does not run tests,
 * rewriting would throw a working script away, so the tests that would be
 * retried are left out before the pick instead.
 */
export function planResumePass(
  candidates: TestCaseRow[],
  failingScripts: ReadonlyArray<Pick<FailingScriptRow, 'testCaseId' | 'lastPassedAt' | 'rerunFailedAt'>>,
  opts: { maxTestCases: number; scope: ReadonlySet<string>; runsTests: boolean },
): ResumePass {
  const failingIds = new Set(failingScripts.map(s => s.testCaseId))
  let pool = candidates
  let leftOut: TestCaseRow[] = []
  if (!opts.runsTests) {
    const split = splitResumeBatch(candidates, failingScripts)
    pool = split.toWrite
    leftOut = split.toRetry
  }
  // Every unfinished test in scope, oldest first, then the one counting
  // rule the generator's cap uses too: the oldest tests nothing requires,
  // each with the unfinished tests of its chain, which take no slot.
  const limit = Math.max(1, Math.floor(opts.maxTestCases) || 1)
  const unfinished = selectResumeBatch(pool, Number.POSITIVE_INFINITY, failingIds, opts.scope)
  // Links of every candidate, finished ones included, so a chain through a
  // finished test (a saved "Make the employee active") still counts right.
  const allById = new Map(candidates.map(tc => [tc._id, tc]))
  const { kept: picked, counted } = pickTestsWithChains(unfinished, limit, [], id => allById.get(id)?.dependencies)
  const { toWrite, toRetry } = opts.runsTests
    ? splitResumeBatch(picked, failingScripts)
    : { toWrite: picked, toRetry: [] as TestCaseRow[] }
  const retriedIds = new Set(toRetry.map(tc => tc._id))
  const generationAllowance = Math.max(limit - counted.filter(tc => retriedIds.has(tc._id)).length, 0)
  return {
    candidates: pool,
    picked,
    // With no slot left, the generator still gets the tests to write: the
    // only ones left are prerequisites of retried tests, which its cap,
    // told `retriedNeeds`, writes without a slot.
    toWrite,
    toRetry,
    leftOut,
    generationAllowance,
    retriedNeeds: [...new Set(toRetry.flatMap(tc => tc.dependencies ?? []))],
  }
}

/**
 * Put the saved scripts of the tests picked for a retry into the run's
 * folder, beside whatever generation wrote, so the execute step runs them.
 *
 * Only the spec files: the folder is already set up, and setting it up
 * again would undo generation's files. A sign-in step needs no file. Every
 * saved sign-in script is put in the folder before generation and runs
 * first as setup, but it still counts as a test to run, so a pass that
 * picked only one doesn't fall through to running every unfinished script
 * in the variant. Its script is still read, for its name.
 *
 * Returns, besides the manifest entries, each retried test's id by the
 * names its result can carry: its own name, and its saved script's name.
 * A run reports a result under the title in the script, and a test can be
 * renamed without its script being rewritten, so the test's name alone
 * would miss it.
 *
 * A retried test that requires a state needs its prerequisite tests to
 * run first, and a passing one is not in the folder, so their saved
 * scripts are written too and counted with the rest (ADR 0041).
 *
 * Reading the scripts and writing the files are passed in, as with
 * `passOverTestsThatCannotSignIn`, so this stays testable without a
 * database or a run folder.
 */
export async function writeResumeRetries(
  retryCases: readonly TestCaseRow[],
  loadScripts: (testCaseIds: string[]) => Promise<ITestScript[]>,
  writeFiles: (scripts: ITestScript[], fileByTestCaseId: Map<string, string>) => Promise<{ byName: Map<string, string>; byKey: Map<string, string> }>,
  writePrerequisites: (testCaseIds: string[]) => Promise<{ byName: Map<string, string>; byKey: Map<string, string> }> =
    async () => ({ byName: new Map(), byKey: new Map() }),
): Promise<{
  scriptIdByName: Map<string, string>
  /** The same scripts by their results' key, as `writeFiles` and
   * `writePrerequisites` give them, for the run's manifest and its health
   * write. */
  scriptIdByKey: Map<string, string>
  scriptCount: number
  testsToCheck: TestCaseRow[]
  testCaseIdByName: Map<string, string>
}> {
  const retryTests = retryCases.filter(tc => tc.type !== 'fixture')
  const testIds = new Set(retryTests.map(tc => tc._id))
  const scripts = retryCases.length > 0 ? await loadScripts(retryCases.map(tc => tc._id)) : []
  const testScripts = scripts.filter(s => testIds.has(s.testCaseId))
  const fileByTestCaseId = new Map<string, string>()
  for (const tc of retryTests) if (tc.file) fileByTestCaseId.set(tc._id, tc.file)
  const { byName: scriptIdByName, byKey: scriptIdByKey } = await writeFiles(testScripts, fileByTestCaseId)
  const prerequisites = testScripts.length > 0
    ? await writePrerequisites(testScripts.map(s => s.testCaseId))
    : { byName: new Map<string, string>(), byKey: new Map<string, string>() }
  for (const [name, id] of prerequisites.byName) scriptIdByName.set(name, id)
  for (const [key, id] of prerequisites.byKey) scriptIdByKey.set(key, id)
  const written = new Set(testScripts.map(s => s.testCaseId))
  const testCaseIdByName = new Map<string, string>()
  for (const tc of retryCases) testCaseIdByName.set(tc.name, tc._id)
  for (const s of scripts) testCaseIdByName.set(s.name, s.testCaseId)
  return {
    scriptIdByName,
    scriptIdByKey,
    scriptCount: testScripts.length + prerequisites.byName.size + (retryCases.length - retryTests.length),
    // Through the same sign-in check every other replayed test gets.
    testsToCheck: retryTests.filter(tc => written.has(tc._id)),
    testCaseIdByName,
  }
}

/**
 * The retried tests whose last result in this run is a failure. They have
 * used their one retry, so the next Resume rewrites them. The results are
 * the last pass over the folder, which the heal step re-runs in full when
 * it runs. A test skipped because its sign-in failed did not get its retry,
 * so it keeps it.
 *
 * Results are matched to tests by `testCaseIdByName` from
 * `writeResumeRetries`, which knows a test by its own name and its script's.
 */
export function retriesThatFailed(
  retryCases: readonly TestCaseRow[],
  results: ReadonlyArray<{ name: string; status: string }>,
  testCaseIdByName: ReadonlyMap<string, string>,
): TestCaseRow[] {
  const lastStatusById = new Map<string, string>()
  for (const r of results) {
    const id = testCaseIdByName.get(r.name)
    if (id) lastStatusById.set(id, r.status)
  }
  return retryCases.filter(tc => lastStatusById.get(tc._id) === 'failed')
}

/**
 * The tests a Resume can run once it has picked a batch to write: those
 * this pass aimed at (`targeted`: the batch, its planned retries and what
 * the generator wrote) that have a script in the run folder (`withScript`).
 * A test the saved-script reload brought in from outside the batch doesn't
 * count, since the reload reads the whole plan.
 *
 * A sign-in setup step is not a test. It runs for the tests that need it,
 * so on its own it proves nothing. It counts only when the run asked for it
 * by name (`askedFor`), as Run and Fix on that step does. A setup step that
 * makes data other tests need is a test like any other.
 *
 * `rowOf` gives a test's row. An id it doesn't know is taken as a test, so
 * a missing row never stops a run.
 */
export function resumeTestsReadyToRun(
  targeted: Iterable<string>,
  withScript: Iterable<string>,
  rowOf: (id: string) => Pick<TestCaseRow, 'type' | 'stateId'> | undefined,
  askedFor: ReadonlySet<string> = new Set(),
): string[] {
  const aimedAt = new Set(targeted)
  return [...new Set(withScript)].filter(id => {
    if (!aimedAt.has(id)) return false
    const row = rowOf(id)
    const signInStep = row?.type === 'fixture' && !row.stateId
    return !signInStep || askedFor.has(id)
  })
}

/**
 * The retried tests the run step runs for their own sake: a retried test
 * whose saved script was written (`testsToCheck` from `writeResumeRetries`),
 * and a retried sign-in step, whose script is already in the folder.
 */
export function retriesToRun(retryCases: readonly TestCaseRow[], written: readonly TestCaseRow[]): string[] {
  const withScript = new Set(written.map(tc => tc._id))
  return retryCases.filter(tc => tc.type === 'fixture' || withScript.has(tc._id)).map(tc => tc._id)
}

/**
 * What a Resume pass aimed at, for `decideRunStep`: its batch and planned
 * retries, plus what the generator wrote (`written`). Undefined when the
 * batch is empty: such a pass tried to write nothing, so it runs its saved
 * scripts as a Resume that skips writing does.
 */
export function resumeTargets(pass: Pick<ResumePass, 'picked' | 'toRetry'>, written: readonly string[] = []): Set<string> | undefined {
  if (pass.picked.length === 0) return undefined
  return new Set([...pass.picked.map(tc => tc._id), ...pass.toRetry.map(tc => tc._id), ...written])
}

/** What the run step does with the scripts it has. */
export type RunStepDecision =
  | { run: true }
  | { run: false; reason: 'no-scripts' | 'no-test-ready' }

/**
 * Whether the run step starts the final Playwright run, or takes the exit
 * for "no scripts to run" and why. Called once, just before that exit,
 * with what all three sources put in the folder: generated, retried and
 * reloaded scripts.
 *
 * - `scriptCount`: the scripts in the folder.
 * - `withScript`: the tests and setup steps among them the run runs for
 *   their own sake.
 * - `targeted`: what a Resume that picked a batch aimed at (the batch, its
 *   planned retries and what the generator wrote; `resumeTargets`).
 *   Undefined when no batch was picked or it was empty, such as a Resume
 *   that skips writing tests, or a replay.
 * - `askedFor`: the run's scope, the tests a Run and Fix names.
 * - `runsTests`: whether the run runs tests at all. A run that only writes
 *   them ends at its own exit, so this one stays out of its way.
 */
export function decideRunStep(input: {
  scriptCount: number
  withScript: readonly string[]
  targeted: ReadonlySet<string> | undefined
  rowOf: (id: string) => Pick<TestCaseRow, 'type' | 'stateId'> | undefined
  askedFor: ReadonlySet<string>
  runsTests: boolean
}): RunStepDecision {
  // Checked first, so a batch whose tests all failed to write says so too.
  if (input.targeted && input.runsTests) {
    const ready = resumeTestsReadyToRun(input.targeted, input.withScript, input.rowOf, input.askedFor)
    if (ready.length === 0) return { run: false, reason: 'no-test-ready' }
  }
  return input.scriptCount === 0 ? { run: false, reason: 'no-scripts' } : { run: true }
}

/**
 * Resume-execute script filter.
 *
 * The execute-phase resume path reads every script in the plan from
 * Mongo via `testScriptRepo.findByTestCaseIds(allIdsInPlan)`, then writes
 * those scripts to the run's working directory and executes them.
 * Without this filter every script — including those whose most recent
 * run against the target variant was green — gets written and re-
 * executed. Operators surfaced that as wasted budget: Resume was
 * spinning agents up against tests that were already done.
 *
 * The right scope of an execute-resume pass is the union of the issue's
 * "broken-or-failing" and "unscripted" buckets, restricted to what can
 * actually be executed. Unscripted tests have no script to write to disk
 * (they would only re-enter via the generate phase), so the script-level
 * filter reduces to "exclude `healthStatus === 'passing'`."
 *
 *   - `'unknown'`  → never executed against this variant. Include — no
 *                    green signal here yet; the user's "incomplete" is
 *                    correct.
 *   - `'failing'`  → last run failed. Include.
 *   - `'blocked'`  → silent-failure-exhausted. Include.
 *   - `undefined`  → legacy script row with no health field
 *                    written. Treat as `'unknown'` — include. The
 *                    alternative (exclude) would silently drop legacy
 *                    rows on Resume, the opposite of what the issue
 *                    wants.
 *   - `'passing'`  → most recent run was green. Exclude.
 *
 * `TestScript.healthStatus` is THE "most recent run against this variant"
 * signal — TestScript is variant-scoped (`variantId` field), and
 * `updateScriptHealthStatus` writes the field from the run outcome. A
 * green-on-a-different-variant script lives in a different TestScript
 * row, so there's no cross-variant pollution to defend against here.
 */
export interface ResumeExecuteSelection<T> {
  /** The scripts this pass should write to disk and run. */
  scripts: T[]
  /** How many were considered — after the scope, before the health skip.
   * The caller reports this, so a message cannot claim the variant when
   * one test was asked for. */
  considered: number
  /** How many were left out for being green. */
  skipped: number
}

/**
 * Which scripts a resume should execute.
 *
 * Green scripts are skipped, because a resume is for unfinished work and
 * re-running a whole passing suite was wasted budget. Two things narrow
 * that rule:
 *
 * **Scope.** `scopeIds` is the per-run override that makes Run and fix mean
 * the test on screen. Empty means the whole variant, which is what a
 * scheduled resume wants. It applies FIRST, so the counts describe what was
 * actually asked for.
 *
 * **A blocked case is unfinished work.** Its script can be green — it passed
 * before something blocked the case, or it passed and was blocked after —
 * and skipping it was a trap with no way out: the case can only be unblocked
 * by being observed passing, and it could never run to be observed. "Green"
 * describes the script; "blocked" describes the case, and only one of those
 * means done.
 *
 * **A cleanup that didn't confirm is unfinished work too, when the run
 * heals.** A green script whose last run couldn't confirm it removed what
 * the test made is picked only when `heals` says this run's heal phase
 * runs, so Run and Fix can repair its cleanup there. A run that
 * doesn't heal could only run it again, and would pick it on every pass.
 */
export function selectResumeExecuteScripts<T extends Pick<ITestScript, 'healthStatus' | 'testCaseId' | 'cleanupStatus'>>(
  scripts: T[],
  cases: ReadonlyArray<Pick<TestCaseRow, '_id' | 'status'>> = [],
  scopeIds: ReadonlySet<string> = new Set(),
  heals = false,
): ResumeExecuteSelection<T> {
  const inScope = scopeIds.size > 0
    ? scripts.filter(s => scopeIds.has(s.testCaseId))
    : scripts
  const blocked = new Set(cases.filter(c => c.status === 'blocked').map(c => c._id))
  const selected = inScope.filter(s =>
    s.healthStatus !== 'passing' || blocked.has(s.testCaseId) || (heals && s.cleanupStatus === 'not-confirmed'))
  return { scripts: selected, considered: inScope.length, skipped: inScope.length - selected.length }
}

/**
 * Leave out the tests a deleted prerequisite test cut off (ADR 0041) before
 * a Resume picks its batch, and block each with its reason. Only a plan
 * that saves a test setting up the same thing lifts that, so a Resume
 * can't finish one: counted, it would take a slot in every batch, and
 * retried, its saved script would run without what it needs. Left out
 * unblocked, it would sit as planned while every Resume skipped it, so it
 * is blocked as it is left out. Runs before the sign-in pass, so a cut-off
 * test is never blocked for sign-in instead. `findCutOff` is the chain
 * check (`findDeletedPrerequisiteBlocks`) and `block` the notes' sync
 * (`syncDeletedPrerequisiteBlocks`), passed in so this stays testable
 * without a database. Returns the tests left and the ids left out.
 */
export async function leaveOutCutOffTests<T extends { _id: string; name: string }>(
  tests: readonly T[],
  findCutOff: (tests: readonly T[]) => Promise<ReadonlyArray<{ testCaseId: string }>>,
  block: (ids: string[]) => Promise<unknown>,
): Promise<{ kept: T[]; cutOff: Set<string> }> {
  if (tests.length === 0) return { kept: [], cutOff: new Set() }
  const cutOff = new Set((await findCutOff(tests)).map(b => b.testCaseId))
  if (cutOff.size > 0) await block([...cutOff])
  return { kept: tests.filter(t => !cutOff.has(t._id)), cutOff }
}

/**
 * Leave out the tests that can't sign in before an unscoped Resume picks its
 * batch. Returns the tests left to pick from, and those passed over.
 *
 * The batch is the oldest unfinished tests up to the pass's limit. A test
 * that can't sign in used to take a slot, be skipped by the generator, stay
 * blocked, and be picked first again next time, so the tests behind it
 * never got a turn. `findBlocks` runs the sign-in check on the unfinished
 * tests; `block` marks each one it stops, with its reason, as the generator
 * would. Both are passed in so this stays testable without a database.
 */
export async function passOverTestsThatCannotSignIn(
  testCases: TestCaseRow[],
  failingScriptCaseIds: ReadonlySet<string>,
  findBlocks: (incomplete: TestCaseRow[]) => Promise<SignInPreflightBlock[]>,
  block: (cannot: SignInPreflightBlock) => Promise<void>,
): Promise<{ candidates: TestCaseRow[]; passedOver: SignInPreflightBlock[]; incomplete: number }> {
  const incomplete = testCases.filter(tc => isIncompleteForResume(tc, failingScriptCaseIds))
  const passedOver = await findBlocks(incomplete)
  for (const cannot of passedOver) await block(cannot)
  const ids = new Set(passedOver.map(c => c.testCaseId))
  return { candidates: testCases.filter(tc => !ids.has(tc._id)), passedOver, incomplete: incomplete.length }
}

export function selectResumeBatch(
  testCases: TestCaseRow[],
  maxBatchSize: number,
  /** Test-case IDs whose linked TestScript is currently failing.
   * Caller is responsible for pre-querying. Empty set is fine —
   * means "no failing scripts" and the function reduces to
   * planned + blocked. */
  failingScriptCaseIds: ReadonlySet<string> = new Set(),
  /** Restrict the pass to these test cases. Empty or
   * absent means the whole variant, which is what a scheduled or
   * operator-started resume wants.
   *
   * This exists so "Write this test" can mean the test on screen. Without
   * it the pass takes the oldest incomplete case within the cap, so a
   * button pressed on one test would write a different one and nothing
   * would say so.
   *
   * Applied BEFORE the incomplete filter, so asking for a test that is
   * already finished yields an empty batch rather than quietly falling
   * back to some other case. The caller decides what to tell the operator
   * about that. */
  onlyTestCaseIds: ReadonlySet<string> = new Set(),
): TestCaseRow[] {
  const cap = Math.max(1, Math.floor(maxBatchSize) || 1)
  const inScope = onlyTestCaseIds.size > 0
    ? testCases.filter(tc => onlyTestCaseIds.has(tc._id))
    : testCases
  return inScope
    .filter(tc => isIncompleteForResume(tc, failingScriptCaseIds))
    .sort((a, b) => toTimestamp(a.createdAt) - toTimestamp(b.createdAt))
    .slice(0, cap)
}

/** Defensive: TestCaseRow.createdAt is typed as Date but lean reads
 * may surface it as a string. Coerce both to numeric ms for sort. */
function toTimestamp(when: Date | string | undefined): number {
  if (!when) return 0
  const ts = when instanceof Date ? when.getTime() : Date.parse(String(when))
  return Number.isFinite(ts) ? ts : 0
}
