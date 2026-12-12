/**
 * Pipeline orchestrator — manages run lifecycle and sequences pipeline steps.
 * Each step is a callable function in its own module.
 *
 * Sequence: scaffold → [AI: cleanup → plan → generate] OR [suite: load] →
 *   lint → substitute → execute → heal → verify → multi-row → update status → analyze
 */
import { CONNECTION_LIMIT_REASON, CONNECTION_LIMIT_UNCHECKED_REASON, reserveRunUser, type RunUserLease } from '@server/infrastructure/playwright/testUser.js'
import { removeUnder, writeFileInFolder } from '@server/infrastructure/pathSafety.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import { testBackendUrl } from '@server/infrastructure/web/testRuntimePort.js'
import { ModelUnavailableError } from '@server/application/modelVerification/availability.js'
import { v4 as uuid } from 'uuid'
import * as fs from 'fs'
import * as path from 'path'
import * as playwright from '@server/infrastructure/playwright/index.js'
import { Application, Workspace } from '@server/db/models/index.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { persistLintFixesToDb, UnsafeSpecFileError, writeSpecFiles } from '@server/domain/testScripts/index.js'
import type { TestRunRequest, TestRunProgress, TestLog, PipelinePhase, LogAgent } from '@server/types/index.js'
import { resolveLogAgent } from '@server/types/index.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { testRunLogRepo } from '@server/domain/testRuns/runLogRepository.js'
import {
  lintScripts,
  processResults,
  writeScriptsToDisk,
  writePrerequisiteScripts,
  findDeletedPrerequisiteBlocks,
  readRunChains,
  writeRunConfig,
  writeRunStepConfig,
  sessionsInRunFolder,
  writeSeed,
  removeSeed,
  removeLeftoverSetupSeeds,
  type RunChains,
  ReservedSpecFileError,
  SuiteNotRunnableError,
  findUnreadPrerequisiteCutOffs,
  scriptIdByResultKey,
  writtenScriptIdsByKey,
  writeResultsManifest,
  type SuiteModeResult,
} from './runArtifacts.js'
import { readRunOutcomes, recordNotStartedCopies, skippedByPrerequisite } from './postProcessor.js'
import * as appRepo from '@server/infrastructure/git/appRepo.js'
import {
  getRunArtifactStore,
  uploadRunArtifacts,
  type RunArtifactRef,
} from '@server/infrastructure/runArtifacts/index.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as notifications from '@server/application/notifications/index.js'
import { getRegressionDelta, RegressionDeltaNotApplicableError, getRunIssueEntries } from '@server/application/testReporting/index.js'
import { computeIssuesSummaryForRun } from '@server/application/testReporting/issuesSummaryComputation.js'
import { sanitizeBearers, signInValuesOf } from '@server/infrastructure/crypto/sanitizeBearers.js'
import {
  ensureNodeModulesLink, runPlaywright,
  DEFAULT_VIEWPORT_WIDTH, DEFAULT_VIEWPORT_HEIGHT, STREAMING_REPORTER_CODE,
  resultsReporterSource, RESULTS_REPORTER_FILE, type PlaywrightRunResult,
} from '@server/infrastructure/playwright/index.js'
// Turn a silent "0 tests" load failure into a loud, Sentry-reported
// error instead of a falsely-"completed" run.
import { classifyLoadFailure } from '@server/application/pipeline/loadFailure.js'
import { getErrorReporter } from '@server/infrastructure/errorReporter/index.js'
import { inferUsageContextFromScan } from '@server/application/agents/scanner.js'
import { autoPromoteAppContextToApplication } from '@server/domain/applications/applicationContextPromote.js'
import { runPlannerPhase, PlanningFailedError } from '@server/application/agents/planner.js'
import { AppUnavailableError } from '@server/application/mcp/tools/reportAppUnavailable.js'
import { BrowserStepTooSlowError } from '@server/application/agents/agentRunner.js'
import { runGeneratorPhase, runPostVerifyGeneratorHintExtraction } from '@server/application/agents/generator.js'
import { buildCandidateAugmentation } from './candidateAugmentation.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { getModelCapabilities } from '@server/application/agents/getModelCapabilities.js'
import { auditGeneratorBatch, auditPlannerBatch, selectPlannerAuditContext } from '@server/application/agents/auditor/index.js'
import { parseAuditorEnabled } from '@server/application/agents/auditor/config.js'
import { runHealAuditors } from './healAuditing.js'
import { endAndRecordAgentSpan } from '@server/application/agents/agentSpanClose.js'
import { runGeneratorAuditors } from './generatorAuditing.js'
import { recordAgentExecution } from '@server/application/bi/agentExecutionHelpers.js'
import { snapshotTokens, deltaTokens, elapsedMs } from '@server/application/bi/artifactTokens.js'
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import { extractFromFailures, extractFromHeals, groupBySourceTest, HintRuntimeTracker, upsertHints } from '@server/domain/hints/index.js'
import { dropRateLimitedFailures } from '@server/application/analyzer/signalExtraction/index.js'
import type { AgentContext } from '@server/application/agents/types.js'
import { secretValuesOfPickedSets } from '@server/application/agents/pickedTestDataSets.js'
import { composeCredentialEnv, applyFixtureLoginUrls, applySignInRoutePlans, applySignInRefs, TOTP_HELPER_SOURCE, FIXTURE_OUTPUT_HELPER_SOURCE, SHARED_SET_HELPER_SOURCE, NUMBER_HELPER_SOURCE, SORT_HELPER_SOURCE, CLEANUP_HELPER_SOURCE, DOWNLOAD_HELPER_SOURCE, MAIL_HELPER_SOURCE, DOWNLOAD_CHECK_LIMIT_ENV, downloadCheckLimitBytes, APP_URL_ENV, APP_URL_HELPER_SOURCE } from '@server/application/fixtures/runtime.js'
import type { RunAddresses } from '@server/application/fixtures/runtime.js'
import { runAppAddress } from '@server/domain/testCases/appAddress.js'
import { findSignInBlocksForTests, getFixturePlans, materializeFixtureSpecs } from '@server/application/fixtures/service.js'
import { resolveRunStartFixtures, writeBackConfirmedSignIns } from '@server/application/fixtures/librarySelector.js'
import { getCredentials } from '@server/domain/credentials/index.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { TestPlanRepository } from '@server/domain/testPlans/index.js'
import { createCheckpointService } from '@server/application/checkpoint/index.js'
// The sign-in preflight the generate phase runs, applied at the
// execute seam so resume/replay runs are guarded by the same sequence.
import { hasRoleTaggedTests } from '@server/application/fixtures/signInPreflight.js'
import { createBlockTestCase } from '@server/application/checkpoint/blockTestCase.js'
import {
  getProvider,
  computeConfigFingerprint,
  type ObservabilityProvider,
  type TraceHandle,
} from '@server/infrastructure/observability/index.js'
import { context as otelContext, trace as otelTrace } from '@opentelemetry/api'

// Pipeline step modules
import { parseFailuresFromResultsJson, parseLoadErrorsFromResultsJson, testKeyOf } from './resultParser.js'
import type { LoadError } from './runLogLines.js'
import { executionFailuresForHints } from '@server/application/agents/prerequisiteValueMissing.js'
import { testCaseIdForResult, updateScriptHealthStatus } from './healthUpdater.js'
import { healingTurnedOn, runHealLoop } from './healRunner.js'
import { countSaid as count, rateLimitedParts, type RunLog, failedRunParts, FINALIZE_FAILED_REASON, RESULTS_NOT_SAVED_REASON, testRanParts, testSkippedParts, unreadPrerequisiteParts, finishDoneParts, finishStartedParts, learningSkippedParts, loadErrorParts, logRunLine, planStepsForResult, testStepParts, repairDoneParts, trimServerPaths, repairStartedParts, reviewEdgeParts, reviewSkippedParts, runCanceledParts, runDoneParts, runStartedParts, runStoppedParts, setupEndedParts, setupStartedParts, skippedWhyOf } from './runLogLines.js'
import { runMultiRowExecution, type SetupLines } from './multiRowRunner.js'
import { RunCleanups, finishPassCleanups, loadTestsExpectingCleanup, needsCleanupRepair } from './cleanupEvidence.js'
import { cleanupPassKeyFromEnv } from '@server/infrastructure/playwright/cleanupOutcome.js'
import { reportFailuresToIssueTracker } from './issueReporter.js'
import { isIncompleteForResume, selectResumeExecuteScripts, passOverTestsThatCannotSignIn, leaveOutCutOffTests, planResumePass, writeResumeRetries, retriesThatFailed, decideRunStep, resumeTargets } from './resumeBatch.js'
import { materializeRunMetrics } from '@server/application/bi/index.js'
import { queueCallChargeLookups } from '@server/application/spend/callChargeLookup.js'
import { collectRunRecords } from '@server/application/telemetry/collect.js'
import { writeCandidateCoverageSnapshot } from '@server/application/testReporting/coverage/candidateCoverageSnapshot.js'
import { writeIssueCoverageSnapshot } from '@server/application/testReporting/coverage/issueCoverageSnapshot.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import {
  admitRun,
  runKindFromTestCaseIds,
} from '@server/application/runs/admissionGate.js'
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS, FIXTURE_TIMEOUT_FLOOR_MS, resolveFixturesTimeoutMs } from '@server/domain/runTemplates/timeoutDefaults.js'
import { enrichSignInTimeout } from '@server/infrastructure/playwright/signInTimeoutMessage.js'
import { hasCopyOutcome, recordResult, savedCounts, summarizeResults } from './resultDedup.js'
import { runSummaryHasFailure, type RunLogWords } from '@ottotester/shared-types'
import { entitlement } from '@server/application/entitlement/index.js'
import { runCreditsUsed } from '@server/application/runs/customerRunView.js'
import { isSpendingRefusal } from '@server/application/entitlement/refusal.js'
import type { RunType } from '@server/db/models/TestExecution.js'

const testRunnerPlanRepo = new TestPlanRepository()

// ── Run lifecycle ──────────────────────────────────────────────

/** Told of a run's progress. A run's end (its status no longer `running`)
 * is told once, after everything else, and awaited: a caller saves the run
 * then, and throws when the save fails, so the run can end failed. */
export type ProgressCallback = (progress: TestRunProgress) => void | Promise<void>

interface RunningTest {
  /** The run's own system user once reserved. Given back when the run
   * ends however it ends, setup failures before the run's own cleanup
   * included (`startTestRun`). */
  runUser?: RunUserLease
  id: string
  request: TestRunRequest
  progress: TestRunProgress
  cancelled: boolean
  /** Plaintext bearer strings (passwords, tokens, totpSecrets,
   * clientSecrets) for this run's variant — populated once at run
   * start. Read by `log()` to redact any occurrence from log
   * messages and WebSocket broadcasts. Empty array until populated;
   * empty array makes `sanitizeBearers` a no-op so early log() calls
   * before population are safe. See infrastructure/crypto/sanitizeBearers.ts
   * for the redaction contract. */
  bearers: ReadonlyArray<string>
  /** The run's folder, once it has one: where its server-only debug file
   * goes (`keepForServerDebug`). */
  runDir?: string
  /** Workspace this run belongs to, resolved once via the variant.
   * Read by the route-layer auth resolver so endpoints
   * like `GET /api/runs/:runId/...` can gate by membership in the
   * run's workspace. Empty string until populated.
   *
   * Mongo fallback note: the resolver also tries `TestRun.findById`
   * for runs whose in-memory entry has been cleared. Today, runs
   * started via the workspace-scoped `/api/workspaces/:wid/test-runs`
   * route create a TestRun doc immediately; runs started via the
   * flat `POST /api/runs` route only get a Mongo doc when the run
   * status flips to non-running (see `findByIdAndUpdate` in
   * `index.ts`). For the latter, there's a brief window between
   * in-memory removal and Mongo write where a runId can't be
   * resolved — auth correctly returns 404, which matches "this run
   * is gone" semantics. Tightening to "TestRun stub written at run
   * start" is a lifecycle change tracked separately. */
  workspaceId: string
  /** App user identifier (typically email) for the principal who
   * triggered this run. Threaded into Langfuse as `userId` so cost
   * and token analytics group by user. Empty string for scheduler
   * runs where there is no end user — Langfuse omits the userId
   * field rather than reporting an empty one. */
  userId: string
  /** Stable user id (NOT the email) of the principal who triggered this
   * run. Distinct from `userId` above: that one is the email
   * kept for Langfuse; this is the regex-safe Better Auth id persisted
   * to `TestRun` + `RunMetrics` at finalize as the durable per-user
   * spend attribution key (an email would be silently dropped by the
   * usage map-key guard). Empty string for automated runs with no human
   * trigger — the finalize write is skipped, leaving the field absent so
   * S4 buckets those under `system`. */
  triggeredByUserId: string
  /** True once the run's final cost is saved on its `RunMetrics` and set on
   * `progress.costCents` (ADR 0039). A run is marked finished a moment
   * before that, and the run view reads this live object directly, so
   * until then a finished run's view carries no cost rather than the
   * in-progress figure. See {@link finishedRunView}. */
  costSettled: boolean
}

const runningTests = new Map<string, RunningTest>()

/**
 * The trace fields a finished run saves on its run metrics: the trace id
 * (`phoenixTraceId`, a legacy name for the tool-neutral OpenTelemetry id)
 * and the id of the tracing tool that got the trace. Both or neither: a
 * trace id with no tool would link to whatever tool is on later, and a
 * tool with no trace id has nothing to link to.
 *
 * The tool is the one the run's top span went to, captured when the span
 * ended (`toolIdOf`), not the one on now: the settings can change on the
 * Observability page between the span ending and this being saved.
 */
export function traceRefFor(
  observability: Pick<ObservabilityProvider, 'traceIdOf' | 'toolIdOf'>,
  trace: TraceHandle | null,
): { phoenixTraceId?: string; traceTool?: string } {
  const traceId = observability.traceIdOf(trace)
  const tool = observability.toolIdOf(trace)
  return traceId && tool ? { phoenixTraceId: traceId, traceTool: tool } : {}
}

/**
 * The view of an in-memory run that callers may read.
 *
 * A finished run's `costCents` means its final cost, the figure on its
 * `RunMetrics`. The status flips to finished before that figure is saved,
 * in the run's `finally`, so for that short window the live object still
 * holds the in-progress figure. Publishing the status later would not
 * help: the view reads the live object, not the published updates. So the
 * cost is left out until it is settled, and a caller that needs it waits
 * for it to appear.
 */
export function finishedRunView(progress: TestRunProgress, costSettled: boolean): TestRunProgress {
  const finished = progress.status === 'completed' || progress.status === 'failed' || progress.status === 'cancelled'
  if (!finished || costSettled) return progress
  const { costCents: _unsettled, ...rest } = progress
  void _unsettled
  return rest
}

/**
 * The plain reason a failed run gives, when its failure is one a person can
 * act on: the account may not spend, the AI supplier refused or did not
 * answer the planning call, a browser action took longer than the run's
 * limit, or the app showed a setup or error page in place of the app. Null
 * for any other failure, which keeps its
 * technical message out of what the run page shows. One check, so a new
 * kind of explainable failure is added here and nowhere else.
 */
/** An error's type, a fixed word the code chose, for a debug line. Its
 * message can quote a supplier or the AI, so it never goes in the run log
 * at any level. */
function errorKindOf(err: unknown): string {
  return err instanceof Error && /^[A-Za-z]+$/.test(err.name) ? err.name : 'Error'
}

/** An error's own text, kept on the run's trace span only, never in the run
 * log, which everyone who can open the run reads. */
function keepErrorOffTheLog(event: string, err: unknown): void {
  otelTrace.getActiveSpan()?.addEvent(event, { error: (err instanceof Error ? err.message : String(err)).slice(0, 2000) })
}

/** A line's words, from the arguments a review's logger was handed after
 * its message (`logRunLine` puts them sixth), so a review's "skipped" line
 * keeps its stage and result on the way through the stage's logger. */
/** A forwarded log call's details: its first extra argument, when text. */
export function detailsOf(rest: readonly unknown[]): string | undefined {
  return typeof rest[0] === 'string' ? rest[0] : undefined
}

export function wordsOf(rest: readonly unknown[]): RunLogWords | undefined {
  const words = rest[3]
  return words && typeof words === 'object' && 'stage' in words && 'result' in words ? words as RunLogWords : undefined
}

/**
 * A review stage that failed: one line saying it was skipped, why and what
 * it means, with what the AI supplier said under it (`skippedWhyOf`).
 * Never throws: a review never stops the run.
 */
export function sayReviewSkipped(
  logTo: (level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: string, agent?: undefined, modelSpec?: undefined, words?: RunLogWords) => void,
  kind: string,
  err: unknown,
): void {
  logTo('debug', `A review failed (${errorKindOf(err)})`)
  logRunLine(logTo, 'warn', reviewSkippedParts(kind, skippedWhyOf(err)))
}

/** A review stage's first or last line. One that failed ends with
 * `sayReviewSkipped` instead. Nothing when reviews are turned off, since
 * the stage then never runs. */
export function sayReviewEdge(
  logTo: (level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: string, agent?: undefined, modelSpec?: undefined, words?: RunLogWords) => void,
  kind: string,
  edge: 'started' | 'done',
): void {
  if (!parseAuditorEnabled(process.env.AUDITOR_ENABLED)) return
  logRunLine(logTo, 'info', reviewEdgeParts(kind, edge))
}

/** Learning from the run that didn't happen: one line, with what the AI
 * supplier said under it. The run's results don't change. */
function logLearningSkipped(progress: TestRunProgress, err: unknown, partial = false): void {
  log(progress, 'debug', `Learning from the run failed (${errorKindOf(err)})`)
  logRunLine((level, message, ...rest) => log(progress, level, message, ...rest), 'warn', learningSkippedParts(skippedWhyOf(err), partial))
}

/**
 * A run's progress callback, gated: until `tellEnd`, callers hear the run as
 * still running, whatever its status, so none saves or reports it finished
 * early. `tellEnd` tells its end once, awaited; after it, `live` is quiet.
 */
export function runEndGate(onProgress: ProgressCallback): {
  live: ProgressCallback
  tellEnd: (progress: TestRunProgress) => Promise<void>
} {
  let endTold = false
  return {
    live: (p) => {
      if (endTold) return
      return onProgress(p.status === 'running' ? p : { ...p, status: 'running' })
    },
    tellEnd: async (p) => {
      endTold = true
      await onProgress(p)
    },
  }
}

/**
 * A run's one save at its end, then its reports. A save that fails ends
 * the run failed, on a stopped line with a fixed reason, tries once more to
 * save it as failed, and sends no report. Its error's text is debug.
 * Returns whether the end was saved.
 */
export async function saveRunEnd(progress: TestRunProgress, deps: {
  tellEnd: (progress: TestRunProgress) => Promise<void>
  sayLine: (level: 'info' | 'warn' | 'error', message: string, details?: undefined, agent?: undefined, modelSpec?: undefined, words?: RunLogWords) => void
  debug: (message: string) => void
  reports: ReadonlyArray<() => Promise<void>>
}): Promise<boolean> {
  try {
    await deps.tellEnd(progress)
  } catch (err) {
    deps.debug(`Saving the run's end failed (${errorKindOf(err)})`)
    progress.status = 'failed'
    progress.errorReason = RESULTS_NOT_SAVED_REASON
    logRunLine(deps.sayLine, 'error', runStoppedParts(RESULTS_NOT_SAVED_REASON))
    await deps.tellEnd(progress).catch((again) => deps.debug(`Saving the run as failed failed too (${errorKindOf(again)})`))
    return false
  }
  for (const report of deps.reports) await report()
  return true
}

/**
 * The last line of a run that stopped: its reason in fixed words, when the
 * run can explain it, else fixed words saying it stopped unexpectedly. The
 * error's own text goes to debug: it can quote anything.
 */
function logRunStopped(progress: TestRunProgress, err: unknown): void {
  log(progress, 'debug', `Test run failed (${errorKindOf(err)})`)
  keepErrorOffTheLog('run.failed', err)
  // A model this install can't use says which, and where to pick another.
  const reason = runFailureReason(err) ?? (err instanceof ModelUnavailableError ? err.message : undefined)
  logRunLine((level, message, ...rest) => log(progress, level, message, ...rest), 'error', runStoppedParts(reason))
}

export function runFailureReason(err: unknown): string | null {
  if (isSpendingRefusal(err)) return err.upgradeHint ? `${err.message} ${err.upgradeHint}` : err.message
  if (err instanceof PlanningFailedError) return err.message
  // The planner or the generator found a setup or error page in place of the app.
  if (err instanceof AppUnavailableError) return err.message
  // A browser action ran past the run's limit while planning or writing.
  if (err instanceof BrowserStepTooSlowError) return err.message
  // A suite set up in a way that can't run yet, refused before it ran.
  if (err instanceof SuiteNotRunnableError) return err.message
  // A test saved with the file OttoTester keeps for itself.
  if (err instanceof ReservedSpecFileError) return err.message
  // A test saved with a file outside the tests folder.
  if (err instanceof UnsafeSpecFileError) return err.message
  return null
}

/**
 * The run's data environment for a Playwright subprocess: the credential
 * keys plus each role's sign-in settings, the run's identity, and the run
 * token and server address that `readData` and the hand-on helper call
 * back with. The one builder: the run step extends it with its reporter
 * keys, and the generator's exploration setup adds its own pass (ADR 0041),
 * so the two never sign in or read data differently.
 */
async function buildRunDataEnv(opts: {
  agentAuthEnv: Record<string, string>
  credentials: import('@server/db/models/TestData.js').ICredential[]
  runId: string
  workspaceId: string
  variantId: string
  /** The run's Test Data mode. "All rows" pins row 0, below. */
  testDataMode?: string
  /** The variant's address and the one this run opens. `appUrl` reads the
   * run's, and a sign-in address under the variant's opens under it. */
  addresses: RunAddresses
  logPlans: (msg: string) => void
}): Promise<Record<string, string>> {
  const env: Record<string, string> = { ...opts.agentAuthEnv }
  // Each curated sign-in helper's discovered entry address into
  // AUTH_<ROLE>_LOGIN_URL, set only when absent so an operator-typed
  // address wins; then each role's ordered sign-in route plan into
  // AUTH_<ROLE>_SIGNIN_PLAN, over the resolved address. The plan is logged
  // by route type and source, never a full URL.
  const fixturePlans = await getFixturePlans(opts.variantId)
  applyFixtureLoginUrls(env, fixturePlans, opts.addresses)
  applySignInRoutePlans(env, opts.credentials, fixturePlans, opts.logPlans, opts.addresses)
  if (opts.addresses.run) env[APP_URL_ENV] = opts.addresses.run
  env.OTTOTESTER_RUN_ID = opts.runId
  env.OTTOTESTER_WORKSPACE_ID = opts.workspaceId
  env.OTTOTESTER_VARIANT_ID = opts.variantId
  // A reference per one-time-code secret, which the test's code helper
  // sends to get codes from the server; never the secret itself.
  applySignInRefs(env, opts.runId, opts.workspaceId)
  // The per-run bearer token, stamped at run creation, and the server the
  // subprocess calls back. Read through the dedicated finder, since the
  // token is left out of every other read. Without a token, a call back
  // fails loudly in the subprocess rather than with a silent 401.
  const subprocessToken = await runRepo.findSubprocessTokenForRun(opts.runId)
  if (subprocessToken) {
    env.OTTOTESTER_RUN_TOKEN = subprocessToken
    // With the fence on, the run-key routes' own loopback port: test code
    // is refused every other port the server listens on.
    env.OTTOTESTER_BACKEND_URL = testBackendUrl()
  }
  // The largest download the scan route checks, so a test refuses a bigger
  // file before reading it into memory. The route refuses one too.
  env[DOWNLOAD_CHECK_LIMIT_ENV] = String(downloadCheckLimitBytes())
  // In "all rows" mode a pass runs as row 0, so `readData` returns row 0
  // untouched; without it a single-use binding would claim row 0, breaking
  // that mode's "no row is used up" promise. The per-row loop sets its own
  // index over this. Single-row mode leaves it out, so `readData` claims
  // one row.
  if (opts.testDataMode === 'all-rows') env.OTTOTESTER_DATA_ROW_INDEX = '0'
  return env
}

/** `text` as the run log may hold it: the run's secrets as `***` wherever
 * they appear, and the server's own folders taken out of its paths
 * (`trimServerPaths`), so a file reads from the run's folder. Sign-in
 * usernames are shown, since a test's result can depend on which username
 * signed in. The one rule `log()` applies to every line, for the saved log
 * and the live stream alike, and the run's saved reason gets it too. */
export function maskForRunLog(text: string, run: Pick<RunningTest, 'bearers' | 'runDir'> | undefined): string {
  if (!run) return trimServerPaths(text, undefined)
  return trimServerPaths(sanitizeBearers(text, run.bearers), run.runDir)
}

/** A line's words as the run log may hold them: its test and step words
 * masked by the same rule as its text (`maskForRunLog`), and the stage and
 * result, which are fixed words, as they are. */
export function maskWordsForRunLog(
  words: RunLogWords | undefined,
  run: Pick<RunningTest, 'bearers' | 'runDir'> | undefined,
): RunLogWords | undefined {
  if (!words) return undefined
  return {
    ...words,
    ...(words.test !== undefined ? { test: maskForRunLog(words.test, run) } : {}),
    ...(words.stepWords !== undefined ? { stepWords: maskForRunLog(words.stepWords, run) } : {}),
  }
}

/** The run's server-only debug file, beside the agents' own, in the run
 * folder: never uploaded, and git-ignored as every `*.log` is. Before the
 * run has a folder, the text goes on the trace instead. */
const RUN_DEBUG_FILE = 'run-debug.log'

export function keepForServerDebug(runningTest: Pick<RunningTest, 'runDir'> | undefined, label: string, text: string): void {
  try {
    if (runningTest?.runDir) {
      writeFileInFolder(runningTest.runDir, RUN_DEBUG_FILE, `[${new Date().toISOString()}] ${label}\n${text}\n\n`, { append: true })
      return
    }
  } catch {
    // Falls through to the trace.
  }
  otelTrace.getActiveSpan()?.addEvent('run.debug', { label: label.slice(0, 500), text: text.slice(0, 2000) })
}

function log(
  progress: TestRunProgress,
  level: 'info' | 'warn' | 'error' | 'debug',
  message: string,
  details?: string,
  /** Explicit agent-tag override. When omitted, the tag is
   * derived from `progress.phase`. Passed by call sites for the two
   * agents that run *inside* another phase — the `auditor` and `rag`
   * hint retrieval — which the coarse `progress.phase` cannot
   * express. See `resolveLogAgent`. */
  agentOverride?: LogAgent,
  /** LLM model spec (`provider:model`) the row pertains to. Stamped
   * on the per-phase "Using <model>" announcements so operators can
   * see which model each agent ran on directly from the activity
   * log. Optional — most log rows aren't about an LLM call. Field
   * name mirrors `TokenTracker.modelSpec` (and avoids the Mongoose
   * `Document.model` collision on the persisted row). */
  modelSpec?: string,
  /** The line's stage and result words, when `logRunLine` built it. Its
   * test and step words are masked like the text. */
  words?: RunLogWords,
) {
  // Sanitize before persist + before push into progress.logs (which
  // is what gets shipped via the WebSocket broadcast). One redaction
  // point covers every channel that surfaces this log entry.
  const runningTest = runningTests.get(progress.runId)
  const workspaceId = runningTest?.workspaceId
  const sanitizedMessage = maskForRunLog(message, runningTest)
  const maskedDetails = details ? maskForRunLog(details, runningTest) : details
  // A debug row's details are raw diagnostics, such as an error's own
  // words: they go to the run's server-only debug file, never the saved
  // run log or the live view (ADR 0048).
  if (level === 'debug' && maskedDetails) keepForServerDebug(runningTest, sanitizedMessage, maskedDetails)
  const sanitizedDetails = level === 'debug' ? undefined : maskedDetails
  const sanitizedWords = maskWordsForRunLog(words, runningTest)
  // Agent attribution: an explicit override wins, otherwise the
  // tag is derived from the run's current phase at this single choke
  // point — so every channel (in-memory progress.logs → WS broadcast,
  // and the durable TestRunLog row) carries the same tag. The override
  // covers the auditor + RAG retrieval, which run inside another phase
  // and so can't be attributed from `progress.phase` alone.
  const agent = resolveLogAgent(agentOverride, progress.phase)
  const entry: TestLog = {
    timestamp: new Date(),
    level,
    message: sanitizedMessage,
    details: sanitizedDetails,
    agent,
    ...(modelSpec ? { modelSpec } : {}),
    ...(sanitizedWords ? { words: sanitizedWords } : {}),
  }
  // The one place a run's log grows, and it only ever grows: never assign,
  // splice, trim or reorder `progress.logs`. A line's place in it is its
  // number, which the live view sends each socket from
  // (`liveProgressFrom`) and the page merges by (`mergeLiveLogs`).
  // Changing a line's place would make a page miss or repeat lines.
  // `runLogAppendOnly.test.ts` fails on any other write.
  progress.logs.push(entry)
  // Skip Mongo persistence when workspaceId is missing rather than
  // passing '' — TestRunLog.workspaceId is `required: true` so the
  // empty string would fail Mongoose validation on every log line
  // (spamming the .catch and silently dropping persistence).
  // The in-memory `progress.logs` push above still happens, so the
  // WebSocket broadcast still surfaces the line; only the durable
  // record is skipped. With current code paths
  // (startTestRun populates runningTest.workspaceId synchronously
  // before any log() call), this branch should never fire — but
  // logs the skip so a future regression is visible.
  if (!workspaceId) {
    console.warn(
      `[orchestrator.log] no workspaceId for run ${progress.runId}; skipping TestRunLog persistence (in-memory + WS broadcast still fire)`,
    )
    return
  }
  // Fire-and-forget the persistence — a transient Mongo failure
  // shouldn't tear down the in-progress run. .catch logs to console
  // so the silent-failure trail is visible if the schema changes
  // again or the connection blips.
  testRunLogRepo
    .append(progress.runId, workspaceId, level, sanitizedMessage, sanitizedDetails, agent, modelSpec, sanitizedWords)
    .catch(err => {
      console.error('[orchestrator.log] testRunLogRepo.append failed:', err)
    })
}

/** Thrown by `startTestRun` when a discover-mode run lacks the
 * required Agent Prompt. Typed so the route layer
 * can `instanceof`-check and map to a 400 — same pattern as
 * `PlanError` in `application/billing/planCapacity.ts`. A bare
 * `Error` would otherwise surface as a 500, which is the wrong
 * status for a client-correctable validation failure. */
export class AgentPromptRequiredError extends Error {
  /** HTTP status the route layer should map to. 400 — the caller's
   * payload is the problem; they can fix it and retry. */
  readonly status = 400
  /** Machine-readable code matching the field name. Mirrors
   * `PlanError.code`. */
  readonly code = 'aiInstructions-required'
  constructor() {
    super(
      'This run has no tests selected and no Agent Prompt, so there is nothing to write. ' +
      'Select the tests you want to create, or add an Agent Prompt to the run settings describing them.',
    )
    this.name = 'AgentPromptRequiredError'
  }
}

/** Generate-mode runs (not replay, not resume) require a non-empty
 * `aiInstructions` prompt. Exported so the trigger entry points
 * — the v1 + in-app run routes and the scheduler — can reject EARLY with a
 * clean error: they `void startTestRun(...)` (fire-and-forget), which would
 * otherwise swallow the throw as an unhandled rejection. `startTestRun`
 * keeps calling this as the in-orchestrator backstop for any path that
 * bypasses the entry-point checks. Replay + resume are exempt (they
 * re-execute existing cases/plans rather than generating fresh ones). */
export function assertAgentPromptPresent(request: TestRunRequest, kind?: string): void {
  // "Is this a generation run?" — prefer the authoritative template `kind`
  // when the caller has it (the trigger entry points do). Inferring from
  // `testCaseIds.length` misclassifies a replay template with
  // suiteId='__all__', which `buildRunRequest` intentionally resolves to
  // `testCaseIds: []` — that would 400 a legitimate replay run.
  // The orchestrator backstop has only the request, so it falls
  // back to the testCaseIds/resumeMode heuristic (its pre-existing
  // behavior; the broader fix is the resolveTestCaseIds follow-up).
  const isGeneration =
    kind !== undefined
      ? kind === 'generation'
      : !(
          Boolean(request.testCaseIds && request.testCaseIds.length > 0) ||
          request.resumeMode === true
        )
  if (!isGeneration) return
  // A run steered by the user's explicit candidate picks
  // is exempt: the picks ARE the instruction. They no longer bypass the
  // planner; they SEED it. So a generation run
  // carrying `pickedCandidateIds` still admits with an empty prompt box,
  // and then the planner plans + live-verifies each pick. A truly empty
  // run (no picks AND no text) still throws, as before.
  if (request.pickedCandidateIds && request.pickedCandidateIds.length > 0) return
  const hasPrompt =
    typeof request.aiInstructions === 'string' && request.aiInstructions.trim().length > 0
  if (!hasPrompt) throw new AgentPromptRequiredError()
}

/** The planning-phase route decision. The orchestrator's planning
 * phase has exactly two routes:
 *
 *   - `'load-existing'` — resume mode. Don't plan; load the existing
 *     plan's test cases and run the requested phases against them.
 *   - `'plan'` — every other run, INCLUDING a run that carries picked
 *     candidates. The planner agent runs (live browser, execution-
 *     grounded), and picks SEED it as authoritative test intents.
 *
 * Extracted as a pure, exported predicate so the routing contract is
 * unit-testable without driving the whole `orchestrate` pipeline (same
 * reason `assertAgentPromptPresent` is exported). The load-bearing
 * guarantee — "picks NEVER skip the planner (only resume does)" — is
 * exactly this function returning `'plan'` whenever `skipPlanning` is
 * false, so a regression that reintroduces a pick-bypass branch turns the
 * routing test red. A `materializeOnly` route once sat between
 * these two and copied a pick's unverified doc steps into TestCases
 * without ever running the planner; that route is gone.
 *
 * `skipPlanning` is the orchestrator's own "don't run the planner" flag,
 * and the parameter name matches the call site's variable so the two
 * can't drift on a read. Today it equals resume mode (the only reason to
 * skip); if a non-resume skip reason is ever added it flows through this
 * one seam rather than a fresh branch in `orchestrate`. */
export function decidePlanningRoute(
  request: Pick<TestRunRequest, 'pickedCandidateIds' | 'aiInstructions'>,
  skipPlanning: boolean,
): 'plan' | 'load-existing' {
  if (skipPlanning) return 'load-existing'
  // Note: `request` is intentionally consulted for nothing here — the
  // presence of picks or a prompt does NOT change the route. Picks always
  // plan. The parameter is kept in the signature so the contract reads as
  // "given the request, what route?" and so a future special-case (if one
  // is ever justified) has a typed seam rather than a fresh branch buried
  // in `orchestrate`. The void below documents the deliberate non-use.
  void request
  return 'plan'
}

/**
 * The ids of the tests a run's plan saved, for "N of M written" on the
 * run's analytics: its normal tests, prerequisite tests included. Setup
 * steps (sign-in and data) are left out. `cases` is what the planner
 * returns, the cases it saved this run, so a repeat of a saved test it
 * dropped, and a saved prerequisite test it only requires, are already
 * not in it, and neither counts as planned. Each id is listed once: two
 * plan tests with one name save as one row, which comes back twice.
 */
export function plannedTestIds(cases: ReadonlyArray<Pick<TestCaseRow, '_id' | 'type'>>): string[] {
  return [...new Set(cases.filter(tc => tc.type !== 'fixture').map(tc => tc._id))]
}

/** How many of the planned tests (`plannedTestIds`) the generator wrote a
 * script for. An older test it swept in, and a sign-in step it wrote, are
 * not planned tests, so neither counts. */
export function plannedTestsWritten(plannedIds: readonly string[], writtenIds: readonly string[]): number {
  const written = new Set(writtenIds)
  return plannedIds.filter(id => written.has(id)).length
}

/** What a run saves right after planning: every case the planner returned
 * (`plannedCount`, as before), and the planned tests with their count.
 * Only a run that plans calls it, so a Resume saves no `testsPlanned`. */
export function planningCountsPatch(cases: ReadonlyArray<Pick<TestCaseRow, '_id' | 'type'>>): {
  plannedCount: number
  testsPlannedIds: string[]
  testsPlanned: number
} {
  const testsPlannedIds = plannedTestIds(cases)
  return { plannedCount: cases.length, testsPlannedIds, testsPlanned: testsPlannedIds.length }
}

/** What a run saves right after the generator: its script count, and how
 * many planned tests it wrote, only when this run planned
 * (`testsPlannedIds` set). A Resume doesn't plan, so it saves no
 * `testsWritten`, and a plan-only run never gets here, so it has
 * `testsPlanned` without `testsWritten`. */
export function generationCountsPatch(
  scriptCount: number,
  testsPlannedIds: readonly string[] | undefined,
  writtenIds: readonly string[],
): { generatedCount: number; testsWritten?: number } {
  return {
    generatedCount: scriptCount,
    ...(testsPlannedIds ? { testsWritten: plannedTestsWritten(testsPlannedIds, writtenIds) } : {}),
  }
}

export async function startTestRun(
  request: TestRunRequest,
  browserConfig: playwright.BrowserConfig,
  onProgress: ProgressCallback,
  /** Workspace this run belongs to. Resolved at the route layer
   * (POST /api/runs has resolveStartRunWorkspace + requireWorkspaceMember
   * by the time it gets here) and threaded through synchronously so
   * the WebSocket auth check can read it the instant the frontend
   * opens its subscription — fixes a race where
   * the WS handshake landed before executeTestRun's first await
   * resolved, found workspaceId='', and closed with 1008. */
  workspaceId: string,
  /** App user identifier (typically email) for cost/token attribution
   * in Langfuse. Pass empty string for scheduler runs — Langfuse
   * receives no userId and the trace is unattributed. */
  userId: string = '',
  /** Stable user id (NOT the email) of the triggering principal, for
   * durable per-user spend attribution. Mirrors `userId`
   * above but carries the regex-safe Better Auth id, persisted to
   * `TestRun` + `RunMetrics` at finalize. Empty string for automated
   * runs (scheduler / CI / pipeline / PAT) — the finalize write is
   * skipped, so the field stays absent and S4 buckets those as
   * `system`. Kept as a distinct trailing param so the existing `userId`
   * (email → Langfuse) is left untouched. */
  triggeredByUserId: string = '',
): Promise<string> {
  const runId = request.id || uuid()

  // ── Agent Prompt gate ──
  // A generate-mode run (no `testCaseIds`, not in resume mode) MUST
  // carry a non-empty `aiInstructions`. After Slice 1 removed the
  // Categories input filter, the Agent Prompt is the planner's sole
  // user-authored steering signal — without it, the planner has only
  // the scanned app context to work from, which produces poor or
  // generic plans.
  //
  // Enforcement layers:
  //   1. UI: a non-blocking "Needs prompt" badge + inline dialog note
  //      (Save still allowed — drafts are first-class).
  //   2. Trigger entry points (v1 + in-app run routes, scheduler) call
  //      `assertAgentPromptPresent` BEFORE dispatch so the caller gets a
  //      clean 400 / the scheduled run is skipped with a reason.
  //   3. THIS backstop — the entry points `void startTestRun(...)`, and
  //      any future path that bypasses them still can't run a prompt-less
  //      generation. Throws `AgentPromptRequiredError` (typed, status 400).
  //
  // Replay and resume runs are exempt (see the guard).
  assertAgentPromptPresent(request)

  // ── Admission gate ──
  // Plan-capacity + per-org concurrency check, run synchronously
  // BEFORE the run is registered or `executeTestRun` is dispatched.
  // The HTTP trigger routes (`POST /api/runs`, `POST /api/v1/runs`)
  // and the schedule dispatcher all call `admitRun` themselves
  // before they pre-create the `TestRun` row — so a rejected run
  // never produces a row and "admission-rejections do not count"
  // holds. This call is the defense-in-depth seam: a future
  // trigger path that forgets to call `admitRun` is still caught
  // here, before any `runningTests.set` / `executeTestRun`. A thrown
  // `PlanError` propagates out of `startTestRun` to the caller, which
  // maps it to a 402 / 429 — no in-memory state, no DB row, nothing
  // to clean up.
  const admission = await admitRun(workspaceId, runKindFromTestCaseIds(request.testCaseIds))

  // ── AI-credit replay suppression. An exhausted org's
  // authoring run was already refused by `admitRun` (402); its REPLAY is
  // admitted but must run with zero billable LLM. Stamp the central flag
  // AND force `healOnFailure = false` here, once, at admission — before
  // the run executes and before `runningTest.request` (the same object)
  // is threaded into `executeTestRun`. The flag gates the auditor +
  // residual-hint extractor + hint retrieval; `healOnFailure = false` is
  // the clean lever for BOTH heal gates (the orchestrator's `runHeals`
  // and `runHealLoop`'s own `ctx.request.healOnFailure` check), which read
  // that field directly.
  if (admission.billableLlmDisabled) {
    request.billableLlmDisabled = true
    request.healOnFailure = false
  }

  const progress: TestRunProgress = {
    runId,
    status: 'running',
    progress: 0,
    results: [],
    logs: [],
  }

  const runningTest: RunningTest = {
    id: runId,
    request,
    progress,
    cancelled: false,
    // Populated once the variant id is resolved inside executeTestRun.
    // Empty until then makes the log-sanitizer a no-op for any early
    // log calls (none today, but defensive against future reordering).
    bearers: [],
    // Set here synchronously so the WS auth resolver can read it the
    // instant the frontend opens /ws?runId=. The variant lookup inside
    // executeTestRun re-derives this and asserts they agree (defense
    // in depth against a future caller passing a wrong workspaceId).
    workspaceId,
    userId,
    triggeredByUserId,
    costSettled: false,
  }

  runningTests.set(runId, runningTest)

  const { live, tellEnd } = runEndGate(onProgress)
  executeTestRun(runningTest, browserConfig, live, tellEnd).catch(async (error) => {
    progress.status = 'failed'
    logRunStopped(progress, error)
    await tellEnd(progress).catch((err) => console.error(`[orchestrator] Couldn't save run ${runId}'s end: ${err instanceof Error ? err.message : String(err)}`))
  }).finally(async () => {
    // Usually given back already by the run's own cleanup; this catches a
    // run that failed in setup, before that cleanup was reached.
    await runningTest.runUser?.release().catch((err) => console.error(`[orchestrator] Couldn't give back run ${runId}'s user: ${err instanceof Error ? err.message : String(err)}`))
    runningTests.delete(runId)
  })

  return runId
}

export function cancelTestRun(runId: string): boolean {
  const runningTest = runningTests.get(runId)
  if (runningTest) {
    runningTest.cancelled = true
    runningTest.progress.status = 'cancelled'
    logRunLine((level, message, ...rest) => log(runningTest.progress, level, message, ...rest), 'warn', runCanceledParts())
    return true
  }
  return false
}

export function getRunningTests(): string[] {
  return Array.from(runningTests.keys())
}

/** Look up the workspace a run belongs to, from in-memory state.
 * Returns `null` for runs we don't currently know about — callers
 * should fall back to the Mongo TestRun doc (written on completion)
 * for finished runs. Used by the route-layer auth resolver to gate
 * /api/runs/:runId/... endpoints by workspace membership. */
export function getRunWorkspaceId(runId: string): string | null {
  const rt = runningTests.get(runId)
  return rt?.workspaceId || null
}

/** List run IDs whose workspace is in `allowedWorkspaceIds`. Powers
 * `GET /api/workspaces/:wid/test-runs/active`, which passes the one
 * workspace the caller is a member of. Empty list when no in-memory
 * runs match. */
export function getRunningTestsInWorkspaces(allowedWorkspaceIds: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (const rt of runningTests.values()) {
    if (rt.workspaceId && allowedWorkspaceIds.has(rt.workspaceId)) {
      out.push(rt.id)
    }
  }
  return out
}

/**
 * Live progress for a run. Returns the in-memory progress while the run is
 * active; once it has left memory (completed, or after a server restart),
 * falls back to the PERSISTED run mapped back to the progress shape.
 *
 * This once returned `undefined` for any finished run, so
 * `GET /api/runs/:runId` 404'd and the results page hung on "Loading…" — most
 * visibly for a plan/generate-only run, which also never writes an execution
 * summary. The fallback gives the live view and the results page ONE source.
 * `workspaceId` (the route already resolved it) scopes the persisted read; if
 * absent, only the in-memory lookup runs (back-compat for any caller without
 * a workspace).
 */
export async function getTestProgress(
  runId: string,
  workspaceId?: string,
): Promise<TestRunProgress | undefined> {
  const inMemory = runningTests.get(runId)
  if (inMemory) return finishedRunView(inMemory.progress, inMemory.costSettled)
  if (!workspaceId) return undefined
  const run = await runRepo.findOneByIdInWorkspace(runId, workspaceId)
  return run ? persistedRunToProgress(run, await savedRunCostCents(runId)) : undefined
}

/** A finished run's cost, read from its `RunMetrics`, the one record that
 * owns it (ADR 0039). Undefined when the run has none yet, or the read
 * fails: a missing cost must not stop the run from being served. */
async function savedRunCostCents(runId: string): Promise<number | undefined> {
  try {
    return (await getMetricsRepository().findRunMetricsByRunId(runId))?.totalCostCents
  } catch {
    return undefined
  }
}

/** Map a persisted run back to the streamed `TestRunProgress` shape so a
 * completed run that has left memory still serves on `GET /api/runs/:runId`.
 * Logs are omitted — they live in their own collection and the run
 * summary surfaces (the only consumers of this fallback) read status /
 * summary / ranPhases / planned+generated counts, not the log stream.
 * The tests that may have left data but have no result row come along
 * too, so a page that reconnects after the run still counts them. */
export function persistedRunToProgress(
  run: NonNullable<Awaited<ReturnType<typeof runRepo.findOneByIdInWorkspace>>>,
  costCents: number | undefined,
): TestRunProgress {
  const status: TestRunProgress['status'] =
    run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled'
      ? run.status
      : 'running'
  return {
    runId: String(run._id),
    status,
    progress: status === 'running' ? 0 : 100,
    results: (run.results ?? []) as unknown as TestRunProgress['results'],
    logs: [],
    summary: run.summary,
    costCents,
    ranPhases: run.ranPhases,
    plannedCount: run.plannedCount,
    generatedCount: run.generatedCount,
    errorReason: run.errorReason,
    ...(run.cleanupWithoutResult?.length ? { cleanupWithoutResult: run.cleanupWithoutResult } : {}),
    ...(run.rowReports?.length ? { rowReports: run.rowReports } : {}),
  }
}

// ── Pipeline execution ─────────────────────────────────────────

/** Re-serialize Mongo state into the run's worktree and commit the diff
 * with the phase author. Empty diffs produce no commit. Git
 * failures fail fast — the run aborts. */
async function safeCommitPhase(
  handle: import('@server/infrastructure/git/appRepo.js').AppRepoHandle,
  phase: 'planner' | 'generator' | 'executor' | 'healer',
  progress: TestRunProgress,
): Promise<void> {
  const result = await appRepo.commitPhase({ handle, phase })
  if (result.committed && result.sha) {
    log(progress, 'debug', `${phase} phase committed (${result.sha.slice(0, 8)})`)
  }
}

async function executeTestRun(
  runningTest: RunningTest,
  browserConfig: playwright.BrowserConfig,
  onProgress: ProgressCallback,
  tellEnd: (progress: TestRunProgress) => Promise<void>,
): Promise<void> {
  const { request, progress } = runningTest
  const isAiMode = !request.testCaseIds?.length
  /** The run's kind, by the one rule: a request that names no tests plans
   * and writes them. Recorded on the run (beside `ranPhases`) and on every
   * analytics record, so the Runs list and Reports name it alike. */
  const runType: RunType = isAiMode ? 'discovery' : 'replay'
  // Saved before any setup step, so a run that fails during setup still
  // says what kind it was instead of reading as a run from before kinds
  // were recorded. Best-effort, like the phase stamp below: a metadata
  // write must not fail the run.
  void runRepo.updateRunStatus(runningTest.id, { runType }).catch((err) => {
    log(progress, 'debug', `Failed to stamp runType`, String(err instanceof Error ? err.message : String(err)))
  })
  /** This run's log, for `logRunLine`: a line's words reach the row. */
  const sayLine: RunLog = (level, message, ...rest) =>
    log(progress, level, message, ...rest)
  /** The run's last lines: its counts, as saved, then the stopped line of
   * a run that failed, so the counts never read as a run that ended well.
   * A canceled run says so where it's canceled. */
  /** What a run that stopped on an error stopped on, for its last line. */
  let stoppedOn: { err: unknown } | undefined
  /** Reports of the run's end (alerts), sent only once its end is saved. */
  const afterSave: Array<() => Promise<void>> = []
  /**
   * The run's end, once, after everything else: its last lines, then its
   * one save, awaited, then its reports. The last lines are its counts, as
   * saved, then the stopped line of a run that failed. A save that fails
   * ends the run failed, on a stopped line saying so, and sends no report.
   */
  const endRun = async (): Promise<void> => {
    if (progress.status === 'completed' || progress.status === 'failed') {
      sayFinalCounts()
      if (stoppedOn) logRunStopped(progress, stoppedOn.err)
      else if (progress.status === 'failed') logRunLine(sayLine, 'error', runStoppedParts(progress.errorReason))
    }
    await saveRunEnd(progress, { tellEnd, sayLine, debug: (message) => log(progress, 'debug', message), reports: afterSave })
  }
  /** The finish stage's first line, once, wherever the run ends. */
  let finishStartSaid = false
  const sayFinishStarted = (): void => {
    if (finishStartSaid) return
    finishStartSaid = true
    logRunLine(sayLine, 'info', finishStartedParts())
  }
  /** The run's counts, as saved, once: on a run that ends well, and before
   * the stopped line of one that stops on an error. */
  let finalCountsSaid = false
  const sayFinalCounts = (): void => {
    if (finalCountsSaid) return
    finalCountsSaid = true
    sayFinishStarted()
    logRunLine(sayLine, 'info', finishDoneParts(progress.summary ?? savedCounts(progress.results)))
  }

  // BI rollup: orchestrator-view start time. Captured
  // here (not from the TestRun document's createdAt) so it reflects
  // when this orchestrator actually began work — not when the run
  // request was first queued. Paired with `completedAt = new Date()`
  // at finalize to produce `runMetrics.pipelineWallMs`.
  const runStartedAt = new Date()

  let mcpTestCases: TestCaseRow[] = []
  // The tests this run's plan saved (`plannedTestIds`), so the count of
  // them the generator wrote can be saved after it. Unset on a run that
  // doesn't plan, such as a Resume, which then saves neither count.
  let testsPlannedIds: string[] | undefined
  let replayScriptIdByName: Map<string, string> = new Map()
  // The same scripts by their results' key (`resultKeyOf`), filled at the
  // same places: what the run's manifest and the health write go by.
  let replayScriptIdByKey: Map<string, string> = new Map()
  // Hoisted to function scope so the run-end finalize path can
  // read accumulated token usage even after the inner `if (isAiMode)`
  // block exits. Always instantiated — suite/replay mode just produces
  // an empty tracker (no LLM calls), which summarizes to `costCents: 0`.
  const tokenTracker = new TokenTracker()
  const variantId = request.variant.id
    || `auto-${Buffer.from(request.variant.baseUrl).toString('base64').slice(0, 12)}`

  // Resolve workspaceId from the variant once. Every downstream call
  // (hints, repos, agents) gets it via the AgentContext.
  // Variants no longer carry applicationDomain/applicationUsageContext
  // top-level — those are canonical on the parent Application doc and
  // the scan's per-URL audit trail (variant.scan.*) feeds the
  // auto-promote helper. Pull workspaceId + scan + baseUrl here; the
  // Application read below sources applicationDomain / usageContext /
  // applicationSummary. The user-authored Agent Prompt is the
  // exception — it lives on the Variant (`aiInstructions`), pulled
  // here in the same select.
  const variantDoc = await variantRepo.findRunSetupById(variantId)
  if (!variantDoc?.workspaceId) {
    throw new Error(`Variant ${variantId} has no workspaceId — boot migration may not have run`)
  }
  // Guard against a caller passing a variantId from one Application
  // and an applicationId from a different Application. We trust the
  // variant for workspace resolution, and use request.applicationId
  // for the Application-doc read and per-app git repo below — those
  // must agree, otherwise the run would read/promote context against
  // the wrong app and materialize against the wrong repo. Assert and
  // fail rather than silently swap so the caller bug surfaces.
  if (String(variantDoc.applicationId) !== String(request.applicationId)) {
    throw new Error(
      `applicationId mismatch: request says ${request.applicationId} but variant ${variantId} belongs to ${variantDoc.applicationId}`
    )
  }
  const workspaceId = variantDoc.workspaceId

  // Read the canonical app-context fields from the Application doc.
  // One Application read here is reused below for the friendly
  // Langfuse label too. Agents see whatever is currently on the
  // Application — manual edits win, scan auto-promotes only fill
  // empty fields (see autoPromoteAppContextToApplication).
  const applicationDoc = await Application.findById(request.applicationId)
    .select('name applicationSummary applicationDomain applicationUsageContext referenceDocs')
    .lean<{
      name?: string
      applicationSummary?: string
      applicationDomain?: string
      applicationUsageContext?: string
      // Reference docs. `text` feeds the legacy raw-injection path
      // (kill switch off); `backgroundContext` + `id` feed the
      // RAG augmentation path. The remaining
      // IReferenceDoc audit fields stay on the schema for the UI
      // but the augmentation helper doesn't need them.
      referenceDocs?: Array<{
        id: string
        filename: string
        text: string
        backgroundContext?: string | null
      }>
    }>()
  let variantApplicationSummary = applicationDoc?.applicationSummary || ''
  let variantApplicationDomain = applicationDoc?.applicationDomain || ''
  let variantApplicationUsageContext = applicationDoc?.applicationUsageContext || ''
  // User-authored Agent Prompt. Lives on the Variant doc, not
  // the Application — distinct from applicationDomain/usageContext
  // which are app-wide. Threaded into healer + analyzer phases so
  // they can suppress heals/hints that contradict user intent.
  const variantAgentPromptText = ((variantDoc as { aiInstructions?: string } | null)?.aiInstructions || '').trim() || undefined

  // Resolve orgId from the workspace + the org's effective per-agent
  // model selection ONCE. Resolved up here —
  // ahead of the application-context backfill below — so BOTH the
  // backfill's scanner call and the in-run agents honor the org's
  // `'org'` model tier through the same shared seam. orgId also feeds
  // the per-phase iteration budget resolver. One DB
  // resolution per run. Empty map when the org/plan sets no model → the
  // chain degrades to AppSettings → env → hardcoded (no behavior change).
  const workspaceDoc = await Workspace.findById(workspaceId).select('orgId').lean()
  if (!workspaceDoc?.orgId) {
    throw new Error(`Workspace ${workspaceId} has no orgId — data integrity bug`)
  }
  const orgId = workspaceDoc.orgId
  const orgAgentModels = await entitlement().allowedModelsForOrg(orgId)

  // Lazy backfill. Apps that pre-date the application-context feature
  // (or whose variants were created before rescan auto-promote landed)
  // may have empty Application context fields but a usable scan cached
  // on the variant. Best-effort one-shot LLM call here saves a full
  // re-scan; failure proceeds with empty fields and agents fall back
  // to their generic openers. Promotion writes to the Application
  // (NOT the variant) so the canonical copy is in the right place
  // from this point forward. Auto-promote's empty-only rule means
  // a manual edit between this read and the write would be respected.
  if (
    !variantApplicationSummary &&
    !variantApplicationDomain &&
    !variantApplicationUsageContext &&
    variantDoc.scan && !variantDoc.scan.scanLimited
  ) {
    try {
      const inferred = await inferUsageContextFromScan(variantDoc.scan, variantDoc.baseUrl, { orgId }, orgAgentModels, tokenTracker.asUsageSink())
      const promoteResult = await autoPromoteAppContextToApplication(request.applicationId, {
        applicationSummary: variantDoc.scan.applicationSummary,
        applicationDomain: inferred.applicationDomain,
        applicationUsageContext: inferred.applicationUsageContext,
      })
      if (promoteResult.anyPromoted) {
        // Re-read what was actually written so the AgentContext reflects
        // post-promote state (won't include fields where another writer
        // raced in with a non-empty value between read and write).
        const refreshed = await Application.findById(request.applicationId)
          .select('applicationSummary applicationDomain applicationUsageContext')
          .lean<{ applicationSummary?: string; applicationDomain?: string; applicationUsageContext?: string }>()
        variantApplicationSummary = refreshed?.applicationSummary || ''
        variantApplicationDomain = refreshed?.applicationDomain || ''
        variantApplicationUsageContext = refreshed?.applicationUsageContext || ''
      }
    } catch (err) {
      // Non-fatal — agents fall back to generic openers.
      console.warn(`[orchestrator] application-context backfill inference failed for variant ${variantId}:`, err)
    }
  }


  // Per-app git repo + worktree per run. Replaces the
  // old `tmp/runs/<runId>/` ad-hoc folder. The worktree path becomes
  // the runDir for the rest of the pipeline; finalize/abandon below
  // moves artifacts to the persistent runs/<variant>/<runId>/ path
  // and cleans the worktree per retention policy.
  // The run's own system user, from before its first spec or browser to
  // its end (`reserveRunUser`): every launch below starts as it, and no
  // other run's test code can read what it does. Reserved before the
  // checkout, which the first reservation after a restart clears room for.
  const runUser = await reserveRunUser()
  runningTest.runUser = runUser
  // A run whose test code went over the connection limit fails, though
  // its tests passed: a test can catch the refused connection. The count
  // is the run's own, shared by every launch, the browser tool's included
  // (`connectionsRefused`, which stops the run's leftover processes first,
  // so the count is final). Called where a run ends as completed or as
  // failed to load its tests, and before the run's user is released,
  // which removes the count. Over the limit, the limit's reason is the
  // one saved, even on a run that failed to load. A count that can't be
  // read fails a completed run too: it may have gone over. The test
  // results are kept as they ran. Such a run sends the run.failed alert,
  // with its reason, instead of run.completed.
  let connectionLimitFailed = false
  /** `sayStopped`: end the run log with the stopped line now. The main
   * path says it after its test counts, so the counts never read last. */
  const failIfConnectionsRefused = async (sayStopped = true): Promise<void> => {
    const alreadyFailed = progress.status === 'failed'
    if (progress.status !== 'completed' && !alreadyFailed) return
    let reason: string
    try {
      const refused = await runUser.connectionsRefused()
      if (refused === 0) return
      reason = CONNECTION_LIMIT_REASON
      log(progress, 'debug', `Connections refused: ${refused}.`)
      logRunLine(sayLine, 'error', { stage: 'finish', result: 'limit', said: [`${count(refused, 'connection')} refused`, reason.trim().replace(/\.$/, '')] })
    } catch (err) {
      // A run that already failed keeps its own reason.
      if (alreadyFailed) {
        log(progress, 'debug', `Couldn't read the connection count`, String(err instanceof Error ? err.message : String(err)))
        logRunLine(sayLine, 'warn', { stage: 'finish', result: 'error', said: [CONNECTION_LIMIT_UNCHECKED_REASON.trim().replace(/\.$/, '')] })
        return
      }
      reason = CONNECTION_LIMIT_UNCHECKED_REASON
      log(progress, 'debug', `Couldn't read the connection count`, String(err instanceof Error ? err.message : String(err)))
    }
    connectionLimitFailed = true
    progress.status = 'failed'
    progress.errorReason = reason
    if (sayStopped) logRunLine((level, message, ...rest) => log(progress, level, message, ...rest), 'error', runStoppedParts(reason))
    void runRepo.updateRunStatus(runningTest.id, { errorReason: reason }).catch((err) => {
      log(progress, 'debug', `Failed to persist errorReason`, String((err as Error)?.message ?? String(err)))
    })
    // Sent once the run's end is saved (`endRun`).
    afterSave.push(async () => {
      try {
        await notifications.notifyEvent({
          workspaceId,
          applicationId: request.applicationId,
          variantId,
          runType,
          runId: runningTest.id,
          eventType: 'run.failed',
          severity: 'warning',
          payload: {
            errorMessage: reason,
            ...(generationFailures.length > 0 ? { generationFailedCount: generationFailures.length } : {}),
            applicationName: applicationDoc?.name,
          },
        })
      } catch (notifyErr) {
        log(progress, 'debug', `[notifications] notifyEvent(run.failed, connection limit) failed`, String(notifyErr instanceof Error ? notifyErr.message : String(notifyErr)))
      }
    })
  }
  const repoHandle = await appRepo.checkoutWorktree({
    appId: request.applicationId,
    variantId,
    runId: runningTest.id,
  })
  const runDir = repoHandle.worktreePath
  runningTest.runDir = runDir
  // Defense-in-depth: assert the workspaceId the route layer
  // passed in (set on runningTest at startTestRun time) matches the
  // variant's actual workspace. Mismatch would be a programming
  // error — caller resolved the wrong workspace context. Fail loudly
  // rather than silently running under one tenant's auth context
  // while writing data into another's.
  if (runningTest.workspaceId && runningTest.workspaceId !== workspaceId) {
    throw new Error(
      `Run ${runningTest.id} workspace mismatch: route resolved '${runningTest.workspaceId}' but variant ${variantId} belongs to '${workspaceId}'`,
    )
  }
  runningTest.workspaceId = workspaceId

  // Fetch credentials once at run start. Two consumers downstream:
  //   1. Bearer redaction in log() — done now,
  //      before any log() call, so every persisted log + WS event
  //      goes through sanitization.
  //   2. composeCredentialEnv for the Playwright subprocess auth env
  //      — passed in below at the substitute phase, reusing this same
  //      array instead of a second Mongo round-trip.
  // Fail closed: if the lookup throws (Mongo down, decryption fails),
  // the run aborts via the outer catch in startTestRun rather than
  // silently degrading to "no redaction." Empty list (variant has
  // no credentials) is a legitimate non-error case and proceeds.
  const credentials = await getCredentials(variantId)
  // The picked Test Data Sets' secret values join the list, so the log,
  // the traces and the agents hide them as they hide passwords. A page
  // snapshot shows what was typed into a plain text field, which is how a
  // secret OttoTester typed would otherwise reach the model. Fails closed
  // like the credential read.
  runningTest.bearers = [
    ...signInValuesOf(credentials),
    ...await secretValuesOfPickedSets(workspaceId, variantId, request.testDataSetIds),
  ]

  // Compose the AUTH_<ROLE>_<FIELD> env keys ONCE per run.
  // Single source of truth: agent-phase MCP subprocess
  // (via agentCtx.authEnv → createAgentMcpClient) and execute-phase
  // Playwright subprocess (extended below with OTTOTESTER_* metadata)
  // both consume this map. Hoisted to outer scope so both the
  // AI-mode block (constructs agentCtx) and the execute phase
  // (regardless of AI vs replay) can reference it without two
  // independent calls to composeCredentialEnv.
  // The address this run opens: a CI deployment's when one was sent, else
  // the variant's. Every Playwright process the run starts gets it as
  // `OTTOTESTER_APP_URL`, which `appUrl` reads, the agents' browser
  // included, since it runs the sign-in steps. A sign-in address under the
  // variant's address opens under it too.
  const runAddresses: RunAddresses = { variant: request.variant.baseUrl, run: runAppAddress(request) }
  const agentAuthEnv = { ...composeCredentialEnv(credentials, runAddresses), [APP_URL_ENV]: runAddresses.run! }
  // The run's one record of roles whose sign-in was locked out, shared by
  // every step that signs in: the generator's exploration setup and the
  // heal loop (ADR 0041).
  const lockedOutRoles = new Set<string>()
  // How many exploration setups the run has made, for their pass names.
  let explorePasses = 0
  // The chains the run's Playwright config was last written from for
  // exploring, which every exploration setup runs under (ADR 0041), the
  // tests whose own copies it has, and the sessions the specs in the run
  // folder opened when it was written.
  let configChains: RunChains | undefined
  let exploringCopiesFor: readonly string[] = []
  let exploringSessions = ''

  // Which pipeline phases to run. Resume mode uses request.resumePhases;
  // non-resume honors the template's request.phases (e.g. "plan only"
  // templates set phases: ['plan']). Default to the full pipeline when
  // phases isn't specified. Used by generate/execute/heal gating below.
  const isResumeMode = request.resumeMode === true
  const requestedPhases: PipelinePhase[] = isResumeMode
    ? (request.resumePhases || ['generate', 'execute', 'heal'])
    : (request.phases && request.phases.length > 0
        ? request.phases
        : ['plan', 'generate', 'execute', 'heal'])
  /** Whether this run's heal phase runs: its phases include healing (a
   * replay always does) and healing isn't turned off. The Resume pickers
   * read it before they pick their tests, so a run that won't heal never
   * picks a passed test for its cleanup alone (`selectResumeExecuteScripts`). */
  const runHeals = (!isAiMode || requestedPhases.includes('heal')) && healingTurnedOn(request)

  // Observability. Trace opens at the start of try
  // and ends in finally regardless of outcome. Bearers register here
  // so the provider's redaction set scrubs any occurrence in any
  // prompt/completion before send. Both are no-ops when the provider
  // is disabled.
  const observability = getProvider()
  let trace: TraceHandle | null = null
  let disposeBearers: (() => void) | null = null
  // Values added to the hidden list after the trace opened (`hideValues`),
  // each registered with the trace redaction and released at the end.
  const disposeLaterBearers: Array<() => void> = []

  // Per-run hint extraction tracker (ADR-0007). Constructed
  // once at run start and threaded into every AgentContext so
  // generator / executor / healer can call `recordFailure(...)` on
  // hard failures. The orchestrator drains the queue at end of
  // pipeline (after results processing) and feeds it through the
  // unified `extractFromFailures` entry point.
  const hintTracker = new HintRuntimeTracker()

  /** Test cases the generator dropped (silent done-without-file or
   * hard generation error). Surfaced in the run summary so users see
   * planned-but-missing test cases instead of them disappearing into
   * the playwright pass/fail count. Declared outside the `try` so the
   * crash alert in its `catch` can still say how many. */
  let generationFailures: Array<{ name: string; reason: string }> = []

  /** The run-completed alert, from the run's summary. Sent where the run
   * ends normally, and where it ends early with tests that weren't
   * written: a run that wrote none of its tests stops before it runs any,
   * and without this it would tell nobody. Wrapped: a failed alert never
   * changes the run's status. */
  const notifyRunCompleted = async (issues?: { console: number; network: number; tests: number }): Promise<void> => {
    const summary = progress.summary
    if (!summary) return
    try {
      await notifications.notifyEvent({
        workspaceId,
        applicationId: request.applicationId,
        variantId,
        runType,
        runId: runningTest.id,
        eventType: 'run.completed',
        severity: 'info',
        payload: {
          passedCount: summary.passed,
          failedCount: summary.failed,
          skippedCount: summary.skipped,
          totalCount: summary.total,
          // The counts leave setup steps out, so without this a run whose
          // sign-in failed would read "0 failed" here while run.failed
          // says it failed.
          ...(summary.setupFailed ? { setupFailedCount: summary.setupFailed } : {}),
          // Tests that weren't written never ran, so the counts leave them
          // out, and without this a run that lost one reads "all passing".
          ...(summary.generationFailed ? { generationFailedCount: summary.generationFailed } : {}),
          applicationName: applicationDoc?.name,
          ...(issues ? { issues } : {}),
        },
      })
    } catch (notifyErr) {
      log(progress, 'debug', `[notifications] notifyEvent(run.completed) failed`, String(notifyErr instanceof Error ? notifyErr.message : String(notifyErr)))
    }
  }

  try {
    log(progress, 'debug', `Run artifacts: ${repoHandle.artifactsPath}`)

    // Link the worktree's node_modules now, at the top of the run, not only
    // before execute (further down). The planner and generator explore the
    // live app through Playwright during the agent phase, and the config this
    // run generates imports `@playwright/test` by bare name. When the state
    // directory is a separate mount, the run worktree sits outside the app
    // tree, so that bare import resolves ONLY through this symlink — without
    // it, agent setup fails to resolve Playwright and the browser never opens.
    // Kept inside the `try` deliberately: creating the link can throw, and this
    // keeps that failure on the path that finalizes the run rather than
    // bypassing it. Idempotent, so the later execute-phase call stays harmless.
    ensureNodeModulesLink(runDir)

    // Record which phases this run runs, on the live progress (so the
    // live view can show Planned/Generated for a non-execution run) AND on the
    // persisted run (so the results page can too, even after the run leaves
    // memory). A non-execution run never writes an execution summary, so this
    // is the only signal that tells it apart from a broken run. Top-level
    // field → the terminal `summary: {...}` write never clobbers it. Stamp is
    // best-effort: a metadata write must not fail the run.
    progress.ranPhases = requestedPhases
    void runRepo.updateRunStatus(runningTest.id, { ranPhases: requestedPhases }).catch((err) => {
      log(progress, 'debug', `Failed to stamp ranPhases`, String(err instanceof Error ? err.message : String(err)))
    })
    const effectiveViewportW = browserConfig.viewportWidth ?? DEFAULT_VIEWPORT_WIDTH
    const effectiveViewportH = browserConfig.viewportHeight ?? DEFAULT_VIEWPORT_HEIGHT
    log(progress, 'debug', `Viewport: ${effectiveViewportW}×${effectiveViewportH}${browserConfig.viewportWidth === undefined ? ' (default)' : ''}`)

    const fingerprint = computeConfigFingerprint()
    // Friendly labels for Langfuse trace title + tags.
    // Both are best-effort — if the lookup or URL parse fails,
    // startRunTrace falls back through (label → applicationId/
    // variantId → 'unknown') so the trace stays filterable even
    // without friendly labels. Wrapped together so observability
    // never blocks the run.
    let appName: string | undefined = applicationDoc?.name
    let variantLabel: string | undefined
    try {
      const baseUrl = request.variant?.baseUrl
      if (baseUrl) {
        try { variantLabel = new URL(baseUrl).hostname } catch { /* keep undefined */ }
      }
    } catch { /* keep variantLabel undefined */ }
    trace = observability.startRunTrace({
      runId: runningTest.id,
      variantId,
      applicationId: request.applicationId,
      appName,
      variantLabel,
      // Empty userId → undefined so the provider leaves the field
      // unset (scheduler runs without an end user).
      userId: runningTest.userId || undefined,
      workspaceId,
      metadata: {
        configFingerprint: fingerprint,
        workspaceId,
        isAiMode,
        requestedPhases,
        isResumeMode,
      },
    })
    disposeBearers = observability.registerActiveBearers(runningTest.bearers)

    // The structured outcome of the Playwright execute pass, captured
    // so the completion block can tell a load/collection failure (0 collected
    // from a non-empty prepared set, a spawn error, …) apart from a normal run
    // and surface it loudly instead of a silent "0 tests, completed".
    let executeResult: PlaywrightRunResult | null = null
    let scriptCount = 0
    // What Playwright said didn't compile or load, from every pass's report:
    // the run step's, read when the run ends, and each later data row's,
    // read as its pass ends. Each is logged once, when it is first found
    // (`sayLoadErrors`), and all of them count when the run's end decides
    // whether tests failed to load.
    const loadErrorsFound: LoadError[] = []
    const loadErrorKeys = new Set<string>()
    const loadErrorKey = (e: LoadError) => `${e.file ?? ''}\u0000${e.line ?? ''}\u0000${e.message}`
    const sayLoadErrors = (errors: readonly LoadError[]) => {
      for (const loadError of errors) {
        const key = loadErrorKey(loadError)
        if (loadErrorKeys.has(key)) continue
        loadErrorKeys.add(key)
        loadErrorsFound.push(loadError)
        logRunLine(sayLine, 'error', loadErrorParts(loadError))
      }
    }
    // The test cases whose scripts this run will EXECUTE. Populated
    // on the paths that skip generation (resume selects a subset of the
    // variant's scripts; suite/replay names its ids on the request), so the
    // execute-phase sign-in preflight checks exactly what is about to run
    // and not the variant's whole suite. Empty on the generated path, which
    // is already guarded by the same preflight inside the generate phase.
    let executeTestCases: TestCaseRow[] = []
    /**
     * Set true by the execute-resume branch when every existing
     * script for this variant is already green (`healthStatus === 'passing'`)
     * and `selectResumeExecuteScripts` therefore filtered them all out. Read
     * by the early-exit branch to distinguish "operator intent satisfied
     * with no work needed" (info) from "operator intent dropped on the
     * floor because nothing was scripted" (warn). Hoisted to the
     * `scriptCount` scope because both writer and reader straddle the
     * AI-mode / replay-mode if/else.
     */
    let allGreenSkipped = false
    // Tests an unscoped Resume blocked for sign-in before picking its batch.
    // Kept apart because the generator's result replaces `generationFailures`.
    const passedOverForSignIn: Array<{ name: string; reason: string }> = []
    // Their ids, and those of the tests the generator blocked because their
    // setup failed (ADR 0041), so a Resume's execute and heal steps leave
    // them out too. Writing their saved scripts out would only block the
    // first again, and run the second's failed setup again.
    const leftOutOfExecuteIds = new Set<string>()
    // Scripted tests a Resume runs again instead of rewriting, because their
    // failing script has passed with its current code (`splitResumeBatch`).
    // Written into the folder after generation, and read again after the
    // health update to record a retry that still failed.
    let resumeRetryCases: TestCaseRow[] = []
    // What a Resume that picked a batch aimed at: the batch and its planned
    // retries. The run step runs only when
    // one of these is ready (`decideRunStep`). Unset when no batch was
    // picked, or it was empty, such as a Resume that skips writing tests.
    let resumeTargetedIds: Set<string> | undefined
    // The setup steps whose saved file is in the run folder, as the setup
    // writer reports it. A retried setup step counts only when it is here.
    const setupInFolder = new Set<string>()
    // Each retried test's id by the names its result can carry
    // (`writeResumeRetries`).
    let resumeRetryIdByName = new Map<string, string>()
    // What the run step runs for its own sake, setup steps included: what
    // was written this pass, run again, or picked to run. Not what those
    // need first, which the run step's config works out.
    let runTestCaseIds: string[] = []
    /** Per-test attempts the generator produced this run. Each carries
     * the `agentEmittedPlan` captured during the agent's loop; the
     * `plan` (canonical) field gets populated by the plan verifier in
     * the post-Playwright `runPostVerifyGeneratorHintExtraction` call
     * below. Hint extraction once lived inside the generator phase
     * against MCP-claimed `'verified'` items; centralizing verification
     * authority moved the extraction step here. Empty when generator
     * never ran (suite/replay mode, all-cases-already-scripted resume,
     * preflight emptied the queue). */
    let generatorAttemptsForVerify: import('@server/application/agents/generator.js').GeneratorAttempt[] = []

    // ── Phase 1-2: AI mode (plan + generate) or suite mode (load scripts) ──

    // Before any setup, bundle or spec is written, in every kind of run: a
    // test saved with a file outside the run folder, or where test code may
    // write, from before such a save was refused, stops the run here.
    const [unsafe] = await testCaseRepo.findWithUnsafeSpecFile(variantId)
    if (unsafe) throw new UnsafeSpecFileError(unsafe.name)

    if (isAiMode) {
      // Before anything is written: the run's own seed has that file, so a
      // test saved with it before such a save was refused would be lost.
      const [reserved] = await testCaseRepo.findWithReservedSpecFile(variantId)
      if (reserved) throw new ReservedSpecFileError(reserved.name)

      // The config while tests are planned and written. Every exploration
      // setup runs under the chains it was written from.
      const writeExploringConfig = async (copiesFor: readonly string[]): Promise<RunChains> => {
        const sessions = sessionsInRunFolder(runDir)
        const chains = await readRunChains(variantId, (level, msg, ...rest) => log(progress, level, msg, ...rest), copiesFor, runDir)
        writeRunConfig(runDir, request, browserConfig, chains)
        configChains = chains
        exploringCopiesFor = copiesFor
        exploringSessions = sessions
        return chains
      }

      // No run-level "LLM: <model>" banner: it printed `DEFAULT_MODEL`
      // (env) only, ignoring the AppSettings / plan / org / per-run
      // model selection now layered above env — so it misrepresented
      // the model actually in use. Each phase logs its real resolved
      // model ("Planner — using …", "Generator — using …", "Healer —
      // using …"), which is the source of truth; the banner was
      // redundant and misleading, so it's dropped.
      log(progress, 'debug', 'Using MCP browser tools (accessibility tree)')

      const agentCtx: AgentContext = {
        runId: runningTest.id, runDir, runUser, workspaceId, orgId, orgAgentModels, request, browserConfig, progress,
        tokenTracker,
        isCancelled: () => runningTest.cancelled,
        onProgress,
        log: (level, message, details, agent, modelSpec, words) => { log(progress, level, message, details, agent, modelSpec, words); onProgress(progress) },
        // One list for the run log, the traces and the agents' tool results.
        hiddenValues: () => runningTest.bearers,
        hideValues: (values) => {
          const added = [...new Set(values)].filter((v) => typeof v === 'string' && v !== '' && !runningTest.bearers.includes(v))
          if (added.length === 0) return
          runningTest.bearers = [...runningTest.bearers, ...added]
          disposeLaterBearers.push(observability.registerActiveBearers(added))
        },
        applicationSummary: variantApplicationSummary || undefined,
        applicationDomain: variantApplicationDomain || undefined,
        applicationUsageContext: variantApplicationUsageContext || undefined,
        applicationName: applicationDoc?.name || undefined,
        // Reference-doc augmentation. The
        // candidate-augmentation helper resolves env+AppSettings
        // gates, runs RAG retrieval (with threshold filter +
        // K-cap), aggregates per-doc backgroundContext, writes
        // the analytics log row, and returns a discriminated
        // payload (rag / legacy-raw / none) that the planner
        // prompt builder branches on. Best-effort: helper
        // catches retrieval errors and degrades to `'none'`; we
        // don't try/catch here (it never throws).
        //
        // The user's typed Agent Prompt + the run's test-name
        // (or template name as a proxy when planning multi-test)
        // form the retrieval query. We use the variant's
        // `aiInstructions` (the typed Agent Prompt) as the
        // prompt-side input and the application's name as the
        // test-side input proxy — the planner runs ONCE per
        // template-kickoff and produces N test cases, so there
        // isn't a per-test-case retrieval at this layer. A
        // future per-test-case retrieval refactor can use the
        // emitted test name once the plan is being SHREDDED into
        // rows.
        augmentation: await buildCandidateAugmentation({
          workspaceId,
          applicationId: request.applicationId,
          runId: progress.runId,
          testCaseName: applicationDoc?.name || request.applicationId,
          agentPrompt: variantAgentPromptText ?? '',
          maxTestCases: request.maxTestCases ?? 1,
          referenceDocs: applicationDoc?.referenceDocs ?? [],
          // Retrieval-time query embed lands in this
          // run's per-model token accounting.
          usageSink: tokenTracker.asUsageSink(),
        }),
        agentPromptText: variantAgentPromptText,
        hintTracker,
        authEnv: agentAuthEnv,
        // Running a test's prerequisites before the generator explores it
        // (ADR 0041): the same data environment the run step gets, the
        // run's one lockout record, and a pass per setup across the run.
        exploreSetup: {
          dataEnv: () => buildRunDataEnv({
            agentAuthEnv, credentials, runId: runningTest.id, workspaceId, variantId,
            testDataMode: request.testDataMode,
            addresses: runAddresses,
            logPlans: (msg) => agentCtx.log('debug', msg),
          }),
          lockedOutRoles,
          nextPass: () => `explore-${++explorePasses}`,
          runChains: async () => {
            if (!configChains) throw new Error('the run has no Playwright config yet')
            // A script written since can open another session, and a setup
            // that runs it must sign in for it first.
            return sessionsInRunFolder(runDir) === exploringSessions ? configChains : writeExploringConfig(exploringCopiesFor)
          },
        },
      }

      // Cleanup: recover stuck test cases from crashed runs
      const existingPlan = await testRunnerPlanRepo.find(request.applicationId, variantId)
      if (existingPlan) {
        const resetCount = await testCaseRepo.resetInProgress(existingPlan._id)
        if (resetCount > 0) {
          agentCtx.log('debug', `Recovered ${resetCount} test case(s) from previous interrupted run`)
        }
      }

      // Resume always skips planning (finish what was started, don't plan more)
      const skipPlanning = isResumeMode
      // Picks now SEED the planner; they never bypass it. The old
      // `materializeOnly` fast path (picks + no prompt → copy the
      // candidate's doc-extracted steps verbatim into TestCases without
      // a live run) was retired because it produced unverified tests:
      // zero observed locators, no discovered data fields, ~15-point TQI
      // penalty. A run with picks now always falls through to
      // `runPlannerPhase` below, exactly like a free-text run — the
      // picked candidates are passed to the planner as authoritative test
      // intents it plans and EXECUTES live. Resume still skips planning.
      const resumePhases = request.resumePhases || ['generate', 'execute', 'heal']

      if (isResumeMode) {
        agentCtx.log('debug', `Resume mode: phases: ${resumePhases.join(', ')}`)
      } else if (request.phases && request.phases.length > 0) {
        agentCtx.log('debug', `Template phases: ${request.phases.join(', ')}`)
      }

      // Defense against stale auth state. Worktrees
      // are fresh per-runId today, so `.auth/` shouldn't pre-exist —
      // but if any future path (manual debugging, gitignore drift,
      // worktree reuse) leaves a stale storageState file behind,
      // dependent tests would silently load it and pass even when
      // the fixture is broken. Explicitly nuke `.auth/` at run start
      // so a broken fixture fails loudly with ENOENT instead of
      // limping along on stale credentials.
      removeUnder(runOutputDir(runDir), path.join(runOutputDir(runDir), '.auth'))

      // Scaffold run directory
      fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
      fs.mkdirSync(path.join(runDir, 'tests', '_fixtures'), { recursive: true })

      // Resolve curated sign-in helpers BEFORE getFixturePlans() below so
      // the resulting fixtures show up in the run's config
      // and in the planner's existing-fixtures manifest; the
      // resolved spec is written to disk under tests/_fixtures/<role>.spec.ts
      // so execution picks it up alongside planner-generated fixtures.
      //
      // Two passes (see resolveRunStartFixtures): explicit per-credential
      // library selections, then deterministic URL auto-match (L2) against
      // the SystemFixture catalog using the credential loginUrl, the
      // scanner-observed authCandidates, and the app baseUrl. The auto pass
      // is what makes a redirect-based IdP like Login.gov resolve here
      // — independent of the planner LLM and of scan.authRequired (the
      // landing-page form check that a redirect IdP defeats).
      // See ADR 0020.
      const libraryCopies = await resolveRunStartFixtures({
        workspaceId,
        applicationId: request.applicationId,
        variantId,
        runId: runningTest.id,
        runDir,
        baseUrl: request.variant.baseUrl,
        authCandidates: variantDoc.scan?.authCandidates,
        log: agentCtx.log,
      })
      if (libraryCopies.length > 0) {
        logRunLine(sayLine, 'info', { stage: 'setup', result: 'done', said: [`found ${count(libraryCopies.length, 'sign-in step')} for this run before planning`] })
      }

      // Tests that provide or require a label run in chain order, each
      // group in its own project (ADR 0041), signed in as its tests need. A
      // test that requires nothing is planned and written from a page that
      // starts signed out, so nothing else here signs in. Read again after
      // planning, below, since a plan can add chains, and replaced by what
      // the run folder holds right before the run step.
      await writeExploringConfig([])
      writeFileInFolder(runDir, 'streaming-reporter.cjs', STREAMING_REPORTER_CODE)
      // AUT regression dashboard data plane. The `ResultsReporter`
      // class, bundled, saves per-test / per-run rows through the
      // server's results route, with the run's token. Reads scope from
      // OTTOTESTER_* env vars injected into the Playwright subprocess
      // below (see `runPlaywright(... extraEnv ...)`).
      writeFileInFolder(runDir, RESULTS_REPORTER_FILE, resultsReporterSource())
      writeSeed(runDir, runAddresses.run!)
      // TOTP helper companion file — fixture specs that need MFA import
      // it via `import { generateTotp } from '../totp'`.
      fs.writeFileSync(path.join(runDir, 'tests', 'totp.ts'), TOTP_HELPER_SOURCE)
      // Hand-on helper (ADR 0041) — a prerequisite test hands on a value
      // the app made up with `writeFixtureOutput`, and the tests that need
      // it read it through `readData`, which the data resolver serves from
      // `.artifacts/state/<runId>/<pass>/<entity>/<state>.json`. The run-
      // and pass-scoped path keeps parallel runs and heal check passes
      // apart. Same emission pattern as totp.ts.
      fs.writeFileSync(path.join(runDir, 'tests', 'fixture-output.ts'), FIXTURE_OUTPUT_HELPER_SOURCE)
      // Cleanup helper: a test notes what it may have created, and removes
      // it after itself, leaving evidence the run reads after each pass.
      fs.writeFileSync(path.join(runDir, 'tests', 'cleanup.ts'), CLEANUP_HELPER_SOURCE)
      // Shared-data-set claim helper — generated specs
      // import `claimRow` from this file to atomically take a row from
      // a pool-mode shared data set at run time. The helper hits the
      // backend's `/api/runtime/runs/:runId/sharedSets/:setId/claim`
      // route using the per-run bearer token plumbed via env vars
      // below. Always emitted; the file is dead weight in runs that
      // don't bind any fields to pools but the cost is negligible
      // (one ~6KB file written once per run) and unconditional
      // emission avoids a "is the helper there?" check at spec time.
      fs.writeFileSync(path.join(runDir, 'tests', 'shared-set.ts'), SHARED_SET_HELPER_SOURCE)
      // Number-check helpers: specs import `readNumber` / `savedNumbers` /
      // `expectNumber` from this file for the plan's number checks.
      // Always emitted, for the same reason as shared-set.ts above.
      fs.writeFileSync(path.join(runDir, 'tests', 'numbers.ts'), NUMBER_HELPER_SOURCE)
      // Sort-check helper: specs import `expectSorted` from this file. It
      // imports from numbers.ts, so it is always written with it.
      fs.writeFileSync(path.join(runDir, 'tests', 'sorting.ts'), SORT_HELPER_SOURCE)
      // App address helper: a saved test opens a page of the app as
      // `appUrl('/login')`, under the address this run opens.
      fs.writeFileSync(path.join(runDir, 'tests', 'app.ts'), APP_URL_HELPER_SOURCE)
      // Download helpers: the virus check the executor adds to every spec,
      // and `readZip` / `readPdfText`. Always emitted: every spec imports it.
      fs.writeFileSync(path.join(runDir, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
      // Email helper: specs import `waitForEmail` from this file to read an
      // email from the workspace's test mailbox. Always emitted, for the
      // same reason as shared-set.ts above.
      fs.writeFileSync(path.join(runDir, 'tests', 'mail.ts'), MAIL_HELPER_SOURCE)

      // Plan — `phase:planning` opens unconditionally so every run has
      // a top-level `phase:*` tree of the same shape, even when the
      // stage is skipped (resume mode). On the skip path the span
      // ends with `output: { skipped: true, reason: '...' }` so
      // dashboards can tell "stage didn't do work" apart from "stage
      // failed."
      //
      // Body runs inside `context.with(planningCtx, ...)` so any OTel
      // span emitted inside (the agent's `agent:planner` span, AI SDK
      // iteration wrappers, tool spans) inherits the phase span as its
      // parent via OTel context propagation. Without this, AI SDK
      // auto-emitted spans land at trace root as siblings of `phase:*`.
      // `parent: trace` puts the phase under the run's top span, so the
      // run is one trace in the tracing tool rather than one per phase.
      const { span: planningSpan, ctx: planningCtx } = observability.startPhaseSpan({ phase: 'planning', parent: trace })
      let planningSuccess = false
      let planningError: string | undefined
      let planningSkipReason: string | undefined
      try {
        await otelContext.with(planningCtx, async () => {
          // The planning route is now a clean binary: resume loads
          // the existing plan, every other run (picks INCLUDED) plans. The
          // pick-bypass route is gone — picks seed the planner below.
          const planningRoute = decidePlanningRoute(request, skipPlanning)
          if (planningRoute === 'load-existing') {
            planningSkipReason = 'resume mode'
            agentCtx.log('debug', 'Resume mode: skipping planning phase')
            const plan = await testRunnerPlanRepo.find(request.applicationId, variantId)
            mcpTestCases = plan ? await testCaseRepo.findByPlan(plan._id) : []
            logRunLine(sayLine, 'info', { stage: 'plan', result: 'skipped', said: [`Resume uses the saved plan, with ${count(mcpTestCases.length, 'test')}`] })
          } else {
            // Capture across the MCP scope so the audit (which doesn't
            // need MCP at all) can run AFTER mcpClient.close() and the
            // Playwright subprocess + browser are released. Holding the
            // MCP subprocess alive through the auditor LLM call wastes
            // resources under concurrent runs.
            let auditInputs: Awaited<ReturnType<typeof runPlannerPhase>>['auditInputs']
            let plannerExecutionRecord: Awaited<ReturnType<typeof runPlannerPhase>>['executionRecord']
            // Per-artifact token capture: planner-phase token delta.
            let planningTokens: ArtifactTokenUsage | undefined
            // Per-artifact duration, same bracket as the tokens.
            let planningDurationMs: number | undefined
            const { createAgentMcpClient } = await import('@server/application/agents/mcpClientFactory.js')
            // Login-wall observer. Watches the planner's browser
            // and, on a settled navigation to a catalog-matched identity
            // provider, deterministically installs the curated sign-in
            // helper (role attribution option 1) and blocks login-form
            // typing on that provider. Built here so the same instance
            // feeds BOTH the MCP client's injected `onNavigation` hook AND
            // the planner's tool-gating preconditions — the two-part seam
            // that keeps infrastructure ignorant of the fixture concern.
            const { createLoginWallObserver } = await import('@server/application/fixtures/loginWallObserver.js')
            const loginWallObserver = createLoginWallObserver({
              workspaceId,
              applicationId: request.applicationId,
              variantId,
              runId: agentCtx.runId,
              runDir: agentCtx.runDir,
              log: (level, msg, ...rest) => agentCtx.log(level, msg, ...rest),
            })
            // MCP server startup is internal plumbing — not logged
            const mcpClient = await createAgentMcpClient(agentCtx, {
              onNavigation: loginWallObserver.onNavigation,
            })
            const plannerStartDate = new Date()
            try {
              agentCtx.log('debug', `MCP server ready with ${mcpClient.getTools().length} tools`)
              // `planningDurationMs` below — the phase's own wall time,
              // reported on the run. NOT the planner's `byAgent.durationMs`,
              // which the planner records itself on span close.
              const plannerStart = Date.now()
              // Per-artifact token capture: snapshot before the
              // planner fires so the delta below is the planner's spend.
              const plannerTokensBefore = snapshotTokens(tokenTracker)
              // No try/finally here: the planner records its own duration when
              // its agent span closes, and `recordAgentDuration`
              // accumulates, so a bracket here would report double.
              const planResult = await runPlannerPhase(
                { ...agentCtx, phaseSpan: planningSpan },
                mcpClient,
                loginWallObserver,
              )
              mcpTestCases = planResult.testCases
              // Surface the planned count right away (live view +
              // persisted), so a plan-only run shows what it produced even
              // though no execution summary will ever be written.
              progress.plannedCount = mcpTestCases.length
              // The planned tests, saved before the generator runs, so
              // the analytics card can say how many of them were written.
              const planningCounts = planningCountsPatch(mcpTestCases)
              testsPlannedIds = planningCounts.testsPlannedIds
              void runRepo.updateRunStatus(runningTest.id, planningCounts).catch((err) => {
                log(progress, 'debug', `Failed to stamp plannedCount`, String(err instanceof Error ? err.message : String(err)))
              })
              // Stamp the dedup judge outcome + suppression audit
              // record on the run (feeds the run-detail "Skipped as
              // duplicates" card + the RunMetrics counters). Only when the
              // dedup pass had activity; best-effort, never fails the run.
              if (planResult.semanticDedup) {
                void runRepo.updateRunStatus(runningTest.id, { semanticDedup: planResult.semanticDedup }).catch((err) => {
                  log(progress, 'debug', `Failed to stamp semanticDedup`, String(err instanceof Error ? err.message : String(err)))
                })
              }
              auditInputs = planResult.auditInputs
              plannerExecutionRecord = planResult.executionRecord
              planningTokens = deltaTokens(plannerTokensBefore, snapshotTokens(tokenTracker))
              // `plannerStart` is marked one line above the token snapshot,
              // so this is the SAME bracket the tokens use — cost and time
              // describe one span. Set inside the try alongside the tokens,
              // so a failed planner records neither rather than a duration
              // with no spend beside it. For a plan this happens to equal
              // the planner's per-agent run duration (one plan per run);
              // it is recorded per artifact anyway so all three quality
              // reports answer the question the same way.
              planningDurationMs = elapsedMs(plannerStart, Date.now())
            } finally {
              await mcpClient.close()
            }

            // AgentExecution row for the planner phase. Best-
            // effort: helper logs + swallows Mongo errors. Written
            // here (in the orchestrator, post-MCP-close) rather than
            // inside `runPlannerPhase` so the agent runner stays
            // ignorant of BI persistence — same layering as the
            // audit batches' Mongo writes living in the auditor
            // module, not in the agent.
            if (plannerExecutionRecord) {
              await recordAgentExecution({
                ctx: {
                  runId: agentCtx.runId,
                  workspaceId,
                  applicationId: request.applicationId,
                  variantId,
                  runType,
                  isResume: Boolean(isAiMode && request.resumeMode),
                  request: {
                    aiInstructions: request.aiInstructions,
                    additionalInstructions: request.additionalInstructions,
                  },
                  span: planningSpan,
                  startedAt: plannerStartDate,
                  endedAt: new Date(),
                },
                agent: 'planner',
                payload: plannerExecutionRecord,
                log: (level, msg, ...rest) => agentCtx.log(level, msg, ...rest),
              })
            }

            // Planner-stage auditor. Runs AFTER MCP close
            // so the Playwright subprocess isn't held alive through
            // the audit LLM call. Mirrors the generator-stage audit
            // shape: open `agent:auditor` inside the active
            // `phase:planning` context so the auditor span
            // auto-parents to `planningSpan` via OTel context
            // propagation, await inline so trace context reaches the
            // judge's LLM call, defense-in-depth try/catch because
            // the inner function never throws but the orchestrator's
            // contract is "never let observability work surface as a
            // pipeline failure."
            //
            // Gated on `auditInputs` presence: when the planner
            // failed to parse output or the LLM didn't produce a
            // plan, there's nothing to audit and we skip silently.
            if (auditInputs) {
              const auditorSpanStarted = observability.startAgentSpan({
                agent: 'auditor',
                metadata: { kind: 'plan-quality' },
              })
              const { span: auditorSpan, ctx: auditorCtx } = auditorSpanStarted
              let plannerAuditSuccess = false
              let plannerAuditError: string | undefined
              try {
                sayReviewEdge((level, message, details, _agent, modelSpec, words) => agentCtx.log(level, message, details, 'auditor', modelSpec, words), 'plan-quality', 'started')
                // Resolve the user's picked candidate tests so the auditor
                // grades objectiveCompletion against them — they are the
                // user's directives, a proxy for the prompt.
                // The picks the planner itself checked (workspace, application,
                // still active), not a fresh lookup by the requested ids, which
                // would let an id from elsewhere reach the auditor.
                const pickedCandidates = auditInputs!.pickedCandidates
                // Give the auditor the SAME RAG grounding the
                // planner saw — suggested candidates + reference-doc
                // background — so it grades the plan against what the
                // planner had, not less. `agentCtx.augmentation` is the
                // exact object the planner agent rendered into its prompt
                // and is still in scope here; one normalizer owns the
                // augmentation→auditor-context mapping.
                const plannerGrounding = selectPlannerAuditContext(agentCtx.augmentation)
                await otelContext.with(auditorCtx, async () => {
                  await auditPlannerBatch(
                    {
                      runId: agentCtx.runId,
                      workspaceId,
                      orgId: agentCtx.orgId,
                      applicationId: request.applicationId,
                      variantId,
                    },
                    {
                      plan: auditInputs!.plan,
                      // The tests the run saved from it, so each review is
                      // stamped with its test (`reviewedTestOf`).
                      savedTests: mcpTestCases,
                      request,
                      applicationContext: {
                        applicationSummary: agentCtx.applicationSummary,
                        applicationDomain: agentCtx.applicationDomain,
                        applicationUsageContext: agentCtx.applicationUsageContext,
                      },
                      existingFixtureRoles: auditInputs!.existingFixtureRoles,
                      // The saved tests the planner's `done` check read,
                      // so the grader checks the same links (ADR 0041).
                      savedProviders: auditInputs!.savedProviders,
                      keptSavedTests: auditInputs!.keptSavedTests,
                      availableRoles: auditInputs!.availableRoles,
                      // The user's picked candidate tests are the directives
                      // the audit grades objectiveCompletion against.
                      ...(pickedCandidates ? { pickedCandidates } : {}),
                      // Auditor↔planner input parity: the RAG
                      // grounding the planner was shown.
                      ...plannerGrounding,
                      // Per-artifact token capture.
                      ...(planningTokens ? { planningTokens } : {}),
                      // Per-artifact duration.
                      ...(planningDurationMs !== undefined ? { planningDurationMs } : {}),
                      // The PLANNER's model, so the audit can price the plan
                      // it is judging. Threaded from here because the
                      // auditor stage only has its own judge model in scope,
                      // and pricing the planner's tokens with that would bill
                      // the plan at the wrong rate. Same execution record the
                      // planner's own `AgentExecution` row is written from a
                      // few lines above, so the two cannot name different
                      // models.
                      ...(plannerExecutionRecord?.agentModel
                        ? { plannerModel: plannerExecutionRecord.agentModel }
                        : {}),
                    },
                    // The auditor runs inside `phase:planning`, so
                    // `progress.phase` would mis-tag its lines `planner`.
                    // Stamp `'auditor'` explicitly so every line the
                    // plan-quality judge emits carries the right tag.
                    // Run org's `'org'` model tier — the
                    // plan-quality judge reuses the auditor config and
                    // honors per-org/plan model selection below the
                    // per-run override.
                    { log: (level, msg, ...rest: unknown[]) => agentCtx.log(level, msg, detailsOf(rest), 'auditor', undefined, wordsOf(rest)), orgAgentModels, usageSink: tokenTracker.asUsageSink() },
                  )
                })
                sayReviewEdge((level, message, details, _agent, modelSpec, words) => agentCtx.log(level, message, details, 'auditor', modelSpec, words), 'plan-quality', 'done')
                plannerAuditSuccess = true
              } catch (err) {
                // A review never stops the run: one fixed line says it
                // was skipped and why, and the error's own text is debug.
                plannerAuditError = err instanceof Error ? err.message : String(err)
                sayReviewSkipped((level, message, details, _agent, modelSpec, words) => agentCtx.log(level, message, details, 'auditor', modelSpec, words), 'plan-quality', err)
              } finally {
                // Soft-failure flag — auditor:plan-quality is a
                // best-effort secondary stage. Recording its failure on
                // the OTel span as ERROR + recordException propagates
                // through the trace and pollutes every other span's
                // status_message, hiding the real signal. The error is
                // still captured as a diagnostic attribute and the warn
                // line above is the operator-visible signal. softFailure
                // is set unconditionally because the contract belongs to
                // the stage, not to whether the error string is truthy
                // — an empty-message throw is still a soft failure.
                endAndRecordAgentSpan(auditorSpanStarted, 'auditor', {
                  success: plannerAuditSuccess,
                  softFailure: true,
                  ...(plannerAuditError ? { error: plannerAuditError } : {}),
                }, tokenTracker)
              }
            }
            await safeCommitPhase(repoHandle, 'planner', progress)
          }
        })
        planningSuccess = true
      } catch (err) {
        planningError = err instanceof Error ? err.message : String(err)
        throw err
      } finally {
        observability.endPhaseSpan(planningSpan, {
          success: planningSuccess,
          ...(planningError ? { error: planningError } : {}),
          ...(planningSkipReason ? { output: { skipped: true, reason: planningSkipReason } } : {}),
        })
      }

      // Re-emit playwright.config.ts + materialize pre-existing fixture
      // specs to disk now that fixtures may have been created by the
      // planner during this run. Runs AFTER planning but BEFORE
      // generation: a prerequisite's setup runs the sign-in steps and data
      // setup steps it needs from their specs, which for a variant scripted
      // in a prior run live in Mongo and aren't yet in this fresh runDir.
      //
      // Own copies (ADR 0041) are expanded only for the tests the run will
      // write or run again: a saved test left out would otherwise get one. A
      // run that plans writes every test it planned. A Resume writes the
      // config again once it has picked its batch, below, with that batch.
      if (isAiMode) {
        const postPlanFixtures = await getFixturePlans(variantId)
        if (postPlanFixtures.length > 0) {
          // Materialize pre-existing fixture specs from Mongo to disk.
          // The generator writes new fixture specs it creates THIS run
          // via `generator_write_test`; on re-runs of a variant whose
          // fixture is already scripted, that file is missing from the
          // fresh runDir and needs hydrating before generation begins.
          // Shared with the replay path (writeScriptsToDisk).
          const materialized = await materializeFixtureSpecs(runDir, postPlanFixtures)
          for (const id of materialized.inFolder) setupInFolder.add(id)
          if (materialized.written > 0) {
            log(progress, 'debug', `Materialized ${materialized.written} pre-existing fixture spec(s) from Mongo`)
          }
        }
        await writeExploringConfig(isResumeMode ? [] : mcpTestCases.map(tc => tc._id))
      }

      // Generate — `phase:generation` opens unconditionally for the
      // same consistency reason as `phase:planning` above: every run
      // produces the same top-level `phase:*` tree shape, with
      // `output: { skipped: true, reason: '...' }` distinguishing
      // skip-path closures from real work.
      //
      // Body runs inside `context.with(generationCtx, ...)` so the
      // generator's `agent:generator` span, the inline `agent:auditor`
      // sub-span below, the mid-run `agent:extractor { kind: 'gen-hints' }`
      // (opened inside `generator.ts`), and AI SDK iteration wrappers all
      // inherit the phase span as their OTel parent.
      const { span: generationSpan, ctx: generationCtx } = observability.startPhaseSpan({ phase: 'generation', parent: trace })
      let generationSuccess = false
      let generationError: string | undefined
      let generationSkipReason: string | undefined
      try {
       await otelContext.with(generationCtx, async () => {
      const shouldGenerate = requestedPhases.includes('generate')
      if (shouldGenerate && mcpTestCases.length > 0) {
        // Resume batching: contract enforced by the
        // pure `selectResumeBatch` helper — pulls planned + blocked
        // + scripted-with-failing-script, oldest first by createdAt,
        // sliced to maxTestCases. The third branch needs a side query
        // for failing-script ids since TestCase doesn't carry the
        // execution health field directly.
        let failingScriptCaseIds: Set<string> = new Set()
        let failingScripts: testScriptRepo.FailingScriptRow[] = []
        if (isResumeMode) {
          failingScripts = await testScriptRepo.findFailingForVariant({
            variantId,
            statuses: ['failing'],
            lean: true,
          })
          failingScriptCaseIds = new Set(failingScripts.map(s => s.testCaseId))
        }
        // A scope, when the caller asked for specific test cases.
        // Empty means the whole variant, which is every other
        // resume. Threaded through rather than applied afterwards: the
        // batch is capped, so filtering after the fact would return
        // nothing whenever the wanted case was not among the oldest.
        const resumeScope = new Set(request.resumeTestCaseIds ?? [])
        const checkpoint = createCheckpointService()
        // On an unscoped Resume, run the sign-in check BEFORE picking the
        // batch. The batch is the oldest unfinished tests up to the pass's
        // limit, and a test that can't sign in used to take a slot, get
        // skipped by the generator, stay blocked and be picked first again
        // next time, so the tests behind it never got a turn. Such a test is
        // blocked here with the same reason and left out of the pick. A
        // scoped Resume keeps reporting the block on the test it was asked
        // for. Only saved data is read, no browser or model call.
        let resumeCandidates = mcpTestCases
        // Tests a deleted prerequisite test cut off are blocked and left out
        // first (ADR 0041): they take no slot, no retry picked below is one,
        // and the sign-in pass never blocks one for sign-in instead.
        if (isResumeMode) {
          // The block is best effort, as `blockTestCase`'s is: a failed write
          // still leaves the tests out, and the next check blocks them.
          const cut = await leaveOutCutOffTests(
            resumeCandidates,
            tests => findDeletedPrerequisiteBlocks(variantId, tests),
            ids => testCaseRepo.syncDeletedPrerequisiteBlocks(variantId, ids).catch((err: unknown) => {
              agentCtx.log('debug', `Could not mark the tests a deleted prerequisite test cut off as blocked`, String(err instanceof Error ? err.message : String(err)))
            }),
          )
          resumeCandidates = cut.kept
          for (const id of cut.cutOff) leftOutOfExecuteIds.add(id)
          // So is a test whose prerequisite can't be read at all (gone
          // without a note, or another workspace's). Left out here, its
          // retries included, since they are picked from this list; not
          // blocked, as there is no note to lift it. The log gives the count.
          const unread = await leaveOutCutOffTests(resumeCandidates, findUnreadPrerequisiteCutOffs, async () => undefined)
          resumeCandidates = unread.kept
          for (const id of unread.cutOff) leftOutOfExecuteIds.add(id)
          if (unread.cutOff.size > 0) logRunLine(sayLine, 'warn', unreadPrerequisiteParts(unread.cutOff.size, 'write'))
        }
        if (isResumeMode && resumeScope.size === 0) {
          const blockPassedOver = createBlockTestCase({
            checkpoint,
            log: (level, msg, ...rest) => agentCtx.log(level, msg, ...rest),
            runId: runningTest.id,
            workspaceId,
            applicationId: request.applicationId,
            variantId,
            phase: 'generating',
            onBlocked: (b) => passedOverForSignIn.push(b),
          })
          const pick = await passOverTestsThatCannotSignIn(
            resumeCandidates,
            failingScriptCaseIds,
            (incomplete) => findSignInBlocksForTests(variantId, incomplete, { authEnv: agentAuthEnv }),
            (c) => blockPassedOver(c.testCaseId, c.testCaseName, c.reason, 'sign-in'),
          )
          resumeCandidates = pick.candidates
          for (const c of pick.passedOver) leftOutOfExecuteIds.add(c.testCaseId)
          if (pick.passedOver.length > 0) {
            logRunLine(sayLine, 'info', { stage: 'write', result: 'skipped', said: [pick.passedOver.length === pick.incomplete
              ? `none of the ${count(pick.incomplete, 'unfinished test')} can sign in yet, so this Resume picked none`
              : `passed over ${count(pick.passedOver.length, 'test')} that can't sign in yet`, "check each one's sign-in in Test Data"] })
          }
        }
        // A scripted test whose failing script has passed with its current
        // code gets one retry before it is rewritten. `planResumePass` picks
        // the batch, splits it, and says how many tests the generator may
        // still write once the retries have taken their slots.
        const resumePass = isResumeMode
          ? planResumePass(resumeCandidates, failingScripts, {
            maxTestCases: request.maxTestCases ?? 1,
            scope: resumeScope,
            runsTests: resumePhases.includes('execute'),
          })
          : undefined
        if (resumePass) {
          resumeCandidates = resumePass.candidates
          resumeRetryCases = resumePass.toRetry
          resumeTargetedIds = resumeTargets(resumePass)
          if (resumePass.leftOut.length > 0) {
            logRunLine(sayLine, 'info', { stage: 'write', result: 'skipped', said: [`left out ${count(resumePass.leftOut.length, 'test')} whose script passed before`, 'a Resume that runs tests tries them again before rewriting them'] })
          }
          if (resumePass.toRetry.length > 0) {
            for (const tc of resumePass.toRetry) logRunLine(sayLine, 'info', { stage: 'run', result: 'retried', test: tc.name, said: ['its script passed before, so it runs again instead of being rewritten'] })
          }
        }
        const pickedForResume = resumePass?.picked ?? mcpTestCases
        const casesToGenerate = resumePass?.toWrite ?? mcpTestCases
        // The config again, with own copies for this pass's batch only:
        // the tests it writes and the ones it runs again.
        if (resumePass && isAiMode) await writeExploringConfig(resumePass.picked.map(tc => tc._id))
        // Tests passed over above are reported separately, not as pending.
        generationFailures = [...passedOverForSignIn]
        if (isResumeMode) {
          const totalIncomplete = resumeCandidates.filter(tc => isIncompleteForResume(tc, failingScriptCaseIds)).length
          const remaining = Math.max(totalIncomplete - pickedForResume.length, 0)
          logRunLine(sayLine, 'info', { stage: 'write', result: 'started', said: [`this Resume picked ${count(pickedForResume.length, 'test')}, oldest first`, ...(remaining > 0 ? [`${count(remaining, 'test')} left for the next Resume`] : [])] })
        }
        if (casesToGenerate.length > 0) {
          // The outer `phase:generation` span (opened above) stays open
          // through the generator agent AND the post-generator quality
          // auditor so the auditor's `agent:auditor` sub-span nests
          // under the same phase as `agent:generator`. Generator.ts
          // opens its own `agent:generator` (and mid-run `agent:extractor
          // { kind: 'gen-hints' }`) under `ctx.phaseSpan`.
          {
            // No wall-time bracket here. Every agent now records its own
            // duration when its span closes — the hand-rolled
            // brackets that used to sit here covered only the planner and
            // the generator, which is why the auditor and extractor read
            // `0.0s` in the drill-down. `recordAgentDuration` accumulates,
            // so re-adding a bracket would double-count rather than
            // duplicate harmlessly.
            const generatorStartDate = new Date()
            const generatorResult = await runGeneratorPhase(
              { ...agentCtx, phaseSpan: generationSpan },
              casesToGenerate, variantId, checkpoint,
              // The per-pass write cap, on resume only. In
              // discovery mode the planner already bounded the plan, so
              // capping again here would be a no-op at best and would
              // silently drop swept catch-up work at worst. On resume it is
              // the pass's limit less the slots the retries took.
              resumePass ? resumePass.generationAllowance : undefined,
              // The retried tests' links, so their unwritten prerequisites
              // in the generator's list take no slot, as in the pick.
              resumePass?.retriedNeeds,
            )
            scriptCount = generatorResult.scriptsGenerated
            // Surface the generated count (live view + persisted), so a
            // generate-only run reads as "created N tests" rather than zeros.
            progress.generatedCount = scriptCount
            void runRepo.updateRunStatus(
              runningTest.id,
              generationCountsPatch(scriptCount, testsPlannedIds, generatorResult.writtenTestCaseIds ?? []),
            ).catch((err) => {
              log(progress, 'debug', `Failed to stamp generatedCount`, String(err instanceof Error ? err.message : String(err)))
            })
            // Keeps the tests a Resume passed over before the batch was picked.
            generationFailures = [...passedOverForSignIn, ...generatorResult.generationFailed]
            for (const id of generatorResult.setupBlockedTestCaseIds ?? []) leftOutOfExecuteIds.add(id)
            runTestCaseIds = [...generatorResult.writtenTestCaseIds ?? []]
            generatorAttemptsForVerify = generatorResult.generatorAttempts
            // The written tests' saved scripts join the results manifest,
            // so each test's result is saved as it finishes, as on a re-run.
            // A Resume adds its retries to the same map below.
            for (const [key, id] of await writtenScriptIdsByKey(agentCtx.runId, runTestCaseIds, generatorResult.writtenFileByTestCaseId ?? {})) {
              replayScriptIdByKey.set(key, id)
            }

            // AgentExecution row for the generator phase. Same
            // shape as the planner write above. The agent itself
            // populates the payload on its first per-test iteration
            // (model/temperature/prompt are stable across the loop);
            // undefined when the generator never ran any test (e.g.
            // all cases already had scripts).
            if (generatorResult.executionRecord) {
              await recordAgentExecution({
                ctx: {
                  runId: agentCtx.runId,
                  workspaceId,
                  applicationId: request.applicationId,
                  variantId,
                  runType,
                  isResume: Boolean(isAiMode && request.resumeMode),
                  request: {
                    aiInstructions: request.aiInstructions,
                    additionalInstructions: request.additionalInstructions,
                  },
                  span: generationSpan,
                  startedAt: generatorStartDate,
                  endedAt: new Date(),
                },
                agent: 'generator',
                payload: generatorResult.executionRecord,
                log: (level, msg, ...rest) => agentCtx.log(level, msg, ...rest),
              })
            }

            // Pipeline-quality auditor. Runs the LLM judge
            // on every script the generator persisted this run and emits
            // per-dimension Langfuse scores under the run trace. Awaited
            // inline (not spawn-and-forget) so OTel trace context
            // propagates through to the auditor's LLM call; defense-in-
            // depth try/catch here because the inner function is designed
            // never to throw but the orchestrator's contract is "never
            // let observability work surface as a pipeline failure."
            if (scriptCount > 0) {
              // Auditor lives at level 2 (`agent:auditor`) inside
              // `phase:generation` — it grades the generator's output,
              // so it's part of the generation pipeline stage. The
              // `kind: 'gen-quality'` metadata tag distinguishes it
              // from future auditor kinds (`plan-quality`,
              // `heal-quality`, `overall-quality` — none implemented
              // in this PR, placeholders documented in the Phase /
              // Agent union declarations in langfuse.ts).
              // Open `agent:auditor` inside the active `phase:generation`
              // OTel context — `startAgentSpan` reads the active context,
              // so the auditor span auto-parents to `generationSpan`
              // without explicit threading.
              const auditorSpanStarted = observability.startAgentSpan({
                agent: 'auditor',
                metadata: { kind: 'gen-quality' },
              })
              const { span: auditorSpan, ctx: auditorCtx } = auditorSpanStarted
              let auditorSuccess = false
              let auditorError: string | undefined
              try {
                sayReviewEdge((level, message, details, _agent, modelSpec, words) => agentCtx.log(level, message, details, 'auditor', modelSpec, words), 'gen-quality', 'started')
                await otelContext.with(auditorCtx, async () => {
                  // Grade the cases the generator actually WROTE, not the
                  // batch it was asked for. The generator appends
                  // any planned case still missing a script, so the batch is
                  // the shorter list — anything it added used to be written
                  // and never graded, leaving the run's quality score a mean
                  // over a subset presented as the whole.
                  //
                  // Still id-filtered rather than "every script this run
                  // created": curated sign-in helpers carry the same
                  // `createdByRunId` (see `applyExplicitLibraryBindings`)
                  // and would be judged as generator output against a rubric
                  // that does not fit them. They never enter this list —
                  // materializing one marks its case `scripted`, and the
                  // generator's sweep only picks up `planned` cases.
                  const writtenIds = generatorResult.writtenTestCaseIds ?? []
                  const persistedScripts = await testScriptRepo.findGeneratedScriptsByRunForCases(
                    agentCtx.runId,
                    writtenIds,
                  )
                  // `parentObservationId` plumbing dropped here:
                  // langfuse-vercel reads OTel `parentSpanId` from the
                  // active context, so the AI SDK telemetry the judge
                  // emits attaches to `agent:auditor` via context
                  // propagation — no manual id threading needed.
                  await auditGeneratorBatch(
                    // BI scope: workspaceId is now
                    // required so per-test scores land on a filterable
                    // dimension. applicationId / variantId are
                    // optional; we pass them when known so eval-harness
                    // cross-run queries can scope by app/variant.
                    {
                      runId: agentCtx.runId,
                      workspaceId,
                      orgId: agentCtx.orgId,
                      applicationId: request.applicationId,
                      variantId,
                    },
                    persistedScripts,
                    {
                      // The auditor runs inside `phase:generation`,
                      // so `progress.phase` would mis-tag its lines
                      // `generator`. Stamp `'auditor'` explicitly so every
                      // line the gen-quality judge emits carries the right
                      // tag.
                      log: (level, msg, ...rest: unknown[]) => agentCtx.log(level, msg, detailsOf(rest), 'auditor', undefined, wordsOf(rest)),
                      // Thread the per-run `agentConfig.auditor`
                      // override (if any) through so the auditor's
                      // model + temperature respect request-level
                      // overrides — same chain every other agent
                      // now uses.
                      request,
                      // Run org's `'org'` model tier — below the
                      // per-run override, above global AppSettings.
                      orgAgentModels,
                      // The run's tracker as the judge's sink,
                      // so the gen-quality audit's spend lands in RunMetrics.
                      usageSink: tokenTracker.asUsageSink(),
                      // Pass the actual runType
                      // so the AgentExecution row's runType field
                      // reflects whether this was a discovery or
                      // replay run, not a hardcoded 'discovery'.
                      runType,
                      // Per-artifact token capture: per-script
                      // token deltas keyed by TestCase id.
                      ...(generatorResult.tokensByTestCaseId
                        ? { tokensByTestCaseId: generatorResult.tokensByTestCaseId }
                        : {}),
                      // Per-artifact duration: same keys, same bracket.
                      ...(generatorResult.durationMsByTestCaseId
                        ? { durationMsByTestCaseId: generatorResult.durationMsByTestCaseId }
                        : {}),
                    },
                  )
                })
                sayReviewEdge((level, message, details, _agent, modelSpec, words) => agentCtx.log(level, message, details, 'auditor', modelSpec, words), 'gen-quality', 'done')
                auditorSuccess = true
              } catch (err: any) {
                auditorError = err?.message ?? String(err)
                sayReviewSkipped((level, message, details, _agent, modelSpec, words) => agentCtx.log(level, message, details, 'auditor', modelSpec, words), 'gen-quality', err)
              } finally {
                // Soft failure: gen-quality auditor is also a
                // best-effort secondary stage. See the matching plan-
                // quality call site for the rationale (softFailure is
                // unconditional — the contract is on the stage, not on
                // the truthiness of the error string).
                endAndRecordAgentSpan(auditorSpanStarted, 'auditor', {
                  success: auditorSuccess,
                  softFailure: true,
                  ...(auditorError ? { error: auditorError } : {}),
                }, tokenTracker)
              }
            }
          }
        } else {
          generationSkipReason = 'no test cases to generate after resume batching'
        }
        if (scriptCount > 0) {
          await safeCommitPhase(repoHandle, 'generator', progress)
        }
      } else if (!shouldGenerate) {
        generationSkipReason = 'phase not in requested phases'
        logRunLine(sayLine, 'info', { stage: 'write', result: 'skipped', said: ["this run doesn't write tests"] })
      } else {
        // shouldGenerate && mcpTestCases.length === 0
        generationSkipReason = 'no test cases from planner'
      }
      if (mcpTestCases.length === 0 && !isResumeMode) {
        logRunLine(sayLine, 'warn', { stage: 'plan', result: 'failed', said: ['the plan has no tests', 'look at the plan lines above, or pick tests to plan'] })
      }
       })
       generationSuccess = true
      } catch (err) {
        generationError = err instanceof Error ? err.message : String(err)
        throw err
      } finally {
        observability.endPhaseSpan(generationSpan, {
          success: generationSuccess,
          ...(generationError ? { error: generationError } : {}),
          ...(generationSkipReason ? { output: { skipped: true, reason: generationSkipReason } } : {}),
        })
      }

      // Resume: check execute/heal phases
      const shouldResumeExecuting = isResumeMode && resumePhases.includes('execute')
      const shouldResumeHealing = isResumeMode && resumePhases.includes('heal')

      // The tests picked for a retry: put their saved scripts in the folder
      // beside whatever generation wrote, so the execute step runs them.
      // Only the spec files. The folder is already set up, and setting it up
      // again would undo generation's files. A setup step needs nothing
      // here: every saved one was put in the folder before generation, and
      // counts only when the setup writer says it is there (`setupInFolder`).
      if (resumeRetryCases.length > 0) {
        const retries = await writeResumeRetries(
          resumeRetryCases,
          (ids) => testScriptRepo.findByTestCaseIds(ids),
          async (scripts, fileByTestCaseId) => ({
            byName: await writeSpecFiles(scripts, runDir, fileByTestCaseId),
            byKey: scriptIdByResultKey(scripts, fileByTestCaseId),
          }),
          async (ids) => {
            const { written, writtenByKey } = await writePrerequisiteScripts(ids, runDir)
            return { byName: written, byKey: writtenByKey }
          },
          setupInFolder,
        )
        for (const [name, id] of retries.scriptIdByName) replayScriptIdByName.set(name, id)
        for (const [key, id] of retries.scriptIdByKey) replayScriptIdByKey.set(key, id)
        resumeRetryIdByName = retries.testCaseIdByName
        scriptCount += retries.scriptCount
        executeTestCases = [...executeTestCases, ...retries.testsToCheck]
        runTestCaseIds = [...runTestCaseIds, ...retries.toRun]
      }

      // Heal-only resume: load failing scripts, and, when the run heals,
      // passed ones whose cleanup didn't confirm, which the heal phase
      // repairs.
      if (shouldResumeHealing && !shouldResumeExecuting && scriptCount === 0) {
        const loaded = (await testScriptRepo.findFailingForVariant({
          applicationId: request.applicationId,
          variantId: request.variant.id,
          statuses: ['failing', 'blocked'],
          cleanupNotConfirmed: runHeals,
        })).filter(s => !leftOutOfExecuteIds.has(s.testCaseId))
        // The same selector and scope an execute resume uses, so a heal on
        // one test runs and heals that test alone, not every failing script
        // in the variant.
        const { scripts: failingScripts } = selectResumeExecuteScripts(loaded, [], new Set(request.resumeTestCaseIds ?? []), runHeals)
        if (failingScripts.length > 0) {
          logRunLine(sayLine, 'info', { stage: 'repair', result: 'started', said: [`this Resume repairs ${count(failingScripts.length, 'failing test')}`] })
          const healResult = await writeScriptsToDisk(failingScripts, runDir, request, browserConfig)
          scriptCount = healResult.scriptCount
          runTestCaseIds = healResult.testCaseIds
          replayScriptIdByName = healResult.scriptIdByName
          replayScriptIdByKey = healResult.scriptIdByKey
        }
      }

      // Execution resume: load existing scripts for the variant's test
      // cases. The earlier shape of this code filtered to
      // `status !== 'scripted'` on the theory that resume-execute meant
      // "script the not-yet-scripted ones, then execute everything." In
      // practice the user-facing intent of unselecting Generate in the
      // resume picker is the opposite: "skip generation entirely, just
      // execute the scripts I already have." With the old filter those
      // already-scripted test cases were excluded, no scripts loaded,
      // scriptCount stayed 0, and the orchestrator fell through to the
      // plan-only early-exit below — silently dropping the user's
      // request.
      //
      // Pass all test case ids; testScriptRepo.findByTestCaseIds returns
      // only those that actually have scripts, so unscripted cases
      // naturally drop out. Filtering up front bought nothing and
      // shadowed the more important case.
      //
      // Tightening: even with scripts in hand, exclude any whose
      // most recent run against this variant was green. Without the
      // filter the execute-resume path re-runs already-passing scripts —
      // wasted budget on tests that were already done. The selection
      // predicate lives in `selectResumeExecuteScripts` (resumeBatch.ts)
      // so the rule is documented and tested in one place; this call
      // site is responsible only for the orchestration.
      //
      // `allGreenSkipped` (declared at the outer `scriptCount` scope)
      // is set below for the "every script for this variant is already
      // green" subcase. The early-exit branch reads it to swap the
      // default warn ("no executable scripts found, are the test cases
      // scripted in a prior run?") for an info-level success no-op
      // message. Without that distinction the warn line was lying about
      // why the run produced nothing — operators saw a noisy "executable
      // scripts not found" alert for what was actually a healthy
      // "nothing to redo" outcome.
      if (shouldResumeExecuting && scriptCount === 0) {
        const plan = await testRunnerPlanRepo.find(request.applicationId, variantId)
        if (plan) {
          const allCases = await testCaseRepo.findByPlan(plan._id)
          const allIds = allCases.map(tc => tc._id)
          if (allIds.length > 0) {
            const allScripts = await testScriptRepo.findByTestCaseIds(allIds)
            // The scope a per-run override carries — `resumeTestCaseIds`, NOT
            // `testCaseIds`, which a resume never sets. It is what
            // makes Run and fix mean the test on screen; the generate pass
            // above reads the same field.
            const resumeScope = new Set(request.resumeTestCaseIds ?? [])
            const { scripts, considered, skipped } = selectResumeExecuteScripts(
              allScripts.filter(s => !leftOutOfExecuteIds.has(s.testCaseId)),
              allCases,
              resumeScope,
              runHeals,
            )
            if (scripts.length > 0) {
              const skippedNote = skipped > 0 ? ` (skipping ${skipped} green script(s))` : ''
              log(progress, 'debug', `Resume mode: loading ${scripts.length} existing script(s) for execution${skippedNote}`)
              if (skipped > 0) logRunLine(sayLine, 'info', { stage: 'run', result: 'skipped', said: [`${count(skipped, 'test')} already passing`] })
              const result = await writeScriptsToDisk(scripts, runDir, request, browserConfig)
              scriptCount = result.scriptCount
              runTestCaseIds = result.testCaseIds
              replayScriptIdByName = result.scriptIdByName
              replayScriptIdByKey = result.scriptIdByKey
              // Only the SELECTED scripts run (green ones are skipped), so the
              // sign-in preflight below must see that subset — not `allCases`.
              const executingIds = new Set(scripts.map(sc => sc.testCaseId))
              executeTestCases = allCases.filter(tc => executingIds.has(tc._id))
            } else if (skipped > 0) {
              // Says what was actually looked at. It used to claim the
              // variant even when one test was asked for, which read as a
              // much bigger no-op than it was.
              const what = resumeScope.size > 0
                ? `the ${considered} script(s) this run asked for are`
                : `all ${considered} existing script(s) for this variant are`
              log(progress, 'debug', `Resume mode: ${what} green — nothing to re-execute`)
              allGreenSkipped = true
            }
          }
        }
      }

      // Token summary
      const tokenSummary = tokenTracker.summary()
      log(progress, 'debug', tokenSummary)
      const tokenDetailPath = path.join(runDir, 'token-usage.log')
      const calls = tokenTracker.getCalls()
      const lines = calls.map(c => tokenTracker.callDetail(c))
      lines.push('', tokenSummary)
      // In-progress cost after the agent phases, for the
      // token-usage log and the superadmin's view while the run goes on.
      // It is not the run's cost: that is computed and saved once, on
      // `RunMetrics`, when the run ends, and replaces this figure then
      // (ADR 0039). Same calculation, so the two differ only by spend
      // after this point and by rounding.
      const pricingRowsForAgentSummary = await getMetricsRepository().listModelPricing()
      const costRollup = tokenTracker.summarize(
        pricingRowsForAgentSummary,
        (level, msg, ...rest) => log(progress, level, msg, ...rest),
      )
      progress.costCents = costRollup.totalCostCents
      lines.push('', `Total cost: ${costRollup.totalCostCents}¢`)
      for (const row of costRollup.perModel) {
        const priceTag = row.price ? `${row.costCents}¢` : 'no-price'
        lines.push(`  ${row.modelSpec}: prompt=${row.promptTokens} completion=${row.completionTokens} → ${priceTag}`)
      }
      writeFileInFolder(runDir, 'token-usage.log', lines.join('\n'))
    } else {
      // Suite/replay mode
      const suiteModeResult = await runSuiteMode(runningTest, onProgress, runDir, browserConfig)
      scriptCount = suiteModeResult.scriptCount
      runTestCaseIds = suiteModeResult.testCaseIds
      replayScriptIdByName = suiteModeResult.scriptIdByName
      replayScriptIdByKey = suiteModeResult.scriptIdByKey
    }

    // ── Early exit if no scripts ──

    // A Resume that picked a batch runs only when a test it aimed at is
    // ready (`decideRunStep`). A sign-in setup step can reach the folder three ways (written
    // for a test that then failed, carried by a retry, or brought back by
    // the saved-script reload), and on its own it proves nothing. Checked
    // here, where all three meet. A run that only writes tests ends at its
    // own exit below.
    const runStep = decideRunStep({
      scriptCount,
      withScript: runTestCaseIds,
      targeted: resumeTargetedIds,
      rowOf: (id) => mcpTestCases.find(tc => tc._id === id),
      askedFor: new Set(request.resumeTestCaseIds ?? []),
      runsTests: !isAiMode || requestedPhases.includes('execute') || requestedPhases.includes('heal'),
    })

    if (!runStep.run) {
      // Five distinct early-exit cases share this branch — distinguish
      // them so the log message matches the user's request:
      //   - a Resume whose batch has no test ready to run: warn-level,
      //     with the tests that couldn't be written still in the summary
      //   - all existing scripts skipped because they're already green
      //     (the execute-resume tightening): legitimate no-op, info-
      //     level. Distinguished from the next case because "no scripts
      //     to load" and "scripts to load but every one was green" are
      //     different operator-facing situations — one is "you have not
      //     scripted any tests yet," the other is "you have, and they
      //     all passed."
      //   - plan-only intent (Generate / Execute / Heal all unselected):
      //     legitimate no-op, info-level
      //   - resume with Execute/Heal requested but nothing to load:
      //     the user's request was silently dropped, warn-level
      //   - generate requested but the agent produced nothing: same
      //     warn as before
      const generateRequested = !isAiMode || requestedPhases.includes('generate')
      const executeOrHealRequested = isAiMode && (
        requestedPhases.includes('execute') || requestedPhases.includes('heal')
      )
      if (runStep.reason === 'no-test-ready') {
        logRunLine(sayLine, 'warn', { stage: 'run', result: 'skipped', said: ['no test this Resume picked was ready to run, so nothing ran'] })
      } else if (allGreenSkipped) {
        logRunLine(sayLine, 'info', { stage: 'run', result: 'skipped', said: ['every test this Resume asked for already passes, so nothing ran'] })
      } else if (executeOrHealRequested) {
        logRunLine(sayLine, 'warn', { stage: 'run', result: 'skipped', said: ['this Resume found no written tests to run', 'run Create Tests first to write them'] })
      } else if (!generateRequested) {
        logRunLine(sayLine, 'info', { stage: 'write', result: 'skipped', said: ["this run only plans tests, so none were written or run"] })
      } else {
        logRunLine(sayLine, 'warn', isAiMode
          ? { stage: 'write', result: 'not-written', said: ['no test was written, so nothing ran', 'look at the write lines above for why'] }
          : { stage: 'run', result: 'skipped', said: ['no written test was found to run'] })
      }
      // A run canceled during planning arrives here with no scripts too.
      // It stays canceled: marking it completed would read as a run that
      // finished and found nothing to test.
      progress.status = runningTest.cancelled ? 'cancelled' : 'completed'
      await failIfConnectionsRefused(false)
      progress.phase = undefined
      progress.progress = 100
      progress.summary = {
        total: 0, passed: 0, failed: 0, skipped: 0,
        generationFailed: generationFailures.length,
      }
      onProgress(progress)
      // Every test it was asked for went unwritten: say so, or nobody hears.
      if (generationFailures.length > 0 && progress.status === 'completed') afterSave.push(() => notifyRunCompleted())
      return
    }

    // ── Lint ──

    const lintResult = lintScripts(runDir)
    if (lintResult.totalFixes > 0) {
      log(progress, 'debug', `Script linter: fixed ${lintResult.totalFixes} issues in ${lintResult.linted} scripts`)
      const persisted = await persistLintFixesToDb(
        lintResult.modifiedFiles, request.applicationId, variantId, runningTest.id,
        (level, msg, ...rest) => log(progress, level, msg, ...rest),
      )
      if (persisted > 0) {
        log(progress, 'debug', `Persisted linter fixes to ${persisted} TestScript record(s)`)
      }
    }

    ensureNodeModulesLink(runDir)

    // ── Test data pre-execute setup ──
    // No literal substitution anymore — data is read at
    // runtime via readData. File cells are materialized at readData time
    // by the runtime data resolver for the resolved row; the legacy
    // pre-execute `materializeStaticRunFiles` pass (which read the retired
    // `TestData.sharedSets[]`) was removed with the embedded test-data
    // model. In "all rows" mode the main pass and the heal loop run
    // as row 0: `buildRunDataEnv` pins it, for this step and the generator's
    // setup alike, and the per-row passes below set their own row.
    const testDataMode = request.testDataMode || 'off'

    // ── Execute ──

    // Honor template phases — if the template doesn't include 'execute'
    // (e.g. "Plan only" or "Plan + Generate" templates), stop here. In
    // suite/replay mode executing is always implied (no templates).
    // Healing implies running too: the heal loop fixes what this run
    // found, so a heal-only resume that stopped here healed nothing, a
    // failing test or a cleanup that didn't confirm alike.
    const shouldExecute = !isAiMode || requestedPhases.includes('execute') || requestedPhases.includes('heal')
    if (!shouldExecute) {
      logRunLine(sayLine, 'info', { stage: 'run', result: 'skipped', said: ["this run doesn't run tests"] })
      progress.status = 'completed'
      await failIfConnectionsRefused(false)
      progress.phase = undefined
      progress.progress = 100
      progress.summary = {
        total: 0, passed: 0, failed: 0, skipped: 0,
        generationFailed: generationFailures.length,
      }
      onProgress(progress)
      // A run that only writes tests ends here: it still says how many it
      // couldn't write.
      if (generationFailures.length > 0 && !connectionLimitFailed) afterSave.push(() => notifyRunCompleted())
      return
    }

    progress.phase = 'executing'
    progress.progress = 50
    onProgress(progress)

    // The page planning and writing started from would run as a test. So
    // would a setup seed the generator left behind: each is removed right
    // after its setup, and this sweep catches one a crash left (ADR 0041).
    removeSeed(runDir)
    const leftoverSeeds = removeLeftoverSetupSeeds(runDir)
    if (leftoverSeeds.length > 0) {
      log(progress, 'debug', `Removed ${leftoverSeeds.length} leftover setup file(s) before the run: ${leftoverSeeds.join(', ')}`)
    }

    // Execute-phase env for the Playwright subprocess: the run's data
    // environment (`buildRunDataEnv`, the same one the generator's setup
    // gets), extended below with the reporter's keys. Fixture specs read
    // AUTH_<ROLE>_<FIELD> at runtime; values never appear in the emitted
    // source.
    const authEnv = await buildRunDataEnv({
      agentAuthEnv, credentials, runId: runningTest.id, workspaceId, variantId,
      testDataMode: request.testDataMode,
      addresses: runAddresses,
      logPlans: (msg) => log(progress, 'debug', msg),
    })

    // ── Sign-in preflight ──
    // Generation validates every role-tagged test's sign-in before it
    // spends agent budget. A resume/replay run never reaches that phase, so
    // it used to launch a sign-in that could not possibly work: it failed
    // inside the browser and the operator got the runtime assertion instead
    // of the sentence written for them. The invariant this restores is that
    // EVERY path reaching execution has passed the same preflight — the
    // generated path satisfies it at the generate seam, the replay paths
    // here, both through the one `findSignInBlocksForTests` sequence so the
    // checks and their wording cannot drift apart.
    //
    // This is the right seam because `authEnv` is final on the line above:
    // credential values plus each curated helper's discovered sign-in
    // address, and the fixture plans were just read for the overlay. Nothing
    // extra is fetched for the checks themselves.
    if (executeTestCases.length === 0 && (request.testCaseIds?.length ?? 0) > 0) {
      // Suite/replay names the ids it replays on the request.
      executeTestCases = await testCaseRepo.findByIds(request.testCaseIds!)
    }
    if (hasRoleTaggedTests(executeTestCases)) {
      // The same check the generator and Resume run, on the environment this
      // phase signs in with, so no saved address is added to it here.
      const blocked = await findSignInBlocksForTests(variantId, executeTestCases, { authEnv, addSavedAddresses: false })
      if (blocked.length > 0) {
        // Report EVERY affected test, not just the first — otherwise a run
        // with two sign-in problems reveals them one failed run at a time.
        // Only these tests are stopped; the rest of the run executes.
        const blockExecuteTestCase = createBlockTestCase({
          checkpoint: createCheckpointService(),
          log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
          runId: runningTest.id,
          workspaceId,
          applicationId: request.applicationId,
          variantId,
          phase: 'executing',
        })
        for (const b of blocked) {
          await blockExecuteTestCase(b.testCaseId, b.testCaseName, b.reason, 'sign-in')
        }
      }
    }
    // AUT regression dashboard data plane: scope env vars the
    // results reporter reads inside the Playwright subprocess. Threaded
    // alongside the AUTH_* credential keys so a single `extraEnv`
    // payload carries everything the subprocess needs. The database
    // address is never one of them: the reporter saves each result
    // through the server, with the run's token from `buildRunDataEnv`,
    // because the test code that runs in that process is written by a
    // model and isn't trusted with it.
    // Discovery vs replay discriminator. Discovery = AI-driven
    // planner runs (any pipeline that includes 'plan'); everything else
    // (suite/replay/resume-execute/resume-heal) is replay. The dashboard
    // defaults to filtering by 'replay' so the regression view doesn't
    // get polluted by discovery runs between two replays. The reporter
    // refuses to start without this var being set to a valid enum value.
    authEnv.OTTOTESTER_RUN_TYPE = (request.phases?.includes('plan')) ? 'discovery' : 'replay'
    // Browser the run executed against. The resultsReporter stamps
    // it onto `RunExecutionSummary.browser` at onEnd so the dashboard
    // can label each replay's engine. Reuses the same env-var protocol
    // as RUN_TYPE above; reporter coalesces an unset/invalid value to
    // 'chromium' (matches historical default).
    authEnv.OTTOTESTER_BROWSER = browserConfig.type
    // testScriptId manifest. The reporter joins TestExecution →
    // TestScript at write time so the triage endpoint can group
    // execution history per logical test via the stable `testCaseId`.
    // The mapping (`name → testScriptId`) exists in-memory here as
    // `replayScriptIdByName`. Persist it to a JSON file at a known path
    // inside `runDir`, and thread the path via `OTTOTESTER_MANIFEST_PATH`.
    //
    // This comment previously claimed discovery runs reach here with
    // the map populated, "stamped by the planner after script generation".
    // They did not: the map was filled only on resume, resume-heal and
    // suite/replay, so a generation run wrote a ZERO-ENTRY manifest and
    // saved no per-test result. Generation now adds the scripts it wrote
    // (`writtenScriptIdsByKey`).
    //
    // The belief was load-bearing and wrong. It is why the healer's
    // curated-fixture gate looked intermittent — the gate resolved a failing
    // test through this map, so it worked on resume runs and silently did not
    // on generation runs. That gate no longer depends on this map (identity
    // now comes from the id in the spec's own header), but the comment is
    // corrected here so the next reader is not misled the same way.
    //
    // Failure mode: if the write fails, we let it raise. The reporter
    // is required to stamp `testScriptId` on every doc — silently
    // continuing without a manifest would
    // produce TestExecutions that break the triage join. Better to
    // surface the failure at the orchestrator boundary than write
    // unjoinable data.
    // Keyed by each result's file and title (`resultKeyOf`), so two tests
    // with one title and a bundled suite's members each reach their own
    // script. The reporter reads it with `scriptIdForResult`.
    const manifestPath = writeResultsManifest(runDir, replayScriptIdByKey)
    authEnv.OTTOTESTER_MANIFEST_PATH = manifestPath
    log(progress, 'debug',
      `Wrote testScriptId manifest: ${replayScriptIdByKey.size} entries → ${manifestPath}`,
    )
    // Persist run-level tags onto the authoritative TestRun record.
    // Replaces an older path that threaded
    // `buildTag` / `environmentTag` through env vars to the results
    // reporter, which stamped them onto the RunExecutionSummary
    // projection (the wrong plane — a derived doc held the only copy).
    // CI-triggered runs carry `request.buildTag`; the in-app runner
    // leaves both unset until the tag UI lands (Slice 1).
    //
    // Sets individual `tags.<key>` paths rather than replacing the
    // whole `tags` map — so a heal/retry re-entry, or a tag written
    // by another path (post-hoc edit, baseline), is never clobbered.
    const tagPatch: Record<string, string> = {}
    if (request.buildTag?.trim()) tagPatch['tags.release'] = request.buildTag.trim()
    if (request.environmentTag?.trim()) tagPatch['tags.environment'] = request.environmentTag.trim()
    if (Object.keys(tagPatch).length > 0) {
      await runRepo.updateRunStatus(runningTest.id, tagPatch)
    }
    if (Object.keys(authEnv).length > 0) {
      // Group by role for readability — "AUTH_APPLICANT_USERNAME, AUTH_APPLICANT_PASSWORD"
      // becomes "Applicant: USERNAME, PASSWORD".
      const byRole: Record<string, string[]> = {}
      for (const key of Object.keys(authEnv)) {
        const m = key.match(/^AUTH_(.+)_(USERNAME|PASSWORD|TOKEN|TOTP_SECRET)$/)
        if (!m) continue
        const role = m[1]
        const field = m[2]
        if (!byRole[role]) byRole[role] = []
        byRole[role].push(field)
      }
      const summary = Object.entries(byRole).map(([role, fields]) => `${role}=[${fields.join(',')}]`).join(' ')
      log(progress, 'debug', `Auth env composed for subprocess: ${summary}`)
    } else if (credentials.length > 0) {
      // Credentials exist on the variant but produced zero env vars —
      // values are missing on every credential. Common cause: user
      // configured credential rows but didn't fill in usernames/passwords.
      logRunLine(sayLine, 'warn', { stage: 'setup', result: 'failed', said: [`${count(credentials.length, 'saved sign-in')} but none has its values filled in, so sign-in steps type blank values`, 'fill in each sign-in in Test Data'] })
    }

    // Write the composed env keys (NOT values) to a file in the run dir
    // so we can verify env-var injection without guessing. The fixture
    // spec's first line reads process.env at runtime; this file is
    // what the orchestrator handed to the subprocess. If the two
    // disagree (orchestrator says "AUTH_FOO_USERNAME present", spec
    // can't read it), the propagation between server and Playwright
    // subprocess is the bug. If both agree but the field is still
    // blank in the form, the bug is somewhere else entirely.
    try {
      writeFileInFolder(runDir, '.auth-env-keys.txt', Object.keys(authEnv).sort().join('\n') + '\n')
    } catch { /* best effort */ }

    // Which tests are expected to clean up after themselves, fixed now
    // and saved with each result, so planning again never changes this
    // run's warnings. The record then keeps every pass's cleanups.
    // Whether another test requires a test comes from the run's chains as
    // they stand now: the ones its config was written from, or one read
    // here for a replay, which keeps none. Without them, every test with a
    // Provides label counts as required and keeps its data. The chains also
    // name the tests whose data is removed once each pass's tests are done.
    let chainsNow: RunChains | undefined = configChains
    if (!chainsNow) {
      try {
        chainsNow = await readRunChains(variantId)
      } catch (err) {
        log(progress, 'debug', `Couldn't read which tests other tests require, so no test with a Provides label cleans up in this run, and each test keeps the cleanup status it had`, String(err instanceof Error ? err.message : String(err)))
      }
    }
    const requiredNow = chainsNow?.required
    const expectingCleanup = await loadTestsExpectingCleanup(
      mcpTestCases, replayScriptIdByName.values(), id => !requiredNow || requiredNow.has(id), (level, message, ...rest) => log(progress, level, message, ...rest),
    )
    // Without the chains, a test with a Provides label that would clean up
    // reads as required, so the list isn't complete either.
    const runCleanups = new RunCleanups(
      expectingCleanup.titles, chainsNow?.cleansUpAfterPass ?? [], expectingCleanup.complete && requiredNow !== undefined,
    )
    runCleanups.writeList(runDir, runningTest.id, (level, message, ...rest) => log(progress, level, message, ...rest))
    const runStepPassKey = cleanupPassKeyFromEnv(authEnv)

    const checkpoint = createCheckpointService()
    const testNameToId = new Map<string, string>()
    for (const tc of mcpTestCases) {
      testNameToId.set(tc.name, tc._id)
    }
    // For the line naming a failed test's plan step: the run's own tests and
    // the ones a suite or replay runs, each once, found by the same lookup
    // the health write uses below.
    const testsForLines = [...new Map([...mcpTestCases, ...executeTestCases].map(tc => [tc._id, tc])).values()]
    const lineMaps = { replayScriptIdByName, testNameToId, runDir, scriptIdByKey: replayScriptIdByKey }

    // Checkpoint: started executing
    for (const tc of mcpTestCases) {
      await checkpoint.checkpoint({
        runId: runningTest.id, workspaceId, applicationId: request.applicationId,
        variantId, phase: 'executing', testCaseId: tc._id, status: 'started',
      })
    }

    // Load the run's sign-in helper plans once, up front, so the
    // per-test log callback below can name a helper that times out (its role
    // and name) without an async lookup on the hot path. Best-effort: a read
    // failure just leaves timeouts with the generic line. The limit shown is
    // the SAME number a sign-in step's project enforces (resolveFixturesTimeoutMs),
    // so the feed never names a limit the run didn't actually use.
    //
    // Sign-in helpers ONLY — a role, and not a state fixture. State fixtures
    // are also `type:'fixture'` rows under `_fixtures/`, so without this filter
    // a state-fixture timeout would be mislabeled as a sign-in helper. This is
    // the same scope the auth-helper lookup uses (`role`, no `stateId`).
    let signInHelperPlans: Awaited<ReturnType<typeof getFixturePlans>> = []
    try {
      signInHelperPlans = (await getFixturePlans(variantId)).filter((p) => !!p.role && !p.stateId)
    } catch (err) {
      log(progress, 'debug', `Could not load sign-in helpers for run ${runningTest.id}`,
        err instanceof Error ? err.message : String(err))
    }
    const fixturesTimeoutMs = resolveFixturesTimeoutMs(
      FIXTURE_TIMEOUT_FLOOR_MS, browserConfig.timeout || DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
    )
    // The setup lines of every pass that runs tests, this one and each
    // later data row's, so each says its sign-ins the same way.
    const setupLines: SetupLines = {
      signingInFirst: (uses) => {
        for (const use of uses) logRunLine(sayLine, 'info', setupStartedParts(use.role, use.tests))
      },
      ended: (result) => {
        // A sign-in helper that timed out names the helper, its role and
        // the limit it hit.
        const timedOut = enrichSignInTimeout({
          file: result.file, timedOut: !!result.timedOut,
          helpers: signInHelperPlans, timeoutMs: fixturesTimeoutMs,
        })
        logRunLine(sayLine, result.status === 'passed' ? 'info' : 'warn',
          setupEndedParts(result.name, result.status === 'passed', result.duration / 1000, timedOut ?? undefined))
      },
    }

    // The config of the run step: the projects the specs now in the folder
    // need, whichever path put them there, so nothing signs in for a test
    // this run doesn't run.
    const runStepOptions = { runTestCaseIds, log: sayLine }
    const { signsInFor } = await writeRunStepConfig(runDir, request, browserConfig, runStepOptions)
    setupLines.signingInFirst(signsInFor)
    let runStepSessions = sessionsInRunFolder(runDir)

    // The stage's first line, when its first test begins: the sign-in
    // steps run before it, and say their own setup lines. Each test's own
    // line names it, so this one only counts them. Said at the latest
    // when the pass ends, so a pass whose tests never began still has it.
    let runStartSaid = false
    const sayRunStarted = (): void => {
      if (runStartSaid) return
      runStartSaid = true
      logRunLine(sayLine, 'info', runStartedParts(scriptCount))
    }
    let testsCompleted = 0
    const configFile = 'playwright.config.ts'
    executeResult = await runPlaywright({
      runDir, runUser, request, browserConfig, totalTests: scriptCount,
      runId: runningTest.id, configFile, extraEnv: authEnv,
      cleanupTests: runCleanups.expectedCount,
      onTestComplete: (result) => {
        testsCompleted++
        recordResult(progress.results, runCleanups.arrived(runStepPassKey, result))
        progress.progress = 50 + Math.round((testsCompleted / scriptCount) * 25)
        // The same builder the save uses, so setup steps stay out of the
        // counts while the run goes too.
        progress.summary = summarizeResults(progress.results, { generationFailed: generationFailures.length })
        // A setup step, such as a sign-in, ends the setup stage for the
        // tests that need it. A sign-in helper that timed out names the
        // helper, its role and the limit it hit (`setupLines`).
        if (result.setupStep) {
          setupLines.ended(result)
        } else {
          // A failure with a step the code can name says it there; any
          // other gets its own line.
          const failedLine = result.status === 'passed' ? undefined : failedRunParts(result, testsForLines, lineMaps)
          if (failedLine) logRunLine(sayLine, 'warn', failedLine)
          else if (result.status === 'skipped') logRunLine(sayLine, 'info', testSkippedParts('run', result.name, "it didn't run"))
          else logRunLine(sayLine, result.status === 'passed' ? 'info' : 'warn', testRanParts('run', result.name, result.status === 'passed', result.duration / 1000, result.error))
        }
        onProgress(progress)
      },
      // Each test step as it ends, named by its test's plan as the test's
      // own line is. A sign-in helper's steps stay out: its setup lines say it.
      onStepComplete: (step) => {
        if (step.setupStep) return
        logRunLine(sayLine, step.passed ? 'info' : 'warn', testStepParts('run', step.testTitle, step, planStepsForResult({ name: step.testTitle, file: step.file }, testsForLines, lineMaps)))
        onProgress(progress)
      },
      // What the live run card names, set as each test actually starts.
      // Not the checkpoints above, which mark every test before any runs.
      onTestBegin: (test) => {
        sayRunStarted()
        progress.currentTest = { ...test, activity: 'running' }
        onProgress(progress)
      },
      onStderr: (line) => log(progress, 'debug', 'Playwright stderr', line),
    })
    progress.currentTest = undefined
    sayRunStarted()
    // Own copies that never started count before the pass is read (ADR 0041).
    recordNotStartedCopies(progress.results, runDir, runningTest.id)
    // Every cleanup the pass left evidence of, a test it stopped included.
    await finishPassCleanups(runCleanups, progress.results, runDir, runningTest.id, runStepPassKey,
      { runUser, request, browserConfig, configFile, env: authEnv }, (level, message, ...rest) => log(progress, level, message, ...rest))
    keepCleanupWithoutResult(progress, runCleanups)
    // The count of tests that weren't written rides along, so the healer's
    // rebuilds, which pass this summary on, keep it too.
    progress.summary = summarizeResults(progress.results, { generationFailed: generationFailures.length })
    // The stage's last line: what this pass's tests did, counted as the
    // run's saved results are (`savedCounts`).
    logRunLine(sayLine, 'info', runDoneParts(savedCounts(progress.results)))
    onProgress(progress)

    // Checkpoint: completed executing, for this run's own tests as before.
    // Each result goes to the test whose script its health is written to
    // (`testCaseIdForResult`), by its file before its title, so a test
    // titled like a test in another file is never recorded on that one.
    const resultMaps = { replayScriptIdByName, testNameToId, runDir, scriptIdByKey: replayScriptIdByKey }
    const runTestIds = new Set(mcpTestCases.map(tc => tc._id))
    for (const result of progress.results) {
      const testCaseId = await testCaseIdForResult(result, resultMaps)
      if (testCaseId && runTestIds.has(testCaseId)) {
        await checkpoint.checkpoint({
          runId: runningTest.id, workspaceId, applicationId: request.applicationId,
          variantId, phase: 'executing', testCaseId, status: 'completed',
          data: { result },
        })
      }
    }
    await safeCommitPhase(repoHandle, 'executor', progress)

    // ── Post-execution sign-in write-back ──
    //
    // Memoize a freshly-discovered sign-in URL onto scan.authCandidates
    // ONLY after the fixture authenticated green this run (proven by
    // .auth/<role>.json existing). The match provenance was stamped on the
    // fixture plan at materialization; here, post-execution, we know which
    // roles actually signed in. Gating here (not at materialization) is the
    // correctness fix: a URL the planner merely landed on but never
    // authenticated is never written back, so run 2 can't inherit a bad
    // address. Best-effort — a write-back failure never affects the run.
    try {
      const fixturePlans = await getFixturePlans(variantId)
      await writeBackConfirmedSignIns({
        variantId,
        runDir,
        fixturePlans,
        log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
      })
    } catch (err) {
      log(progress, 'debug', `Sign-in write-back flush failed for run ${runningTest.id}`,
        err instanceof Error ? err.message : String(err))
    }

    // ── Post-run issues-summary computation ──
    //
    // Walks each TestExecution's trace.zip, computes the per-test
    // `IssuesSummary` from loadConsoleLog + loadNetworkLog, and
    // persists it back on the doc so the row-pill + run-tile UI
    // surfaces can read the aggregate counts from one cheap Mongo query without
    // a trace.zip walk per row.
    //
    // Best-effort: the helper logs but doesn't throw on per-test
    // failures, so a corrupt trace.zip on one test doesn't block
    // the summary write for the rest of the run.
    //
    // Flags come from the driving template — both default OFF, so
    // a run only walks traces + writes the issues summary when a template
    // deliberately opted in. `computeIssuesSummaryForRun` short-circuits
    // when both are off, so a non-opted-in run pays nothing here.
    //
    // A heal check re-runs the tests, so this runs again after each check
    // for the results that check saved (`onCheckFinished`), and each test's
    // counts are its last saved run's. A later data row's pass saves its
    // results apart, so it runs again for that row's results alone.
    const computeRunIssues = async (runPass?: string, dataRowIndex?: number): Promise<void> => {
      try {
        await computeIssuesSummaryForRun({
          runId: runningTest.id,
          runDir,
          ...(runPass ? { runPass } : {}),
          ...(dataRowIndex !== undefined ? { dataRowIndex } : {}),
          flags: {
            reportConsoleErrors: request.reportConsoleErrors ?? false,
            reportNetworkErrors: request.reportNetworkErrors ?? false,
          },
        })
      } catch (err) {
        // Defense-in-depth: the helper is already best-effort
        // per-test, but a top-level throw (Mongo connection drop,
        // etc.) shouldn't abort the run-level pipeline either —
        // log and continue. Downstream UI treats missing summaries
        // as silence, which is the right surface.
        log(progress, 'debug', `Issues-summary computation failed for run ${runningTest.id}`,
          err instanceof Error ? err.message : String(err))
      }
    }
    await computeRunIssues()

    // ── Post-verify generator hint extraction ──
    //
    // The generator phase once extracted hints inline from its
    // self-claimed `'verified'` items. That claim represented MCP-during-
    // exploration evidence — useful but not the same as the end-to-end
    // Playwright outcome on the assembled spec. Hints got promoted from
    // unverified-by-Playwright items, polluting the corpus when MCP
    // exploration and the final run disagreed (flaky tests, state
    // leakage, timing). Centralizing verification authority in the
    // verifier means generator hint extraction has to run AFTER
    // `runPlaywright` populates `progress.results`. The helper iterates
    // `generatorAttemptsForVerify`, materializes the canonical plan for
    // each via `planVerifier`, then runs the existing
    // `extractFromGenerationPlans` pipeline on attempts whose canonical
    // plan carries at least one `'verified'` item.
    //
    // Best-effort: a helper failure is logged but does not abort the
    // run — extraction is a hint-quality concern, the run's executor
    // results stand regardless. Empty `generatorAttemptsForVerify` (no
    // AI-mode generation this run — suite/replay, all-already-scripted
    // resume, etc.) skips the call entirely with no log noise.
    if (isAiMode && generatorAttemptsForVerify.length > 0) {
      try {
        await runPostVerifyGeneratorHintExtraction(
          generatorAttemptsForVerify,
          progress.results,
          {
            runId: runningTest.id,
            workspaceId,
            orgId,
            applicationId: request.applicationId,
            variantId,
            ...(applicationDoc?.name ? { applicationName: applicationDoc.name } : {}),
            ...(variantApplicationDomain ? { applicationDomain: variantApplicationDomain } : {}),
            ...(variantApplicationUsageContext ? { applicationUsageContext: variantApplicationUsageContext } : {}),
            ...(variantAgentPromptText ? { agentPromptText: variantAgentPromptText } : {}),
            request,
            // Run org's `'org'` model tier for the post-verify extractor.
            orgAgentModels,
            // The run's tracker as the sink so the mid-run
            // gen-hints extraction's spend lands in RunMetrics.
            usageSink: tokenTracker.asUsageSink(),
            tokenTracker,
            // The extractor runs outside any phase; this puts its span
            // under the run's top span instead of in a trace of its own.
            runTrace: trace,
            log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
          },
        )
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        log(progress, 'debug', `Post-verify generator extraction errored at the call site (run continues)`, String(reason))
      }
    }

    // ── Heal + post-heal wrap-up (multi-row, health status, results
    //    processing, residual-hints extraction) ──
    //
    // Two-level phase→agent hierarchy: the orchestrator opens a
    // level-1 `phase:healing` span that scopes the healer agent and
    // the residual-hints extractor agent (its only direct children).
    // Healer.ts opens an `agent:healer` child under `ctx.phaseSpan`;
    // the extractor block below opens `agent:extractor { kind:
    // 'residual-hints' }` directly under `phase:healing`.
    //
    // Gating: `phase:healing` only opens when there is real
    // work to do. Empty observations (phase:healing → agent:extractor
    // with zero LLM calls) polluted Langfuse traces in runs with no
    // failures. The two gates are:
    //
    //   - `hasHealingWork` — the healer would actually run a heal
    //     loop. Mirrors the early-return inside `runHealLoop`: heal
    //     requires the template to include 'heal', the request to not
    //     opt out via `healOnFailure: false`, AND at least one failure
    //     in the executor results, or a passed test whose cleanup
    //     ended "not confirmed" (`needsCleanupRepair`), which the heal
    //     loop repairs too.
    //
    //   - `hasExtractorWork` — the residual extractor would drain at
    //     least one of (a) pending tracker failures, (b) verified
    //     heals, or (c) post-heal execution failures. Heal can only
    //     reduce failure count, so `initialFailedCount > 0` is a safe
    //     upfront over-approximation for both (b) and (c); the
    //     extractor's own no-op guards handle the rare case where
    //     heal verifies every failure and there's truly nothing left
    //     to drain. (Pending tracker entries come from earlier phases
    //     like the generator's `gen-hints` extractor recording its
    //     own residue.)
    //
    // When both are false: skip the entire `phase:healing` block —
    // no span emitted at all. Symmetric with phase:planning
    // / phase:generation, except we use absence-as-skip rather than
    // an explicit `{ skipped: true }` marker: the absence of agent
    // children inside an open phase span is informative enough.
    //
    // Structural note: multi-row execution, script-health update,
    // and `processResults` are closing-beat pipeline activities but
    // not "healing" per se. They run between the healer section and
    // the extractor section because (a) multi-row depends on heal
    // having persisted any fixes to Mongo first, and (b) the
    // extractor needs the post-heal processed results. They share
    // the same try/finally as healer+extractor so phase:healing
    // closes cleanly if any of them throw, but they emit NO spans
    // of their own — phase:healing's only direct children in the
    // trace tree remain `agent:healer` and `agent:extractor`.
    // Whether the heal phase runs at all is `runHeals`, decided once with
    // the run's phases. The healer is engine-agnostic: it reads error-context.md (page
    // accessibility tree + test source) and Playwright's normalized
    // error vocabulary, both of which are the same across Chromium,
    // Firefox, and WebKit. The verification step re-runs the fix on
    // the same engine the original failure occurred on, so any fix
    // that only works on Chromium would fail verification rather than
    // ship as a false positive. The previous Chromium-only gate was a
    // precaution that pre-dated the grounded-input redesign; it is no
    // longer load-bearing.
    const initialFailedCount = progress.results.filter(r => r.status === 'failed').length

    // Generator hint adoption: snapshot the PRE-HEAL per-test
    // pass/fail BEFORE the heal loop mutates `progress.results`, then
    // judge whether each generated test reflected its injected hints.
    // Effectiveness must use the spec AS GENERATED (first run), never a
    // healer's later fix. Runs unconditionally (a clean run still
    // generated tests worth measuring), best-effort. Placed here for a
    // correct pre-heal snapshot; it precedes the heal LLM work — a
    // latency trade a follow-up can revisit by deferring the call past
    // the heal phase using this same snapshot.
    const firstRunPassedByTestCaseId = new Map<string, boolean>()
    for (const r of progress.results) {
      const tcId = testNameToId.get(r.name)
      if (!tcId) continue
      // Only DEFINITIVELY-executed tests carry a pass/fail signal — a
      // `skipped` / `pending` / `running` test must not be charged as a
      // generator FAILURE.
      if (r.status !== 'passed' && r.status !== 'failed') continue
      firstRunPassedByTestCaseId.set(tcId, r.status === 'passed')
    }
    if (firstRunPassedByTestCaseId.size > 0 && !request.billableLlmDisabled) {
      // `billableLlmDisabled` (an exhausted org's replay) skips
      // this auditor — it is billable LLM work, and it fires even on a
      // clean replay (every test passed), so gating it here is required
      // for the "replay of an exhausted org spends zero" invariant.
      // Own `agent:auditor { kind: 'generator-hint-adoption' }` span — so
      // `fetchAuditorPrompt` stamps prompt-version metadata on the right
      // span, not whatever happens to be active, mirroring the other
      // auditor stages. Best-effort: softFailure, never fails the pipeline.
      // Opened between phases, so it takes the run as its parent
      // explicitly; otherwise it would start a trace of its own.
      const genAuditorSpanStarted = observability.startAgentSpan({
        agent: 'auditor',
        metadata: { kind: 'generator-hint-adoption' },
        parent: trace,
      })
      const { span: genAuditorSpan, ctx: genAuditorCtx } = genAuditorSpanStarted
      let genAuditorSuccess = false
      let genAuditorError: string | undefined
      try {
        sayReviewEdge((level, message, details, _agent, modelSpec, words) => log(progress, level, message, details, 'auditor', modelSpec, words), 'generator-hint-adoption', 'started')
        await otelContext.with(genAuditorCtx, async () => {
          await runGeneratorAuditors(
            { runId: runningTest.id, workspaceId, orgId, applicationId: request.applicationId, variantId },
            {
              firstRunPassedByTestCaseId,
              request,
              orgAgentModels,
              usageSink: tokenTracker.asUsageSink(),
              log: (level, msg, ...rest: unknown[]) => log(progress, level, msg, detailsOf(rest), 'auditor', undefined, wordsOf(rest)),
            },
          )
        })
        sayReviewEdge((level, message, details, _agent, modelSpec, words) => log(progress, level, message, details, 'auditor', modelSpec, words), 'generator-hint-adoption', 'done')
        genAuditorSuccess = true
      } catch (err: any) {
        genAuditorError = err?.message ?? String(err)
        sayReviewSkipped((level, message, details, _agent, modelSpec, words) => log(progress, level, message, details, 'auditor', modelSpec, words), 'generator-hint-adoption', err)
      } finally {
        endAndRecordAgentSpan(genAuditorSpanStarted, 'auditor', {
          success: genAuditorSuccess,
          softFailure: true,
          ...(genAuditorError ? { error: genAuditorError } : {}),
        }, tokenTracker)
      }
    }

    // A passed test whose cleanup ended "not confirmed" in the run step
    // also starts the heal loop, which repairs its cleanup. Counted from
    // the run step's own results, before the loop changes them.
    const initialCleanupRepairCount = progress.results.filter(needsCleanupRepair).length
    const hasHealingWork = runHeals && (initialFailedCount > 0 || initialCleanupRepairCount > 0)
    // Over-approximation: `allVerifiedHeals` and post-heal execution
    // failures both depend on the heal loop, which hasn't run yet.
    // Both are bounded above by `initialFailedCount` (heal can never
    // create failures, only verify-fix or leave them). So the
    // disjunction `pendingCount > 0 || initialFailedCount > 0`
    // captures every case where the extractor will have something to
    // drain. False positives (open phase:healing for an extractor
    // that ends up with empty drains after heal verifies everything)
    // are accepted as rare and benign — the agent:extractor span
    // still appears, but the LLM calls inside are no-ops by their
    // own length-zero guards. A run whose only heal work is cleanup
    // repairs opens no extractor: a repaired cleanup is drawn on for
    // hints only when the run also had a failure.
    const hasExtractorWork = hintTracker.pendingCount > 0 || initialFailedCount > 0

    // Conditional `phase:healing` span (see the gating above). When neither
    // gate is true we skip opening the span entirely — empty observation
    // trees stop polluting Langfuse for runs with no failures.
    //
    // When the span is open, its body runs inside `context.with(...)`
    // so the inner `agent:healer` span (opened in `healer.ts`),
    // `agent:extractor { kind: 'residual-hints' }` (opened below), and
    // any AI SDK iteration wrappers inherit `healingSpan` as their OTel
    // parent. When the span is null, the body still runs but
    // outside any phase context — same shape as before.
    const healingStarted = (hasHealingWork || hasExtractorWork)
      ? observability.startPhaseSpan({ phase: 'healing', parent: trace })
      : null
    const healingSpan = healingStarted?.span ?? null
    const healingCtx = healingStarted?.ctx ?? otelContext.active()
    let healingSuccess = false
    let healingError: string | undefined
    /** Verified heals accumulated across all heal-loop iterations.
     * The orchestrator drains these into `extractFromHeals` at end
     * of pipeline, so the heal-side hint extraction shares the
     * unified end-of-pipeline drain pattern with failure-side
     * extraction. Stays empty when healing is skipped. */
    let allVerifiedHeals: import('@server/application/agents/healer.js').HealAttempt[] = []
    /** The tests whose cleanup repair the heal loop saved (`testKeyOf`):
     * the only way a heal check sets a script's `cleanupStatus`. Empty when
     * healing is skipped. */
    let savedCleanupRepairs: ReadonlySet<string> = new Set()
    /** The tests of the other fixes the heal loop saved (`testKeyOf`):
     * their new code hasn't run with its cleanup, so their `cleanupStatus`
     * stays cleared. */
    let savedFixes: ReadonlySet<string> = new Set()
    /** Post-processed results, declared outside the try so the
     * issue-tracker block below can read it on the success path.
     * Stays `undefined` if `processResults` is reached only after an
     * exception aborts the run before assignment. */
    let processed: ReturnType<typeof processResults> | undefined
    try {
     await otelContext.with(healingCtx, async () => {
      if (hasHealingWork) {
        // Wall-time bracket for the healer's AgentExecution row
        // — `startedAt` captured before the heal loop fires; `endedAt`
        // stamped at the `recordAgentExecution` call below.
        const healStartDate = new Date()
        const healResult = await runHealLoop({
          runId: runningTest.id, runDir, runUser, request, browserConfig, progress,
          scriptCount, configFile, workspaceId, orgId, variantId, checkpoint,
          // The run's shared tracker so the healer's spend lands in
          // the run rollup (byAgent['healer'] / byModel / costCents).
          tokenTracker,
          replayScriptIdByName, testNameToId,
          extraEnv: authEnv,
          cleanups: runCleanups,
          isCancelled: () => runningTest.cancelled,
          onProgress,
          log: (level, msg, details, agent, modelSpec, words) => { log(progress, level, msg, details, agent, modelSpec, words); onProgress(progress) },
          hiddenValues: () => runningTest.bearers,
          phaseSpan: healingSpan,
          applicationDomain: variantApplicationDomain || undefined,
          applicationUsageContext: variantApplicationUsageContext || undefined,
          agentPromptText: variantAgentPromptText,
          hintTracker,
          lockedOutRoles,
          // A check signs in for a session a heal made a script open.
          beforeCheck: async () => {
            const sessions = sessionsInRunFolder(runDir)
            if (sessions === runStepSessions) return
            await writeRunStepConfig(runDir, request, browserConfig, runStepOptions)
            runStepSessions = sessions
          },
          // Each check's results, the ones stamped with its pass, before
          // the next check overwrites its traces.
          onCheckFinished: computeRunIssues,
        })
        allVerifiedHeals = healResult.verifiedHeals
        savedCleanupRepairs = new Set(healResult.savedCleanupRepairs)
        savedFixes = new Set(healResult.savedFixes)

        // AgentExecution row for the healer phase. Same shape
        // as the planner + generator write paths above. The healer
        // runner populates the payload on its first per-failure
        // iteration (model / temperature / prompt are stable across
        // the loop) and `runHealLoop` merges it across heal attempts;
        // undefined when the healer never ran a failure (no heal-
        // eligible failures). No `stage` field — `stage` is populated
        // only for `agent: 'auditor'` rows. Best-effort: the helper
        // logs + swallows Mongo errors.
        if (healResult.executionRecord) {
          await recordAgentExecution({
            ctx: {
              runId: runningTest.id,
              workspaceId,
              applicationId: request.applicationId,
              variantId,
              runType,
              isResume: Boolean(isAiMode && request.resumeMode),
              request: {
                aiInstructions: request.aiInstructions,
                additionalInstructions: request.additionalInstructions,
              },
              span: healingSpan,
              startedAt: healStartDate,
              endedAt: new Date(),
            },
            agent: 'healer',
            payload: healResult.executionRecord,
            log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
          })
        }

        // Healer-stage auditor. Grades every test the healer
        // transformed this run — one HQI per healed test, comparing
        // the test as it entered this run's healer against the
        // healer's final output. Awaited inline (not spawn-and-forget)
        // so OTel trace context propagates to the auditor's LLM call.
        // Mirrors the generator-stage auditor's `agent:auditor` span
        // pattern: a level-2 `agent:auditor { kind: 'heal-quality' }`
        // span inside the active `phase:healing` context. Defense-in-
        // depth try/catch — the inner function is designed never to
        // throw, but the orchestrator's contract is "never let
        // observability work surface as a pipeline failure."
        if (healResult.healAudits.length > 0) {
          const healAuditorSpanStarted = observability.startAgentSpan({
            agent: 'auditor',
            metadata: { kind: 'heal-quality' },
          })
          const { span: healAuditorSpan, ctx: healAuditorCtx } = healAuditorSpanStarted
          let healAuditorSuccess = false
          let healAuditorError: string | undefined
          try {
            sayReviewEdge((level, message, details, _agent, modelSpec, words) => log(progress, level, message, details, 'auditor', modelSpec, words), 'heal-quality', 'started')
            await otelContext.with(healAuditorCtx, async () => {
              // Runs both heal-phase auditor stages in their required
              // order — `auditHealerBatch` (HQI) then
              // `auditHintAdoptionBatch` (hint-efficacy
              // counters). The order is load-bearing; `runHealAuditors`
              // owns it and is unit-tested for the sequence.
              await runHealAuditors(
                {
                  runId: runningTest.id,
                  workspaceId,
                  orgId,
                  applicationId: request.applicationId,
                  variantId,
                },
                {
                  healAudits: healResult.healAudits,
                  // The healer's model that produced these heals —
                  // sourced from the healer's AgentExecution payload
                  // (model is stable across the run's heal attempts).
                  ...(healResult.executionRecord?.agentModel
                    ? { healedByModel: healResult.executionRecord.agentModel }
                    : {}),
                  request,
                  // Run org's `'org'` model tier — threaded to
                  // both heal-phase auditor stages below the per-run
                  // override, above global AppSettings.
                  orgAgentModels,
                  // The run's tracker as the sink so both
                  // heal-phase audits' judge spend lands in RunMetrics.
                  usageSink: tokenTracker.asUsageSink(),
                  // The run workspace so the healer-stage auditor
                  // can load the trace neighborhood (actions before the
                  // failure) to grade upstream-cause vs downstream-symptom.
                  runDir,
                  runType,
                  // The heal-quality auditor runs inside
                  // `phase:healing`, so `progress.phase` would mis-tag
                  // its lines `healer`. Stamp `'auditor'` explicitly so
                  // every line `runHealAuditors` emits carries the right
                  // tag.
                  log: (level, msg, ...rest: unknown[]) => log(progress, level, msg, detailsOf(rest), 'auditor', undefined, wordsOf(rest)),
                },
              )
            })
            sayReviewEdge((level, message, details, _agent, modelSpec, words) => log(progress, level, message, details, 'auditor', modelSpec, words), 'heal-quality', 'done')
            healAuditorSuccess = true
          } catch (err: any) {
            healAuditorError = err?.message ?? String(err)
            sayReviewSkipped((level, message, details, _agent, modelSpec, words) => log(progress, level, message, details, 'auditor', modelSpec, words), 'heal-quality', err)
          } finally {
            // Soft failure: heal-quality auditor is best-effort
            // like the plan-quality + gen-quality stages above
            // (softFailure unconditional — see those for rationale).
            endAndRecordAgentSpan(healAuditorSpanStarted, 'auditor', {
              success: healAuditorSuccess,
              softFailure: true,
              ...(healAuditorError ? { error: healAuditorError } : {}),
            }, tokenTracker)
          }
        }

        await safeCommitPhase(repoHandle, 'healer', progress)
      }

      // ── Multi-row ── (closing-beat, emits no spans, sits inside
      // the phase:healing try/finally only so an exception here
      // doesn't leak the span. Not conceptually "healing" — appears
      // as a sibling, not a child, in the trace tree.)

      // What the last full pass left in results.json, read now: the "all
      // rows" passes below write that file again for each row, and the
      // tests a failed prerequisite skipped are known only from it.
      const runOutcomes = readRunOutcomes(runDir)

      if (testDataMode === 'all-rows') {
        const rowReports = await runMultiRowExecution({
          runId: runningTest.id, runDir, runUser, request, browserConfig, progress,
          variantId, configFile, mcpTestCases, replayScriptIdByName,
          extraEnv: authEnv,
          cleanups: runCleanups,
          isCancelled: () => runningTest.cancelled,
          onProgress,
          onRowPassFinished: dataRowIndex => computeRunIssues(undefined, dataRowIndex),
          setupLines,
          // A later row's file that didn't compile, said as its pass ends.
          onLoadErrors: errors => { sayLoadErrors(errors); onProgress(progress) },
          log: (level, msg, details, agent, modelSpec, words) => { log(progress, level, msg, details, agent, modelSpec, words); onProgress(progress) },
        })
        // Each row's report, for the row picker on Detailed test results.
        // Kept on the run, as the tests left without a result are below.
        if (rowReports.length > 0) {
          progress.rowReports = rowReports
          onProgress(progress)
          await runRepo.updateRunStatus(runningTest.id, { rowReports }).catch((err) => {
            log(progress, 'debug', `Couldn't save the list of data row reports`, String(err instanceof Error ? err.message : String(err)))
          })
        }
      }

      // A test that left cleanup evidence but no result has no row to show
      // its warning on, so the run keeps it, once every pass is over.
      keepCleanupWithoutResult(progress, runCleanups)
      if (progress.cleanupWithoutResult) {
        await runRepo.updateRunStatus(runningTest.id, { cleanupWithoutResult: progress.cleanupWithoutResult }).catch((err) => {
          log(progress, 'debug', `Couldn't save which tests may have left data with no result`, String(err instanceof Error ? err.message : String(err)))
        })
      }

      // ── Update script status ── (closing-beat, no span emitted)

      // Each script's `cleanupStatus` goes with its health: from the run
      // step's own pass, which ran the saved script, or `confirmed` when
      // the heal loop saved a repaired cleanup.
      const healthResult = await updateScriptHealthStatus(
        progress.results, replayScriptIdByName, testNameToId,
        result => {
          const key = testKeyOf(runDir, result)
          return runCleanups.savedScriptCleanupStatus(result, runStepPassKey, savedCleanupRepairs.has(key), savedFixes.has(key))
        },
        runDir,
        replayScriptIdByKey,
      )
      if (healthResult.updated > 0) {
        log(progress, 'debug', `Health status updated for ${healthResult.updated} script(s): ${healthResult.passed} healthy, ${healthResult.failed} failing`)
      }

      // A retried test that still failed, after the heal step when one ran,
      // has used its one retry, so the next Resume rewrites it. The results
      // are the last pass over the folder, which the heal step re-runs in
      // full. A test skipped because its sign-in failed did not get its
      // retry, so it keeps it.
      if (resumeRetryCases.length > 0) {
        const usedRetry = retriesThatFailed(resumeRetryCases, progress.results, resumeRetryIdByName)
        if (usedRetry.length > 0) {
          await testScriptRepo.markRerunFailed(usedRetry.map(tc => tc._id))
          for (const tc of usedRetry) logRunLine(sayLine, 'info', { stage: 'run', result: 'failed', test: tc.name, said: ['it failed again after running once more', 'the next Resume rewrites it'] })
        }
      }

      // Tests that never started because a prerequisite test or setup step
      // they need failed (ADR 0041). Playwright skipped their project, so
      // only results.json knows them. Recorded as skipped with the reason,
      // so the run counts them and says why. After the health update on
      // purpose: a test that didn't run says nothing about its script.
      await recordPrerequisiteSkips(runOutcomes, runningTest.id, progress, runCleanups)

      // ── Process results + analyze ── (closing-beat, no span emitted)

      progress.phase = 'processing'
      sayFinishStarted()
      progress.progress = 75
      onProgress(progress)

      processed = processResults(runDir, runningTest.id)

      const finalPassed = processed.results.filter(r => r.status === 'passed').length
      const finalFailed = processed.results.filter(r => r.status === 'failed').length
      if (finalPassed > 0 || finalFailed > 0) {
        log(progress, 'debug', `Test library: ${finalPassed} healthy, ${finalFailed} broken`)
      }

      // End-of-pipeline hint extraction (ADR-0007). The legacy
      // `runAnalyzerPhase` + `extractHintsFromHeals` paths collapse into
      // one unified drain → extract → upsert sequence here:
      //
      //   1. Pull executor-detected failures from the processed results
      //      and merge them into `hintTracker` alongside any failures
      //      already recorded by generator + healer phases.
      //   2. Drain the tracker → `extractFromFailures` (pattern matcher
      //      runs first inside the extractor, LLM handles the residue).
      //   3. `extractFromHeals` for verified heals accumulated by the
      //      heal loop (returned via `runHealLoop`'s return value).
      //   4. Persist both candidate sets through `upsertHints` — single
      //      policy layer, single trip through the cap/grace logic.
      //
      // Gated on `hasExtractorWork`: when there's nothing to
      // drain (no pending tracker entries, no verified heals, no
      // execution failures), the extractor span never opens — empty
      // observations stop polluting Langfuse traces.
      //
      // Also skipped when `billableLlmDisabled` (an exhausted
      // org's replay). The residual-hint extractor is billable LLM work
      // that fires on a failing replay, so gating it here is required for
      // the "replay of an exhausted org spends zero" invariant. An
      // out-of-credits org simply doesn't learn new hints from a free
      // replay — acceptable; it resumes on the next credited run.
      if (hasExtractorWork && !request.billableLlmDisabled) {
        // Two-level phase→agent hierarchy: this is the closing beat
        // of `phase:healing`. The residual-hints extractor lives as
        // an `agent:extractor { kind: 'residual-hints' }` span nested
        // inside the still-open `phase:healing` span (sibling of
        // `agent:healer`). The `kind` tag distinguishes this
        // end-of-pipeline residual flush from the mid-run
        // `gen-hints` extractor that generator.ts opens inside
        // `phase:generation`.
        // Open `agent:extractor` inside the active `phase:healing` OTel
        // context — auto-parents to `healingSpan` via context propagation.
        // Body runs inside `context.with(extractorCtx, ...)` so
        // the extractor's LLM calls inherit this span as their OTel
        // parent.
        const extractorSpanStarted = observability.startAgentSpan({
          agent: 'extractor',
          metadata: { kind: 'residual-hints' },
        })
        const { span: extractorSpan, ctx: extractorCtx } = extractorSpanStarted
        let extractorSuccess = false
        let extractorError: string | undefined
        const residualExtractorStartDate = new Date()
        try {
         await otelContext.with(extractorCtx, async () => {
          // Failed results only, less any that failed because a prerequisite
          // test didn't hand on a value (ADR 0041): that is neither a script
          // pattern nor an app pattern, as the heal loop decides too.
          // A test with own copies (ADR 0041) is grounded from the copy that
          // speaks for it, as the healer is.
          const ownEvidence = new Map(parseFailuresFromResultsJson(runDir).flatMap(f => (f.artifacts ? [[f.testName, f.artifacts] as const] : [])))
          const hintFailures = await executionFailuresForHints(
            processed!.results, runDir, replayScriptIdByName, testNameToId, m => log(progress, 'debug', m))
          for (const r of hintFailures) {
            hintTracker.recordFailure({
              phase: 'execution',
              error: r.error || 'Unknown execution failure',
              testName: r.name,
              file: r.category,
              ...(ownEvidence.has(r.name) ? { artifacts: ownEvidence.get(r.name) } : {}),
            })
          }

          // Resolve the extractor config once so we can gate failure
          // screenshots on whether that model reads images (cached lookup).
          const extractorAgentConfig = resolveAgentConfig('extractor', request, orgAgentModels)
          const extractorImageInput = (await getModelCapabilities(extractorAgentConfig.model)).imageInput
          const extractionContext = {
            appName: request.applicationId,
            orgId,
            // variantId scopes the pre-extraction
            // analyzer-context retrieval to this variant's hint corpus.
            // Same `variantId` the downstream `upsertHints` calls use,
            // so the "do not restate" hint set and the persist target
            // are guaranteed-consistent — no risk of the analyzer
            // self-filtering against hints in a different variant.
            variantId,
            // End-of-pipeline residual flush — both the leftover-
            // failures and the verified-heals batch collapse to the
            // same `agent:extractor:residual-hints` AI SDK telemetry
            // label. Matches the `kind: 'residual-hints'`
            // metadata tag on the surrounding `agent:extractor` span.
            kind: 'residual-hints' as const,
            // Per-agent model + temperature. Resolved from the
            // request here so per-run overrides
            // (`request.agentConfig.extractor`) win over env vars, with
            // the run org's `'org'` tier below the per-run knob.
            config: extractorAgentConfig,
            imageInputSupported: extractorImageInput,
            // The run's tracker as the sink so the residual
            // hints extraction's spend lands in RunMetrics.
            usageSink: tokenTracker.asUsageSink(),
            applicationContext: {
              applicationDomain: variantApplicationDomain || undefined,
              applicationUsageContext: variantApplicationUsageContext || undefined,
            },
            agentPromptText: variantAgentPromptText,
            log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => log(progress, level, msg, details),
            // Attach end-of-pipeline extractor generations under
            // the run trace.
            traceId: runningTest.id,
            // `parentObservationId` plumbing dropped here: the
            // extractor's LLM calls fire inside the active OTel context
            // (this `agent:extractor` span), so langfuse-vercel attaches
            // them via `parentSpanId` automatically — no manual id
            // threading needed.
          }

          // Filtered after the evidence loads, as in the generator's mid-run
          // drain. An empty batch makes no extraction call.
          const pending = dropRateLimitedFailures(
            hintTracker.drainPending().map(f => ({
              ...f,
              ...playwright.loadFailureGrounding({ runDir, file: f.file, testName: f.testName, ...(f.artifacts ? { artifacts: f.artifacts } : {}) }),
            })),
            test => logRunLine(sayLine, 'warn', rateLimitedParts('finish', test)),
          )
          const failureResult = await extractFromFailures(pending, extractionContext)
          const healResult = await extractFromHeals(allVerifiedHeals, extractionContext)
          // Learning that didn't happen says so, once, in fixed words: all
          // of it, or the part that failed while the rest still found hints.
          const learningFailed = failureResult.failedWith ?? healResult.failedWith
          if (learningFailed !== undefined) {
            logLearningSkipped(progress, learningFailed, failureResult.candidates.length + healResult.candidates.length > 0)
          }

          // Per-test provenance: group candidates by `sourceTestName`
          // and call `upsertHints` once per group, mirroring the legacy
          // `runAnalyzerPhase` / `extractHintsFromHeals` behavior where
          // each hint persisted with its originating test name. A single
          // batched call would drop that field for all but one group.
          if (failureResult.candidates.length > 0) {
            const groups = groupBySourceTest(failureResult.candidates)
            let inserted = 0
            for (const [sourceTestName, candidates] of groups) {
              const r = await upsertHints({
                workspaceId, variantId, runId: runningTest.id,
                // What taught it, not who wrote it.
                source: 'failure-analysis', sourceTestName, applicationId: request.applicationId,
                candidates,
                log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
                // Meter the embeds these hints trigger. The same
                // tracker the extractor's own LLM call uses a few lines up.
                usageSink: tokenTracker.asUsageSink(),
              })
              inserted += r.inserted
            }
            if (inserted > 0) logRunLine(sayLine, 'info', { stage: 'finish', result: 'done', said: [`learned ${count(inserted, 'new hint')} from failures, for later runs`] })
          }
          if (healResult.candidates.length > 0) {
            const groups = groupBySourceTest(healResult.candidates)
            let inserted = 0
            for (const [sourceTestName, candidates] of groups) {
              const r = await upsertHints({
                workspaceId, variantId, runId: runningTest.id,
                source: 'heal-analysis', sourceTestName, applicationId: request.applicationId,
                candidates,
                log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
                // Meter the embeds these hints trigger.
                usageSink: tokenTracker.asUsageSink(),
              })
              inserted += r.inserted
            }
            if (inserted > 0) logRunLine(sayLine, 'info', { stage: 'finish', result: 'done', said: [`learned ${count(inserted, 'new hint')} from repairs, for later runs`] })
          }
          // Write the extractor's AgentExecution row carrying the
          // analyzer's reasoning + prompt/model provenance. This is the
          // END-OF-PIPELINE residual
          // extractor call — fires LAST per run, so it naturally wins
          // the upsert against any mid-run extractor writes that the
          // generator made earlier under the same (runId, agent='extractor')
          // unique key. Both `failureResult` and `healResult` share the
          // same extractor call shape (same model, same prompt builder
          // family — failure vs heal differ in prompt body but both
          // resolve under the analyzer prompt namespace); we prefer
          // the failure-side record because it carries the
          // `analyzer.failure_extraction.system` prompt metadata, which
          // is the canonical "what produced the residual hints" answer.
          // The heal-side record (different prompt name) is dropped at
          // this seam — Phoenix span data still carries both for
          // per-call drill-down. Reasoning falls back to heal-side when
          // failure-side didn't emit one so the row stays populated.
          const residualExecutionRecord = failureResult.executionRecord ?? healResult.executionRecord
          if (residualExecutionRecord) {
            const residualReasoning =
              failureResult.reasoning ?? healResult.reasoning ?? residualExecutionRecord.reasoning
            await recordAgentExecution({
              ctx: {
                runId: runningTest.id,
                workspaceId,
                applicationId: request.applicationId,
                variantId,
                runType,
                isResume: Boolean(isAiMode && request.resumeMode),
                request: {
                  aiInstructions: request.aiInstructions,
                  additionalInstructions: request.additionalInstructions,
                },
                span: extractorSpan,
                startedAt: residualExtractorStartDate,
                endedAt: new Date(),
              },
              agent: 'extractor',
              payload: {
                ...residualExecutionRecord,
                ...(residualReasoning ? { reasoning: residualReasoning } : {}),
              },
              log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
            })
          }
          extractorSuccess = true
         })
        } catch (extractErr) {
          extractorError = extractErr instanceof Error ? extractErr.message : String(extractErr)
          logLearningSkipped(progress, extractErr)
        } finally {
          endAndRecordAgentSpan(extractorSpanStarted, 'extractor', {
            success: extractorSuccess,
            ...(extractorError ? { error: extractorError } : {}),
          }, tokenTracker)
        }
      }
     })
     healingSuccess = true
    } catch (err) {
      // Anything thrown inside the healing block (heal loop,
      // multi-row, health update, processResults, or the residual
      // extractor's outer scaffolding) lands here. Record the error
      // on the phase span via the finally below, then re-throw so
      // the run's outer catch marks the run failed.
      healingError = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      // Close phase:healing. If the span was never opened (both
      // gates false), skip endPhaseSpan entirely — `healingSpan` is
      // null in that case. The span covers wall-clock time including
      // the closing-beat operations above, but only `agent:healer`
      // and `agent:extractor` appear as direct children in the trace
      // tree.
      if (healingSpan) {
        observability.endPhaseSpan(healingSpan, {
          success: healingSuccess,
          ...(healingError ? { error: healingError } : {}),
        })
      }
    }

    // ── Report failures to issue tracker (replay only, after full results are parsed) ──

    if (request.createIssueOnFailure && request.testCaseIds && processed) {
      const failedProcessed = processed.results.filter(r => r.status === 'failed')
      if (failedProcessed.length > 0) {
        const issueFailures = failedProcessed.map(r => ({
          name: r.name,
          testCaseId: testNameToId.get(r.name),
          error: r.error,
          screenshot: r.screenshot,
          steps: r.steps?.map(s => ({ name: s.name, status: s.status, error: s.error })),
        }))
        const issuesCreated = await reportFailuresToIssueTracker({
          applicationId: request.applicationId,
          runId: runningTest.id,
          failures: issueFailures,
          log: (level, msg, ...rest) => { log(progress, level, msg, ...rest); onProgress(progress) },
        })
        if (issuesCreated > 0) {
          logRunLine(sayLine, 'info', { stage: 'finish', result: 'done', said: [`opened ${count(issuesCreated, 'issue')} in the issue tracker`] })
        }
      }
    }

    // ── Complete ──

    // Classify a load/collection failure (an INFRASTRUCTURE error: a
    // spec that wouldn't load, a compile error, a runner crash) BEFORE
    // declaring the run complete. `scriptCount` is what we PREPARED for
    // execution; `progress.results.length` is what Playwright actually
    // COLLECTED. A normal run — even one where every test failed — collects
    // > 0, so this never flags ordinary assertion failures. (A non-execution
    // run took an early return above and never reaches here.)
    // Detection is count-based (`scriptCount` prepared vs `progress.results`
    // collected — the latter reflects the LAST pass, since the healer
    // resets+repopulates it), so it's correct on every execute path. The
    // captured `executeResult` is best-effort enrichment (it covers the main
    // execute pass; a multi-row/healer re-run isn't captured) — the classifier
    // tolerates it being null or from an earlier pass.
    // The run step's own report, read whatever the counts say: a run of
    // several data rows can collect more results than scripts while one
    // file never compiled. Later rows' errors were found as they ran.
    const runStepLoadErrors = scriptCount > 0 ? parseLoadErrorsFromResultsJson(runDir) : []
    const loadFailure = classifyLoadFailure({
      prepared: scriptCount,
      collected: progress.results.length,
      result: executeResult,
      // Each file once, though every pass that ran it reported it.
      loadErrors: [...loadErrorsFound, ...runStepLoadErrors.filter(e => !loadErrorKeys.has(loadErrorKey(e)))],
    })

    progress.status = loadFailure ? 'failed' : 'completed'
    await failIfConnectionsRefused(false)
    progress.phase = undefined
    progress.progress = 100
    // Counted as the save counts them, so the last line's counts and the
    // saved run's never differ.
    progress.summary = savedCounts(progress.results, { generationFailed: generationFailures.length })

    if (loadFailure) {
      // Surface the failure: a plain reason on the run (so the operator isn't
      // told a broken run "passed with 0 tests") and a Sentry report with the
      // prepared-vs-collected counts + the stderr excerpt. Reported THROUGH the
      // errorReporter abstraction (no vendor name in this layer). Best-effort —
      // a reporting failure must never change the run outcome.
      log(progress, 'debug', `Run could not execute its tests — ${loadFailure.logDetail}`)
      logRunLine(sayLine, 'error', { stage: 'run', result: 'error', said: [loadFailure.headline.trim().replace(/\.$/, '')] })
      // Each file that didn't compile, once: a later row's is already said.
      sayLoadErrors(runStepLoadErrors)
      // Persist directly on the run (top-level field; the caller's terminal
      // `summary` write doesn't touch it) so it survives across every
      // run-dispatch path — same approach as the `ranPhases` and count stamps.
      // A run over the connection limit keeps the limit's reason; the load
      // failure is still logged above and reported below.
      if (!connectionLimitFailed) {
        // The reason can quote the compiler, which can quote a secret
        // typed into a script, so it is masked as a log line is.
        const errorReason = maskForRunLog(loadFailure.operatorMessage, runningTest)
        progress.errorReason = errorReason
        void runRepo.updateRunStatus(runningTest.id, { errorReason }).catch((err) => {
          log(progress, 'debug', `Failed to persist errorReason`, String((err as Error)?.message ?? String(err)))
        })
      }
      try {
        getErrorReporter().captureException(
          new Error(`Playwright load failure: ${loadFailure.logDetail}`),
          {
            tags: { errorType: 'playwright-load-failure' },
            extra: {
              runId: runningTest.id,
              prepared: scriptCount,
              collected: progress.results.length,
              exitCode: executeResult?.exitCode ?? null,
              signal: executeResult?.signal ?? null,
              stderrExcerpt: (executeResult?.stderrTail ?? '').slice(-2000),
            },
          },
        )
      } catch (err) {
        log(progress, 'debug', `Failed to report load failure`, String((err as Error)?.message ?? String(err)))
      }
    }
    // The run's final cost is not worked out here. It is computed and
    // saved once, on the run's `RunMetrics`, by `materializeRunMetrics` in
    // this run's `finally`, the one record that owns it (ADR 0039). The
    // customer's credits line and `progress.costCents` take that figure.

    // BI rollup + coverage snapshot moved to this run's `finally` block.
    // They previously sat here, in the main body after the
    // execute/heal phases — but the `scriptCount === 0` early return that
    // generation-only / plan-only / resume-all-green runs take fires
    // before this point, so those runs skipped the BI rollup and never
    // got a `bi.runMetrics` doc (their plan+generate+auditor spend
    // missing from BI). Running them in the `finally` — alongside
    // `endRunTrace` and `recordRunSpend`, which already finalize on
    // every completion path — fixes that. `materializeRunMetrics` must
    // precede `recordRunSpend` there (it reads `RunMetrics.totalCostCents`).

    onProgress(progress)

    // Fire run.failed when the happy path completes with at least one
    // failure: a failed test or a failed setup step, which the
    // counts leave out. Crash-path emit lives in the outer catch.
    // Wrapped — notification failure must NEVER affect run status.
    // The run's alerts, sent once its end is saved (`endRun`): they read
    // the saved run. The counts are this run's last, as saved.
    const summary = progress.summary
    afterSave.push(async () => {
      if (runSummaryHasFailure(summary) && !connectionLimitFailed) {
        try {
          await notifications.notifyEvent({
            workspaceId,
            applicationId: request.applicationId,
            variantId,
            runType,
            runId: runningTest.id,
            eventType: 'run.failed',
            severity: 'warning',
            payload: {
              failedCount: summary.failed,
              totalCount: summary.total,
              ...(summary.setupFailed ? { setupFailedCount: summary.setupFailed } : {}),
              ...(summary.generationFailed ? { generationFailedCount: summary.generationFailed } : {}),
              applicationName: applicationDoc?.name,
            },
          })
        } catch (notifyErr) {
          log(progress, 'debug', `[notifications] notifyEvent(run.failed) failed`, String(notifyErr instanceof Error ? notifyErr.message : String(notifyErr)))
        }

        // Fire run.regressed in addition when previously-passing tests
        // failed this run. Distinct from run.failed — a
        // regression points to a recent change in a way that a
        // never-passed flake doesn't. Discovery runs can't have a
        // meaningful delta (planner emits different test sets each
        // run); `RegressionDeltaNotApplicableError` is the typed
        // signal — silently skip those.
        try {
          const delta = await getRegressionDelta({ workspaceId, runId: runningTest.id })
          if (delta && delta.newlyFailing.length > 0) {
            await notifications.notifyEvent({
              workspaceId,
              applicationId: request.applicationId,
              variantId,
              runType,
              runId: runningTest.id,
              eventType: 'run.regressed',
              severity: 'warning',
              payload: {
                regressedCount: delta.newlyFailing.length,
                applicationName: applicationDoc?.name,
              },
            })
          }
        } catch (notifyErr) {
          if (notifyErr instanceof RegressionDeltaNotApplicableError) {
            // Discovery runs — expected, swallow.
          } else {
            log(progress, 'debug', `[notifications] run.regressed delta/notify failed`, String(notifyErr instanceof Error ? notifyErr.message : String(notifyErr)))
          }
        }
      }

      // Fire run.completed on EVERY successful path through the
      // happy branch — regardless of pass/fail. Recipients
      // opt in via Preferences (defaults OFF on both transports
      // since per-run notifications are noisy for most users). The
      // attached PDF is built by the email transport's
      // `run.completed` attachment builder at dispatch time.
      //
      // Crash path doesn't fire this — `run.failed` already covers
      // the crash case with `severity: critical` and a different
      // body shape; double-emailing the same crash with both events
      // would be noise.
      // Captured console/network counts for the email's
      // one-line issues summary. Best-effort + isolated: a failure here
      // must not suppress the notification, so we default to omitting the
      // issues line rather than letting the query throw into the notify.
      let issues: { console: number; network: number; tests: number } | undefined
      try {
        const issueTests = (
          await getRunIssueEntries({ workspaceId, runId: runningTest.id })
        ).tests
        if (issueTests.length > 0) {
          issues = {
            console: issueTests.reduce((s, t) => s + t.console.length, 0),
            network: issueTests.reduce((s, t) => s + t.network.length, 0),
            tests: issueTests.length,
          }
        }
      } catch (issuesErr) {
        log(progress, 'debug', `[notifications] run issues count failed`, String(issuesErr instanceof Error ? issuesErr.message : String(issuesErr)))
      }

      // A run the connection limit failed already sent run.failed.
      if (!connectionLimitFailed) await notifyRunCompleted(issues)
    })

  } catch (err) {
    progress.status = 'failed'
    // The counts the run saves, then the stopped line, as on every other
    // way a run ends. Counted from the results, as the save counts them.
    progress.summary = savedCounts(progress.results, { generationFailed: progress.summary?.generationFailed })
    // Its last lines are said at its end (`endRun`), after its counts.
    stoppedOn = { err }
    // A failure the run can explain in plain words: the account may not
    // spend, the AI supplier refused or never answered the planning call,
    // or a browser action ran past the run's limit.
    // Saved on the run like a load failure, so the run page shows it after
    // the live view is gone. Scripts already written are kept by the
    // finalize step below, as for any failed run.
    const reason = runFailureReason(err)
    if (reason) {
      progress.errorReason = reason
      void runRepo.updateRunStatus(runningTest.id, { errorReason: reason }).catch((persistErr) => {
        log(progress, 'debug', `Failed to persist errorReason`, String((persistErr as Error)?.message ?? String(persistErr)))
      })
    }
    onProgress(progress)

    // Crash-path emit — severity bumped to `critical` (the run didn't
    // just have failing tests, it crashed) and `errorMessage` set so
    // the renderer produces the crash phrasing. Best-effort.
    afterSave.push(async () => {
      try {
        await notifications.notifyEvent({
          workspaceId,
          applicationId: request.applicationId,
          variantId,
          runType,
          runId: runningTest.id,
          eventType: 'run.failed',
          severity: 'critical',
          payload: {
            errorMessage: err instanceof Error ? err.message : String(err),
            ...(generationFailures.length > 0 ? { generationFailedCount: generationFailures.length } : {}),
            applicationName: applicationDoc?.name,
          },
        })
      } catch (notifyErr) {
        log(progress, 'debug', `[notifications] notifyWorkspaceMembers(run.failed, crash) failed`, String(notifyErr instanceof Error ? notifyErr.message : String(notifyErr)))
      }
    })
  } finally {
    // End trace + flush before finalize so the trace's
    // configFingerprint and outcome are durable even if the
    // git finalize step fails. dispose bearers regardless.
    observability.endRunTrace(trace, {
      success: progress.status === 'completed',
      output: progress.summary,
      error: progress.status === 'failed' ? 'Test run failed' : undefined,
    })
    if (disposeBearers) disposeBearers()
    for (const dispose of disposeLaterBearers) dispose()
    await observability.flush()
    // Every process of the run's user stopped, the ones a launcher lost
    // track of included, before its outputs are read and uploaded below.
    await runUser.release()

    // Persist the triggering user id onto the TestRun. Written
    // here at finalize — mirroring the RunMetrics write below — so a
    // single capture (`startTestRun`'s param → `RunningTest`) fans out to
    // both durable homes from one place, and every launcher stays
    // agnostic. Gated on a non-empty id: automated runs (scheduler / CI /
    // pipeline / PAT) pass none, so the field stays absent and S4 buckets
    // them under `system` rather than persisting a meaningless ''. The
    // interactive launcher pre-creates the TestRun row, so this plain
    // (no-upsert) update always finds its target — the same guarantee the
    // route-layer cost/completedAt write and the commitSha finalize rely
    // on. Best-effort: attribution must never fail a run.
    if (runningTest.triggeredByUserId) {
      try {
        await runRepo.updateRunStatus(runningTest.id, {
          triggeredByUserId: runningTest.triggeredByUserId,
        })
      } catch (err) {
        log(progress, 'debug',
          '[billing.attribution] failed to persist triggeredByUserId on the run',
          err instanceof Error ? err.message : String(err),
        )
      }
    }

    // BI rollup + coverage snapshot —
    // moved here from the main body so they materialize on EVERY
    // completion path, not just runs that reached the execute phase. The
    // `scriptCount === 0` early return (generation-only / plan-only /
    // resume-all-green) returns from inside the try, so it still hits
    // this finally; previously it skipped both writes, leaving those
    // runs with no `bi.runMetrics` doc despite real plan+generate
    // spend. Ordered BEFORE `recordRunSpend` below, which reads
    // `RunMetrics.totalCostCents` as its primary cost source (falling
    // back to `progress.costCents` only when the rollup is absent).
    //
    // Both helpers log + swallow internally, but the extra try/catch is
    // defense-in-depth: a throw here would skip billing + git finalize.
    // The run saves its trace id (read through the port's `traceIdOf`,
    // so the handle stays opaque) and the tool that got the trace, so the
    // Observability page can link to it in that tool.
    //
    // One end time for the rollup, the spend and the late-charge lookups,
    // so a run finishing on a month boundary is counted in one month.
    const runEndedAt = new Date()
    // The run's cost, as `materializeRunMetrics` computed and saved it.
    // Undefined only when it could not be computed at all. The in-progress
    // figure is kept aside for billing's last-resort fallback only: it
    // never stands on a finished run's view as if it were final.
    let runCostCents: number | undefined
    const inProgressCostCents = progress.costCents
    try {
      runCostCents = await materializeRunMetrics({
        runId: runningTest.id,
        workspaceId,
        orgId,
        applicationId: request.applicationId,
        variantId,
        // Triggering user id. Conditional so an automated run
        // (empty id) leaves the field absent on RunMetrics rather than
        // writing '' — S4 buckets absent under `system`. RunMetrics is
        // the durable per-user source S4's recompute rebuilds `byUser`
        // from, so the id must land here, not only on TestRun.
        ...(runningTest.triggeredByUserId
          ? { triggeredByUserId: runningTest.triggeredByUserId }
          : {}),
        runType,
        // Discovery-mode sub-flag. Replay runs are never resume;
        // the `&& isAiMode` guard makes that explicit at the persist
        // boundary even though `request.resumeMode` is false on replay.
        isResume: Boolean(isAiMode && request.resumeMode),
        startedAt: runStartedAt,
        completedAt: runEndedAt,
        // Scripts generated this run. Read from the in-memory
        // progress rather than left for the materializer to fetch: the
        // `generatedCount` stamp above is fire-and-forget, so a Mongo read
        // at this point can race it and record zero. Zero here is correct
        // for a plan-only or execute-only run.
        generatedCount: progress.generatedCount ?? 0,
        tokenTracker,
        // The run's trace and the tool it went to. Both absent when
        // tracing was off for this run.
        ...traceRefFor(observability, trace),
        // Deliberately NO `log` here: materializeRunMetrics' diagnostics
        // ("runMetrics written … 38¢, TQI=…") name our raw COGS cents and
        // internal figures (tokens, TQI, run id). Cents are
        // superadmin-only — customers see AI credits, never raw cents (the
        // "This run used N AI credits" line above is their money line). With
        // `log` omitted the function falls back to the server console, so
        // operators keep the detail while the customer run log stays clean.
      })
      // The view now shows the final cost, or none when it could not be
      // computed. See `finishedRunView`.
      progress.costCents = runCostCents
      runningTest.costSettled = true
      if (runCostCents !== undefined) {
        // Surface the run's AI usage to the customer ONLY as CREDITS, and
        // only when the credit system is on. The figure is our raw LLM
        // cost (COGS); a customer must never see that in cents in their run
        // log. With credits on, it IS their drawdown (1 credit = 1¢), so we
        // show it as credits; while credits are dark, the line is omitted
        // entirely — the operator still sees the cent figure in the
        // superadmin Analytics run view. It is the saved figure, so the
        // line always equals what billing records.
        // `runCreditsUsed` is the one cents-to-credits rule; the run's
        // analytics reply uses it too, so the two always agree.
        const credits = runCreditsUsed(runCostCents, entitlement().creditsEnforced())
        if (credits !== undefined && credits > 0) {
          // Fixed locale so grouping doesn't vary by the server's runtime
          // locale; singular/plural so a 1-credit run doesn't read "1 AI
          // credits".
          sayFinishStarted()
          logRunLine(sayLine, 'info', { stage: 'finish', result: 'done', said: [`this run used ${count(credits, 'AI credit')}`] })
        }
      }
      // Candidate coverage snapshot — gives the variant dashboard's trend
      // chart a point per finalized run, after materializeRunMetrics so
      // the figures reflect this run's outcome. Gated on success: the
      // writer assumes the run succeeded (it has no internal status guard)
      // and a snapshot from a crashed/failed run would pollute the trend
      // chart. Unlike the rollup above, the coverage snapshot must NOT run
      // on the crash path — and now that it lives in the unconditional
      // `finally`, that gate is explicit. The
      // scriptCount===0 early-exit paths set status='completed' before
      // returning, so generation-only / plan-only runs are still covered.
      if (progress.status === 'completed') {
        const coverageCapturedAt = new Date()
        await writeCandidateCoverageSnapshot({
          runId: runningTest.id,
          workspaceId,
          applicationId: request.applicationId,
          variantId,
          capturedAt: coverageCapturedAt,
          log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
        })
        // Requirements coverage snapshot — same finalized
        // state, same `capturedAt`, same best-effort contract, so the two
        // trends observe identical execution data.
        await writeIssueCoverageSnapshot({
          runId: runningTest.id,
          workspaceId,
          applicationId: request.applicationId,
          variantId,
          capturedAt: coverageCapturedAt,
          log: (level, msg, ...rest) => log(progress, level, msg, ...rest),
        })
      }
    } catch (err) {
      // Server console, not the run-scoped logger: this is an internal
      // `[bi.finalize]` diagnostic, same category as the metrics/accounting
      // lines above — it belongs in the operator's server log, not the
      // customer run log/WebSocket stream.
      console.warn(
        `[bi.finalize] rollup/coverage write threw despite best-effort contract: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    // Billing usage accounting. Roll
    // this run's agent spend + run count into the org's per-period
    // `OrgUsage` counter. In the `finally` so it runs on BOTH the
    // success path AND the crash path — the rule is "a run counts
    // once execution begins," and reaching `executeTestRun` at all
    // means execution began (admission-rejections / pre-execution
    // failures never enter this function). A crashed run still
    // accrued real LLM spend, so it must still be counted.
    //
    // Idempotent (the `TestRun.usageAccountedAt` marker) and atomic
    // (single-document `$inc` upsert) inside `recordRunSpend`.
    // Best-effort: a wrapped failure logs and is swallowed — usage
    // accounting must NEVER fail a run, and the superadmin recompute
    // repair action rebuilds the cache from `RunMetrics` if an
    // increment is ever lost. This is accounting only — nothing
    // is enforced here; the guard that rejects an over-limit run is
    // the admission gate (`admitRun`).
    // Settled even if the block above threw before reaching that line, so a
    // finished run's view never waits on a cost that is not coming.
    if (!runningTest.costSettled) {
      progress.costCents = runCostCents
      runningTest.costSettled = true
    }

    // No final cost means the rate card could not be read. Billing then
    // records the in-progress figure, which leaves out any spend after the
    // agent phases. Server console, never the customer run log: these are
    // raw cents.
    if (runCostCents === undefined) {
      console.warn(
        `[billing.usage] run ${runningTest.id}: final cost could not be computed; billing records the ` +
        `in-progress figure (${inProgressCostCents ?? 0} cents) as a lower bound`,
      )
    }
    try {
      await entitlement().recordRunSpend({
        runId: runningTest.id,
        orgId,
        runType,
        completedAt: runEndedAt,
        // RunMetrics.totalCostCents is the primary cost source inside
        // recordRunSpend. The fallback, for when that record cannot be
        // read back, is the same figure `materializeRunMetrics` computed;
        // only when it could compute nothing does the in-progress figure
        // stand in.
        costCentsFallback: runCostCents ?? inProgressCostCents ?? 0,
        // Triggering-user FALLBACK for per-user attribution.
        // The primary source is RunMetrics.triggeredByUserId (read inside
        // recordRunSpend); this covers the crash path where no rollup was
        // written. Conditional so an automated run (empty id) leaves it
        // absent → the `system` bucket, mirroring the RunMetrics write.
        ...(runningTest.triggeredByUserId
          ? { triggeredByUserId: runningTest.triggeredByUserId }
          : {}),
        // Deliberately NO `log` here (same reason as materializeRunMetrics
        // above): the "accounted run … 38¢" line reports raw COGS cents,
        // which stay superadmin-only. Omitting `log` routes the
        // function's diagnostics to the server console, off the customer run
        // log; the customer's money line is "This run used N AI credits".
      })
    } catch (err) {
      // Server console, not the run-scoped logger: an internal
      // `[billing.usage]` failure diagnostic must reach operators without
      // landing in the customer run log — matching where recordRunSpend's
      // own diagnostics now go once `log` is omitted above.
      console.warn(
        `[billing.usage] accounting failed for run ${runningTest.id}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    // Calls this run gave up on that the supplier charged anyway.
    // Queued here, after the cost is saved and billed, so a charge found
    // later is added to a finished run and never races the two writes above.
    // Never throws; the server console gets any failure.
    const abandonedCalls = tokenTracker.getAbandonedCalls()
    if (abandonedCalls.length > 0) {
      const queued = await queueCallChargeLookups({
        runId: runningTest.id,
        workspaceId,
        orgId,
        completedAt: runEndedAt,
        ...(runningTest.triggeredByUserId ? { triggeredByUserId: runningTest.triggeredByUserId } : {}),
        calls: abandonedCalls,
      })
      console.log(`[spend.lateCharge] run ${runningTest.id}: queued ${queued} charge lookup(s) for calls the run gave up on`)
    }

    await finalizeRunRepo(repoHandle, runningTest, orgId, progress, onProgress)
    await endRun()

    // Scrubbed run measurements for the pool.
    //
    // LAST, after billing and after the artifact finalize below have had
    // their turn, because criterion 5 says a measurement must not slow a
    // run. Nothing downstream reads what this writes, so it is the one
    // piece of the tail that can safely go last, and putting it there
    // means a degraded Mongo delays a measurement rather than delaying
    // somebody's invoice. It was above billing at first, which was the
    // wrong end of the tail.
    //
    // Still awaited rather than left to float: an unawaited promise here
    // can lose its records to process exit and reports its failures
    // nowhere. It only queues, so nothing on this path waits on the
    // network, which is the cost the criterion actually cares about.
    //
    // AFTER `materializeRunMetrics`, which is load-bearing: the agent's
    // spend and the run's outcome come from the row that call writes,
    // and nothing else has them. A run that never reaches it is skipped
    // rather than sent with zeros.
    //
    // Deliberately NO `log`: a customer's run log should not carry our
    // measurement plumbing, matching the calls above.
    try {
      const collected = await collectRunRecords(runningTest.id)
      if (collected.queued > 0) {
        console.log(`[telemetry] queued ${collected.queued} record(s) for run ${runningTest.id}`)
      }
      for (const [reason, count] of Object.entries(collected.skipped)) {
        console.log(`[telemetry] run ${runningTest.id}: ${count} skipped, ${reason}`)
      }
    } catch (err) {
      // The collector is written not to throw. This is the seam saying
      // so anyway: a measurement must never be the reason a run fails.
      console.warn(
        `[telemetry] collect threw for run ${runningTest.id}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

  }
}

/** Run-end git plumbing. Always relocates artifacts (success OR failure
 * paths must keep the run's outputs). On success: merge to main, tag,
 * remove worktree, persist commitSha. On failure/cancel: abandon —
 * remove worktree on retention=0, leave for sweeper otherwise. Errors
 * here surface in logs but don't re-throw; the run's status is already
 * decided by the caller. */
async function finalizeRunRepo(
  handle: import('@server/infrastructure/git/appRepo.js').AppRepoHandle,
  runningTest: RunningTest,
  orgId: string,
  progress: TestRunProgress,
  onProgress: ProgressCallback,
): Promise<void> {
  try {
    // Persist the run's artifact trees (html-report / test-results /
    // traces) from the worktree into the RunArtifactStore — disk
    // locally, S3 in cloud. Decoupled from instance-local disk so a
    // container recreation or instance replacement no longer loses
    // artifacts. Best-effort: a finalize that can't
    // upload still completes the run; the report drill-in just 404s.
    const ref: RunArtifactRef = {
      orgId,
      workspaceId: runningTest.workspaceId,
      applicationId: handle.appId,
      variantId: handle.variantId,
      runId: runningTest.id,
    }
    // If the workspace was deleted while this run was going, its record
    // is gone by now and the upload removes the files it just wrote.
    // From the run's output folder, where every artifact is written.
    await uploadRunArtifacts(getRunArtifactStore(), ref, runOutputDir(handle.worktreePath), () =>
      runRepo.existsByIdInWorkspace(runningTest.id, runningTest.workspaceId),
    )
  } catch (err) {
    log(progress, 'debug', `Failed to upload run artifacts`, String(err instanceof Error ? err.message : String(err)))
  }

  if (progress.status === 'completed') {
    try {
      const { mergeSha } = await appRepo.finalizeSuccessfulRun(handle)
      try {
        await runRepo.updateRunStatus(runningTest.id, { commitSha: mergeSha })
      } catch (err) {
        // Don't fail the run for a metadata-write blip, but operators
        // need a signal — without commitSha the UI can't link this run
        // back to its merge commit.
        log(progress, 'debug', `Failed to persist commitSha ${mergeSha.slice(0, 8)} on TestRun`, String(err instanceof Error ? err.message : String(err)))
      }
      log(progress, 'debug', `Run merged to main (sha ${mergeSha.slice(0, 8)})`)
    } catch (err) {
      // Git failures abort the run. Worktree is
      // retained per retention setting (handled by the abandon path).
      // The run ends failed, with a saved fixed reason, and its last line
      // (`endRun`) says it stopped. The error's own text is debug.
      progress.status = 'failed'
      progress.errorReason = FINALIZE_FAILED_REASON
      log(progress, 'debug', `Run finalize failed`, String(err instanceof Error ? err.message : String(err)))
      void runRepo.updateRunStatus(runningTest.id, { errorReason: FINALIZE_FAILED_REASON }).catch((saveErr) => {
        log(progress, 'debug', `Failed to persist errorReason`, String((saveErr as Error)?.message ?? String(saveErr)))
      })
      try {
        await appRepo.abandonRun(handle, 'finalize-failed')
      } catch { /* best effort — already in a failed-finalize state */ }
    }
  } else {
    try {
      await appRepo.abandonRun(handle, progress.status || 'unknown')
    } catch (err) {
      log(progress, 'debug', `Failed to abandon run worktree`, String(err instanceof Error ? err.message : String(err)))
    }
    // A failed/canceled run's tests live only in the database — the run
    // branch was just abandoned, not merged. Reconcile them onto main so
    // the repo download and the history panel reflect them.
    // Best-effort; safe here because the run never touched the top-level
    // working tree, so main is clean (unlike the finalize-failed path).
    try {
      const { committed, sha } = await appRepo.syncAppToMain(handle)
      if (committed) {
        log(progress, 'debug', `Synced tests to main after ${progress.status} run (sha ${sha?.slice(0, 8)})`)
      }
    } catch (err) {
      log(progress, 'debug', `Failed to sync tests to main`, String(err instanceof Error ? err.message : String(err)))
    }
  }
  onProgress(progress)
}

// ── Suite mode ─────────────────────────────────────────────────

async function runSuiteMode(
  runningTest: RunningTest,
  onProgress: ProgressCallback,
  runDir: string,
  browserConfig: playwright.BrowserConfig
): Promise<SuiteModeResult> {
  const { request, progress } = runningTest

  progress.phase = 'preparing'
  const sayLine: RunLog = (level, message, ...rest) =>
    log(progress, level, message, ...rest)
  logRunLine(sayLine, 'info', { stage: 'setup', result: 'started', said: [`loading ${count(request.testCaseIds!.length, 'test')} to run`] })
  progress.progress = 10
  onProgress(progress)

  let scripts = await testScriptRepo.findByTestCaseIds(request.testCaseIds!)
  if (scripts.length === 0) {
    scripts = await testScriptRepo.findByIds(request.testCaseIds!)
  }
  if (scripts.length === 0) {
    logRunLine(sayLine, 'warn', { stage: 'setup', result: 'failed', said: ['none of the tests asked for has a written script', 'write them with Create Tests first'] })
    return { scriptCount: 0, scriptIdByName: new Map(), scriptIdByKey: new Map(), testCaseIds: [] }
  }

  log(progress, 'debug', `Writing ${scripts.length} test scripts...`)
  progress.progress = 25
  onProgress(progress)

  const result = await writeScriptsToDisk(scripts, runDir, request, browserConfig)
  if (result.unreadPrerequisiteCutOffs) {
    logRunLine(sayLine, 'warn', unreadPrerequisiteParts(result.unreadPrerequisiteCutOffs, 'run'))
  }

  progress.progress = 50
  onProgress(progress)
  return result
}

/** Put the tests that may have left a record, but have no result to show
 * it on, on the run's progress, for the line under its numbers. Cleared
 * when a later pass gave each a result. */
function keepCleanupWithoutResult(progress: TestRunProgress, cleanups: RunCleanups): void {
  const withoutResult = cleanups.withoutResult(progress.results)
  if (withoutResult.length > 0) progress.cleanupWithoutResult = withoutResult
  else delete progress.cleanupWithoutResult
}

/**
 * Add the tests that didn't run because a prerequisite failed to the run's
 * results, as skipped with a reason naming the prerequisite, and log a line
 * for each. A test already in the results is left alone. Takes the outcomes
 * of the last full pass, read before any "all rows" pass replaced
 * results.json. Best-effort: a read failure leaves the results as they are.
 *
 * A copy of a test in an own copy of a chain (ADR 0041) that never started
 * is checked and added per copy, into its test's one result, so a test
 * whose shared run passed and whose copy never ran reads as skipped.
 */
async function recordPrerequisiteSkips(
  { notRun, projectListRead }: ReturnType<typeof readRunOutcomes>,
  runId: string,
  progress: TestRunProgress,
  cleanups: RunCleanups,
): Promise<void> {
  try {
    if (notRun.length > 0 && !projectListRead) {
      logRunLine((level, message, ...rest) => log(progress, level, message, ...rest), 'warn', { stage: 'run', result: 'skipped', said: [`${count(notRun.length, 'test')} didn't run, and the reason couldn't be read`, 'run them again'] })
    }
    for (const s of skippedByPrerequisite(notRun)) {
      if (hasCopyOutcome(progress.results, s, s.copy, s.setupStep)) continue
      const { reason, ...test } = s
      // Stamped like every other result, so a test expected to clean up
      // keeps that on record though it never ran.
      recordResult(progress.results, cleanups.stamp({ ...test, id: uuid(), runId, status: 'skipped', steps: [], duration: 0, error: reason }))
      logRunLine((level, message, ...rest) => log(progress, level, message, ...rest), 'warn', testSkippedParts('run', s.name, s.reason))
    }
  } catch (err) {
    log(progress, 'debug', `Could not record the tests a failed prerequisite skipped`, String(err instanceof Error ? err.message : String(err)))
  }
}

