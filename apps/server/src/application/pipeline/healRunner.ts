/**
 * Heal loop — MAX_HEAL_ATTEMPTS cycles of heal → re-verify → promote → extract hints.
 * Input: failures + pipeline context. Output: updated progress.results.
 *
 * Sign-in safety (issue: pre-canned login library, Inc 3):
 * - Each sign-in step (`isSignInStep`) is heal-attempted at most once per
 *   run, regardless of MAX_HEAL_ATTEMPTS. After one attempt, further
 *   failures of the same step surface to the user for manual
 *   intervention. Bounds total login attempts at 1 (initial) + 1 (heal
 *   verify) = 2 per sign-in step per run.
 * - When a heal-verify failure of a sign-in step carries an IdP lockout
 *   signal in its error text, its credential role is marked locked-out
 *   for the rest of the run; further heal attempts on any sign-in step
 *   with that role are skipped.
 * - Every other test, data setup steps included (`type: 'fixture'` with a
 *   `stateId`), gets the normal MAX_HEAL_ATTEMPTS. A data setup step can
 *   run as a role, but it runs after that role's sign-in, so a locked-out
 *   sign-in already skips it and it carries no lockout risk of its own
 *   (ADR 0041).
 * - A copy of a built-in sign-in helper is declined without a model call,
 *   once per run.
 *
 * Cleanup repairs: a test that passed in the run step but whose cleanup
 * ended "not confirmed" (`needsCleanupRepair`) goes to the healer too, as
 * `kind: 'cleanup'`, which may edit only the cleanup hook and the
 * `noteCreateAttempt` names. It stays a cleanup repair on every attempt,
 * even one whose edit makes the test fail. Its fix holds only when the
 * check's own pass passed the test and confirmed its cleanup, and it counts
 * as saved only when `checkpoint()` says the script was written.
 *
 * A repair never changes the test's own result: the run keeps its run step
 * result, and takes only the cleanup outcome from the check. An attempt's
 * repairs are checked first, in a narrowed check of just their tests and
 * the tests they need first, whose reports go to their own folder, so no
 * other test runs again and the run's own report is untouched. Each is
 * saved or put back in the run folder before any full check runs, so
 * nothing after it runs code that was never saved, and a full check never
 * holds a repair. A test is known by its spec file and title throughout:
 * a workflow bundle holds several tests in one file. A heal is saved as
 * its whole file, so a file gets one edit per attempt: a repair waits
 * while another test in its file is healed, and two repairs in one file
 * take turns.
 */
import type { RunUserLease } from '@server/infrastructure/playwright/testUser.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import * as path from 'path'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { runMcpHealer, restoreScript, type HealAttempt, type HealerFailureInput, type PostHealFailure } from '@server/application/agents/healer.js'
import { PRECONDITION_CONSUMED_DECLINE, USED_UP_SETUP_UNMARKED } from '@server/application/agents/preconditionConsumedFastPath.js'
import type { HealPlanContext } from '@server/application/agents/prompts/healer.js'
import { runPlaywright, loadFailureGrounding, isNarrowableSpecFile } from '@server/infrastructure/playwright/index.js'
import { RUN_PASS_ENV } from '@server/application/fixtures/runtime.js'
import { TestCase } from '@server/db/models/index.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { testCaseRepo, isSignInStep } from '@server/domain/testCases/index.js'
import { findPrerequisiteValueMissing } from '@server/application/agents/prerequisiteValueMissing.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { isPrerequisiteStandIn } from './runArtifacts.js'
import { materializeCanonicalPlan, PlanVerifierError } from './planVerifier.js'
import type { AgentContext, LogFn } from '@server/application/agents/types.js'
import type { TestRunRequest, TestRunProgress, TestResult } from '@server/types/index.js'
import type { BrowserConfig } from '@server/infrastructure/playwright/index.js'
import type { CheckpointService } from '@server/application/checkpoint/index.js'
import type { HintRuntimeTracker } from '@server/domain/hints/runtimeTracker.js'
import { parseFailuresFromResultsJson, resolveTestCaseId, specPathOf, testKeyOf } from './resultParser.js'
import { matchLockoutSignal } from './lockoutDetect.js'
import { recordResult, savedCounts, summarizeResults } from './resultDedup.js'
import { recordNotStartedCopies } from './postProcessor.js'
import { finishPassCleanups, needsCleanupRepair, type RunCleanups } from './cleanupEvidence.js'
import { cleanupPassKeyFromEnv } from '@server/infrastructure/playwright/cleanupOutcome.js'
import type { ITestCleanupUnconfirmed, TestCleanupOutcome } from '@server/db/models/testCleanup.js'
import { scriptCheckContextOf, type ScriptCheckContext } from '@server/application/scriptProcessing/index.js'
import { failedTestParts, logRunLine, notRepairedParts, repairDoneParts, repairStartedParts, repairDeclinedParts, repairedParts, scriptChangeSaid, type RepairDeclinedFor } from './runLogLines.js'
import { countSaid, setupEndedParts, testRanParts, testSkippedParts, testStepParts } from './runLogLines.js'

/** Which fixed reason a declined repair gets in the run log. The healer
 * sets a code for the declines it decides itself; any other reason is the
 * AI's own words, kept only in the healer's server-only debug file. */
export function repairDeclinedFor(declineReason: string): RepairDeclinedFor {
  if (declineReason === USED_UP_SETUP_UNMARKED) return 'used-up-unmarked'
  if (declineReason === 'heal-dropped-check') return 'dropped-check'
  if (declineReason === 'heal-failed-typecheck') return 'failed-typecheck'
  return 'declined'
}

const MAX_HEAL_ATTEMPTS = parseInt(process.env.MAX_HEAL_ATTEMPTS || '2', 10)

/** Whether healing is turned on for a run: its own switch, which a replay
 * run with no AI credits left has turned off. The heal phase also needs the
 * run's phases to include it (the orchestrator's `runHeals`); this is the
 * half the heal loop checks again for itself. */
export function healingTurnedOn(request: Pick<TestRunRequest, 'healOnFailure'>): boolean {
  return request.healOnFailure !== false
}

/** The error a cleanup repair hands the healer while its test passes: a
 * fixed sentence, never an error's own text. The heal history saves it as
 * the reason for the heal. */
export const CLEANUP_REPAIR_ERROR = "The test passed, but its cleanup couldn't confirm it removed what the test created."

/** One test the healer is sent: a failure from results.json, or a cleanup
 * repair (`kind: 'cleanup'`). */
type Failure = ReturnType<typeof parseFailuresFromResultsJson>[number] & Pick<HealerFailureInput, 'kind' | 'cleanup'>
interface FailureWithCase {
  failure: Failure
  testCaseId?: string
  testCase?: FailureTestCase
}
/** The row the heal loop decides by. `stateId` tells a sign-in step from a
 * data setup step (`isSignInStep`). `mcpSteps` names the plan step in the
 * run log's lines. */
type FailureTestCase = Pick<TestCaseRow, '_id' | 'name' | 'type' | 'role' | 'stateId' | 'sourceLibraryId' | 'mcpSteps'>

export interface HealLoopContext {
  runId: string
  runDir: string
  /** The run's own system user, reserved at run start. Every launch in
   * the run starts as it. */
  runUser: RunUserLease
  request: TestRunRequest
  browserConfig: BrowserConfig
  progress: TestRunProgress
  scriptCount: number
  configFile: string
  workspaceId: string
  /** Org owning the workspace — needed by the heal-time AgentContext
   * so the healer's iteration-budget resolver can read
   * the org's OrganizationSettings.runBudgets. */
  orgId: string
  variantId: string
  /** The run's shared `TokenTracker`. The healer's per-iteration
   * AgentRunner records into this so the healer's spend reaches the run
   * rollup (`runMetrics.byAgent['healer']` / `byModel` / `costCents`) like
   * every other in-run agent. The heal loop once built each
   * `AgentContext` with a throwaway tracker, so the healer's tokens + model
   * were silently dropped from per-run Analytics (the per-attempt
   * `healingTokens` delta on `RunHealScore` was still captured — only the
   * rollup contribution was lost). */
  tokenTracker: TokenTracker
  checkpoint: CheckpointService
  replayScriptIdByName: Map<string, string>
  testNameToId: Map<string, string>
  isCancelled: () => boolean
  onProgress: (progress: TestRunProgress) => void
  /** Activity-log callback. Accepts the optional agent-tag override
   * so the orchestrator's wrapper can forward it. */
  log: LogFn
  /** The run's values no agent may see (`AgentContext.hiddenValues`), for
   * the healer: a failure's output can carry a value the test typed. */
  hiddenValues?: () => ReadonlyArray<string>
  /** Extra env vars to inject into Playwright subprocess on heal
   * re-runs. Must match what the original test run received so that
   * fixture specs reading process.env.AUTH_<ROLE>_<FIELD> at
   * heal-verify time see the same values they did originally.
   * Composed by the orchestrator from variant credentials. */
  extraEnv?: Record<string, string>
  /** Called before each check. Writes the run's config again when a heal
   * changed the saved session a script opens, so the check signs in for
   * it. When it can't, it throws: the check doesn't run, since it would
   * judge the fix under the wrong sign-ins, and nothing is saved. */
  beforeCheck?: () => Promise<void>
  /** The run's record of its tests' cleanups. A heal check runs every
   * test again with new names, so its cleanups are kept beside the run
   * step's, never in their place. */
  cleanups?: RunCleanups
  /** Active `phase:healing` OTel span the orchestrator opened for
   * this pipeline stage. Threaded into the heal-time
   * AgentContext as a hint handle — agent files no longer read it to
   * wire parentage (the orchestrator wraps the heal body in
   * `context.with(...)` so `agent:*` spans inside auto-parent via OTel
   * context). Null/absent when observability is disabled. */
  phaseSpan?: import('@opentelemetry/api').Span | null
  /** Variant application domain label. Threaded from orchestrator so
   * heal + heal-side analyzer prompts get the same application-context
   * block the planner/generator saw. Absent => generic-opener fallback. */
  applicationDomain?: string
  /** Variant application usage-context. Threaded from orchestrator
   * for heal + heal-side analyzer. Absent => generic-opener fallback. */
  applicationUsageContext?: string
  /** User-authored Agent Prompt for the variant. Threaded so
   * the healer + heal-side analyzer can suppress fixes/hints that
   * contradict stated user intent. Absent => no wrapper or
   * suppression directive in either prompt. */
  agentPromptText?: string
  /** Per-run hint extraction tracker (ADR-0007). Threaded into
   * the heal-time AgentContext so the healer can record failures the
   * same way generator does — closes the coverage gap that previously
   * left healing-phase failures invisible to extraction. */
  hintTracker: HintRuntimeTracker
  /** The run's one record of roles whose sign-in was locked out, shared
   * with the generator's exploration setup (ADR 0041). The loop reads it
   * and adds to it. A caller with no run-wide record gets one of its own. */
  lockedOutRoles?: Set<string>
  /** Runs after each heal check, before the next heal attempt, with the
   * check's pass name (`heal-<n>`). Every result that check saved is then
   * its latest, so the orchestrator works their issue counts out again
   * here, from the results stamped with that pass
   * (`TestExecution.runPass`). That includes a test whose copies never
   * started, which the reporter saves as skipped at the end. It has to be
   * now: the next check writes its traces where this one's are, so after
   * it, this check's evidence is gone. A test whose save in the check
   * failed keeps an earlier pass's stamp, and the counts that match it. */
  onCheckFinished?: (runPass: string) => Promise<void>
}

/** One healed test's end-to-end heal record, assembled across every
 * heal attempt the run made on that test. The healer-stage
 * auditor grades the heal as a *delta*: it diffs the test as it
 * entered this run's healer against the healer's final output, so a
 * test healed several times collapses to ONE record here —
 * `originalSource` is the FIRST attempt's pre-heal code, `healedSource`
 * is the LAST attempt's post-heal code, `healingTokens` and
 * `healingDurationMs` are the SUM
 * across attempts. Keyed by test name.
 *
 * Only tests the healer actually claimed a fix on appear — a test the
 * healer declined was never transformed, so there is no heal delta to
 * audit. */
export interface HealAuditRecord {
  testName: string
  /** Resolved TestCase id for the healed test, when one is
   * resolvable from the run's name→id maps. The hint-adoption auditor
   * uses it as the join key into the `hintRetrievals` BI
   * collection to recover which hints were injected for this heal.
   * Null when the name does not resolve (legacy / unparseable
   * provenance) — the hint-adoption judge then skips the heal. */
  testCaseId: string | null
  /** First attempt's pre-heal source — the test as it entered this
   * run's healer. */
  originalSource: string
  /** Last attempt's post-heal source — the healer's final output. */
  healedSource: string
  /** The failure that triggered the (first) heal — error text + the
   * failing line / selector when reported. */
  failure: { error: string; failedLine?: number; failedSelector?: string }
  /** The final re-execution result for this test (the last verify run
   * that observed it). */
  healedTestPassed: boolean
  /** The post-heal re-run failure — the error + grounding the
   * LAST verify run produced for this test when `healedTestPassed` is
   * false. Lets the healer-stage auditor diagnose what the heal broke
   * rather than only restating the patch. Absent when the re-run
   * passed; overwritten by each later attempt so it tracks the test's
   * FINAL form, in lockstep with `healedSource` / `healedTestPassed`. */
  postHealFailure?: PostHealFailure
  /** LLM tokens summed across every heal attempt on this test. */
  healingTokens?: import('@server/db/biModels/tokenUsage.js').ArtifactTokenUsage
  /** Wall-clock ms summed across every heal attempt on this test.
   * Summed, not last-wins, for the same reason the tokens are: this record
   * is the test's whole heal, and a test that needed three attempts really
   * did take all three. */
  healingDurationMs?: number
  /** The test plan's typed `expect` clauses — every
   * `TypedAssertion` across every planned step, flattened. Threaded to
   * the healer-stage auditor so its deterministic oracle-conformance
   * guard can check the healed script still carries every plan-declared
   * assertion kind. Resolved from the SAME plan `loadHealPlan` already
   * fetches for the healer agent (slice 2) — pinned on first sight of a
   * test, like `originalSource`. Absent for a plan-less or older
   * test, in which case the auditor's conformance check does not run. */
  plannedAssertions?: import('@server/db/models/mcpStep.js').TypedAssertion[]
  /** The test's context for the script checks (`scriptCheckContextOf`),
   * the same the healer's edit guard had. Pinned on first sight, like
   * `plannedAssertions`. */
  scriptContext?: ScriptCheckContext
}

/** Result of running the heal loop. Verified heals (claimedFix +
 * postHealCode + post-verify status passed) are accumulated across
 * every heal-loop iteration and returned for end-of-pipeline hint
 * extraction. The orchestrator passes them to
 * `extractFromHeals`. Empty when no fixes verified. */
export interface HealLoopResult {
  verifiedHeals: HealAttempt[]
  /** Execution-context payload for the healer's AgentExecution row
   * The heal loop calls `runMcpHealer` once per heal attempt;
   * each call returns its own record. Merged across attempts here —
   * the first non-undefined record's behavioral knobs are kept (model
   * / temperature / prompt are stable across the run), and
   * `iterationsConsumed` is summed so the single per-(run, healer)
   * AgentExecution row carries the true end-to-end iteration total.
   * Undefined when the healer never ran (no heal-eligible failures). */
  executionRecord?: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload
  /** Per-test heal records for the healer-stage auditor — one
   * per test the healer claimed a fix on, collapsed end-to-end across
   * every heal attempt. The orchestrator passes these to
   * `auditHealerBatch`. Empty when the healer claimed no fixes. */
  healAudits: HealAuditRecord[]
  /** The tests whose cleanup repair was saved, by `testKeyOf`: its check
   * passed the test and confirmed its cleanup, and `checkpoint()` said the
   * script was written. The orchestrator sets each one's `cleanupStatus` to
   * `confirmed`. */
  savedCleanupRepairs: string[]
  /** Every other fix `checkpoint()` said it saved, by `testKeyOf`. Its new
   * code hasn't run with its cleanup yet, so the run leaves its
   * `cleanupStatus` cleared. */
  savedFixes: string[]
}

async function lookupFailureTestCases(
  failures: Failure[],
  ctx: HealLoopContext,
): Promise<FailureWithCase[]> {
  const out: FailureWithCase[] = []
  for (const f of failures) {
    // Hand over where the spec lives so identity comes from the id
    // the generator stamped into it, not from two display names agreeing.
    // Without it, a curated sign-in helper on a generation run resolved to
    // nothing and the decline gate below silently did not fire.
    const testCaseId = await resolveTestCaseId(
      f.testName, ctx.replayScriptIdByName, ctx.testNameToId,
      { runDir: ctx.runDir, file: f.file },
    )
    let testCase: FailureWithCase['testCase']
    if (testCaseId) {
      const tc = await TestCase.findById(testCaseId).select('_id name type role stateId sourceLibraryId mcpSteps').lean<FailureTestCase>()
      if (tc) testCase = { _id: tc._id, name: tc.name, type: tc.type, role: tc.role, stateId: tc.stateId, sourceLibraryId: tc.sourceLibraryId, mcpSteps: tc.mcpSteps }
    }
    out.push({ failure: f, testCaseId, testCase })
  }
  return out
}

/** Load the failing test's plan as healer ground-truth intent — its
 * `intent`, `description`, and planned `mcpSteps`,
 * fetched (projected to just those fields, so the full row's large
 * `snapshots` etc. aren't pulled) through the testCases repo's API.
 *
 * Best-effort and ADDITIVE: returns undefined when there is no
 * resolvable test-case id, when the row is missing, when it carries no
 * substantive plan content (no intent, no description, no steps — a
 * plan-less or older test the migration hasn't reached), or when the
 * lookup throws. The healer treats a missing plan as "no plan section"
 * and runs unchanged — the plan never blocks a heal. */
async function loadHealPlan(
  testCaseId: string | undefined,
  log: LogFn,
): Promise<HealPlanContext | undefined> {
  if (!testCaseId) return undefined
  try {
    const tc = await testCaseRepo.findPlanFieldsById(testCaseId)
    if (!tc) return undefined
    const steps = Array.isArray(tc.mcpSteps) ? tc.mcpSteps : []
    const description = tc.description?.trim() ? tc.description.trim() : undefined
    // Nothing substantive to thread — let the healer run plan-free.
    if (!tc.intent && !description && steps.length === 0) return undefined
    return {
      ...(tc.intent ? { intent: tc.intent } : {}),
      ...(description ? { description } : {}),
      ...(steps.length > 0 ? { mcpSteps: steps } : {}),
    }
  } catch (err) {
    // A plan-lookup failure is non-fatal: the heal proceeds without the
    // ground-truth plan section rather than aborting the whole loop.
    log('debug', `Could not load plan for test case ${testCaseId}`, String(err instanceof Error ? err.message : String(err)))
    return undefined
  }
}

export async function runHealLoop(ctx: HealLoopContext): Promise<HealLoopResult> {
  const { progress, log, onProgress } = ctx

  /** Verified heals accumulated across all heal-loop iterations.
   * Returned to the orchestrator for end-of-pipeline hint extraction
   * Pre-refactor this drove an inline `extractHintsFromHeals`
   * call inside the heal loop; the call now lives at end of pipeline
   * so failure-side and heal-side extraction share a single
   * persistence trip. */
  const verifiedHeals: HealAttempt[] = []

  /** Merged AgentExecution payload — accumulated across every
   * `runMcpHealer` call the heal-attempt loop makes. The first
   * non-undefined record's behavioral knobs are kept (model /
   * temperature / prompt are stable across the run); `iterationsConsumed`
   * is summed so the single per-(run, healer) row reflects the true
   * end-to-end total. Stays undefined when the healer never ran. */
  let executionRecord: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload | undefined

  /** Per-test heal records for the healer-stage auditor,
   * accumulated across every heal attempt and keyed by test name. A
   * test healed in multiple attempts updates the SAME entry —
   * `originalSource` is pinned on first sight (the test as it entered
   * this run's healer), `healedSource` / `healedTestPassed` are
   * overwritten by each later attempt (latest wins), and
   * `healingTokens` and `healingDurationMs` are summed. Only tests the
   * healer claimed a fix on
   * get an entry — see `HealAuditRecord`. */
  const healAuditsByTest = new Map<string, HealAuditRecord>()

  /** Planned typed-assertion clauses per test name,
   * captured from the SAME `loadHealPlan` call the slice-2 healer-agent
   * path makes. Pinned on first sight of a test and reused thereafter —
   * the plan is stable across heal attempts. Threaded onto each
   * `HealAuditRecord` so the healer-stage auditor's oracle-conformance
   * guard can check the healed script against the plan's oracle. A test
   * with no plan (or an empty plan) simply gets no map entry. */
  const plannedAssertionsByTest = new Map<string, import('@server/db/models/mcpStep.js').TypedAssertion[]>()
  const scriptContextByTest = new Map<string, ScriptCheckContext>()

  const initialFailedCount = progress.results.filter(r => r.status === 'failed').length
  const healEnabled = healingTurnedOn(ctx.request)

  /** A test's one identity in the heal loop (`testKeyOf`): its spec file
   * and title. A workflow bundle holds several tests in one file, and two
   * files can hold tests that share a title. */
  const keyOf = (t: { file?: string; testName?: string; name?: string }) => testKeyOf(ctx.runDir, t)
  /** Results that call for a cleanup repair: each passed in the run step,
   * but its cleanup ended "not confirmed". None without the run's cleanup
   * record, which the repair's check reads. */
  const repairResults = ctx.cleanups ? progress.results.filter(needsCleanupRepair) : []
  /** A repair's spec file as a narrowed check names it, relative to the run
   * folder, or undefined when there is no such name: a result with no file
   * has no script to repair, and one whose file name can't stand alone on
   * the check's command line could be checked only by running every test. */
  const checkFileOf = (r: TestResult): string | undefined => {
    if (!r.file) return undefined
    const file = path.relative(ctx.runDir, path.resolve(ctx.runDir, r.file)).replace(/\\/g, '/')
    return isNarrowableSpecFile(file) ? file : undefined
  }
  /** The tests in a cleanup repair, fixed at heal start, by `keyOf`: each
   * with its run step result, which the run keeps whatever a check does,
   * and the records it started with. A test in this set is sent as a
   * cleanup repair on every attempt, even after an attempt's edit makes it
   * fail, so it never gets an ordinary heal's wider edits, and is never
   * saved without its check confirming the cleanup. */
  const cleanupRepairs: ReadonlyMap<string, CleanupRepairStart> = new Map(repairResults
    .filter(r => checkFileOf(r) !== undefined)
    .map(r => [keyOf(r), { result: r, unconfirmed: r.cleanup?.unconfirmed ?? [] }] as const))
  /** The repair an attempt, a failure or a result belongs to. */
  const repairKeyFor = (t: { file?: string; testName?: string; name?: string }): string | undefined => {
    const key = keyOf(t)
    return t.file && cleanupRepairs.has(key) ? key : undefined
  }
  /** Each repair's latest check: its result, and its failure when the
   * check failed it. The run's results keep the run step's result, so this
   * is where the next attempt learns what the edit did. */
  const lastRepairCheck = new Map<string, { result: TestResult; failure?: Failure }>()
  /** Cleanup repairs whose check passed the test and confirmed its
   * cleanup, saved or not: no further attempt can fix a write. */
  const repairsHeld = new Set<string>()
  /** The cleanup repairs `checkpoint()` said it saved, by `keyOf`. */
  const savedCleanupRepairs = new Set<string>()
  /** The other fixes `checkpoint()` said it saved, by `keyOf`. */
  const savedFixes = new Set<string>()

  if ((initialFailedCount === 0 && repairResults.length === 0) || !healEnabled) {
    return { verifiedHeals, healAudits: [], savedCleanupRepairs: [], savedFixes: [] }
  }
  const withoutFile = repairResults.filter(r => !r.file)
  if (withoutFile.length > 0) {
    for (const r of withoutFile) logRunLine(log, 'warn', { stage: 'repair', result: 'not-repaired', test: r.name, said: ["couldn't find its script to fix its cleanup", 'it keeps its cleanup warning'] })
  }
  const unnamable = repairResults.filter(r => r.file && checkFileOf(r) === undefined)
  if (unnamable.length > 0) {
    for (const r of unnamable) logRunLine(log, 'warn', { stage: 'repair', result: 'not-repaired', test: r.name, said: ["its script's file name can't be run on its own, so its cleanup isn't repaired", 'it keeps its cleanup warning'] })
  }
  if (initialFailedCount === 0 && cleanupRepairs.size === 0) {
    return { verifiedHeals, healAudits: [], savedCleanupRepairs: [], savedFixes: [] }
  }
  // Each repair's row shows its run step's cleanup outcome, the pass the
  // row's result is from, until its repair is saved.
  for (const start of cleanupRepairs.values()) ctx.cleanups?.showOutcomeFrom(start.result.name)

  /** Put each repair's run step result back in the run's results, with the
   * run's record of its cleanup from every pass: a full check replaced it
   * with the check's, and a narrowed one added a pass to its record. */
  const keepRepairResults = (): void => {
    for (const start of cleanupRepairs.values()) {
      const kept = ctx.cleanups ? ctx.cleanups.stamp(start.result) : start.result
      const at = progress.results.findIndex(r => isTest(ctx.runDir, r, r.name, { file: start.result.file, testName: start.result.name }))
      if (at >= 0) progress.results[at] = kept
      else progress.results.push(kept)
    }
  }

  logRunLine(log, 'info', repairStartedParts(initialFailedCount, cleanupRepairs.size))
  onProgress(progress)

  /** TestCase ids that get no more heal attempts this run: sign-in steps
   * already heal-attempted, which caps them at 1 regardless of
   * MAX_HEAL_ATTEMPTS, and built-in sign-in helper copies already
   * declined. */
  const signInHealAttempts = new Set<string>()
  /** Credential roles with detected lockout signals. Sign-in steps using
   * these roles skip further heal attempts for the rest of the run. */
  const lockedOutCredentialRoles = ctx.lockedOutRoles ?? new Set<string>()

  /** What each try changed, per test (`keyOf`), oldest first, and each
   * test's latest failed re-run, for the line naming a test the repair
   * couldn't fix once the tries are over. */
  const triesByTest = new Map<string, string[]>()
  const stillFailing = new Map<string, Parameters<typeof notRepairedParts>[0]>()

  let testsCompleted = 0

  for (let attempt = 1; attempt <= MAX_HEAL_ATTEMPTS; attempt++) {
    const currentFailed = progress.results.filter(r => r.status === 'failed').length
    // A cleanup repair still to confirm keeps the loop going though no
    // test failed. One that held is done.
    const pendingRepairs = [...cleanupRepairs.keys()].filter(key => !repairsHeld.has(key))
    if (currentFailed === 0 && pendingRepairs.length === 0) break

    // The last full pass's failures. A test in a cleanup repair is sent as
    // one, never as an ordinary failure.
    const ordinary = parseFailuresFromResultsJson(ctx.runDir).filter(f => repairKeyFor(f) === undefined)
    // One edit per spec file this attempt: a heal is saved as its whole
    // file, so a repair waits while another test in its file is healed, and
    // two repairs in one file take turns.
    const editing = new Set(ordinary.map(f => specPathOf(ctx.runDir, f)))
    const repairsNow = pendingRepairs.filter(key => {
      const spec = specPathOf(ctx.runDir, cleanupRepairs.get(key)!.result)
      if (editing.has(spec)) return false
      editing.add(spec)
      return true
    })
    const failures: Failure[] = [
      ...ordinary,
      ...cleanupRepairInputs(repairsNow.map(key => [key, cleanupRepairs.get(key)!] as const), lastRepairCheck, ctx.runDir),
    ]
    if (failures.length === 0) break

    if (attempt > 1) {
      logRunLine(log, 'info', { stage: 'repair', result: 'retried', said: [`try ${attempt} of ${MAX_HEAL_ATTEMPTS}`, `${countSaid(currentFailed, 'test')} still failing`, ...(pendingRepairs.length > 0 ? [`${countSaid(pendingRepairs.length, 'cleanup')} not confirmed yet`] : [])] })
    }

    // Filter out sign-in steps already attempted or whose credential role
    // is locked out. Other tests pass through unchanged.
    const failuresWithCases = await lookupFailureTestCases(failures, ctx)
    // The rows this round resolved, by test (`keyOf`). The after-round
    // marking and the check of a claimed fix reuse them rather than
    // resolving again: a second lookup by name alone can miss a test the
    // main lookup found from its spec, as on a generation run. Not by
    // title alone: two tests can share a title, and each attempt carries
    // the file it healed.
    const caseByTest = new Map(
      failuresWithCases.flatMap(fwc => (fwc.testCase && fwc.failure.file ? [[keyOf(fwc.failure), fwc.testCase] as const] : [])),
    )
    const caseOf = (a: HealAttempt) => (a.file ? caseByTest.get(keyOf(a)) : undefined)
    /** A re-run result's test: by its file and title, or else by its title
     * when one failing test alone has it. */
    const caseOfResult = (r: Pick<TestResult, 'name' | 'file'>) => {
      const byKey = r.file ? caseByTest.get(keyOf(r)) : undefined
      if (byKey) return byKey
      const named = failuresWithCases.filter(fwc => fwc.failure.testName === r.name && fwc.testCase)
      return named.length === 1 ? named[0]!.testCase : undefined
    }
    // Each failing test is noted as its try starts, from its latest result,
    // so one the healer declines or never changes still ends with a line once
    // the tries are over. A failed check updates it; a saved fix removes it.
    for (const f of ordinary) {
      // A test a saved fix already repaired this run isn't noted again.
      if (stillFailing.has(keyOf(f)) || savedFixes.has(keyOf(f))) continue
      const latest = checkResultOf(progress.results, ctx.runDir, f)
      stillFailing.set(keyOf(f), {
        test: f.testName,
        failedStep: latest?.failedStep,
        failureKind: latest?.failureKind,
        planSteps: caseByTest.get(keyOf(f))?.mcpSteps ?? undefined,
        tries: [],
      })
    }
    const eligibleFailures: HealerFailureInput[] = []
    const skipped: Array<{ test: string; why: string }> = []

    // An unresolved failure is not a neutral outcome here. The
    // fixture protection below reads `sourceLibraryId` off the resolved row,
    // so no row means "not library-backed" and a curated sign-in recipe gets
    // edited. That is a protection failing OPEN, and it is exactly how the
    // gate went unnoticed: it looked intermittent instead of broken.
    //
    // We cannot fail closed — refusing to heal every unresolvable failure
    // would block ordinary tests over a bookkeeping gap — but it must never
    // be silent again.
    const unresolved = failuresWithCases.filter(fwc => !fwc.testCase)
    if (unresolved.length > 0) {
      for (const u of unresolved) logRunLine(log, 'warn', {
        stage: 'repair', result: 'error', test: u.failure.testName,
        said: [
          "OttoTester couldn't tell which saved test this failure belongs to, so it can't check it isn't a built-in sign-in step before repairing it",
          'this usually means its file was written by hand',
        ],
      })
    }

    for (const fwc of failuresWithCases) {
      // A stand-in for a prerequisite test with no saved script fails on
      // purpose, so the tests that need it are skipped. It is never sent to
      // the healer: a passing "fix" would be saved as that test's script
      // without ever being seen working (ADR 0041).
      if (fwc.failure.file && isPrerequisiteStandIn(path.join(ctx.runDir, fwc.failure.file))) {
        skipped.push({ test: fwc.failure.testName, why: 'it is a prerequisite test with no saved script yet; Resume Tests writes it' })
        continue
      }
      // Everything in this block is for sign-in steps only. A data setup
      // step (a fixture with a Provides label) is healed like any other
      // test, even when it was copied from a System Fixture: the fixture
      // runtime does not treat such a copy as a sign-in recipe either.
      if (fwc.testCase && isSignInStep(fwc.testCase)) {
        // The already-attempted guard runs FIRST so a sign-in step
        // (including a helper copy already DECLINED below) is skipped on
        // later heal-loop iterations rather than re-processed.
        if (signInHealAttempts.has(fwc.testCase._id)) {
          skipped.push({ test: fwc.testCase.name, why: 'a sign-in step gets one repair a run, so the sign-in service never locks the account' })
          continue
        }
        // A fixture COPIED from a System Fixture (a curated sign-in recipe)
        // is never edited in place — an in-place heal would drop the
        // recipe's built-in safeguards (session reuse, MFA-lockout care)
        // AND cut this copy off from future library updates, and a real
        // failure here is almost always config (credentials / sign-in URL)
        // or the library recipe itself, not a spec edit. So we DECLINE
        // (surfacing the real fix) before invoking the healer LLM — not a
        // silent skip. The decline is recorded like an LLM decline so it
        // reaches hint extraction + the activity log, and counts as the
        // one fixture attempt (the guard above then skips re-attempts).
        // (A heal once degraded a library Login.gov fixture into a
        // too-early storageState.)
        if (fwc.testCase.sourceLibraryId) {
          const reason =
            `This sign-in is set up from a built-in sign-in helper (System Fixture), not a regular test — ` +
            `editing it here is the wrong fix. A built-in sign-in failing is almost always the role's ` +
            `sign-in details (username, password, or sign-in URL) in Test Data, or the helper itself needing ` +
            `an update. Fix the sign-in details and re-apply the sign-in helper for this role, or update the ` +
            `helper — don't change this copy.`
          logRunLine(log, 'warn', { stage: 'repair', result: 'refused', test: fwc.testCase.name, said: [reason.trim().replace(/\.$/, '')] })
          ctx.hintTracker.recordFailure({
            phase: 'healing',
            error: reason,
            testName: fwc.failure.testName,
            file: fwc.failure.file,
          })
          signInHealAttempts.add(fwc.testCase._id)
          continue
        }
        if (lockedOutCredentialRoles.has(fwc.testCase.role!)) {
          skipped.push({ test: fwc.testCase.name, why: `the ${fwc.testCase.role} sign-in showed a lockout earlier this run` })
          continue
        }
      }
      // Thread the failing test's plan as ground-truth
      // intent. Best-effort and additive — `loadHealPlan` returns
      // undefined when the test case has no resolvable id, no plan
      // content, or the lookup errors; the healer runs the same without
      // it. Resolved through the testCases repo's public API.
      const plan = await loadHealPlan(fwc.testCaseId, log)
      eligibleFailures.push(plan ? { ...fwc.failure, plan } : { ...fwc.failure })
      // Capture the plan's typed `expect` clauses for the
      // healer-stage auditor's oracle-conformance guard. Pinned on first
      // sight (the plan is stable across heal attempts); only set when
      // the plan actually carries assertions, so a plan-less test has no
      // entry and the auditor's conformance check does not run for it.
      if (!scriptContextByTest.has(fwc.failure.testName)) {
        scriptContextByTest.set(fwc.failure.testName, scriptCheckContextOf(
          fwc.testCase ? { ...fwc.testCase, ...(plan?.mcpSteps ? { mcpSteps: plan.mcpSteps } : {}) } : undefined,
          fwc.failure.file,
        ))
      }
      if (plan && !plannedAssertionsByTest.has(fwc.failure.testName)) {
        const assertions = flattenPlannedAssertions(plan.mcpSteps)
        if (assertions.length > 0) {
          plannedAssertionsByTest.set(fwc.failure.testName, assertions)
        }
      }
    }
    if (skipped.length > 0) {
      for (const k of skipped) logRunLine(log, 'warn', { stage: 'repair', result: 'skipped', test: k.test, said: [k.why] })
    }
    if (eligibleFailures.length === 0) {
      log('debug', 'No heal-eligible failures remain — exiting heal loop')
      break
    }

    const healCtx: AgentContext = {
      runId: ctx.runId,
      runDir: ctx.runDir,
      runUser: ctx.runUser,
      workspaceId: ctx.workspaceId,
      orgId: ctx.orgId,
      request: ctx.request,
      browserConfig: ctx.browserConfig,
      progress,
      // The run's shared tracker, NOT a throwaway — so the healer's
      // spend lands in the run rollup. Safe for the per-attempt
      // `healingTokens` delta (`runMcpHealer` brackets each `healer.run()`
      // with before/after snapshots, so the delta cancels the totals
      // already in the shared tracker).
      tokenTracker: ctx.tokenTracker,
      isCancelled: ctx.isCancelled,
      onProgress,
      log: (level, message, details, agent, modelSpec, words) => { log(level, message, details, agent, modelSpec, words); onProgress(progress) },
      ...(ctx.hiddenValues ? { hiddenValues: ctx.hiddenValues } : {}),
      phaseSpan: ctx.phaseSpan,
      applicationDomain: ctx.applicationDomain,
      applicationUsageContext: ctx.applicationUsageContext,
      agentPromptText: ctx.agentPromptText,
      hintTracker: ctx.hintTracker,
      // HealLoopContext carries the same env as `extraEnv` (passed by
      // the orchestrator from `agentAuthEnv` extended with execute-
      // phase OTTOTESTER_* keys). The AgentContext only needs the
      // AUTH_* subset, but the OTTOTESTER_* keys are harmless metadata
      // — reuse extraEnv directly to avoid splitting the env in two
      // places. Empty when the variant has no credentials.
      authEnv: ctx.extraEnv ?? {},
    }

    const healerResult = await runMcpHealer(healCtx, eligibleFailures)
    const attempts = healerResult.attempts
    // Merge the per-call AgentExecution record: keep the first
    // call's behavioral knobs (model / temperature / prompt are stable
    // across the run), sum `iterationsConsumed` so the single per-(run,
    // healer) row carries the end-to-end iteration total.
    if (healerResult.executionRecord) {
      if (!executionRecord) {
        executionRecord = healerResult.executionRecord
      } else {
        // `iterationsConsumed` is typed `number | null` on the shared
        // payload, but the healer runner always initializes it to a
        // number — the `?? 0` guards are defensive for the type.
        executionRecord.iterationsConsumed =
          (executionRecord.iterationsConsumed ?? 0) +
          (healerResult.executionRecord.iterationsConsumed ?? 0)
      }
    }
    const claimedFix = attempts.filter(a => a.healerClaimedFix).length

    // Mark sign-in step heal attempts now (regardless of claimedFix
    // outcome) so a healer-decline still counts as the one attempt and we
    // won't re-attempt on the next iteration.
    for (const a of attempts) {
      const tc = caseOf(a)
      if (tc && isSignInStep(tc)) signInHealAttempts.add(tc._id)
    }

    for (const a of attempts) {
      // A prerequisite test that didn't hand on a value (ADR 0041). The
      // healer already logged it, made no edit, and named the reason. It is
      // neither a script pattern nor an app pattern, so no hint.
      if (a.prerequisiteValueMissing) continue
      if (a.healerClaimedFix) {
        // What the try changed, from the scripts before and after, never
        // the AI's own description of it.
        const change = scriptChangeSaid(a.preHealCode, a.postHealCode, caseOf(a)?.mcpSteps ?? undefined)
        triesByTest.set(keyOf(a), [...(triesByTest.get(keyOf(a)) ?? []), change])
        logRunLine(log, 'info', { stage: 'repair', result: 'retried', test: a.testName, said: [change, 'running it again to check'] })
      } else if (a.declineReason === PRECONDITION_CONSUMED_DECLINE) {
        // Not a script the healer failed to fix: the test is fine, and an
        // earlier run used up its setup. The healer marked it, so its next
        // plan makes what it creates fresh. No hint is drawn from it.
        logRunLine(log, 'warn', { stage: 'repair', result: 'skipped', test: a.testName, said: ["what it creates still exists from an earlier run, so it can't run again as written", 'the next plan gives it a new value each run'] })
      } else if (a.declineReason) {
        // A fixed reason in the run log. The AI's own reason, when it gave
        // one, is in the healer's debug file on the server's disk.
        logRunLine(log, 'warn', repairDeclinedParts(a.testName, repairDeclinedFor(a.declineReason)))
        // A declined cleanup repair is no failed test step, so there is
        // nothing for hint extraction to draw on.
        if (repairKeyFor(a) !== undefined) continue
        // Healer declined to fix → this is a healing-phase failure
        // worth surfacing to end-of-pipeline hint extraction.
        // Closes the coverage gap where healing-phase failures used
        // to never reach hint extraction. Dedup is the tracker's job.
        const artifacts = ofTest(eligibleFailures, ctx.runDir, a, f => f.testName)?.artifacts
        ctx.hintTracker.recordFailure({
          phase: 'healing',
          error: a.declineReason || a.originalError,
          testName: a.testName,
          file: a.file,
          ...(artifacts ? { artifacts } : {}),
        })
      }
    }

    if (claimedFix === 0) {
      // A used-up setup isn't a test the healer couldn't fix, so it is
      // counted apart; it has its own line above.
      const usedUp = attempts.filter(a => a.declineReason === PRECONDITION_CONSUMED_DECLINE).length
      const given = pendingRepairs.length > 0 ? eligibleFailures.length : currentFailed
      const unfixed = Math.max(0, given - usedUp)
      if (unfixed === 0) {
        logRunLine(log, 'info', { stage: 'repair', result: 'skipped', said: [usedUp === 1 ? 'the one failing test used up its setup, so no script needs a fix' : `all ${usedUp} failing tests used up their setup, so no script needs a fix`] })
      } else {
        const also = usedUp > 0 ? `, and ${usedUp} more used up ${usedUp === 1 ? 'its' : 'their'} setup` : ''
        log('debug', pendingRepairs.length > 0
          ? `Healer could not fix any of the ${unfixed} test(s) it was given${also}`
          : `Healer could not fix any of the ${unfixed} failing tests${also}`)
      }
      break
    }

    // Each kind of fix gets its own check. Cleanup repairs go first, in a
    // narrowed check: just their spec files, which Playwright runs with the
    // projects they depend on, with its reports in its own folder, so no
    // other test runs again and the run's own report is untouched. Each is
    // saved or put back before any full check, so a full check never runs
    // a repair's unsaved code, and its report never holds a repair's
    // result. Any other fix checks the whole run, as before.
    const checks = [
      { repairs: true, attempts: attempts.filter(a => repairKeyFor(a) !== undefined) },
      { repairs: false, attempts: attempts.filter(a => repairKeyFor(a) === undefined) },
    ].filter(c => c.attempts.some(a => a.healerClaimedFix))
    let checkNotSetUp = false
    for (const check of checks) {
      const checkAttempts = check.attempts
      const claimedInCheck = checkAttempts.filter(a => a.healerClaimedFix)
      /** The repairs this check saved. Every other claimed repair is put back
       * when the check is done, however it ends. */
      const savedRepairs = new Set<HealAttempt>()
      try {
        progress.phase = 'verifying'
        testsCompleted = 0
        // Before the run's results are put aside for the check's own.
        try {
          await ctx.beforeCheck?.()
        } catch (err) {
          log('debug', `Couldn't work out who the check signs in as`, String(err instanceof Error ? err.message : String(err)))
          logRunLine(log, 'error', { stage: 'repair', result: 'error', said: ["couldn't work out who the check signs in as, so the repairs weren't checked and none was saved"] })
          checkNotSetUp = true
          break
        }
        // The check's own values, and its own cleanup folder, from the env it runs with.
        const passName = check.repairs ? `cleanup-${attempt}` : `heal-${attempt}`
        const checkEnv = { ...(ctx.extraEnv ?? {}), [RUN_PASS_ENV]: passName }
        const checkPassKey = cleanupPassKeyFromEnv(checkEnv)
        const reportDir = path.join('.artifacts', 'check', passName)
        const checkResultsFile = check.repairs ? path.join(runOutputDir(ctx.runDir), reportDir, 'results.json') : path.join(runOutputDir(ctx.runDir), 'results.json')
        /** This check's own results. A full check's are the run's too, until
         * the repairs' run step results are put back; a narrowed check's
         * never are. */
        const checkResults: TestResult[] = check.repairs ? [] : (progress.results = [])
        logRunLine(log, 'info', { stage: 'repair', result: 'retried', said: [check.repairs
          ? `checking the repaired cleanup of ${countSaid(claimedInCheck.length, 'test')}, with the tests they need first`
          : 'running the repaired tests again to check them'] })
        onProgress(progress)

        const run = await runPlaywright({
          runDir: ctx.runDir,
          runUser: ctx.runUser,
          request: ctx.request,
          browserConfig: ctx.browserConfig,
          totalTests: ctx.scriptCount,
          runId: ctx.runId,
          configFile: ctx.configFile,
          // A full check re-runs every test, including those that passed.
          // Naming the pass gives it its own "new value each run" values, so
          // a test does not collide with what its own first pass created.
          extraEnv: checkEnv,
          cleanupTests: ctx.cleanups?.expectedCount,
          ...(check.repairs ? { only: { files: claimedInCheck.map(a => a.file.replace(/\\/g, '/')), reportDir } } : {}),
          onTestComplete: (result) => {
            testsCompleted++
            recordResult(checkResults, ctx.cleanups ? ctx.cleanups.arrived(checkPassKey, result) : result)
            progress.progress = 50 + Math.round((testsCompleted / ctx.scriptCount) * 25)
            if (!check.repairs) progress.summary = summarizeResults(progress.results, progress.summary)
            // Which plan step failed and why, in fixed words. A pass, a
            // sign-in step and a failure with no step the code can name
            // each get their own line.
            const failedLine = failedTestParts('repair', result, caseOfResult(result)?.mcpSteps ?? undefined)
            if (result.setupStep) logRunLine(log, result.status === 'passed' ? 'info' : 'warn', setupEndedParts(result.name, result.status === 'passed', result.duration / 1000))
            else if (failedLine) logRunLine(log, 'warn', failedLine)
            else if (result.status === 'skipped') logRunLine(log, 'info', testSkippedParts('repair', result.name, "it didn't run"))
            else logRunLine(log, result.status === 'passed' ? 'info' : 'warn', testRanParts('repair', result.name, result.status === 'passed', result.duration / 1000, result.error))
            onProgress(progress)
          },
          // Each test step of the re-run as it ends, named by its test's plan
          // as the test's own line is. A sign-in helper's steps stay out.
          onStepComplete: (step) => {
            if (step.setupStep) return
            logRunLine(log, step.passed ? 'info' : 'warn', testStepParts('repair', step.testTitle, step, caseOfResult({ name: step.testTitle, file: step.file })?.mcpSteps ?? undefined))
            onProgress(progress)
          },
          onTestBegin: (test) => {
            progress.currentTest = { ...test, activity: 'checking' }
            onProgress(progress)
          },
          onStderr: (line) => log('debug', `Playwright stderr: ${line}`),
        })
        if (run.spawnError) {
          log('debug', `The check couldn't start`, String(run.spawnError.message))
          logRunLine(log, 'warn', { stage: 'repair', result: 'error', said: ["the check couldn't start, so no repair was checked"] })
        }
        progress.currentTest = undefined
        await ctx.onCheckFinished?.(passName)
        // A copy the check never started counts before a heal is judged
        // (ADR 0041), so one copy passing can't verify a heal another didn't.
        recordNotStartedCopies(checkResults, ctx.runDir, ctx.runId, checkResultsFile)
        await finishPassCleanups(ctx.cleanups, checkResults, ctx.runDir, ctx.runId, checkPassKey,
          { runUser: ctx.runUser, request: ctx.request, browserConfig: ctx.browserConfig, configFile: ctx.configFile, env: checkEnv, stage: 'repair' }, log)
        const verifyFailures = parseFailuresFromResultsJson(ctx.runDir, checkResultsFile)
        // What a repair's edit did, for its next attempt. Only a repair
        // check ran the edit; a full check ran the saved script.
        if (check.repairs) {
          for (const [key, start] of cleanupRepairs) {
            const test = { file: start.result.file, testName: start.result.name }
            const result = checkResultOf(checkResults, ctx.runDir, test)
            if (result) lastRepairCheck.set(key, { result, failure: ofTest(verifyFailures, ctx.runDir, test, f => f.testName) })
          }
        }
        // The run keeps each repair's run step result. A full check's
        // results were the run's while it ran; the run takes a copy, so the
        // check's own results stay what the check saw.
        if (!check.repairs) progress.results = [...checkResults]
        keepRepairResults()
        // The prior summary carries the count of tests that were not written,
        // which the results alone cannot rebuild.
        progress.summary = summarizeResults(progress.results, progress.summary)
        onProgress(progress)

        const newFailedCount = progress.results.filter(r => r.status === 'failed').length
        /** Whether a claimed fix held in this check: the test passed, and for a
         * cleanup repair, this check's own pass confirmed the cleanup ("cleaned
         * up" or "already gone"). An earlier pass that confirmed never stands
         * in, nor does a pass that noted nothing. */
        const fixHeld = (a: HealAttempt): boolean => {
          if (!a.healerClaimedFix || checkResultOf(checkResults, ctx.runDir, a)?.status !== 'passed') return false
          const key = repairKeyFor(a)
          if (key === undefined) return true
          return confirms(ctx.cleanups?.outcomeIn(key, checkPassKey)) && othersInFileKept(a)
        }
        /** Whether every other test in a repair's spec file keeps, in this
         * check, what the run had for it: one that passed still passes, and
         * one whose cleanup confirmed (in the run step, or by a repair saved
         * earlier in this run, as its row shows) still confirms. A workflow
         * bundle's tests share one cleanup hook, which a repair may change,
         * and the file is saved whole. */
        const othersInFileKept = (a: HealAttempt): boolean => {
          const spec = specPathOf(ctx.runDir, a)
          return progress.results.every(r => {
            if (specPathOf(ctx.runDir, r) !== spec || isTest(ctx.runDir, r, r.name, a)) return true
            const test = { file: r.file, testName: r.name }
            if (r.status === 'passed' && checkResultOf(checkResults, ctx.runDir, test)?.status !== 'passed') return false
            return !confirms(r.cleanup?.outcome) || confirms(ctx.cleanups?.outcomeIn(keyOf(test), checkPassKey))
          })
        }
        // Counted over the tests the healer claimed to fix, by their own check
        // result. Subtracting the new failure count from the old one undercounts
        // whenever another test fails in the check for its own reasons.
        const actualHealed = checkAttempts.filter(fixHeld).length
        logRunLine(log, actualHealed > 0 ? 'info' : 'warn', {
          stage: 'repair', result: 'done',
          said: [`the re-run passed for ${actualHealed} of ${claimedInCheck.length} changed test${claimedInCheck.length === 1 ? '' : 's'}`],
        })

        // The verify run's failures, parsed ONCE above from this check's own
        // results.json, are reused by the heal-audit accumulation (post-heal
        // failure grounding) and the lockout scan below. Same
        // `parseFailuresFromResultsJson` machinery that grounds the original
        // failure on the failure-side extraction path.
        const verifyFailureOf = (a: HealAttempt) => ofTest(verifyFailures, ctx.runDir, a, f => f.testName)

        // Accumulate per-test heal-audit records. One entry per test
        // the healer claimed a fix on, collapsed end-to-end across attempts:
        // `originalSource` is pinned on first sight (the test as it entered
        // this run's healer), `healedSource` / `healedTestPassed` are
        // overwritten by each later attempt (latest wins so a test healed
        // twice is judged on its FINAL form), `healingTokens` is summed.
        // Built here — after the verify run — so `healedTestPassed` reads
        // the just-completed re-execution result.
        for (const a of checkAttempts) {
          if (!a.healerClaimedFix || !a.postHealCode) continue
          // A cleanup repair whose test passed but whose cleanup didn't
          // confirm is graded as a fix that didn't hold.
          const passed = fixHeld(a)
          const existing = healAuditsByTest.get(a.testName)
          const summedTokens = mergeHealingTokens(existing?.healingTokens, a.healingTokens)
          const summedDurationMs = mergeHealingDurationMs(existing?.healingDurationMs, a.healingDurationMs)
          // Resolve the TestCase id once on first sight — it's stable
          // across attempts, so reuse the pinned value thereafter. The
          // hint-adoption auditor uses it to recover the injected
          // hint set from `hintRetrievals`.
          const testCaseId =
            existing?.testCaseId ??
            (await resolveTestCaseId(a.testName, ctx.replayScriptIdByName, ctx.testNameToId, { runDir: ctx.runDir, file: a.file })) ??
            null
          // Post-heal failure — populated ONLY when this attempt's
          // verify re-run failed. Reuses the same `parseFailuresFromResultsJson`
          // + `loadFailureGrounding` pair that grounds the original failure.
          // Overwritten (not pinned) each attempt so it tracks the test's
          // final form alongside `healedSource` / `healedTestPassed`; cleared
          // back to undefined when a later attempt finally passes.
          const postHealFailure = passed
            ? undefined
            : buildPostHealFailure(ctx.runDir, verifyFailureOf(a))
          // The plan's typed assertions for the oracle-
          // conformance guard. Pinned like `originalSource` — keep the
          // existing record's value once set, else read the per-test map
          // captured during the eligibility scan. Absent for a plan-less
          // test; the auditor's conformance check then does not run.
          const plannedAssertions =
            existing?.plannedAssertions ?? plannedAssertionsByTest.get(a.testName)
          const scriptContext = existing?.scriptContext ?? scriptContextByTest.get(a.testName)
          healAuditsByTest.set(a.testName, {
            testName: a.testName,
            testCaseId,
            // First attempt pins the original; later attempts keep it.
            originalSource: existing?.originalSource ?? a.preHealCode,
            // Latest attempt's output is the healer's final form.
            healedSource: a.postHealCode,
            // First attempt's failure is the one that triggered the heal.
            failure: existing?.failure ?? { error: a.originalError },
            healedTestPassed: passed,
            ...(postHealFailure ? { postHealFailure } : {}),
            ...(summedTokens ? { healingTokens: summedTokens } : {}),
            ...(summedDurationMs !== undefined ? { healingDurationMs: summedDurationMs } : {}),
            ...(plannedAssertions ? { plannedAssertions } : {}),
            ...(scriptContext ? { scriptContext } : {}),
          })
        }

        // Record heal attempts whose post-verify run still failed as
        // healing-phase failures for end-of-pipeline hint extraction.
        // These are distinct from healer-decline failures recorded above:
        // the healer claimed a fix, the fix didn't hold, the artifact is
        // worth generalizing into a rule that prevents the next attempt
        // from making the same mistake. Dedup on the tracker dedupes
        // these against same-fingerprint executor failures already in queue.
        for (const a of checkAttempts) {
          if (!a.healerClaimedFix) continue
          const postVerify = checkResultOf(checkResults, ctx.runDir, a)
          if (postVerify?.status === 'passed') continue
          // The check hit a prerequisite test that didn't hand on a value
          // (ADR 0041), on any round, the last included. Not something the
          // fix got wrong, so no hint.
          if (await findPrerequisiteValueMissing(postVerify?.error, caseOf(a)?._id, m => log('debug', m))) continue
          const artifacts = verifyFailureOf(a)?.artifacts
          ctx.hintTracker.recordFailure({
            phase: 'healing',
            error: postVerify?.error || a.originalError,
            testName: a.testName,
            file: a.file,
            ...(artifacts ? { artifacts } : {}),
          })
        }

        // Scan post-verify failures for lockout signals on sign-in steps. Add
        // affected credential roles to the lockout set so subsequent
        // iterations skip them. Reuses `verifyFailures` parsed above for
        // the heal-audit accumulation — same results.json, one parse.
        const postVerifyWithCases = await lookupFailureTestCases(verifyFailures, ctx)
        for (const fwc of postVerifyWithCases) {
          if (!fwc.testCase || !isSignInStep(fwc.testCase)) continue
          const role = fwc.testCase.role!
          if (lockedOutCredentialRoles.has(role)) continue
          if (matchLockoutSignal(fwc.failure.error)) {
            lockedOutCredentialRoles.add(role)
            logRunLine(log, 'warn', { stage: 'repair', result: 'stopped', test: fwc.testCase.name, said: [`the app showed a lockout on this sign-in step, so no more repairs use the ${role} sign-in this run`, 'wait for the lockout to end, then run it again'] })
          }
        }

        // Materialize the canonical plan for every attempt that published
        // one. The healer emits an agent-emitted plan with vocabulary
        // `{pending, tried, failed, abandoned}` (no `verified` — see
        // `planVerifier.ts` for the rationale); the verifier rewrites
        // against the post-loop Playwright result to produce the canonical
        // plan downstream consumers (extractor, BI) read from `attempt.plan`.
        //
        // Two distinct skip cases (same shape as the generator-side post-
        // verify call): an attempt whose test never produced a Playwright
        // row (no `progress.results` entry for `a.testName`) is skipped
        // silently — that's an expected condition the heal-promotion path
        // below already accounts for. A verifier exception AFTER finding a
        // result is a true contract / transformer bug and warn-logs.
        const heRunResultsByName = new Map(checkResults.map(r => [r.name, r]))
        for (const a of checkAttempts) {
          if (!a.agentEmittedPlan) continue
          if (!heRunResultsByName.has(a.testName)) continue
          try {
            a.plan = materializeCanonicalPlan(
              { testName: a.testName, plan: a.agentEmittedPlan },
              checkResults,
            )
          } catch (err) {
            if (err instanceof PlanVerifierError) {
              log('debug', `Plan verifier failed for "${a.testName}"`, String(err.message))
              continue
            }
            throw err
          }
        }

        // Promote verified heals to Mongo. Failed-verify heals are recorded
        // as `wasSuccessful: false` audit rows so they leave a trace — without
        // this they evaporate (no Mongo write, no git commit because the
        // commit gate requires Mongo to have changed) and the operator has no
        // way to distinguish "healer never tried" from "healer tried and
        // verify still failed."
        for (const a of checkAttempts) {
          if (!a.healerClaimedFix || !a.postHealCode) continue
          const held = fixHeld(a)
          const repairKey = repairKeyFor(a)
          const repair = repairKey !== undefined
          // A repair that held is done whether or not it can be saved: another
          // attempt can't fix a write.
          if (repairKey && held) repairsHeld.add(repairKey)
          // A test whose change didn't hold gets one line once the tries are
          // over; its re-run's line already said where and why. Noted before
          // anything is saved, so a failed save can't drop it. Not for a
          // cleanup repair: its test passed, and what's left is its cleanup,
          // which its own lines report.
          if (!held && !repair) {
            const still = checkResultOf(checkResults, ctx.runDir, a)
            stillFailing.set(keyOf(a), {
              test: a.testName,
              failedStep: still?.failedStep,
              failureKind: still?.failureKind,
              planSteps: caseOf(a)?.mcpSteps ?? undefined,
              tries: triesByTest.get(keyOf(a)) ?? [],
            })
          }
          let saved = false
          // From the healed spec's own header first, so a fix of one of two
          // tests that share a title is saved to its own script.
          const testCaseId = await resolveTestCaseId(a.testName, ctx.replayScriptIdByName, ctx.testNameToId, { runDir: ctx.runDir, file: a.file })
          if (!testCaseId) {
            log('debug', `Heal attempted for "${a.testName}" but no TestCaseId resolvable — skipping audit`)
          } else if (held) {
            saved = await ctx.checkpoint.checkpoint({
              runId: ctx.runId,
              workspaceId: ctx.workspaceId,
              applicationId: ctx.request.applicationId,
              variantId: ctx.variantId,
              phase: 'healing',
              testCaseId,
              status: 'completed',
              data: {
                previousCode: a.preHealCode,
                healedCode: a.postHealCode,
                error: a.originalError,
                healReason: a.changesDescription || 'Automated healing',
              },
            })
            // `checkpoint()` never throws; it says whether the script was
            // written. Only a written repair sets the script's cleanupStatus.
            if (!saved) {
              logRunLine(log, 'warn', { stage: 'repair', result: 'error', test: a.testName, said: ["its repair passed the check but couldn't be saved, so its script is unchanged"] })
            } else if (repair) {
              savedCleanupRepairs.add(repairKey)
              savedRepairs.add(a)
              // The row shows the repair's check from now on, since its code is
              // the saved script's.
              ctx.cleanups?.showOutcomeFrom(a.testName, checkPassKey)
              stillFailing.delete(keyOf(a))
              logRunLine(log, 'info', { stage: 'repair', result: 'repaired', test: a.testName, said: ['its repaired cleanup is saved: the check confirmed it removed what it created'] })
            } else {
              savedFixes.add(keyOf(a))
              stillFailing.delete(keyOf(a))
              logRunLine(log, 'info', repairedParts(a.testName))
            }
            // The fields the heal made for values it typed as fixed text join
            // the plan with the saved script; their columns were added before
            // the check. A failed save is logged: the script still reads them.
            if (saved && a.addedDataFields?.length) {
              try {
                const recorded = await testCaseRepo.addPlannedDataFields(testCaseId, a.addedDataFields)
                if (recorded.length > 0) {
                  log('debug', `Saved Test Data fields found while healing "${a.testName}": ${recorded.join(', ')}`)
                  logRunLine(log, 'info', { stage: 'repair', result: 'done', test: a.testName, said: [`saved ${countSaid(recorded.length, 'Test Data field')} found while repairing it`] })
                }
              } catch (err) {
                log('debug', `Could not save the Test Data fields found while healing "${a.testName}"`, String(err instanceof Error ? err.message : String(err)))
              }
            }
          } else {
            // Best-effort audit — must not throw out of runHealLoop. The
            // verified-heal path goes through ctx.checkpoint.checkpoint,
            // whose service catches handler failures so checkpoint
            // persistence never stops the workflow; this direct repo
            // write needs the same posture explicitly.
            try {
              await testScriptRepo.recordFailedHealAttempt(
                testCaseId,
                ctx.runId,
                a.preHealCode,
                a.originalError,
                a.changesDescription || 'Attempted heal — verify failed',
              )
            } catch (err) {
              log('debug', `Failed to record heal audit for "${a.testName}"`, String(err instanceof Error ? err.message : String(err)))
            }
          }
        }

        // Accumulate verified heals for end-of-pipeline hint extraction.
        // The legacy inline `extractHintsFromHeals` call moved
        // out of the heal loop so heal-side and failure-side extraction
        // share a single persistence trip via the orchestrator.
        const iterationVerified = checkAttempts.filter(a => a.postHealCode && fixHeld(a))
        verifiedHeals.push(...iterationVerified)
        // Again, now the saves are known: a saved repair's row shows its
        // check's outcome.
        keepRepairResults()
      } finally {
        // A repair that wasn't saved goes back to the saved script, so no
        // later check, data row or attempt runs code that was never saved,
        // whether its check failed it, its write failed, or the check
        // stopped. The next attempt starts from the saved script, told what
        // this edit did.
        if (check.repairs) {
          for (const a of claimedInCheck) {
            if (!savedRepairs.has(a)) restoreScript(ctx.runDir, path.join(ctx.runDir, a.file), a.preHealCode, a.file, log, 'its repaired cleanup wasn\'t saved')
          }
        }
      }
    }
    if (checkNotSetUp) break
  }
  // The tests the tries are over for, still failing: what each try changed,
  // the step that still fails, and what to do next.
  for (const [key, line] of stillFailing) logRunLine(log, 'warn', notRepairedParts({ ...line, tries: triesByTest.get(key) ?? [] }))
  // The stage's last line: what it repaired, and the tests still failing,
  // counted as the run's saved results are.
  logRunLine(log, 'info', repairDoneParts(savedFixes.size + savedCleanupRepairs.size, savedCounts(progress.results).failed))

  return {
    verifiedHeals,
    executionRecord,
    healAudits: [...healAuditsByTest.values()],
    savedCleanupRepairs: [...savedCleanupRepairs],
    savedFixes: [...savedFixes],
  }
}

/** A cleanup repair as it started: the test's run step result, which the
 * run keeps, and the records not confirmed removed. */
interface CleanupRepairStart {
  result: TestResult
  unconfirmed: readonly ITestCleanupUnconfirmed[]
}

/**
 * The cleanup repairs to send the healer this attempt, one per repair in
 * `repairs`, by test (`testKeyOf`). A repair whose last check failed its test is
 * sent with that failure, so the healer sees what its edit broke, still as
 * a cleanup repair; the script it reads is the saved one, put back after
 * that check. Any other is sent as the passed test it is, with its spec
 * file relative to the run folder, as a failure's is, and the fixed
 * `CLEANUP_REPAIR_ERROR`. Either way the records are the run's whole list
 * for the test, from every pass (`RunCleanups.cleanupOf`, on its last
 * checked result), or the ones it started with when that names none.
 */
function cleanupRepairInputs(
  repairs: ReadonlyArray<readonly [string, CleanupRepairStart]>,
  lastCheck: ReadonlyMap<string, { result: TestResult; failure?: Failure }>,
  runDir: string,
): Failure[] {
  const out: Failure[] = []
  for (const [key, start] of repairs) {
    const last = lastCheck.get(key)
    const latest = last?.result.cleanup?.unconfirmed ?? []
    const unconfirmed = [...(latest.length > 0 ? latest : start.unconfirmed)]
    if (last?.result.status === 'failed' && last.failure) {
      out.push({ ...last.failure, kind: 'cleanup', cleanup: { unconfirmed, testFailed: true } })
      continue
    }
    out.push({ file: path.relative(runDir, path.resolve(runDir, start.result.file!)), testName: start.result.name, error: CLEANUP_REPAIR_ERROR, kind: 'cleanup', cleanup: { unconfirmed } })
  }
  return out
}

/**
 * Whether `item`, titled `itemTitle`, is `t`'s test: the same spec file
 * and title (`testKeyOf`), or, for an item that names no file, the same
 * title. The one way the heal loop matches a result, a failure or a repair
 * to a test: a workflow bundle holds several tests in one file, and two
 * files can hold tests that share a title, so one's error or outcome must
 * never be judged as the other's.
 */
function isTest(runDir: string, item: { file?: string }, itemTitle: string, t: { file?: string; testName: string }): boolean {
  return item.file
    ? testKeyOf(runDir, { file: item.file, testName: itemTitle }) === testKeyOf(runDir, t)
    : itemTitle === t.testName
}

/** The item that is `t`'s test (`isTest`). */
function ofTest<T extends { file?: string }>(
  items: readonly T[],
  runDir: string,
  t: { file?: string; testName: string },
  titleOf: (item: T) => string,
): T | undefined {
  return items.find(i => isTest(runDir, i, titleOf(i), t))
}

/** A healed test's own result in the check run (`ofTest`). */
function checkResultOf(
  results: readonly TestResult[],
  runDir: string,
  attempt: { file?: string; testName: string },
): TestResult | undefined {
  return ofTest(results, runDir, attempt, r => r.name)
}


/** Assemble a `PostHealFailure` for a heal whose verify re-run
 * failed. Combines the parsed Playwright failure (error + failing line /
 * selector) with the on-disk grounding artifacts — the SAME
 * `parseFailuresFromResultsJson` + `loadFailureGrounding` pair the
 * failure-side extraction path uses to ground the ORIGINAL failure.
 *
 * Returns undefined when no parsed failure resolves for the test: the
 * verify run reported the test failed but results.json carried no
 * matching error row (rare — a harness-level abort). The caller then
 * leaves `postHealFailure` absent and the auditor falls back to the
 * bare `healedTestPassed: false` signal. Grounding is best-effort —
 * `loadFailureGrounding` already returns `{}` on any miss. */
function buildPostHealFailure(
  runDir: string,
  failure: Failure | undefined,
): PostHealFailure | undefined {
  if (!failure) return undefined
  const grounding = loadFailureGrounding({
    runDir,
    file: failure.file,
    testName: failure.testName,
    // The failing copy's own evidence, for a test with copies (ADR 0041).
    ...(failure.artifacts ? { artifacts: failure.artifacts } : {}),
  })
  return {
    error: failure.error,
    ...(failure.failedLine !== undefined ? { failedLine: failure.failedLine } : {}),
    ...(failure.failedSelector !== undefined ? { failedSelector: failure.failedSelector } : {}),
    ...(grounding.pageSnapshot !== undefined ? { pageSnapshot: grounding.pageSnapshot } : {}),
    ...(grounding.testSource !== undefined ? { testSource: grounding.testSource } : {}),
  }
}

/** Flatten a plan's `mcpSteps` to the single list of typed `expect`
 * clauses across every step — the oracle-conformance
 * guard works at test grain, not step grain, so the per-step boundary
 * is dropped. Tolerates a missing / non-array `mcpSteps` or `expect`
 * (defensive against malformed plan data) and returns `[]` — the
 * caller then records no entry and the conformance check does not run. */
function flattenPlannedAssertions(
  mcpSteps: import('@server/db/models/mcpStep.js').IMcpStep[] | undefined,
): import('@server/db/models/mcpStep.js').TypedAssertion[] {
  if (!Array.isArray(mcpSteps)) return []
  return mcpSteps.flatMap(step => (Array.isArray(step?.expect) ? step.expect : []))
}

/** Sum two optional `ArtifactTokenUsage` snapshots for the per-test
 * heal-audit record — a test healed across multiple attempts
 * accumulates the token spend of each. Returns undefined only when
 * BOTH inputs are undefined (no token capture happened); otherwise the
 * missing side contributes zero so a partial capture still surfaces. */
function mergeHealingTokens(
  a: import('@server/db/biModels/tokenUsage.js').ArtifactTokenUsage | undefined,
  b: import('@server/db/biModels/tokenUsage.js').ArtifactTokenUsage | undefined,
): import('@server/db/biModels/tokenUsage.js').ArtifactTokenUsage | undefined {
  if (!a && !b) return undefined
  return {
    promptTokens: (a?.promptTokens ?? 0) + (b?.promptTokens ?? 0),
    completionTokens: (a?.completionTokens ?? 0) + (b?.completionTokens ?? 0),
    totalTokens: (a?.totalTokens ?? 0) + (b?.totalTokens ?? 0),
    cacheReadTokens: (a?.cacheReadTokens ?? 0) + (b?.cacheReadTokens ?? 0),
    cacheWriteTokens: (a?.cacheWriteTokens ?? 0) + (b?.cacheWriteTokens ?? 0),
  }
}

/** Sum two optional heal durations for the per-test heal-audit record:
 * the sibling of `mergeHealingTokens`, and deliberately the
 * same rule: a test healed across several attempts really did take all of
 * them. Returns undefined only when BOTH are undefined, so a record with
 * no capture reads as "not measured" rather than "instantaneous" — the
 * reports render those differently and only one of them is a claim about
 * how fast the healer is. A partial capture still surfaces, with the
 * missing side contributing zero.
 *
 * Exported for test only: the aggregation rule is the seam where a
 * per-attempt value silently fails to reach a persisted row, so it is
 * pinned against the real function rather than a copy of it. */
export function mergeHealingDurationMs(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a === undefined && b === undefined) return undefined
  return (a ?? 0) + (b ?? 0)
}

/** Whether a cleanup outcome confirms the removal: "cleaned up" or "already
 * gone". "Not confirmed", and no outcome at all, don't. */
function confirms(outcome: TestCleanupOutcome | undefined): boolean {
  return outcome === 'cleaned-up' || outcome === 'already-gone'
}
