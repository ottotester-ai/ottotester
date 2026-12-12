/**
 * Healer agent — fixes failing test scripts statically, from the
 * script source + Playwright error message + active hints. No
 * browser, no MCP catalog. Edits are applied via the
 * in-process `edit_test_file` tool.
 * Input: failures. Output: HealAttempt[] with pre/post code for promotion.
 */
import { PARSED_FILE_LIMIT_BYTES, readFileUnder } from '@server/infrastructure/pathSafety.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import * as fs from 'fs'
import * as path from 'path'
import { AgentRunner, type LogLevel } from './agentRunner.js'
import { stampPromptOnSpan } from './prompts/promptComposer.js'
import {
  buildHealerSystemPrompt,
  buildHealerUserPrompt,
  type HealCleanupRepair,
  type HealPlanContext,
} from './prompts/healer.js'
import { callArgumentRanges, cleanupHookCallback, cleanupHookRange, outsideRanges } from '@server/application/scriptProcessing/specScanner.js'
import { getHealerDoneTool, getEditTestFileTool, getUpdatePlanTool, updatePlanInputSchema, mailboxSince, mailboxToolForRun, READ_TEST_MAILBOX_TOOL } from '@server/application/mcp/tools/index.js'
import {
  extractTestCaseIdFromHeader,
  LEGACY_PROVENANCE_PREFIX,
  PROVENANCE_PREFIX,
} from '@server/domain/testScripts/provenanceHeader.js'
import { countActionVerbs, countExpects, COVERAGE_REMOVAL_SENTINELS, applySourceRewrites, planStartUrl, findCleanupCallProblems, addedFieldsReadBy, countUnusedDataReads, findUrlValueHardcodes, describeUrlValueHardcode, findUnawaitedCode, describeUnawaitedCode, findAppAddressChecks, describeAppAddressCheck, saveAppAddressesAsPaths, KEPT_CHECKS_RULE, checkStepsOf, dataValuesOf, hasCheckSteps, healCheckProblems, healChecksLost, keptTestOfSaved, fixProblemsMessage, refusalBudget, occurrencesAdded, stoppingOccurrences, SCRIPT_CHECKS, scriptCheckContextOf, type DataValues, type KeptTest, type ScriptCheckContext } from '@server/application/scriptProcessing/index.js'
import { findBoundValues } from '@server/application/runs/runtimeDataResolver.js'
import { getCredentials } from '@server/domain/credentials/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { readSpecAt, specPathIn, writeSpecAt } from '@server/domain/testScripts/scriptWriter.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { openSavedSuites } from '@server/application/candidateProposer/savedSuites.js'
import { teamCodeBlock } from './prompts/generator.js'
import { autoCreateOrDiffTestData, SYSTEM_SET_CREATOR } from './testDataAutoCreate.js'
import { loadChosenSetForTest } from './pickedTestDataSets.js'
import { secretValuesOf } from '@server/domain/testDataSets/index.js'
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'
import { fetchHintsForAgent, buildHintQueryText } from '@server/domain/hints/retrieval/index.js'
import type { AgentEmittedPlan, Plan } from './plan.js'
import { captureUpdatePlanCall } from './plan.js'
import type { AgentContext } from './types.js'
import { endAndRecordAgentSpan } from '@server/application/agents/agentSpanClose.js'
import { getProvider } from '@server/infrastructure/observability/index.js'
import { context as otelContext } from '@opentelemetry/api'
import { outOfStepsSentence, resolveHealerBudget } from '@server/application/budgets/index.js'
import { HEALER_STEPS_PER_HEAL_LABEL } from '@ottotester/shared-types'
import { resolveAgentConfig, resolveGeneratorRetryBudget } from './resolveAgentConfig.js'
import {
  checkAgentModelCapabilities,
  capabilityBlockedMessage,
  capabilityOverrideInUseMessage,
} from './agentCapabilityRequirements.js'
import { snapshotTokens, deltaTokens, elapsedMs } from '@server/application/bi/artifactTokens.js'
// Precondition-consumed fast-path classifier
// + `wasConsumed` marker write on the TestCase.
import { classifyPreconditionConsumed, PRECONDITION_CONSUMED_DECLINE, USED_UP_SETUP_UNMARKED } from './preconditionConsumedFastPath.js'

export { PRECONDITION_CONSUMED_DECLINE }
import {
  findPrerequisiteValueMissing,
  prerequisiteValueMissingReason,
  type PrerequisiteValueMissing,
} from './prerequisiteValueMissing.js'
import { testCaseRepo, isSignInStep, providesState, chainOf, linksFromRows, orderByLinks } from '@server/domain/testCases/index.js'
import { appAddressesOf, runAppAddress, stepsWithFullAddresses } from '@server/domain/testCases/appAddress.js'
import { loadChainRows, runsSignedIn } from '@server/application/pipeline/runArtifacts.js'
import { logRunLine } from '@server/application/pipeline/runLogLines.js'
import {
  loadTraceNeighborhood,
  resolveHealerTraceNeighborhoodEnabled,
  resolveHealerTraceNeighborhoodCount,
  type TraceAction,
} from '@server/infrastructure/playwright/traceNeighborhood.js'
import { readOwnErrorContext, type FailureArtifacts } from '@server/infrastructure/playwright/failureGrounding.js'
import { removeRunOnlyCode } from '@server/infrastructure/playwright/runOnlyCode.js'
// The same typecheck gate the generator runs on what it writes.
// Both agents emit TypeScript into the same spec files.
import { typeCheckSpec, formatTypeCheckDiagnostics } from '@server/infrastructure/playwright/index.js'

/** The post-heal re-run failure — what a heal's verification
 * re-run produced when it did NOT pass. Mirrors the shape of the
 * ORIGINAL failure the auditor already receives (`error` + the failing
 * line / selector), extended with the on-disk grounding artifacts
 * (`pageSnapshot` from `error-context.md`, `testSource` from the run
 * tree). Assembled by `healRunner` from the verify run's results.json
 * via the same `parseFailuresFromResultsJson` + `loadFailureGrounding`
 * pair that grounds the original failure on the extraction path.
 *
 * Populated only on a FAILED re-run — absent when the heal verified.
 * The healer-stage auditor uses it to diagnose what the heal broke
 * rather than only restating the patch. */
export interface PostHealFailure {
  /** Playwright error text from the failed verify re-run. */
  error: string
  /** 1-indexed source line the re-run failure occurred on, when known. */
  failedLine?: number
  /** Locator string that failed on the re-run, when known. */
  failedSelector?: string
  /** Page accessibility snapshot at re-run-failure time, from the
   * verify run's `error-context.md`. Absent when no snapshot resolved. */
  pageSnapshot?: string
  /** The healed test source as it stood at re-run time, from the run
   * tree. Absent when the source could not be located. */
  testSource?: string
}

export interface HealAttempt {
  file: string
  testName: string
  preHealCode: string
  postHealCode: string | null
  healerClaimedFix: boolean
  changesDescription?: string
  declineReason?: string
  originalError: string
  /** What the healer published via `update_plan` during this attempt,
   * pre-verification. Items use the agent-emitted vocabulary
   * `{pending, tried, failed, abandoned}` — `verified` is not available
   * to the agent. The orchestrator runs `materializeCanonicalPlan` on
   * this against the post-loop Playwright result and writes the
   * canonical artifact to `plan` below. Kept on the attempt so
   * observability surfaces (and any future debug-the-heal flow) can
   * see what the agent claimed before the verifier ratified. */
  agentEmittedPlan?: AgentEmittedPlan
  /** Canonical plan — the verifier's output, materialized from
   * `agentEmittedPlan` plus the post-loop Playwright run. Items are in
   * terminal status `{verified, failed, abandoned}`. This is what
   * the extractor and BI surfaces read; the agent's pre-verification
   * claim is captured separately above. Absent when no plan was
   * published (the `update_plan` call is prompt-encouraged but not
   * required) or when the verifier hasn't run yet. */
  plan?: Plan
  /** LLM tokens the healer spent producing THIS test's heal in THIS
   * attempt — the delta of the per-attempt `TokenTracker`
   * snapshotted around the `healer.run(...)` call. The healer-stage
   * auditor sums these per test across all of the run's heal attempts
   * to populate `RunHealScore.healingTokens`. Mirrors the per-artifact
   * token capture the generator phase does for `RunScore.generationTokens`. */
  healingTokens?: import('@server/db/biModels/tokenUsage.js').ArtifactTokenUsage
  /** Wall-clock ms this heal attempt took, measured with the SAME
   * bracket as `healingTokens`. Summed per test across the run's attempts
   * into `RunHealScore.healingDurationMs`, exactly as the tokens are —
   * the persisted heal row is one healed test end-to-end, not one attempt. */
  healingDurationMs?: number
  /** Set when the failure was a prerequisite test that didn't hand on a
   * value (ADR 0041): no model call, no edit, and `declineReason` says
   * so in plain words. The heal loop draws no hint from such an attempt. */
  prerequisiteValueMissing?: PrerequisiteValueMissing
  /** Fields the typed-value rewrite made for values this heal typed as
   * fixed text, the ones the healed script reads. Their columns are added
   * before the heal is checked; the heal loop saves them on the test's
   * plan only when it saves the fix. */
  addedDataFields?: IPlannedDataField[]
}

/** Result of one `runMcpHealer` invocation — the per-failure heal
 * attempts plus the execution-context payload for the healer's
 * AgentExecution row.
 *
 * `executionRecord` is captured once (model / temperature / prompt are
 * resolved-once-per-call, stable across the per-failure loop); its
 * `iterationsConsumed` is the SUM across every failure healed in this
 * call. The caller (`runHealLoop`) further merges records across the
 * heal-attempt loop so the single per-(run, healer) AgentExecution row
 * carries the true end-to-end iteration total. Undefined when the
 * healer never ran any failure (e.g. every failure's script path was
 * unresolvable). */
export interface HealerRunResult {
  attempts: HealAttempt[]
  executionRecord?: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload
}

/** One failure handed to the healer. The failure-shaped fields come
 * from `parseFailuresFromResultsJson`; `plan` is the OPTIONAL planning
 * content of the failing test — the planner's
 * ground-truth intent, threaded so the healer doesn't have to infer
 * intent from the broken script. Absent for a plan-less test or
 * older data the migration hasn't reached; the healer runs the same
 * without it. */
export interface HealerFailureInput {
  file: string
  testName: string
  error: string
  failedLine?: number
  failedSelector?: string
  /** When the failing execution started (`ParsedFailure.startedAt`). The
   * healer's `read_test_mailbox` counts mail from then on. */
  startedAt?: string
  /** The failing test's plan — additive ground-truth intent.
   * The caller (`healRunner`) fetches it via the testCases
   * repository; omitted when no plan resolves. */
  plan?: HealPlanContext
  /** The failing copy's own evidence, for a test that ran in more than
   * one copy of a chain (ADR 0041). Its error context and trace are read
   * from here alone, never found by name in another copy's folder. */
  artifacts?: FailureArtifacts
  /** `'cleanup'` for a cleanup repair: the test passed (or, on a retry,
   * failed after an earlier attempt's edit) but its cleanup couldn't
   * confirm it removed what it created. The healer may then edit only the
   * cleanup hook and the names passed to `noteCreateAttempt`, and its edit
   * tool refuses anything else (`cleanupRepairEditRefusal`). Absent for an
   * ordinary failing test. */
  kind?: 'cleanup'
  /** For a cleanup repair: the records not confirmed removed, each with
   * its reason from the fixed list, never an error's own text. */
  cleanup?: HealCleanupRepair
}

/**
 * Corrective addendum when a heal does not compile. Mirrors the
 * generator's `TYPECHECK_CORRECTIVE_ADDENDUM` so both agents get the
 * same shape of feedback — only the framing differs, because the healer is
 * editing an existing test rather than writing a new one.
 *
 * `diagnostics` is the FORMATTED block from `formatTypeCheckDiagnostics`,
 * never raw compiler output, so the retry prompt stays deterministic.
 */
const HEAL_TYPECHECK_CORRECTIVE_ADDENDUM = (attempt: number, budget: number, diagnostics: string) =>
  `\n\n${fixProblemsMessage({
    what: `ATTEMPT ${attempt} OF ${budget} — the edit you made on the previous attempt does NOT typecheck against the Playwright type definitions`,
    fix: 'These are TYPE errors, most often a Playwright API used with the wrong argument shape (for example a regular expression passed where the type is `string`), a misspelled method, or one that does not exist. Fix every diagnostic `tsc --noEmit` reported below, using only real Playwright APIs with correct argument types, keeping the rest of the heal intact',
    nextStep: 'call `done` again',
    problems: ['', diagnostics],
  })}`


/** Why a heal attempt stopped without a result, for the run log. Out of
 * steps gets a sentence naming the field that raises the limit; any other
 * stop keeps the runner's own words. Exported for its test. */
export function healerStopWords(result: { stopReason: string; error?: string }, steps: number): string {
  if (result.stopReason === 'max_iterations' && !result.error) {
    return outOfStepsSentence({ agent: 'healer', steps, before: 'fixed the test', label: HEALER_STEPS_PER_HEAL_LABEL })
  }
  return result.error || result.stopReason
}

export async function runMcpHealer(
  ctx: AgentContext,
  failures: HealerFailureInput[]
): Promise<HealerRunResult> {
  const { request, progress, log, runDir } = ctx

  progress.phase = 'healing'
  ctx.onProgress(progress)

  const unresolvable = failures.filter(f => !f.file || !fs.existsSync(path.join(runDir, f.file)))
  if (unresolvable.length > 0) {
    log('debug',
      `Healer cannot resolve ${unresolvable.length}/${failures.length} script path(s) — this is a bug, please report: ` +
      unresolvable.map(f => f.file || '(empty)').join(', ')
    )
  }

  // No MCP client — the healer's prompt documents "no live browser
  // access in this context", and the only tools it exercises are the
  // in-process `edit_test_file` + `done` (additionalTools). Spawning
  // a Playwright MCP server here would be ~70 unused tool schemas
  // (~10–20K tokens) AND a flaky external dependency for a phase that
  // never touches a browser.

  // Agent span (two-level phase→agent hierarchy) —
  // wraps the heal loop. The orchestrator opens the level-1
  // `phase:healing` OTel span and runs the healer call inside
  // `context.with(healingCtx, ...)`, so `startAgentSpan` here
  // auto-parents to `phase:healing` via OTel context.
  //
  // Body runs inside `context.with(agentSpanCtx, ...)` so AI SDK
  // iteration spans and tool spans inherit `agent:healer` as their
  // OTel parent — instead of landing as trace-root siblings (the
  // Langfuse-SDK emission path's failure mode this migration fixes).
  const agentStarted = getProvider().startAgentSpan({ agent: 'healer' })
  const { span: agentSpan, ctx: agentSpanCtx } = agentStarted

  const healerMaxIterations = await resolveHealerBudget(ctx.orgId)

  // Per-agent model + temperature resolution. Resolved once
  // outside the per-failure loop so env reads don't repeat per call.
  const healerConfig = resolveAgentConfig('healer', request, ctx.orgAgentModels)
  // Capability gate, immediately before the first billable call and
  // AFTER the caller has already decided there is something to heal. Placing
  // it here rather than at run start is the whole point: the healer is
  // conditional, so a run-start check would abort runs whose tests all passed
  // and which would never have invoked it.
  const healerGate = await checkAgentModelCapabilities('healer', healerConfig.model)
  if (healerGate.outcome === 'blocked') {
    // Structured model arg mirrors the `— using` line below, so the
    // activity-log row for a SKIPPED phase still carries the model that
    // caused the skip — that is the field an operator filters on.
    logRunLine(log, 'error', { stage: 'repair', result: 'skipped', said: [capabilityBlockedMessage('healer', healerGate.modelSpec).trim().replace(/\.$/, '')] })
    // Return an empty result rather than throwing: the heal phase not running
    // is not a run failure, and the failing tests stay failed with their own
    // reasons intact.
    return { attempts: [] }
  }

  // Surface which model this phase will use so the activity-log
  // viewer can see it on the healer-attributed row. Cost rollup is
  // computed against the same model spec via TokenTracker.byModel.
  // Pass the model as the structured 5th arg so the persisted row
  // carries `modelSpec` (not just text), enabling future model-chip
  // rendering and direct queries.
  log('debug', `Healer — using ${healerConfig.model}`, undefined, undefined, healerConfig.model)

  if (healerGate.outcome === 'allowed-by-override') {
    log('debug', capabilityOverrideInUseMessage('healer', healerGate.modelSpec))
  }

  const attempts: HealAttempt[] = []
  const teamCodeOf = openSavedSuites({ agent: 'healer', model: healerConfig.model, log })

  // AgentExecution payload — captured on the first per-failure
  // iteration since model / temperature / prompt are resolved-once-per-
  // call (the per-failure loop doesn't re-resolve them). The healer has
  // NO MCP catalog — it exercises only the in-process `edit_test_file`
  // / `done` / `update_plan` tools — so `toolAllowlist` is left
  // undefined and the row gets no `toolCatalogHash` (same as the
  // auditor, which `recordAgentExecution` already handles).
  // `iterationsConsumed` accumulates across every failure healed in
  // this call (patched onto the record after the loop).
  let executionRecord: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload | undefined
  let totalIterationsConsumed = 0

  try {
   await otelContext.with(agentSpanCtx, async () => {
    for (const failure of failures) {
      if (ctx.isCancelled()) break

      // The file comes from the run's results, which test code can write:
      // checked to stay inside the run folder and out of where test code
      // writes, then read and written without following a link.
      let scriptPath: string
      try {
        scriptPath = specPathIn(runDir, failure.file, failure.testName)
      } catch {
        log('debug', `Script not found: ${failure.file}`)
        continue
      }
      const runCopy = readSpecAt(runDir, scriptPath)
      if (runCopy === null) {
        log('debug', `Script not found: ${failure.file}`)
        continue
      }

      // The run copy carries what the executor added for this run: the
      // download watcher, and the pause between tests on a paced run. The
      // healer works on the script as stored, so what it sees, edits and
      // saves never holds either; the check run after the edit adds them
      // back, with the pause the variant has now.
      const scriptCode = removeRunOnlyCode(runCopy)
      if (scriptCode !== runCopy) writeSpecAt(runDir, scriptPath, scriptCode)
      logRunLine(log, 'info', { stage: 'repair', result: 'started', test: failure.testName, said: ['repairing it'] })
      // What the live run card names. Counted within this fix round's
      // failures; the next round starts again at 1.
      progress.currentTest = {
        name: failure.testName,
        position: failures.indexOf(failure) + 1,
        total: failures.length,
        activity: 'fixing',
      }
      ctx.onProgress(progress)

      // A prerequisite test that didn't hand on a value (ADR 0041). The
      // run's data resolver raised its missing-value error naming a test
      // in this test's chain, so nothing in this script is wrong. Caught
      // before the model, like used-up data below, but it makes no edit
      // and marks nothing: the fix is writing the prerequisite test again.
      const failingTestCaseId = extractTestCaseIdFromHeader(scriptCode)
      const valueMissing = await findPrerequisiteValueMissing(failure.error, failingTestCaseId, m => log('debug', m))
      if (valueMissing) {
        const reason = prerequisiteValueMissingReason(valueMissing, failure.testName)
        logRunLine(log, 'info', { stage: 'repair', result: 'skipped', test: failure.testName, said: [reason.trim().replace(/\.$/, '')] })
        attempts.push({
          file: failure.file,
          testName: failure.testName,
          preHealCode: scriptCode,
          postHealCode: null,
          healerClaimedFix: false,
          declineReason: reason,
          originalError: failure.error,
          prerequisiteValueMissing: valueMissing,
        })
        continue
      }

      // Precondition-consumed fast-path. Before
      // we spend LLM tokens on classification, check the two-signal
      // gate: a uniqueness-conflict status code + a duplicate-pattern
      // text match, AND the test isn't intent='negative'. When the
      // fast-path fires:
      //
      //   1. Log the diagnosis to the run audit trail
      //   2. Mark `wasConsumed: true` on the TestCase so the next
      //      planner run picks up the run-history signal (the fourth
      //      detection layer for consumed state — implemented
      //      in this slice 5D, not slice 5C) and re-plans with a
      //      state fixture
      //   3. Push a no-edit HealAttempt with `healerClaimedFix: false`
      //      so the healer's report shows the case was handled but
      //      no spec change was made
      //   4. Skip the LLM healer entirely for this failure
      //
      // The classifier is high-precision-low-recall by design — if
      // either signal is weak, control falls through to the normal
      // LLM healer. See preconditionConsumedFastPath.ts.
      const fastPath = classifyPreconditionConsumed({
        error: failure.error,
        intent: failure.plan?.intent,
      })
      if (fastPath.classification === 'precondition-consumed') {
        log('debug',
          `Healer: "${failure.testName}" failed because its setup was used up by an earlier run ` +
          `(${fastPath.signalAMatch}, ${fastPath.signalBMatch}). No AI fix tried.`,
        )
        const marked = await markUsedUpSetup(scriptCode, failure.testName, log)
        attempts.push({
          file: failure.file,
          testName: failure.testName,
          preHealCode: scriptCode,
          // No edit was made — the spec is correct; the precondition
          // is the issue. Keep postHealCode = null so downstream
          // verify re-runs treat this attempt as "no change to
          // verify" rather than re-running a healed spec.
          postHealCode: null,
          healerClaimedFix: false,
          // Reported as used up only once the marker is saved.
          declineReason: marked ? PRECONDITION_CONSUMED_DECLINE : USED_UP_SETUP_UNMARKED,
          changesDescription: fastPath.diagnosis,
          originalError: failure.error,
        })
        continue
      }

      // A cleanup repair whose test passed has no failure to read: an error
      // context or trace found by its name would be another test's.
      const hasFailure = !(failure.kind === 'cleanup' && !failure.cleanup?.testFailed)

      // Find error-context.md for this failure: the failing copy's own
      // when the test ran in more than one copy, else by name.
      let errorContext: string | undefined
      const testResultsDir = path.join(runOutputDir(runDir), 'test-results')
      if (hasFailure && failure.artifacts) {
        errorContext = readOwnErrorContext(failure.artifacts)
      } else if (hasFailure && fs.existsSync(testResultsDir)) {
        for (const entry of fs.readdirSync(testResultsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const ctxPath = path.join(testResultsDir, entry.name, 'error-context.md')
          if (!fs.existsSync(ctxPath)) continue
          const content = readFileUnder(runOutputDir(runDir), ctxPath, PARSED_FILE_LIMIT_BYTES, 'utf-8')
          if (content.includes(failure.testName) || content.includes(failure.file)) {
            errorContext = content
            break
          }
        }
      }

      // The action sequence before the failure.
      // The recorded failing line is the symptom; the actions leading up
      // to it are often the cause. Read from the same run dir + test name;
      // the loader returns undefined on any miss (no trace, unmatched
      // test, parse error) so the block is simply omitted — the prompt is
      // then unchanged from before. Gated on the healer kill switch.
      let traceNeighborhood: TraceAction[] | undefined
      // The failing copy's own trace, or none, for a test with copies.
      if (hasFailure && resolveHealerTraceNeighborhoodEnabled() && (!failure.artifacts || failure.artifacts.tracePath)) {
        traceNeighborhood = loadTraceNeighborhood({
          runDir,
          testName: failure.testName,
          ...(failure.artifacts?.tracePath ? { tracePath: failure.artifacts.tracePath } : {}),
          count: resolveHealerTraceNeighborhoodCount(),
        })
      }

      // Load hints so the healer can apply known patterns. Goes
      // through `fetchHintsForAgent` so the retrieval mode
      // (`HINT_RETRIEVAL_MODE`) controls whether this is the legacy
      // top-K-by-confirmationCount path, the RAG path, or `dual`
      // (both, with comparison persisted).
      //
      // The wrapper returns `{ hints, provenance }`; `provenance` is
      // per-call retrieval metadata logged so run logs answer "where
      // did these hints come from?". When the variant is missing we
      // still need a valid (empty) hint list for the prompt builder,
      // so skip retrieval entirely and let the prompt builder fall
      // back to no hints. We do not synthesize a noop
      // `RetrievalProvenance` for this branch — there is genuinely
      // nothing to log, and a synthesized record would add noise to
      // the audit trail without conveying any retrieval event.
      const variantId = (request.variant as any)?.id || ''
      // An exhausted org's replay (`billableLlmDisabled`) skips
      // hint retrieval — it's a billable embedding call. Defense-in-depth:
      // admission also forces `healOnFailure = false`, so the healer never
      // runs on that path today; this keeps hint retrieval billable-free
      // even if a future path runs the healer with the flag set.
      const retrieval = variantId && !request.billableLlmDisabled
        ? await fetchHintsForAgent({
            // Meter the query embed this retrieval performs.
            usageSink: ctx.tokenTracker.asUsageSink(),
            runId: ctx.runId,
            workspaceId: ctx.workspaceId,
            applicationId: request.applicationId,
            variantId,
            testCaseId: extractTestCaseIdFromHeader(scriptCode) ?? null,
            testScriptId: null,
            agentPhase: 'healer',
            // Healer retrieval query is failure-shaped: error signature
            // + failed selector only. The test-case name is feature
            // prose (domain context, not failure context) — including it
            // dilutes retrieval, pulling the query vector toward domain
            // hints and away from the actual break, and it is redundant
            // with the precise element already carried by the
            // `Failed selector:` line. The generator keeps `Test script:`
            // because its query is domain-shaped by necessity — no
            // failure exists at generation time. Dropping it here only
            // changes the embedded retrieval text; the test name still
            // reaches the healer's prompt.
            queryText: buildHintQueryText({
              stage: 'healer',
              lines: [
                { value: failure.error, maxLines: 6, maxLen: 800 },
                { label: 'Failed selector:', value: failure.failedSelector },
              ],
            }),
            log,
          })
        : null
      const hints = retrieval?.hints ?? []
      if (retrieval) {
        const { provenance } = retrieval
        log('debug', `Hint retrieval provenance: mode=${provenance.mode}${
          provenance.retrieverKind ? ` retriever=${provenance.retrieverKind}` : ''
        } kRequested=${provenance.kRequested} kReturned=${provenance.kReturned}${
          provenance.efficacyRerankEnabled !== undefined
            ? ` efficacyRerank=${provenance.efficacyRerankEnabled}`
            : ''
        }${
          provenance.failed ? ` failed=true reason="${provenance.failureReason ?? ''}"` : ''
        }`)
      }

      // Healer skips applicationSummary — broadening the heal beyond
      // the failing assertion is its load-bearing failure mode.
      // agentPromptText: user-authored Agent Prompt from the
      // template, threaded through AgentContext so the healer self-
      // suppresses fixes that contradict stated user intent.
      //
      // Async because the body is fetched from Mongo via
      // `promptRepo.getActive('healer.system')`. The repo
      // caches in-process so this is a single Map lookup after the
      // first call per process; the round-trip to Mongo only happens
      // on cold start or after a publish-bust / TTL expiry.
      //
      // The returned `ComposedPrompt` carries the version metadata
      // alongside the composed body. Stamp it on the agent span so a
      // Phoenix viewer can answer "which prompt version produced this
      // output" by reading the trace — same pattern as the planner.
      // Stamped per-failure inside the loop so a
      // mid-run publish (rare but possible) shows up against the
      // failure that consumed the new version.
      const composedSystemPrompt = await buildHealerSystemPrompt(
        {
          applicationDomain: ctx.applicationDomain,
          applicationUsageContext: ctx.applicationUsageContext,
        },
        ctx.agentPromptText,
        request.stabilityExpectation,
      )
      stampPromptOnSpan(agentSpan, composedSystemPrompt)
      // Capture the AgentExecution payload on first iteration —
      // model / temperature / prompt are stable across the loop.
      // iterationsConsumed is patched after the loop from
      // `totalIterationsConsumed` so it carries the true sum across
      // every failure healed in this call.
      if (!executionRecord) {
        executionRecord = {
          agentModel: healerConfig.model,
          temperature: healerConfig.temperature ?? null,
          promptName: composedSystemPrompt.name,
          promptVersion: composedSystemPrompt.version,
          promptVersionId: composedSystemPrompt.versionId,
          maxIterations: healerMaxIterations,
          iterationsConsumed: 0, // patched after the loop
          applicationContext: {
            applicationDomain: ctx.applicationDomain,
            applicationUsageContext: ctx.applicationUsageContext,
          },
          // The `agent:healer` span id — phoenixSpanId on the
          // AgentExecution row points HERE (the agent's work), not at
          // `phase:healing` which the orchestrator wraps around it.
          agentSpanId: agentSpan.spanContext().spanId,
        }
      }
      const systemPrompt = composedSystemPrompt.body
      // The failing test's Test Data field NAMES, so the shared
      // parameterization rule is actionable rather than a guess: the
      // healer is told to prefer `data.<key>` over a literal, and this
      // is what tells it which keys exist. Reuses the id already parsed
      // from the script header (the same one `markWasConsumed` uses), so
      // no new plumbing. Fetched ONCE here, OUTSIDE the typecheck retry
      // loop below — that loop re-sends this same `userPrompt`
      // with a corrective addendum appended, so re-querying per attempt
      // would cost a Mongo round trip for an identical result.
      // Best-effort: a missing id, a missing row, or no planned fields
      // omits the block, exactly as the trace-neighborhood block does.
      let dataFieldKeys: Array<{ key: string; isFile?: boolean }> | undefined
      // The full planned array is hoisted out of this block so it
      // survives past the `{ key, isFile }` projection above and reaches
      // the source-rewrite helper at the heal-capture point below. Not new
      // plumbing: the row is already loaded here for the prompt, and the
      // healer must run the SAME deterministic parameterization the
      // generator does or a heal can leave a planned value hardcoded that
      // the generator would have swapped.
      let plannedDataFields: ReadonlyArray<IPlannedDataField> = []
      // The plan's starting URL, so the shared rewrite can stop a heal
      // from pointing the first goto elsewhere. `failure.plan` comes
      // first: the caller resolves it even when the script's header is
      // missing. The row below is the fallback. Sign-in steps are exempt,
      // as in the generator, decided by `isSignInStep` on the row: a data
      // setup step under `_fixtures/` is not one, so it gets no exemption.
      const runAddress = runAppAddress(request)
      let testStartUrl = planStartUrl(failure.plan?.mcpSteps, runAddress)
      let isSignInHelper = false
      // The failing test's prerequisite tests, for the prompt.
      let prerequisites: Array<{ name: string; label: string }> | undefined
      // For the typed-value rewrite: the test's name and Test Data as they
      // stand, and the values that never become Test Data (saved sign-in
      // values and the Set's sensitive ones).
      let testCaseName: string | undefined
      let boundValues: Awaited<ReturnType<typeof findBoundValues>> = null
      let secretValues: string[] = []
      // Whether the script reads Test Data at all: a fixture, a sign-in
      // helper or an older data setup step, reads none, as the generator
      // treats it.
      let readsTestData = false
      // The Test Data Set the tester picked for this test, if any: a field
      // the heal adds gets its column there, as when the test was written.
      let chosenSet: Awaited<ReturnType<typeof loadChosenSetForTest>> = null
      // Set for a test made from a team's own whose script has a step for
      // each of its checks: the edit tool keeps them as they are.
      let keptTest: KeptTest | undefined
      // That test, for its own code.
      let madeFromTeams: TestCaseRow | undefined
      let plansCleanup = false
      // Whether it is a sign-in step, and its plan steps, for the edit
      // guard's check on the sign-in page. Without a row, read from the file.
      let scriptContext: ScriptCheckContext = scriptCheckContextOf(undefined, failure.file)
      if (failingTestCaseId) {
        const testCaseRow = await testCaseRepo.findById(failingTestCaseId)
        scriptContext = scriptCheckContextOf(testCaseRow, failure.file)
        testStartUrl ??= planStartUrl(testCaseRow?.mcpSteps, runAddress)
        isSignInHelper = !!testCaseRow && isSignInStep(testCaseRow)
        if (testCaseRow?.keepsAllChecks && testCaseRow.type !== 'fixture') {
          madeFromTeams = testCaseRow
          const kept = keptTestOfSaved(testCaseRow, appAddressesOf(request))
          if (hasCheckSteps(kept, scriptCode)) keptTest = kept
          plansCleanup = (testCaseRow.cleanupSteps?.length ?? 0) > 0
        }
        testCaseName = testCaseRow?.name
        prerequisites = await loadPrerequisites(failingTestCaseId, log)
        readsTestData = !!testCaseRow && testCaseRow.type !== 'fixture' && !isSignInHelper
        if (readsTestData) {
          boundValues = await findBoundValues(ctx.workspaceId, failingTestCaseId).catch(() => null)
          if (testCaseRow && variantId) {
            // Its "explores with" line is about writing a test, not a heal.
            chosenSet = await loadChosenSetForTest(ctx.workspaceId, variantId, testCaseRow,
              (level, msg, ...rest) => { if (level !== 'info') log(level, msg, ...rest) }, 'repair').catch(() => null)
          }
          const credentials = variantId ? await getCredentials(variantId).catch(() => []) : []
          secretValues = [
            ...credentials.flatMap(c => c.steps.flatMap(s => [s.username, s.password, s.token].filter(Boolean) as string[])),
            ...(boundValues?.secrets ?? []),
            ...(chosenSet ? secretValuesOf(chosenSet) : []),
          ]
        }
        const planned = testCaseRow?.plannedDataFields ?? []
        plannedDataFields = planned
        // A value the test hands on (ADR 0041) is read off the page, not
        // from `data`, so it is no `data.<key>` the healer can reach for.
        const readable = planned.filter(f => f.source !== 'handOn')
        if (readable.length > 0) {
          dataFieldKeys = readable.map(f => ({
            key: f.key,
            ...(f.kind === 'file' ? { isFile: true } : {}),
          }))
        }
      }
      const userPromptFor = (teamCode?: string): string => buildHealerUserPrompt({
        ...(teamCode ? { teamCode } : {}),
        appName: ctx.applicationName || request.applicationId,
        failure,
        scriptCode,
        errorContext,
        traceNeighborhood,
        dataFieldKeys,
        hints: hints.length > 0 ? hints.map(l => ({
          category: l.category || 'selector',
          description: l.pattern || '',
          element: l.element,
          selector: l.selector,
          antipattern: l.antipattern,
        })) : undefined,
        // Thread the scan-derived framework so
        // `getFrameworkRules` activates selector-strategy hints in
        // the healer user prompt. Same shape as planner + generator.
        framework: (request.variant as any).scan?.framework,
        // The failing test's plan as ground-truth intent.
        // Optional — undefined for a plan-less / older test, in which
        // case `renderHealPlanSection` emits nothing.
        // Saved steps name pages by path; shown in full under the run's
        // address, as the generator shows them.
        plan: failure.plan?.mcpSteps
          ? { ...failure.plan, mcpSteps: stepsWithFullAddresses(failure.plan.mcpSteps, runAddress) }
          : failure.plan,
        prerequisites,
        unawaitedCode: findUnawaitedCode(scriptCode),
        ...(keptTest && failure.kind !== 'cleanup'
          ? { teamChecks: checkStepsOf(keptTest).map(c => ({ title: c.words, ...(c.code !== undefined ? { code: c.code } : {}), ...(c.runs === 'sometimes' ? { sometimes: true } : {}) })) }
          : {}),
      })

      // Latest plan the agent published via `update_plan`. Closed over
      // by the tool handler below — every successful call replaces this
      // value (full-rewrite semantics, latest wins). Read by the
      // post-run attempt-assembly block to attach the plan to the
      // returned `HealAttempt`. Stays `undefined` if the agent didn't
      // publish a plan; the extractor then falls back to the legacy
      // diff-only path for this attempt.
      let latestPlan: AgentEmittedPlan | undefined
      // Reads the test mailbox for this failure. The healer has no browser
      // to send the email again, so mail counts from when the failed test
      // started. Without that time there is no window to read, so no tool.
      const failedTestStart = failure.startedAt ? Date.parse(failure.startedAt) : Number.NaN
      const mailbox = Number.isNaN(failedTestStart)
        ? null
        : mailboxToolForRun({
            workspaceId: ctx.workspaceId,
            since: mailboxSince(failedTestStart),
            log: (level, msg, ...rest) => log(level, msg, ...rest),
            isCancelled: ctx.isCancelled,
          })
      const healer = new AgentRunner({
        orgId: ctx.orgId,
        // Its run log lines name the test it repairs.
        testName: failure.testName,
        // This agent loops, so the loop already does the
        // deliberating. Per-call thinking largely repeats it and is
        // billed on every iteration. The answer reserve applies
        // regardless; this is the extra ask.
        reduceThinking: true,
        tokenTracker: ctx.tokenTracker,
        systemPrompt,
        agentName: 'healer',
        runDir,
        model: healerConfig.model,
        ...(healerConfig.temperature !== undefined ? { temperature: healerConfig.temperature } : {}),
        additionalTools: [getHealerDoneTool(), getEditTestFileTool(), getUpdatePlanTool(), ...(mailbox ? [mailbox.tool] : [])],
        // An email's text, links and code reach the model but not the logs.
        unloggedToolResults: [READ_TEST_MAILBOX_TOOL],
        // A failure's output can carry a secret value the test typed.
        ...(ctx.hiddenValues ? { hiddenValues: ctx.hiddenValues } : {}),
        additionalToolHandler: async (name, args) => {
          if (name === 'done') return JSON.stringify(args)
          if (name === READ_TEST_MAILBOX_TOOL && mailbox) return mailbox.handle(args)
          if (name === 'edit_test_file') {
            return await handleEditTestFile(runDir, failure.file, args as Record<string, unknown>, {
              cleanupRepair: failure.kind === 'cleanup',
              // A value the test hands on is read off the page, not from
              // `data`, so it is no field to read either.
              readsNoData: !(plannedDataFields ?? []).some(f => f.source !== 'handOn'),
              // Fields an earlier pass of this heal found count too.
              urlFields: [...(plannedDataFields ?? []), ...healFoundFields],
              appAddresses: appAddressesOf(request),
              ...(keptTest ? { kept: { test: keptTest, data: dataValuesOf([...plannedDataFields, ...healFoundFields]), cleanup: plansCleanup } } : {}),
              context: scriptContext,
            })
          }
          if (name === 'update_plan') {
            // Surface validation errors back to the agent so it can
            // self-correct on the next iteration. Don't throw — that
            // would tear down the whole loop for a bad plan payload
            // when the agent can simply retry. See
            // `captureUpdatePlanCall` for the shared parse-and-ack
            // shape used by both healer and generator.
            const captured = captureUpdatePlanCall(args, updatePlanInputSchema)
            if (captured.ok) latestPlan = captured.plan
            return captured.ack
          }
          return `Unknown tool: ${name}`
        },
        log: (level, msg, ...rest) => log(level, msg, ...rest),
        isCancelled: ctx.isCancelled,
        logLevel: (request.logLevel as LogLevel) || undefined,
        maxIterations: healerMaxIterations,
        // Attach per-iteration generations to the run trace.
        traceId: ctx.runId,
        notifyContext: {
          workspaceId: ctx.workspaceId,
          runId: ctx.runId,
          applicationId: request.applicationId,
          variantId,
        },
        // `parentObservationId` plumbing dropped here: the AI
        // SDK iteration spans pick up `agent:healer` as their parent
        // via OTel context propagation (`parentSpanId` set by the
        // active OTel context at `generateText` time, which is what
        // langfuse-vercel reads to build the observation tree).
      })

      // Per-artifact token capture: snapshot the tracker before the
      // healer fires so the delta below is this test's heal spend.
      // `ctx.tokenTracker` is the run's SHARED tracker (not a
      // per-attempt throwaway), so the before-snapshot includes other
      // agents' totals — the delta cancels them out, leaving exactly this
      // `healer.run(...)`'s spend. Bracketing each run individually keeps
      // multiple failures in one attempt attributed separately. Mirrors the
      // planner / generator per-artifact capture (`artifactTokens.ts`).
      // Typecheck gate around the heal, mirroring the generator's.
      // Both agents write TypeScript into the same spec files, but
      // only the generator's output was ever compiled: a heal that emitted
      // an impossible API shape (the observed case was
      // `selectOption({ label: /regex/ })`, where `label` is typed
      // `string`) reached the browser, failed at runtime, and cost a whole
      // extra execute-and-heal cycle to discover what `tsc` knows
      // instantly. The retry budget is scoped to THIS failure, so one test
      // needing a second pass never shortens another's.
      const typecheckBudget = resolveGeneratorRetryBudget()
      let typecheckAddendum = ''
      // Two sends back for a heal that takes a check away, apart from the
      // type check's retries: the shared finish-step budget, per heal.
      const checkRefusals = refusalBudget()
      // Bracket the WHOLE retry loop: the tracker is cumulative, so one
      // before/after pair already covers every pass. One failure still
      // yields exactly one HealAttempt (downstream verify + the auditor
      // count per failure), so a retry shows up in the cost rather than as
      // a phantom heal.
      const found = madeFromTeams && failure.kind !== 'cleanup' ? await teamCodeOf(madeFromTeams, healer.charsBeside() + userPromptFor().length) : undefined
      const teamCode = found && teamCodeBlock(found)
      const userPrompt = userPromptFor(teamCode)
      const healTokensBefore = snapshotTokens(ctx.tokenTracker)
      const healStartedAtMs = Date.now()

      const attempt: HealAttempt = {
        file: failure.file,
        testName: failure.testName,
        preHealCode: scriptCode,
        postHealCode: null,
        healerClaimedFix: false,
        originalError: failure.error,
      }

      // Every exit without a fix puts the script back: an explicit
      // decline, an unreadable result, an agent failure or throw, and a
      // heal that never compiled. `edit_test_file` writes to disk as the
      // agent goes, so an edit made before the decline would otherwise
      // stay in the run folder, and a decline after a typecheck retry
      // would leave the first pass's edit. The copy is `scriptCode`, read
      // before the first model call, so "the script was left as it is"
      // holds on this path too.
      //
      // Kept only once a claimed fix compiles. `healerClaimedFix` is not
      // enough: it is still true from the first pass while a retry's model
      // call runs, so a throw there (a spending refusal, say), or from the
      // typecheck itself, would skip the restore.
      let healCompiled = false
      // Fields the typed-value rewrite found on any pass of this heal.
      const healFoundFields: IPlannedDataField[] = []
      try {
        for (let healAttempt = 1; healAttempt <= typecheckBudget; healAttempt++) {
          const result = await healer.run(userPrompt + typecheckAddendum, teamCode ? { unlogged: teamCode } : {})
          // Accumulate iterations across every failure healed in this call
          // so the AgentExecution row's `iterationsConsumed` is the true
          // end-to-end total, not a per-failure snapshot.
          totalIterationsConsumed += result.iterations

          // Reset the per-pass verdict — a retry that declines or errors must
          // not inherit the previous pass's claim.
          attempt.postHealCode = null
          attempt.healerClaimedFix = false
          attempt.changesDescription = undefined
          attempt.declineReason = undefined
          attempt.addedDataFields = undefined

          if (result.success) {
            try {
              const doneResult = JSON.parse(result.message || '{}')
              if (doneResult.fixed) {
                // Run the deterministic source rewrites on the heal
                // BEFORE capturing postHealCode, so typecheck, verification,
                // `postHealCode`, and the promoted `healedCode` all see the
                // same bytes. A transform placed after this read would
                // typecheck one version, verify a second, and persist a
                // third. Same helper the generator uses; healed code was
                // exempt from every one of these passes before this.
                const healed = readSpecAt(runDir, scriptPath)
                if (healed !== null) {
                  const rewritten = applySourceRewrites(healed, {
                    file: failure.file,
                    plannedDataFields,
                    planStartUrl: isSignInHelper ? undefined : testStartUrl,
                    baseUrl: runAddress,
                    variantAddress: request.variant.baseUrl,
                    // A fixture has no Test Data, so no typed-value rewrite;
                    // nor does a script whose test isn't known.
                    ...(failingTestCaseId && readsTestData ? { testCaseId: failingTestCaseId } : {}),
                    testDataValues: boundValues?.values,
                    secretValues,
                    foundDataFields: healFoundFields,
                  })
                  if (rewritten.changed) {
                    writeSpecAt(runDir, scriptPath, rewritten.code)
                    // Bounded: transform names and counts only — never a
                    // selector, a value, or page text (decision 5).
                    log('debug', `Rewrote healed ${failure.file}: ${JSON.stringify(rewritten.stats)}`)
                  }
                  attempt.postHealCode = rewritten.code
                  // A retry after a type error works on the script this pass
                  // left on disk, where an earlier pass's value already reads
                  // `data.<key>`. So the found fields add up across passes,
                  // and the ones kept are those the final script reads.
                  healFoundFields.push(...rewritten.addedDataFields)
                  const added = addedFieldsReadBy(rewritten.code, healFoundFields, plannedDataFields)
                  attempt.addedDataFields = added.length > 0 ? added : undefined
                } else {
                  attempt.postHealCode = null
                }
                attempt.healerClaimedFix = true
                // Kept for the repair's audit, but not logged: the run log
                // says what changed from the scripts themselves.
                attempt.changesDescription = doneResult.changes
              } else if (doneResult.preconditionConsumed === true && failure.plan?.intent !== 'negative') {
                // The AI found what the fast-path's error-text rule can't:
                // the thing this test creates already exists, shown on the
                // screen rather than in an HTTP status. Same branch as the
                // fast-path: no edit (undone below, as for any decline),
                // and the test is marked so its next plan makes it fresh.
                // A negative test may be checking that very rejection, so
                // it stays an ordinary decline. So does a test whose marker
                // couldn't be saved: no next plan would hear of it.
                // The AI's own words go to the debug file only. The heal
                // run logs the fixed line for the code kept here: a marker
                // that couldn't be saved keeps its own code, never the AI's
                // reason, so its line and the repair's record say so.
                if (doneResult.reason) healer.diagnose(`THE REPAIR'S OWN REASON (${failure.file})`, String(doneResult.reason))
                attempt.declineReason = (await markUsedUpSetup(scriptCode, failure.testName, log))
                  ? PRECONDITION_CONSUMED_DECLINE
                  : USED_UP_SETUP_UNMARKED
              } else {
                // Kept on the repair's record. The heal run logs a fixed
                // line for it; the reason itself goes to the debug file.
                if (doneResult.reason) healer.diagnose(`THE REPAIR'S OWN REASON (${failure.file})`, String(doneResult.reason))
                attempt.declineReason = doneResult.reason
              }
            } catch {
              log('debug', `Healer returned invalid result for ${failure.file}`)
            }
          } else {
            logRunLine(log, 'warn', { stage: 'repair', result: 'error', test: failure.testName, said: [healerStopWords(result, healerMaxIterations).trim().replace(/\.$/, '')] })
          }

          // No fix claimed (declined, errored, or unparseable result) —
          // there is nothing to compile. Any edit already made is undone
          // below.
          if (!attempt.healerClaimedFix) break

          const typeCheck = await typeCheckSpec(runDir, failure.file)
          if (typeCheck.ok) {
            // The whole heal, once it compiles: a generated test's checks
            // must survive it (`healChecksLost`). A test made from a team's
            // own keeps the stricter rule its edit guard already holds.
            // Its own budget, apart from the type check's, so a broken
            // build doesn't use up the room to fix a check.
            const lost = keptTest || failure.kind === 'cleanup' ? [] : healChecksLost(scriptCode, attempt.postHealCode ?? readSpecAt(runDir, scriptPath) ?? '')
            if (lost.length === 0) {
              healCompiled = true
              break
            }
            if (checkRefusals.spend()) {
              const refusal = fixProblemsMessage({
                what: 'The fix was not kept',
                why: 'it takes away or loosens a check the test had',
                fix: 'Put each check below back as it was, and change how an element is found, a wait or an action instead',
                nextStep: 'call `done` again. If the app no longer does what a check says, call `done` with `fixed: false` and say so',
                problems: lost.map(p => `- ${p}`),
              })
              // The model reads the script's lines; no log does.
              healer.doNotLog(refusal)
              log('debug', `Sent the heal of ${failure.file} back (${checkRefusals.used} of ${checkRefusals.max}): ${lost.length} check(s) taken away or loosened`)
              typecheckAddendum = `\n\n${refusal}`
              // Not a type-check attempt: give the pass back.
              healAttempt--
              continue
            }
            attempt.postHealCode = null
            attempt.healerClaimedFix = false
            attempt.changesDescription = undefined
            attempt.declineReason = 'heal-dropped-check'
            attempt.addedDataFields = undefined
            log('debug', `Heal of ${failure.file} still took away or loosened ${lost.length} check(s) after ${checkRefusals.max} refusal(s); restored the previous script and left the test unhealed`)
            break
          }

          const diagnosticsBlock = formatTypeCheckDiagnostics(failure.file, typeCheck.diagnostics)
          if (healAttempt < typecheckBudget) {
            log('debug',
              `Heal of ${failure.file} failed typecheck with ${typeCheck.diagnostics.length} error(s) ` +
              `(attempt ${healAttempt}/${typecheckBudget}); retrying with diagnostics:\n${diagnosticsBlock}`)
            // Only the FORMATTED diagnostics reach the prompt — never raw
            // compiler output — so the retry prompt stays deterministic.
            typecheckAddendum = HEAL_TYPECHECK_CORRECTIVE_ADDENDUM(
              healAttempt + 1, typecheckBudget, diagnosticsBlock,
            )
            continue
          }

          // Budget exhausted and the heal still does not compile. Unlike the
          // generator — whose alternative is no artifact at all — the healer
          // always has a working fallback: the script as it was. It is
          // restored ON DISK below, so the executor re-runs the version that
          // at least compiles and fails for a real, diagnosable reason,
          // rather than one guaranteed to die on a type error and bury the
          // original failure. Reported as an unsuccessful heal.
          attempt.postHealCode = null
          attempt.healerClaimedFix = false
          attempt.changesDescription = undefined
          attempt.declineReason = 'heal-failed-typecheck'
          attempt.addedDataFields = undefined
          log('debug',
            `Heal of ${failure.file} still failed typecheck after ${typecheckBudget} attempt(s); ` +
            `restored the previous script and left the test unhealed:\n${diagnosticsBlock}`)
          break
        }
      } finally {
        if (!healCompiled) restoreScript(runDir, scriptPath, scriptCode, failure.file, log)
      }

      // A heal that typed a value no field held reads it from Test Data
      // now, so its column must exist before the run that checks the heal.
      // Added through the same provisioning a written script gets. The
      // plan gains the fields only when the fix is saved; a column left by
      // a heal that doesn't hold is unused, and a later heal reads it.
      if (healCompiled && attempt.addedDataFields && failingTestCaseId) {
        await addHealedFieldColumns({
          workspaceId: ctx.workspaceId,
          testCaseId: failingTestCaseId,
          testCaseName: testCaseName ?? failure.testName,
          plannedDataFields: [...plannedDataFields, ...attempt.addedDataFields],
          chosenSet,
          variantId,
          applicationId: request.applicationId,
          log,
        })
      }

      attempt.healingTokens = deltaTokens(healTokensBefore, snapshotTokens(ctx.tokenTracker))
      attempt.healingDurationMs = elapsedMs(healStartedAtMs, Date.now())

      // Capture the agent's raw published plan. The canonical `plan`
      // gets materialized later by `runHealLoop` after the post-loop
      // Playwright verify so verification authority lives in one place.
      if (latestPlan) {
        attempt.agentEmittedPlan = latestPlan
      }

      attempts.push(attempt)
    }
   })
  } finally {
    progress.currentTest = undefined
    ctx.onProgress(progress)
    const healedSoFar = attempts.filter(a => a.healerClaimedFix).length
    endAndRecordAgentSpan(agentStarted, 'healer', {
      success: healedSoFar > 0,
      output: { healed: healedSoFar, total: failures.length },
    }, ctx.tokenTracker)
  }

  const healedCount = attempts.filter(a => a.healerClaimedFix).length
  // Not "fixed": only the re-run after this says whether a change holds.
  logRunLine(log, 'info', {
    stage: 'repair', result: 'done',
    said: [`changed ${healedCount} of ${failures.length} failing test${failures.length === 1 ? '' : 's'}, running them again to check`],
  })
  // Patch the accumulated iteration total onto the execution record
  // (initialized on first iteration with 0; every failure's run
  // accumulated into `totalIterationsConsumed`).
  if (executionRecord) executionRecord.iterationsConsumed = totalIterationsConsumed
  return { attempts, executionRecord }
}

/** What a used-up setup's marker says. One fixed plain sentence, never an
 * AI's or an error's own text, so nothing read off the page (a name, an
 * address, a credential) is saved on the test. The planner shows it when
 * it re-plans the test. */
export const USED_UP_SETUP_DIAGNOSIS =
  "The test created something that still exists from an earlier run, so its setup can't run again as written."

/**
 * Mark a test whose setup an earlier run used up (`wasConsumed`), so its
 * next plan makes what it creates fresh. Used by both ways a heal finds
 * this: the fast-path's error-text rule, and the AI's
 * `preconditionConsumed` answer. Resolves with whether the marker was
 * saved. A test that can't be found from the script's header, or a failed
 * write, is logged and resolves false: the caller then keeps an ordinary
 * decline, since no next plan will hear of it.
 */
async function markUsedUpSetup(
  scriptCode: string,
  testName: string,
  log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void,
): Promise<boolean> {
  const testCaseId = extractTestCaseIdFromHeader(scriptCode)
  if (!testCaseId) {
    logRunLine(log, 'warn', { stage: 'repair', result: 'error', test: testName, said: ["it used up its setup, but OttoTester couldn't tell which saved test it is, so it isn't marked", 're-plan it by hand so it makes its data new each run'] })
    return false
  }
  try {
    if (await testCaseRepo.markWasConsumed(testCaseId, USED_UP_SETUP_DIAGNOSIS)) return true
    logRunLine(log, 'warn', { stage: 'repair', result: 'error', test: testName, said: ["it used up its setup, but its saved test no longer exists, so it isn't marked"] })
    return false
  } catch (e) {
    log('debug', `Healer couldn't mark "${testName}" as having used up its setup`, String((e as Error).message))
    return false
  }
}

// `USED_UP_SETUP_UNMARKED` lives beside `PRECONDITION_CONSUMED_DECLINE`, so
// the heal run reads it without loading the healer.
export { USED_UP_SETUP_UNMARKED }

/** Put the script back to `original` when the file on disk differs: a heal
 * that ended without a fix, or a cleanup repair that wasn't saved (the
 * heal loop). Logs the file name and `reason` only. */
export function restoreScript(
  runDir: string,
  scriptPath: string,
  original: string,
  file: string,
  log: AgentContext['log'],
  reason = 'the healer did not fix it',
): void {
  try {
    if (readSpecAt(runDir, scriptPath) === original) return
    writeSpecAt(runDir, scriptPath, original)
    log('debug', `Put back ${file} as it was before the heal, since ${reason}.`)
  } catch (err) {
    log('debug', `Could not put back ${file} after the heal`, String(err instanceof Error ? err.message : String(err)))
  }
}

/**
 * Give the fields a heal made their Test Data columns, through the same
 * provisioning a written script gets (`autoCreateOrDiffTestData`): a test
 * without a Set gets one, a Set OttoTester made gains the columns it
 * lacks, and the Set the tester picked gains them marked Please confirm.
 * Best-effort: a failure is logged and the heal goes on to its check,
 * where the missing value shows as the failure it causes.
 */
async function addHealedFieldColumns(params: {
  workspaceId: string
  testCaseId: string
  testCaseName: string
  plannedDataFields: IPlannedDataField[]
  chosenSet: Awaited<ReturnType<typeof loadChosenSetForTest>>
  variantId: string
  applicationId: string
  log: AgentContext['log']
}): Promise<void> {
  try {
    const script = await testScriptRepo.findByTestCaseId(params.testCaseId)
    if (!script) {
      params.log('debug', `Could not add Test Data columns for "${params.testCaseName}": its saved script wasn't found`)
      return
    }
    await autoCreateOrDiffTestData({
      workspaceId: params.workspaceId,
      scriptId: script._id,
      testCaseId: params.testCaseId,
      testCaseName: params.testCaseName,
      plannedDataFields: params.plannedDataFields,
      ...(params.chosenSet ? { chosenSet: params.chosenSet } : {}),
      ...(params.variantId ? { variantId: params.variantId } : {}),
      applicationId: params.applicationId,
      createdBy: SYSTEM_SET_CREATOR,
      log: params.log,
      stage: 'repair',
    })
  } catch (err: unknown) {
    params.log('debug', `Could not add Test Data columns for "${params.testCaseName}"`, String(err instanceof Error ? err.message : String(err)))
  }
}

/** The failing test's prerequisite tests, oldest first: every row up its
 * chain that provides a label, by name and label. Loads every row the walk
 * reaches (`loadChainRows`), so one further up than a direct link is
 * listed too. The run folder's walk (`chainOf`) with a wider filter: a
 * data setup step provides a label too, and the healer should know it is
 * there. Best-effort: a lookup error lists none. */
async function loadPrerequisites(
  testCaseId: string,
  log: AgentContext['log'],
): Promise<Array<{ name: string; label: string }> | undefined> {
  try {
    const rows = await loadChainRows([testCaseId])
    const chain = chainOf(testCaseId, rows, providesState).map(id => rows.get(id)!)
    if (chain.length === 0) return undefined
    return orderByLinks(chain, linksFromRows(rows)).map(row => ({ name: row.name, label: row.stateId! }))
  } catch (err) {
    log('debug', `Could not load the prerequisite tests for test case ${testCaseId}`, String(err instanceof Error ? err.message : String(err)))
    return undefined
  }
}

/**
 * Custom tool handler for edit_test_file. Applies a search/replace edit
 * to the failing test's own script, with coverage preservation guards.
 *
 * Any other file is refused, a prerequisite test's script in the same run
 * folder included (ADR 0041). The failing script is the only file a heal
 * is checked against and the only one put back when it ends without a
 * fix, so an edit anywhere else would go unchecked and stay.
 *
 * In a cleanup repair (`cleanupRepair`), the edit must also leave the
 * script the same outside the cleanup hook and the `noteCreateAttempt`
 * arguments (`cleanupRepairEditRefusal`). That rule already keeps every
 * test step and assertion as it was, so the action and `expect` counts
 * are not checked there: they count the whole file, and a repair may
 * rightly drop a click or an `expect` from inside the cleanup.
 *
 * For a test with no data fields (`readsNoData`), the edit may not add a
 * `readData` call whose result the script never uses: the writer's own
 * rule (`countUnusedDataReads`), which a heal never passes through
 * `evaluateSpecContract` to meet. Such a test has no Test Data, so that
 * call fails the run. A read already there may stay, or be removed.
 *
 * In a test made from a team's own (`kept`), the edit must leave what the
 * script checks as it was (`healCheckProblems`), in place of the `expect`
 * count, which an edit can keep while it swaps one check for a looser one.
 *
 * Nor may it add a URL check that holds one of the test's data values
 * (`urlFields`) as fixed text, the writer's own rule too
 * (`findUrlValueHardcodes`). The rewrite after the heal fixes only the plain
 * ones; a check it has to leave would be saved, since a heal has no write
 * check after it. One already there may stay, or be removed.
 *
 * Nor a check on the page's address that holds the app's own address
 * (`appAddresses`), for the same reason and by the writer's own rule
 * (`findAppAddressChecks`): what the rewrite can say exactly it takes out,
 * so this refuses only what it would have to leave.
 *
 * Nor code nothing waits for (`findUnawaitedCode`), so an edit can't take the
 * `await` of a check away. It may add one that is missing: that changes
 * nothing a check is compared by.
 */
async function handleEditTestFile(
  runDir: string,
  scriptFile: string,
  args: { file?: unknown; search?: unknown; replace?: unknown },
  options: {
    cleanupRepair?: boolean
    readsNoData?: boolean
    urlFields?: ReadonlyArray<IPlannedDataField>
    appAddresses?: ReadonlyArray<string | undefined>
    kept?: { test: KeptTest; data: DataValues; cleanup: boolean }
    /** The test's context for the script checks (`scriptCheckContextOf`). */
    context?: ScriptCheckContext
  } = {},
): Promise<string> {
  const { file, search, replace } = args
  if (typeof file !== 'string' || typeof search !== 'string' || typeof replace !== 'string') {
    return 'Error: edit_test_file requires string arguments for file, search, and replace.'
  }
  const runDirResolved = path.resolve(runDir)
  const resolved = path.resolve(runDirResolved, file)
  // Both checks stay: the second alone would follow a script path that
  // itself climbs out of the run folder.
  if (resolved !== runDirResolved && !resolved.startsWith(runDirResolved + path.sep)) {
    return `Error: file "${file}" is outside the run directory.`
  }
  if (resolved !== path.resolve(runDirResolved, scriptFile)) {
    return (
      `Error: you can only edit the failing test's own script, "${scriptFile}". ` +
      `"${file}" is a different file, so it is unchanged. If the fix belongs in another test, ` +
      `call \`done\` with \`fixed: false\` and name that test in \`reason\`.`
    )
  }
  const original = readSpecAt(runDir, resolved)
  if (original === null) {
    return `Error: file "${file}" does not exist in the run directory.`
  }
  const matchCount = original.split(search).length - 1
  if (matchCount === 0) {
    return `Error: search string not found in ${file}. The file is unchanged. Include more surrounding context in your search string and retry.`
  }
  if (matchCount > 1) {
    return `Error: search string matches ${matchCount} locations in ${file}. Include more surrounding context to make the match unique, then retry.`
  }

  const updated = original.replace(search, replace)

  for (const sentinel of COVERAGE_REMOVAL_SENTINELS) {
    if (sentinel.test(replace)) {
      return (
        `Error: the replace string contains a coverage-removal sentinel matching ${sentinel}. ` +
        `Commenting out a declared step is not a valid fix. Call \`done\` with \`fixed: false\` ` +
        `and explain the blocker. The file is unchanged.`
      )
    }
  }

  if (options.cleanupRepair) {
    const refusal = cleanupRepairEditRefusal(original, updated)
    if (refusal) return `Error: ${refusal} The file is unchanged.`
  } else {
    const originalActions = countActionVerbs(original)
    const updatedActions = countActionVerbs(updated)
    if (updatedActions < originalActions) {
      return (
        `Error: this replacement would decrease the Playwright action count from ` +
        `${originalActions} to ${updatedActions}. Removing actions is not a valid heal. The file is unchanged.`
      )
    }

    if (options.kept) {
      const problems = healCheckProblems(options.kept.test, original, updated, options.kept)
      const signedIn = runsSignedIn(updated)
      if (signedIn !== runsSignedIn(original)) problems.push(signedIn ? 'it signs in, and the script ran signed out' : 'it no longer runs signed in')
      if (problems.length > 0) {
        return (
          `Error: ${KEPT_CHECKS_RULE} This edit changes that: ${problems.join('; ')}. Change how an element is found, ` +
          `a wait or an action instead. If the app no longer does what a check says, call \`done\` with \`fixed: false\` ` +
          `and say so. The file is unchanged.`
        )
      }
    }
    const originalExpects = countExpects(original)
    const updatedExpects = countExpects(updated)
    if (!options.kept && updatedExpects < originalExpects) {
      return (
        `Error: this replacement would decrease the \`expect(...)\` count from ` +
        `${originalExpects} to ${updatedExpects}. Removing assertions is not a valid heal. The file is unchanged.`
      )
    }
  }

  // A script content check the edit adds (`occurrencesAdded`): a test that
  // holds more of one after the edit than before. Test by test, so moving one
  // to another line adds nothing, and a test that loses one can't make up for
  // another that gains one. One the script already had isn't the heal's.
  // Says the checks' fixed reasons only, never a line of the script.
  const addedChecks = stoppingOccurrences(occurrencesAdded(original, updated, options.context))
  if (addedChecks.length > 0) {
    return fixProblemsMessage({
      what: 'Error: this edit was not made, and the file is unchanged',
      fix: 'It adds a check a heal must not add, listed below by why it proves nothing. Fix the failing step without it',
      nextStep: 'make the edit again',
      problems: addedChecks.map(a => `- ${SCRIPT_CHECKS[a.id].reason}: ${a.after - a.before} more in one test than before`),
    })
  }

  // Counted, so an edit that adds a second unused read to a script that
  // already has one is refused too.
  if (options.readsNoData && countUnusedDataReads(updated) > countUnusedDataReads(original)) {
    return (
      'Error: this test has no data fields, so it has no Test Data, and this edit adds a `readData` call ' +
      'whose result the script never uses. That call fails the run. Leave `readData` out. The file is unchanged.'
    )
  }

  // Matched one by one, not counted: an edit that takes one out and puts
  // another in adds one. The message names the ones it adds.
  const urlFields = options.urlFields ?? []
  const addresses = options.appAddresses ?? []
  // The address check reads both as they would be saved, so one the rewrite
  // takes out is neither refused nor counted as already there.
  const problems = (code: string) => [
    ...findUrlValueHardcodes(code, urlFields).map(describeUrlValueHardcode),
    ...findUnawaitedCode(code).map(describeUnawaitedCode),
    ...findAppAddressChecks(saveAppAddressesAsPaths(code, scriptFile, addresses).code, addresses).map(describeAppAddressCheck),
  ]
  const before = problems(original)
  const added = problems(updated).filter(line => {
    const at = before.indexOf(line)
    if (at >= 0) before.splice(at, 1)
    return at < 0
  })
  if (added.length > 0) {
    return `Error: this edit ${[...new Set(added)].join('; and it ')}. The file is unchanged.`
  }

  const originalTestCaseId = extractTestCaseIdFromHeader(original)
  if (originalTestCaseId) {
    const updatedTestCaseId = extractTestCaseIdFromHeader(updated)
    if (updatedTestCaseId !== originalTestCaseId) {
      // Reference the prefix the file actually uses — legacy files
      // still carrying `// asta-gen: testCaseId=` would get pointed
      // at the wrong literal otherwise.
      const originalPrefix = original.startsWith(LEGACY_PROVENANCE_PREFIX)
        ? LEGACY_PROVENANCE_PREFIX
        : PROVENANCE_PREFIX
      return (
        `Error: this replacement would remove or alter the provenance header. ` +
        `The \`${originalPrefix}\` lines must be preserved verbatim. The file is unchanged.`
      )
    }
  }

  writeSpecAt(runDir, resolved, updated)
  return `Applied edit to ${file}. Replaced ${search.length} chars with ${replace.length} chars.`
}

/** A member path such as `data.firstName`. */
const NAME_PATH = String.raw`[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*`

/** What a cleanup repair may change a `noteCreateAttempt` call to pass:
 * a name or member path (`data.firstName`), a quoted string, or a
 * template that puts only such paths into its text. Nothing that runs
 * code, so the note can't be made to do anything but name the record. */
const PLAIN_NOTED_NAME = new RegExp(String.raw`^(?:${NAME_PATH}|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|\`(?:[^\`\\$]|\\.|\$(?!\{)|\$\{\s*${NAME_PATH}\s*\})*\`)$`)

/**
 * Why an edit made in a cleanup repair is refused, or undefined when it
 * may be applied. `before` and `after` are the whole script around one
 * edit.
 *
 * The rule is about the script's structure, not where the matched text
 * sits: both versions are read with the spec scanner, the cleanup hook's
 * callback (the argument of the `test.afterEach(...)` call that holds a
 * real `cleanUpAfterTest(` call) and the text between each
 * `noteCreateAttempt(...)` call's brackets are blanked, and what is left
 * must read the same. A replacement that closes the hook early and adds
 * code after it, or adds code in the hook's call outside its callback,
 * leaves that code outside, so it is caught; checking only that the
 * matched text sat inside the hook would let it through.
 *
 * The edited script must also pass the cleanup rule the generator writes
 * to (`findCleanupCallProblems`): a real `noteCreateAttempt(` call, a real
 * `cleanUpAfterTest(` call in its hook, and no `noteRemoved` in that hook,
 * which would let a lookup that finds nothing read as "already gone". And
 * a `noteCreateAttempt` call outside the hook that the edit changes must
 * pass a plain name (`PLAIN_NOTED_NAME`).
 *
 * What this can't refuse: a lookup (`exists`) that answers differently on
 * its two calls without the record changing. It can read the page, which
 * the removal step changes, so no reading of the code tells a real answer
 * from a staged one; the check runs it against the app.
 */
export function cleanupRepairEditRefusal(before: string, after: string): string | undefined {
  const problems = findCleanupCallProblems(after)
  if (problems.length > 0) {
    return (
      `this edit leaves a script that ${problems.join('; and that ')}. ` +
      'Keep the `noteCreateAttempt(...)` call before the save and the `test.afterEach` cleanup with its `cleanUpAfterTest({ exists, remove })` call, and fix the lookup inside it.'
    )
  }
  const editable = (source: string) => {
    const callback = cleanupHookCallback(source)
    return [...(callback ? [callback] : []), ...callArgumentRanges(source, 'noteCreateAttempt')]
  }
  if (outsideRanges(before, editable(before)) !== outsideRanges(after, editable(after))) {
    return (
      'in a cleanup repair you can change only the function inside the `test.afterEach` cleanup and the name passed to `noteCreateAttempt(...)`. ' +
      'This edit changes the script outside them. Keep every edit inside that function or inside the `noteCreateAttempt(...)` brackets.'
    )
  }
  // The calls outside the hook are the same calls in the same order, since
  // the rest of the script reads the same.
  const notedNames = (source: string) => {
    const hook = cleanupHookRange(source)
    return callArgumentRanges(source, 'noteCreateAttempt')
      .filter(r => !hook || r.end <= hook.open || r.start >= hook.end)
      .map(r => source.slice(r.start, r.end).trim())
  }
  const was = notedNames(before)
  const changed = notedNames(after).find((name, i) => name !== was[i] && !PLAIN_NOTED_NAME.test(name))
  if (changed !== undefined) {
    return (
      'in a cleanup repair `noteCreateAttempt(...)` may be given only the name the test typed: a name such as `data.firstName`, ' +
      'a quoted string, or a template that puts only such names into its text. This edit gives it something else. The file is unchanged.'
    )
  }
  return undefined
}
