/**
 * Generator agent — creates Playwright test scripts per test case via MCP browser.
 * Input: test cases + MCP context. Output: number of scripts generated.
 */
import { prepareSpecForTestCode } from '@server/infrastructure/playwright/testUser.js'
import * as fs from 'fs'
import * as path from 'path'
import { PlaywrightMcpClient, loadFailureGrounding, BROWSER_TO_PROJECT_NAME, browserGroupProjectName, typeCheckSpec, formatTypeCheckDiagnostics } from '@server/infrastructure/playwright/index.js'
import { AgentRunner, BrowserStepTooSlowError, type LogLevel } from './agentRunner.js'
import { isSpendingRefusal } from '@server/application/entitlement/refusal.js'
import { trimMcpCatalog } from './mcp/catalogTrimmer.js'
import { stampPromptOnSpan } from './prompts/promptComposer.js'
import { quoteOutsideText } from './prompts/untrustedText.js'
import {
  buildGeneratorSystemPrompt,
  buildGeneratorUserPrompt,
  buildTestPlanJson,
  teamCodeBlock,
} from './prompts/generator.js'
import { getGeneratorDoneTool, appUnavailableForRun, REPORT_APP_UNAVAILABLE_TOOL, type AppUnavailableError, type GeneratorLearning, getAuthTools, dispatchAuthTool, getUpdatePlanTool, generatorUpdatePlanInputSchemaFor, getMakeSampleFileTool, handleMakeSampleFile, mailboxSince, mailboxToolForRun, READ_TEST_MAILBOX_TOOL, getFillFromTestDataTool, handleFillFromTestData, FILL_FROM_TEST_DATA_TOOL, getAddTestDataFieldTool, handleAddTestDataField, ADD_TEST_DATA_FIELD_TOOL } from '@server/application/mcp/tools/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { isSignInStep, providesState, isPrerequisiteTest } from '@server/domain/testCases/caseRepository.js'
import { orderByLinks, pickTestsWithChains, signInsBefore, type RunGroup } from '@server/domain/testCases/stateFixtureGraph.js'
import { appAddressesOf, runAppAddress, stepsWithFullAddresses } from '@server/domain/testCases/appAddress.js'
import * as candidateTestRepo from '@server/domain/candidateTests/index.js'
import { TestPlanRepository } from '@server/domain/testPlans/index.js'
import { openSavedSuites } from '@server/application/candidateProposer/savedSuites.js'
import { analyzeStepStructure, resolveAssertionRatioMax, checkStepsOf, checksMadeSometimes, proposedStepOf, deriveAssertionInputContext, evaluateSpecContract, keptTestOfSaved, applySourceRewrites, extractUrlsFromSteps, planStartUrl, findValuesOutsideTestData, addedFieldsReadBy, fixProblemsMessage, scriptCheckContextOf } from '@server/application/scriptProcessing/index.js'
import { planStepsOfErrors } from '@server/application/scriptProcessing/outputChecks.js'
import { findMissingFixtureSpecsOnDisk, findSignInBlocksForTests, withLinkedSignInSteps } from '@server/application/fixtures/service.js'
import { hasRoleTaggedTests } from '@server/application/fixtures/signInPreflight.js'
import { createBlockTestCase } from '@server/application/checkpoint/blockTestCase.js'
import { normalizeRole, isNoLoginRole } from '@server/db/normalizeRole.js'
import { copyLibraryFixtureByUrl, listCatalogForMatch, type AuthCandidate } from '@server/application/fixtures/librarySelector.js'
import { createAgentMcpClient } from './mcpClientFactory.js'
import { autoCreateOrDiffTestData, inferColumnType, SYSTEM_SET_CREATOR } from './testDataAutoCreate.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { readSpecAt, specFileFor, specPathIn, writeSpecIn } from '@server/domain/testScripts/scriptWriter.js'
import { runsSignedIn, writePrerequisiteScripts, loadChainLinks, findDeletedPrerequisiteBlocks, findUnreadPrerequisiteCutOffs, unreadPrerequisiteMessage, setupGroupFor, writeSetupSeed, removeSetupSeed, failedSpecFilesInSetup, type RunChains, type SetupSeed } from '@server/application/pipeline/runArtifacts.js'
import { matchLockoutSignal } from '@server/application/pipeline/lockoutDetect.js'
import { learningSkippedParts, logRunLine, logRunLineOnce, skippedWhyOf, withTestRef, writtenTestRef, notSeenParts, notWrittenParts, refusedNotWrittenParts, sentBackParts, skippedNotWrittenParts, stillNotCompilingParts, writeDoneParts, writeEndedEarlyParts, writeStartedParts, writeStoppedParts, type NotWrittenKept, type SentBackFor, type ErrorSteps, type TeamCheckSteps } from '@server/application/pipeline/runLogLines.js'
import { countSaid, rateLimitedParts, unreadPrerequisiteParts, type RunLog } from '@server/application/pipeline/runLogLines.js'
import { RUN_PASS_ENV } from '@server/application/fixtures/runtime.js'
import { ModelUnavailableError } from '@server/application/modelVerification/availability.js'
import { getCredentials } from '@server/domain/credentials/index.js'
import {
  upsertHints,
  extractFromFailures,
  extractFromGenerationPlans,
  groupBySourceTest,
} from '@server/domain/hints/index.js'
import { dropRateLimitedFailures } from '@server/application/analyzer/signalExtraction/index.js'
import { getModelCapabilities } from './getModelCapabilities.js'
import type { AgentEmittedPlan, Plan } from './plan.js'
import { captureUpdatePlanCall, itemsNotSeenWorking, itemsNotSeenWorkingInRawCall } from './plan.js'
import { materializeCanonicalPlan, PlanVerifierError } from '@server/application/pipeline/planVerifier.js'
import type { TestResult, TestRunRequest } from '@server/types/index.js'
import type { LogFn } from './types.js'
import { fetchHintsForAgent, buildHintQueryText } from '@server/domain/hints/retrieval/index.js'
import type { TestCaseRow, BlockedKind } from '@server/db/models/TestCase.js'
import type { IHint } from '@server/db/models/Hint.js'
import type { CheckpointService } from '@server/application/checkpoint/index.js'
import type { AgentContext, ExploreSetupServices } from './types.js'
import type { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { endAndRecordAgentSpan } from '@server/application/agents/agentSpanClose.js'
import { getProvider, type TraceHandle } from '@server/infrastructure/observability/index.js'
import { context as otelContext } from '@opentelemetry/api'
import { outOfStepsSentence, resolveGeneratorBudget } from '@server/application/budgets/index.js'
import { explorationValues, withExplorationValues, deriveFreshToken } from '@server/application/runs/freshValue.js'
import { findBoundColumns, findBoundValues, storedTextValues, resolveFromValuesForPass, materializeRowFileCells } from '@server/application/runs/runtimeDataResolver.js'
import { fieldsReadingPickedSet, loadChosenSetForTest, setForExploration } from './pickedTestDataSets.js'
import { secretValuesOf } from '@server/domain/testDataSets/index.js'
import { renderAssertion } from '@server/db/models/mcpStep.js'
import { onlyChecked, type IPlannedDataField } from '@server/db/models/plannedDataField.js'
import { testPlansCleanup } from '@server/db/models/testCleanup.js'
import { resolveAgentConfig, resolveGeneratorRetryBudget } from './resolveAgentConfig.js'
import {
  checkAgentModelCapabilities,
  capabilityBlockedMessage,
  capabilityOverrideInUseMessage,
} from './agentCapabilityRequirements.js'
import { snapshotTokens, deltaTokens, elapsedMs } from '@server/application/bi/artifactTokens.js'
import { recordAgentExecution } from '@server/application/bi/agentExecutionHelpers.js'
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import { GENERATOR_STEPS_PER_SCRIPT_LABEL, type RunLogTestRef } from '@ottotester/shared-types'

const planRepo = new TestPlanRepository()

/** Tight allowlist of MCP tools the generator agent is permitted to call
 * (matching the planner's allowlist pattern). Three generator-specific
 * tools wrap the recording lifecycle (`setup` / `read_log` /
 * `write_test`); the rest are the browser-namespace tools the agent uses
 * while driving the recording session. The MCP catalog otherwise exposes
 * 80+ tools — planner_*, edit_test_file, and various browser_* tools the
 * generator never uses. Trimming saves ~10–20K tokens of unused tool schema per
 * iteration and reduces attention surface.
 *
 * NOT in this set, but still available to the generator via AgentRunner's
 * `additionalTools` parameter: `done`, `fill_login_step`, `logout`.
 *
 * Exported for the agent instructions checker, which checks that every
 * browser tool the generator's prompt names is one of these. */
export const GENERATOR_MCP_ALLOWLIST: ReadonlySet<string> = new Set([
  'generator_setup_page',
  'generator_read_log',
  'generator_write_test',
  'browser_click',
  'browser_close',
  'browser_console_messages',
  'browser_drag',
  'browser_evaluate',
  'browser_file_upload',
  'browser_fill_form',
  'browser_generate_locator',
  'browser_handle_dialog',
  'browser_hover',
  'browser_navigate',
  'browser_navigate_back',
  'browser_network_requests',
  'browser_press_key',
  'browser_run_code_unsafe',
  'browser_select_option',
  'browser_snapshot',
  'browser_type',
  'browser_verify_element_visible',
  'browser_verify_value',
  'browser_wait_for',
])

/**
 * Persist the generation-context snapshot for one test case after a
 * successful spec emission.
 * Best-effort: a failure on any sub-step is swallowed and logged at
 * debug so the spec emission isn't rolled back.
 *
 * Sub-steps:
 *   1. `TestPlan.generationContext.inputRows` via
 *      `planRepo.appendGenerationContextInputRows`. Skipped when no
 *      plan id is in scope or no input rows captured.
 *   2. Expected-values derivation. For UI-string
 *      assertion literals NOT already attributed to input data,
 *      derive semantic names and:
 *        2a. Auto-provision an expected-values sharedSet on TestData
 *            with the seed entries (idempotent — operator edits win
 *            on re-emission).
 *        2b. Append a snapshot to
 *            `TestPlan.generationContext.expectedValuesSets`.
 *      Skipped when the deriver finds no entries OR when no setId
 *      is in scope (fixtures, hand-authored paths).
 *   3. Inputs derivation. For form-fill literals in the
 *      emitted script (`.fill`, `.type`, `.selectOption`), derive
 *      semantic names from preceding selectors and:
 *        3a. Auto-provision an inputs sharedSet on TestData with
 *            the seed entries (idempotent — operator edits win on
 *            re-emission).
 *        3b. Append a snapshot to
 *            `TestPlan.generationContext.inputSets`.
 *      Skipped when the deriver finds no entries, when no setId is
 *      in scope, or when no script source was emitted.
 *   4. `TestCase.mcpSteps[].expect[].generationContext` for every
 *      assertion that the input-deriver OR the expected-values-deriver
 *      attributed, via `testCaseRepo.setAssertionGenerationContexts`.
 *      Single merged write — both derivers' patches go in one call.
 *      (Step 3's inputs deriver works on the spec text not on
 *      assertions, so it does not contribute per-assertion patches.)
 *
 * Sub-step ordering (`inputAttributedKeys` passed to step 2) ensures the
 * input deriver wins when both could fire on the same (stepIndex,
 * assertionIndex). Input-derivation is the stronger signal (the
 * generator entered THIS value); expected-values is the residual
 * UI-string carve-out.
 *
 * Exported for unit testing — the generator's main per-test loop
 * inlines this exactly once via the helper. Behavior-neutral
 * extraction; no policy lives here that doesn't also live in the
 * call site's docstring.
 */
export async function captureGenerationContext(opts: {
  planId: string | null
  testCaseId: string
  testCaseName: string
  workspaceId: string
  variantId: string
  mcpSteps: import('@server/db/models/mcpStep.js').IMcpStep[]
  inputRows: import('@server/domain/credentials/index.js').InputRowSnapshot[]
  log: LogFn
}): Promise<void> {
  // Per-sub-step error isolation (Copilot review on this PR). Each
  // write is wrapped in its own try/catch so a failure on one (transient
  // Mongo error, missing index, etc.) does not abort the others. The
  // best-effort contract is "as much provenance as we can land, never
  // block spec emission" — sharing one outer try/catch let an early
  // failure (e.g. on `appendGenerationContextInputRows`) silently skip
  // the per-assertion patches even when the assertion side was fine.
  if (opts.inputRows.length > 0 && opts.planId) {
    try {
      await planRepo.appendGenerationContextInputRows(
        opts.planId,
        opts.inputRows.map(r => ({
          setId: r.setId,
          rowId: r.rowId,
          valuesSnapshot: r.valuesSnapshot,
          claimedAt: r.claimedAt,
        })),
      )
    } catch (err: any) {
      opts.log('debug', `inputRows plan write skipped: ${err?.message ?? err}`)
    }
  }

  // Pure-function derivations — these never throw and don't need
  // try/catch. The expensive bit is the I/O below; the deriver outputs
  // are computed once, persisted independently.
  const inputPatches = deriveAssertionInputContext(opts.mcpSteps, opts.inputRows)

  // The legacy two-set provisioning (the old
  // `readExpectedValues('<setId>')` + `readInputs('<setId>')` path) and
  // its expected-values deriver are retired. The values a test types in
  // AND checks now live as columns in the ONE flat Set provisioned by
  // `autoCreateOrDiffTestData`, read at runtime via
  // `readData('<testCaseId>')`. This step keeps only the input-row +
  // per-assertion-input provenance below; there are no separate
  // expected-values patches.
  const expectedValuesPatches: typeof inputPatches = []

  // Per-assertion patches. Last write — its own try/catch lets a
  // failure here not retroactively roll back the plan-level snapshots
  // and TestData provision above (they're already persisted).
  const allPatches = [...inputPatches, ...expectedValuesPatches]
  if (allPatches.length > 0) {
    try {
      await testCaseRepo.setAssertionGenerationContexts(opts.testCaseId, allPatches)
      opts.log('debug',
        `Recorded generationContext on ${allPatches.length} assertion(s) for "${opts.testCaseName}" ` +
        `(input=${inputPatches.length}, expected-values=${expectedValuesPatches.length})`,
      )
    } catch (err: any) {
      opts.log('debug', `assertion generationContext write skipped: ${err?.message ?? err}`)
    }
  }
}

async function loadVerifiedScripts(opts: {
  variantId: string
  max?: number
  excludeTestCaseId?: string
}): Promise<Array<{ name: string; code: string }>> {
  const max = opts.max ?? parseInt(process.env.MAX_REFERENCE_TESTS || '5', 10)
  const scripts = await testScriptRepo.findVerifiedExamples({
    variantId: opts.variantId,
    max,
    excludeTestCaseId: opts.excludeTestCaseId,
  })
  return scripts.map(s => ({ name: s.name, code: s.scriptCode }))
}

/** In-memory carrier for a generator's per-test plan. Plans persist
 * only as long as the phase runs — they're consumed by
 * `extractFromGenerationPlans` at end of phase and discarded. If the
 * agent didn't publish a plan, `plan` is absent and the extractor
 * skips that attempt entirely (no fallback for the generator side,
 * by design — without a plan there's no verified-items signal to
 * extract). Sibling to `HealAttempt` in `healer.ts`; matches that
 * shape only as far as it needs to for plan-driven extraction. */
export interface GeneratorAttempt {
  file: string
  testName: string
  testCaseId?: string
  /** What the generator reported noticing while writing this test.
   * Raw observations, not lessons: they are handed to the
   * analyzer after verification, which decides which are worth
   * storing. Absent when the generator reported nothing. */
  observations?: GeneratorLearning[]
  /** What the generator published via `update_plan` during this
   * test's generation, pre-verification. Items use the agent-emitted
   * vocabulary `{pending, tried, failed, abandoned}` — `verified` is
   * not available to the agent. Generator items may carry
   * `mcpVerifiedDuringExploration: true` to preserve the MCP-observed
   * evidence as a quality signal that survives canonicalization. The
   * orchestrator runs `materializeCanonicalPlan` on this against the
   * post-loop Playwright result and writes the canonical artifact to
   * `plan` below. */
  agentEmittedPlan?: AgentEmittedPlan
  /** Canonical plan — the verifier's output, materialized from
   * `agentEmittedPlan` plus the post-loop Playwright run that
   * exercised the test. This is what the extractor reads when
   * converting items into hints (`verified` items → positive hints,
   * `failed` items → antipatterns). Absent when no plan was published
   * or when the verifier hasn't run yet. */
  plan?: Plan
}

const MAX_GENERATION_ATTEMPTS = 3

/**
 * The reason a test wasn't written when the generator used every step
 * without writing it. The runner's own stop word, `max_iterations`, used to
 * be the reason, and it reached the run log, the checkpoint and the reason
 * of every test that needed this one. Mirrors `plannerOutOfStepsFailure`.
 * The label is shared with the Run budgets page, so the sentence never
 * names a field the page has renamed.
 */
export function generatorOutOfStepsReason(steps: number): string {
  // "the test", not "this test": a test that needed this one quotes the
  // sentence after its own name. It stays under `forOperator`'s 200 letters.
  return outOfStepsSentence({ agent: 'generator', steps, before: 'wrote the test', label: GENERATOR_STEPS_PER_SCRIPT_LABEL })
}

/** Normalize a relative spec path for equality comparison. Collapses
 * Windows-style backslashes to forward slashes and trims any leading
 * `./`. Used by the write-test precondition so a small spelling
 * variation between `args.fileName` and `testCase.file` doesn't
 * silently bypass the wrong-path guard. */
function normalizeSpecPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

/** Recursively collect every `*.spec.ts` / `*.spec.js` path under
 * `dir`. Used as a before-snapshot for the cleanup-on-success sweep
 * below — anything that appears in `tests/` AFTER the loop and isn't
 * in this set was written during this test case's iteration. Both
 * extensions are matched because the rest of the repo's script
 * processing (linter, substituter) treats `.spec.js` as a supported
 * back-compat extension; if the generator ever emits one, the sweep
 * should catch its duplicate too. Missing dirs return an empty set;
 * the loop tolerates fresh worktrees. */
const SPEC_FILE_RE = /\.spec\.(?:ts|js)$/
function collectSpecFiles(dir: string): Set<string> {
  const out = new Set<string>()
  function walk(d: string) {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(d, { withFileTypes: true }) }
    catch { return }
    for (const entry of entries) {
      const full = path.join(d, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (SPEC_FILE_RE.test(entry.name)) out.add(full)
    }
  }
  walk(dir)
  return out
}

/** Remove any spec files that appeared in `runDir/tests/` during this
 * test case's iteration but aren't the expected `scriptPath`. Pairs
 * with the wrong-path precondition above as defense-in-depth: the
 * precondition rejects wrong-path writes at the tool layer so the
 * file is never created, but if a wrong-path write somehow slipped
 * through (e.g., a path-normalization edge case the precondition
 * missed), Playwright would otherwise discover and run the duplicate
 * alongside the real spec — duplicate test results in the report.
 * This sweep catches that case. The before-snapshot keeps us from
 * deleting spec files written by earlier successful iterations of
 * this same generator phase. */
function removeStraySpecsAfterSuccess(
  testsDir: string,
  scriptPath: string,
  before: Set<string>,
  log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void,
  runDir: string,
): void {
  const after = collectSpecFiles(testsDir)
  for (const file of after) {
    if (before.has(file)) continue
    if (file === scriptPath) continue
    log('debug', `Removing stray spec written to unexpected path: ${path.relative(runDir, file)}`)
    try { fs.unlinkSync(file) } catch { /* best effort */ }
  }
}

/** Reason strings recorded when `generator_write_test` is rejected by
 * the tool-level precondition. Exported so the test suite can assert
 * on the exact tokens that flow into `generationFailed.reason`. */
export const WRITE_TEST_REJECTION_REASONS = {
  MISSING_TEST_STEP: 'test.step() required',
  OVER_ASSERTION: 'over-assertion',
  WRONG_PATH: 'wrong-path',
} as const

export type WriteTestRejectionReason =
  (typeof WRITE_TEST_REJECTION_REASONS)[keyof typeof WRITE_TEST_REJECTION_REASONS]

/** One line of somebody else's error text, safe to persist on a test.
 *
 * The reason a fixture failed comes from the runner verbatim — a provider
 * message, a stack, whatever the tool returned — and it now lands in
 * `blockedReason` on EVERY dependent, where it is stored and shown. Raw
 * it is unbounded and often multi-line, so a long provider payload would
 * be copied once per dependent and rendered into a one-line badge.
 *
 * Deliberately not sharing the two `truncate` helpers in `agentRunner`
 * and `healAnalysis`: those bound telemetry and prompt text, keep their
 * newlines, and use suffixes meant for those readers. This one is for a
 * string a person reads on screen.
 */
function forOperator(raw: string, max = 200): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  return oneLine.length <= max ? oneLine : oneLine.slice(0, max) + '…'
}

/**
 * Build a precondition for the `generator_write_test` MCP tool that
 * enforces three rules:
 *   1. Every spec must contain at least one `await test.step(...)`
 *      (forces the convention; structural rejection beats
 *      unstructured assertion blobs).
 *   2. The file-wide ratio of `await expect(` to `await test.step(`
 *      must not exceed the configurable cap (default 2.5, env
 *      `MAX_GENERATOR_ASSERTION_RATIO`).
 *   3. `args.fileName` must equal the expected path (`testCase.file`).
 *      Without this guard the LLM occasionally emits two
 *      `generator_write_test` calls per iteration — one to the
 *      planner-given path (e.g. `tests/search/<name>.spec.ts`) and
 *      one to the same filename stripped of its subfolder (e.g.
 *      `tests/<name>.spec.ts`). Both files persist on disk; only
 *      `scriptPath` gets the provenance-header treatment afterward,
 *      so Playwright runs both and the report shows the test twice.
 *      This guard rejects the wrong-path call at the tool layer so
 *      the duplicate is never written. Pairs with the
 *      cleanup-on-success sweep below (`removeStraySpecsAfterSuccess`)
 *      as defense-in-depth: the precondition stops the dual-write at
 *      the source; the cleanup catches any duplicate that slipped
 *      through (e.g., a path-normalization edge case the precondition
 *      missed).
 *
 * `expectedFile` is optional for back-compat with the unit tests,
 * which exercise the precondition in isolation without an
 * AgentContext. When omitted, rule #3 is skipped.
 *
 * `keepsAllChecks` skips rule #2 for a test that keeps every check of the
 * team's test it was made from (`TestCaseRow.keepsAllChecks`): those
 * checks are what the test is for, so the cap that otherwise asks the
 * model to merge checks would ask it to drop the team's. Rules #1 and #3
 * still apply.
 *
 * On rejection the precondition writes the reason into
 * `recorder.lastReason` (so the caller can surface the actual quality
 * issue in `generationFailed` after the silent-done retry loop
 * exhausts) and returns the LLM-facing rejection string. On accept
 * it returns `null`, letting the AgentRunner dispatch the actual MCP
 * call.
 *
 * Factored out so it can be unit-tested in isolation without spinning
 * up an MCP client. See `generatorAssertionCap.test.ts`.
 */
export function buildGeneratorWriteTestPrecondition(
  recorder: { lastReason: WriteTestRejectionReason | null },
  expectedFile?: string,
  opts: { keepsAllChecks?: boolean } = {},
): (args: Record<string, unknown>) => string | null {
  const wantPath = expectedFile ? normalizeSpecPath(expectedFile) : undefined
  return (args) => {
    // Reset on every invocation so a rejection reason from an earlier
    // attempt doesn't leak into a later attempt's `generationFailed`
    // surfacing if that later attempt happens to pass the precondition
    // but then fails the silent-done check downstream.
    recorder.lastReason = null
    if (wantPath !== undefined) {
      // Treat a missing / non-string `fileName` as a wrong-path
      // rejection too. With `expectedFile` set, the LLM is expected
      // to hand the tool a string path that matches it; anything
      // else (undefined, object, number) means the call can't write
      // to the right place, so we reject up front rather than letting
      // the underlying MCP server fall back to its own default and
      // potentially land the file at an unexpected path.
      const got = typeof args.fileName === 'string' ? args.fileName : undefined
      const gotNormalized = got !== undefined ? normalizeSpecPath(got) : undefined
      if (gotNormalized !== wantPath) {
        const reason = WRITE_TEST_REJECTION_REASONS.WRONG_PATH
        recorder.lastReason = reason
        const fileNamePreview = got !== undefined ? `"${got}"` : `<missing/non-string>`
        return (
          `Error: ${reason}. \`generator_write_test\` was called with ` +
          `\`fileName: ${fileNamePreview}\` but the test case's declared ` +
          `path is \`${expectedFile}\`. Write to that exact path — ` +
          `including the directory prefix — and call \`generator_write_test\` ` +
          `again. The file has NOT been written.`
        )
      }
    }
    const code = typeof args.code === 'string' ? args.code : ''
    const analysis = analyzeStepStructure(code)
    const cap = resolveAssertionRatioMax()
    if (analysis.missingTestStep) {
      const reason = WRITE_TEST_REJECTION_REASONS.MISSING_TEST_STEP
      recorder.lastReason = reason
      return (
        `Error: ${reason}. The submitted spec contains zero ` +
        `\`await test.step('description', async () => { ... })\` calls. ` +
        `Each planned step must be wrapped in \`await test.step(...)\` so ` +
        `the spec is parseable and matches the locked convention. Rewrite the ` +
        `spec with one \`await test.step()\` block per planned step, then call ` +
        `\`generator_write_test\` again. The file has NOT been written.`
      )
    }
    if (!opts.keepsAllChecks && analysis.ratio > cap) {
      const reason = WRITE_TEST_REJECTION_REASONS.OVER_ASSERTION
      recorder.lastReason = reason
      return (
        `Error: ${reason}. The submitted spec has ${analysis.totalExpects} ` +
        `\`await expect(\` calls across ${analysis.totalSteps} ` +
        `\`await test.step(\` blocks (ratio ${analysis.ratio.toFixed(2)}, ` +
        `cap ${cap}). Consolidate redundant assertions — each step should ` +
        `verify one outcome with the strongest single check, not stack ` +
        `multiple expects on the same effect. \`expect.poll(...)\` and ` +
        `\`expect.soft(...)\` do not count toward the ratio. Rewrite and ` +
        `call \`generator_write_test\` again. The file has NOT been written.`
      )
    }
    return null
  }
}

/**
 * Hardcoded budget for the generator's in-loop retry. Originally the
 * silent-done-without-file retry: the generator agent
 * occasionally calls `done` after only navigating / snapshotting /
 * generating locators, never running `browser_*` to actually drive the
 * test steps — the recording session has nothing to dump, so no spec
 * file is written even though the agent claims success. The same loop
 * now also drives the typecheck gate: a spec that fails
 * `tsc --noEmit` is fed its diagnostics back through this loop. Three
 * attempts with a corrective addendum on retries 2+3 covers both
 * failure shapes without burning the iteration budget on a truly stuck
 * plan.
 */
// The retry budget is operator-tunable: AppSettings doc →
// `GENERATOR_RETRY_BUDGET` env → built-in 3 (the floor lives in
// `AGENT_RUNTIME_CAP_DEFAULTS`). It's resolved once per test case via
// `resolveGeneratorRetryBudget()` and threaded into the loop bound + the
// "ATTEMPT x OF N" prompt addenda below as the `budget` arg.
const SILENT_DONE_CORRECTIVE_ADDENDUM = (attempt: number, budget: number) =>
  `ATTEMPT ${attempt} OF ${budget} — your previous attempt called \`done\` but no spec file was written. The most likely cause: you snapshotted and generated locators but never actually performed the test steps (no \`browser_fill_form\`, no \`browser_click\`, no assertions). The recording session needs you to DRIVE every step via \`browser_*\` calls — that's what gets dumped to the spec file when you call \`done\`. Re-run the test steps from the plan, executing each one via the appropriate browser tool, before calling \`done\`.`

/**
 * Corrective addendum for the typecheck gate. The generator
 * wrote a spec file but it failed `tsc --noEmit` — type-invalid code,
 * usually a hallucinated or garbled Playwright API. `diagnostics` is
 * the pre-formatted `file:line:col TSxxxx message` block (one per line)
 * scoped to the generated spec. tsc reports every error in one pass, so
 * a single corrective round can clear them all.
 */
const TYPECHECK_CORRECTIVE_ADDENDUM = (attempt: number, budget: number, diagnostics: string, repair = false) =>
  fixProblemsMessage({
    what: `ATTEMPT ${attempt} OF ${budget} — the spec you wrote on the previous attempt does NOT typecheck against the Playwright type definitions`,
    fix: 'These are TYPE errors, most often a hallucinated or misspelled Playwright API (e.g. `setExtra` for `setExtraHTTPHeaders`), a wrong argument shape, or a non-existent method. Fix every diagnostic `tsc --noEmit` reported below, using only real Playwright APIs and correct argument types',
    nextStep: nextStepAfterFix(repair),
    problems: ['', diagnostics],
  })

/**
 * Corrective addendum for the post-write contract gate. The spec
 * typechecks but was rejected by `evaluateSpecContract` — either a
 * coverage failure (no actions / no assertions / a removal sentinel) or a
 * data-contract failure (most often a planned data value hardcoded inline
 * instead of read via `readData('<testCaseId>')` / `data.<key>`).
 * `violation` is the prefixed, self-describing message from that helper —
 * it already names the specific fix — so this wrapper stays generic over
 * both kinds rather than assuming the data-contract case. Fed back through
 * the SAME retry loop the typecheck gate uses, so a single fixable slip no
 * longer discards the whole script.
 *
 * With `draft`, the attempt is a repair: the script didn't keep a team's
 * checks, and writing it again from scratch explored the whole app and
 * often wrote nothing. So the attempt gets the script itself, quoted as
 * outside text (it holds what pages said), and is told to fix it rather
 * than run the steps again. The browser is left where the last attempt
 * left it. A step the fix changes is tried in the browser, from the page
 * set up again when it has to be (`REPAIR_SETUP_PAGE_REFUSAL`).
 */
const CONTRACT_CORRECTIVE_ADDENDUM = (attempt: number, budget: number, violation: string, draft?: string) =>
  fixProblemsMessage({
    what: `ATTEMPT ${attempt} OF ${budget} — the spec you wrote on the previous attempt was rejected`,
    fix: 'Below is everything the check on a spec found. Fix all of it',
    nextStep: nextStepAfterFix(draft !== undefined),
    problems: draft === undefined
      ? ['', violation]
      : ['', violation, '', 'The script that was rejected:', quoteOutsideText('the rejected script', clipDraft(draft))],
  })

/**
 * What every retry message says to do once its problems are fixed. One
 * place, so a repair attempt, which gets several messages at once, is never
 * told by one of them to run the steps again. A repair still tries each
 * step it changes in the browser: a changed step nobody saw work is not
 * saved, so a repair told not to look could never be saved.
 */
function nextStepAfterFix(repair: boolean): string {
  return repair
    ? 'write the whole fixed script with `generator_write_test` to the same file and call `done`. ' +
      'This attempt only repairs that script. Do NOT run the whole test again: ' +
      'the browser is still open where the last attempt left it. When the fix changes what a step does or checks, ' +
      'try that step in the browser first and see it work. If the browser is not where that step starts, get it there ' +
      "first, as the test's instructions say. Then call `update_plan` again before `done`, setting " +
      '`mcpVerifiedDuringExploration` on each changed step from what you saw just now. A step you did not change keeps what was seen before, as the last report says'
    : 're-run the test steps and call `done` again'
}

/**
 * The report the last attempt sent with `update_plan`, for a repair to
 * send again. `update_plan` replaces the whole report, and a fresh runner
 * starts without it, so without this a repair's report would lose what
 * was seen on every step it didn't change. Quoted as outside text: the
 * notes say what pages showed.
 */
export const REPAIR_REPORT_ADDENDUM = (plan: AgentEmittedPlan) =>
  'The report the last attempt sent with `update_plan` is below. When you call `update_plan`, send all of it again: ' +
  'keep each item for a step you did not change as it is, and change only the items for steps you changed, ' +
  'from what you saw just now.\n\n' +
  quoteOutsideText("the last attempt's report", JSON.stringify(plan, null, 2))

/** The most of a rejected script a repair attempt is shown. A generated
 * spec is far shorter; the cap only keeps a runaway file from filling the
 * prompt. */
const REPAIR_DRAFT_MAX_CHARS = 30_000

function clipDraft(draft: string): string {
  return draft.length <= REPAIR_DRAFT_MAX_CHARS
    ? draft
    : `${draft.slice(0, REPAIR_DRAFT_MAX_CHARS)}\n// (The rest of the script is cut here.)`
}

/** What a repair's own `generator_setup_page` call gets for a test its
 * prerequisite tests set up (ADR 0041): setting it up again would run them
 * again and make new values, which the script doesn't use. A repair of any
 * other test may set the page up again, to reach a step it changed. */
export const REPAIR_SETUP_PAGE_REFUSAL =
  "This test's prerequisite tests set its page up, and running them again would make new values the script doesn't use. Don't call generator_setup_page. To reach a step you changed, open the test's start page with the browser tools in this session and do the steps before it."

/** Added to the check's summary when a repair attempt wrote nothing. */
export const REPAIR_NOT_WRITTEN = 'No repaired script was written.'

/**
 * The one retry for values a spec uses as fixed text that aren't in its
 * plan or Test Data (`findValuesOutsideTestData`): a value it still types,
 * or a record it picks by name. Such a value is one environment's data, so
 * the test fails anywhere else. Names each value and the two ways out.
 */
export const OUTSIDE_TEST_DATA_CORRECTIVE_ADDENDUM = (
  attempt: number,
  budget: number,
  values: ReadonlyArray<{ value: string; how: string; partOf?: string }>,
  repair = false,
) =>
  `ATTEMPT ${attempt} OF ${budget} — the spec you wrote on the previous attempt uses values that are in neither the plan nor this test's Test Data:\n\n` +
  values.map(v =>
    `- ${JSON.stringify(v.value)}, ${v.how === 'typed' ? 'typed into a field' : `picked by name with ${v.how}`}` +
    (v.partOf !== undefined ? `, though it is only part of the Test Data value ${JSON.stringify(v.partOf)}` : ''),
  ).join('\n') +
  `\n\nThese are one environment's data, so the test would fail on any other. For each one, either add it as Test Data with \`add_test_data_field\` and read it as \`data.<key>\`, or, when the plan only says which one by position (the first result, the newest row), pick it by position, such as \`.first()\` or \`.nth(1)\`. A value that is part of a Test Data value, such as the day of a date, is built from that value in code (\`String(new Date(data.<key>).getDate())\`), or the whole value is typed into the field instead. Then ${nextStepAfterFix(repair)}.`

export interface GeneratorPhaseResult {
  scriptsGenerated: number
  /** Test cases the generator failed to produce a script for after
   * exhausting the silent-done retry loop. The orchestrator surfaces
   * these in the run summary so users see which planned test cases
   * were lost (otherwise the playwright pass/fail count silently drops
   * them — only existing spec files get executed). */
  generationFailed: Array<{ name: string; reason: string }>
  /** Execution-context payload for the AgentExecution row.
   * Captured on the first per-test iteration of the loop since model
   * + temperature + prompt are resolved-once-per-phase. The
   * `iterationsConsumed` field carries the SUM across every test +
   * silent-done retry in the loop (patched at end-of-phase from a
   * loop-scoped accumulator). Undefined when
   * the loop never executed (all tests already had scripts / preflight
   * emptied the queue). */
  executionRecord?: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload
  /** Per-artifact generation tokens, keyed by TestCase id. One
   * entry per test case the generator loop processed — the LLM tokens
   * spent across every silent-done attempt for that script. The
   * orchestrator threads this to the generator-stage auditor so each
   * runScore row carries its script's token figure. Undefined on the
   * early-return paths where the loop never ran. */
  tokensByTestCaseId?: Map<string, ArtifactTokenUsage>
  /** Wall-clock ms spent producing each script, keyed the same
   * way as `tokensByTestCaseId` and measured with the SAME bracket — so
   * a script's cost and its duration describe the same work, retries
   * included. Threaded to the generator-stage auditor alongside the
   * tokens. */
  durationMsByTestCaseId?: Map<string, number>
  /** Test cases this phase successfully WROTE a script for.
   * The orchestrator grades exactly these — not the batch it requested,
   * which is a shorter list, and not every script stamped with the run
   * id, which would sweep in curated sign-in helpers the generator
   * rubric has no basis to judge.
   *
   * Written, not attempted: a case that failed to produce a script has
   * nothing to grade, and including it would invite a future reader to
   * assume grading covers attempts. */
  writtenTestCaseIds?: string[]
  /** The spec file each written test's script was saved with, by test id,
   * relative to the run folder. The work list can hold tests the batch
   * didn't, picked up from earlier plans, so the run's results manifest
   * keys each written test by this, not by the batch's files. */
  writtenFileByTestCaseId?: Record<string, string>
  /** Tests this phase blocked because their setup failed, or because the
   * chains couldn't be read to set them up (ADR 0041). Their spec file is
   * gone, and the orchestrator leaves their saved script out of a Resume's
   * execute and heal steps too, so a setup that just failed isn't run
   * again from an earlier script. */
  setupBlockedTestCaseIds?: string[]
  /** Per-test attempts captured during this phase, each carrying the
   * agent-emitted plan the generator published via `update_plan`. The
   * orchestrator runs the plan verifier on these against the post-loop
   * Playwright results and feeds the canonicalized attempts through
   * `extractFromVerifiedGeneratorAttempts` for hint extraction. Extraction
   * used to run inside this phase against the agent's self-claimed
   * `'verified'` items — but the agent's MCP-during-exploration claim
   * isn't the same as the assembled-spec's end-to-end Playwright outcome.
   * Moving extraction post-Playwright centralizes verification authority
   * and grounds extracted hints in actual run truth. */
  generatorAttempts: GeneratorAttempt[]
}

/** Shared loader for the generator's `availableFixtures` menu.
 *
 * Called once at the top of `runGeneratorPhase` for the pre-phase
 * snapshot, and again after each fixture iteration within the phase
 * so subsequent regular tests see freshly-scripted fixtures.
 * Returns `[]` when there's no plan to scope to — same null-safe
 * shape the inline computation had before extraction.
 *
 * Exported for unit testing — see
 * `__tests__/loadAvailableFixturesFromPlan.test.ts`. */
export async function loadAvailableFixturesFromPlan(
  planId: string | null,
): Promise<Array<{ id: string; file: string; role: string; name: string }>> {
  if (!planId) return []
  const fixturesInPlan = await testCaseRepo.findByPlan(planId, { status: 'scripted' })
  return fixturesInPlan
    .filter(tc =>
      tc.type === 'fixture'
      && typeof tc.file === 'string' && tc.file.length > 0
      && typeof tc.role === 'string' && tc.role.length > 0,
    )
    .map(tc => ({ id: tc._id, file: tc.file!, role: tc.role!, name: tc.name }))
}

/** Generator pre-check — the static half of the L5 backstop, shipped in
 * the deterministic-resolution core so NO run hand-records a curated
 * sign-in flow. Before generating a `type:'fixture'` spec, test whether
 * its login URL matches a curated system sign-in helper; on a match,
 * materialize the curated template (idempotent by `(variantId, role)`)
 * and exclude the case from generation. The run-start L2 resolver
 * already catches helpers discoverable from credentials/scan signals;
 * this backstops the case where the planner COMPOSED a fixture itself
 * (e.g. the catalog URL only appears inside the fixture's own steps).
 * The curated, lockout-aware spec is the source of truth — a
 * hand-recorded login.gov walk wastes tokens and is less reliable.
 * Best-effort: any failure leaves the case in the generation list so
 * the run still proceeds. Returns the ids that were materialized. */
async function prematerializeLibraryFixtures(
  ctx: AgentContext,
  variantId: string,
  cases: TestCaseRow[],
): Promise<Set<string>> {
  const { request, runDir, runId, workspaceId, log } = ctx
  const baseUrl = request.variant.baseUrl
  const scanCandidates = ((request.variant as { scan?: { authCandidates?: AuthCandidate[] } }).scan?.authCandidates) ?? []
  const materialized = new Set<string>()
  const fixtureCases = cases.filter(tc => tc.type === 'fixture' && (tc.role || '').trim())
  if (fixtureCases.length === 0) return materialized
  // Fetch the catalog once for the whole cases × URLs sweep.
  const catalog = await listCatalogForMatch()
  for (const tc of fixtureCases) {
    const role = (tc.role || '').trim()
    // A planner-composed login fixture's first step typically navigates
    // to the IdP ("Navigate to https://secure.login.gov/…"), so a URL in
    // its steps is the strongest signal for this pre-check.
    const urls = [...extractUrlsFromSteps(tc.mcpSteps, runAppAddress(request)), ...scanCandidates.map(c => c.url), baseUrl]
    for (const url of urls) {
      try {
        const hit = await copyLibraryFixtureByUrl({
          workspaceId,
          applicationId: request.applicationId,
          variantId,
          runId,
          runDir,
          role,
          url,
          via: 'generator.precheck',
          catalog,
          log,
        })
        if (hit) {
          log('debug', `Generator pre-check: role '${role}' matches curated sign-in helper '${hit.libraryId}' (pattern '${hit.matchedPattern}') — materialized; skipping hand-generation.`)
          materialized.add(tc._id)
          break
        }
      } catch (err) {
        log('debug', `Generator pre-check failed for role '${role}': ${err instanceof Error ? err.message : String(err)}`)
        break
      }
    }
  }
  return materialized
}

/**
 * Cap a generation work list to N TESTS, keeping everything those tests
 * depend on: sign-in helpers, setup steps and prerequisite tests (ADR
 * 0041).
 *
 * Counting tests rather than rows is what makes the operator's number mean
 * the same thing here as during planning, where the planner emits N tests
 * and adds helpers on top. Counting rows is what produced "a 2-test cap
 * wrote 3 scripts" in a model comparison.
 *
 * Only tests that nothing else in the list requires are counted. A
 * prerequisite test is a normal test, so counting every test would let a
 * Max of 2 pick two prerequisite tests and none of the tests asked for.
 * Each counted test brings its whole chain, links of links included.
 *
 * Helpers ride along rather than consuming budget because a test whose
 * helper was sliced off fails at preflight. Before this cap existed the
 * plan sweep silently rescued that case by re-adding the helper; capping
 * removes the rescue, so the retention has to be explicit.
 *
 * Order is preserved — the caller sorts into chain order afterwards.
 */
// Exported for test: the two rules here — count tests, keep the
// helpers survivors need — are the ones a naive slice gets wrong, and a
// mistake shows up as a preflight failure far from this code.
export function capTestsKeepingDependencies(
  cases: TestCaseRow[],
  maxTests: number,
  log: RunLog,
  /** Links of tests the pass keeps outside this list, such as a Resume's
   * retried tests: their prerequisites here ride along without a slot. */
  alsoNeeded: readonly string[] = [],
  /** Links of rows outside this list, so a chain through a saved row the
   * list doesn't hold still counts the right way. */
  linksOf?: (id: string) => readonly string[] | undefined,
): TestCaseRow[] {
  // The counting rule is `pickTestsWithChains`, shared with Resume's pick.
  const { kept, counted, countable } = pickTestsWithChains(cases, maxTests, alsoNeeded, linksOf)
  if (kept.length === cases.length) return cases
  const deferred = countable - counted.length
  logRunLine(log, 'info', { stage: 'write', result: 'skipped', said: [`this pass writes ${countSaid(counted.length, 'test')}, its limit`, `${countSaid(deferred, 'test')} left for the next run`] })
  return kept
}

/** The tests whose existing script stops the writer from writing them again.
 *
 * Regeneration is blocked unless there is positive evidence the script is
 * failing. Anything other than `healthStatus: 'failing'` (passing,
 * unknown, undefined, future enum values) is treated as "no evidence this
 * is broken, leave it alone": better to skip a rewrite the user may have
 * wanted than overwrite a working script. Failing scripts are eligible on
 * the resume path, which otherwise would pick a failing test and write
 * nothing.
 *
 * A test a person set back to 'planned' by changing its steps is never
 * blocked, whatever the old script's health: the old script checks the old
 * steps. Fixtures are left out of that. The planner resets a state fixture
 * to 'planned' on its own step drift, and rewriting a working sign-in or
 * setup script on drift is what the role-fixture rule in
 * `upsertFixturePlanByRole` exists to prevent. */
export function casesBlockedByExistingScript(
  testCases: ReadonlyArray<Pick<TestCaseRow, '_id' | 'status' | 'type'>>,
  existingScripts: ReadonlyArray<{ testCaseId: string; healthStatus?: string }>,
): Set<string> {
  const rewriteRequested = new Set(
    testCases.filter(tc => tc.status === 'planned' && tc.type !== 'fixture').map(tc => tc._id),
  )
  return new Set(
    existingScripts
      .filter(s => s.healthStatus !== 'failing' && !rewriteRequested.has(s.testCaseId))
      .map(s => s.testCaseId),
  )
}

/** A written spec whose steps the writer could not all see working.
 *
 * The spec is deleted from the run directory, so nothing runs it. A test
 * with no saved script is removed, which returns its suggestion to
 * Proposed. A test that already had a script keeps it and is marked
 * blocked with the reason, so a rewrite never destroys a script that
 * exists. Either way the suggestion it came from records the reason and
 * the steps, for the person to act on.
 *
 * A setup step (sign-in or state) is never removed, script or not: other
 * tests link to it by id, and removing it left them linked to nothing and
 * skipped for good. It is marked blocked instead, so it is written again
 * once its cause is fixed, typically a wrong saved login. */
/** The plain reason a test is skipped because setup steps it links to
 * are not ready. Exported for test.
 *
 * Quotes the upstream failure when this run produced it, and says plainly
 * what is missing when it did not. Every step is named, since an
 * unlabeled list says things went wrong and not which. A link whose step no longer exists has no name to give, and
 * an id means nothing to the reader, so it is described instead. When the
 * test has a role with no sign-in step at all and exactly one link is gone,
 * that link is the sign-in step, and only New Test builds one (Resume Tests skips
 * planning).
 * Otherwise which kind of step it was cannot be told, so the wording
 * does not guess. */
export async function describeMissingSetupSteps(
  variantId: string,
  testCase: Pick<TestCaseRow, 'role'>,
  missingDeps: ReadonlyArray<{ fixtureId: string; file: string; expectedPath: string }>,
  failedThisRun: ReadonlyMap<string, { name: string; reason: string }>,
): Promise<string> {
  const notFailed = missingDeps.filter(d => !failedThisRun.has(d.fixtureId)).map(d => d.fixtureId)
  // A step from another variant is treated as gone: links can be edited by
  // hand, and its name would describe a step this test cannot use.
  const rows = new Map(
    (notFailed.length > 0 ? await testCaseRepo.findByIds(notFailed) : [])
      .filter(r => r.variantId === variantId)
      .map(r => [r._id, r]),
  )
  const parts: string[] = []
  let gone = 0
  // Whether every part is a prerequisite test with no saved script, which
  // gets its own plainer opening (ADR 0041).
  let onlyPrerequisites = missingDeps.length > 0
  for (const d of missingDeps) {
    const failed = failedThisRun.get(d.fixtureId)
    if (failed) { onlyPrerequisites = false; parts.push(`"${failed.name}" could not be written: ${forOperator(failed.reason)}`); continue }
    const row = rows.get(d.fixtureId)
    if (!row) { onlyPrerequisites = false; gone++; continue }
    // A prerequisite test is a normal test, not a setup step, and a
    // missing one has no saved script yet. Same words as the stand-in a
    // run uses for one.
    if (isPrerequisiteTest(row)) { parts.push(`"${row.name}" is a prerequisite test with no saved script yet, and Resume Tests writes it`); continue }
    onlyPrerequisites = false
    // `<unknown>` covers never-scripted, filtered out for a missing role
    // or file, and simply not on disk — the preflight cannot tell which,
    // so the message must not pick one.
    if (d.file === '<unknown>') parts.push(`"${row.name}" is not available in this run`)
    else parts.push(`"${row.name}" is missing its file (expected ${d.expectedPath})`)
  }
  if (onlyPrerequisites) return `This test needs a prerequisite test that is not ready: ${parts.join('; ')}.`
  if (gone > 0) {
    // Only a single gone link can be named as the sign-in step. With two or
    // more, a gone sign-in step and a gone state step look the same.
    const noSignInForRole = gone === 1 && testCase.role
      ? !(await testCaseRepo.findFixturePlanByRole(variantId, testCase.role))
      : false
    if (noSignInForRole) {
      parts.push(`its sign-in step for "${testCase.role}" no longer exists (New Test on the Tests page builds a new one; Resume Tests does not)`)
    } else {
      parts.push(gone === 1 ? 'a setup step it needs no longer exists' : `${gone} setup steps it needs no longer exist`)
    }
  }
  return `This test needs setup steps that are not ready — ${parts.join('; ')}.`
}

/** How long one exploration setup may take: it signs in and runs the whole
 * chain before it answers, far longer than one browser action. */
export const EXPLORATION_SETUP_TIMEOUT_MS = 10 * 60_000

/** What a model's own `generator_setup_page` call gets on a test the
 * pipeline already set up, so the chain doesn't run twice. */
export const SETUP_PAGE_REFUSAL =
  'The page is already set up for this test: its prerequisite tests ran and its start page is open. Don\'t call generator_setup_page again; start exploring from the page you are on.'

/** The reason a test is blocked when its setup failed without naming a
 * test, such as a timeout or a lost connection. Never carries the tool's
 * own output. */
export const SETUP_FAILED_REASON = 'OttoTester couldn\'t set this test\'s prerequisites up, so it wasn\'t explored.'

/** The sign-in steps a setup under `group` runs, through everything it
 * depends on, that have a spec in the run folder. A setup checks each of
 * their roles for a lockout, not only the test's own (ADR 0041): a
 * prerequisite can sign in as another. */
function signInStepsOfSetup(runDir: string, chains: Pick<RunChains, 'groups' | 'signIns'>, group: RunGroup): Array<{ role: string; name: string; file: string }> {
  return signInsBefore(chains, group.name)
    .filter(s => fs.existsSync(path.join(runDir, s.file)))
    .map(s => ({ role: s.role ?? s.stepName, name: s.stepName, file: s.file }))
}

/** The outcome of setting a test up before it is explored. */
export type ExplorationSetup =
  | { ok: true; client: PlaywrightMcpClient; pass: string; values: Record<string, string> }
  | { ok: false; reason: string; kind: BlockedKind }

/**
 * Run a test's prerequisites before the generator explores it (ADR 0041).
 * The pipeline sets the page up, not the model: it writes a temporary seed
 * at the test's own file, starts a browser tool session with the run's
 * data environment and a pass of its own, and calls `generator_setup_page`
 * with that seed under the test's run group project. Playwright runs the
 * sign-ins that group needs and every prerequisite project first, then
 * pauses on the seed's page, signed in as the test. Then the test's
 * `from` values are read for that pass, so the generator explores with
 * what the setup made.
 *
 * Before anything runs, every role the setup signs in as is checked
 * against the run's lockout record; a lockout found during setup is added
 * to it, so the next setup doesn't sign in as it again.
 *
 * A failure blocks the test before any model call, with one of three
 * reasons: a named prerequisite test (or sign-in step) that failed, 3b's
 * reason for a value that didn't resolve, or a plain general reason when
 * nothing names a test. It is not retried with a new pass: the setup may
 * already have changed the app's data. Every way out removes the seed, and
 * every failure closes the session. Logs name tests and keys, never values
 * or the tool's raw output.
 */
export async function setUpForExploration(opts: {
  ctx: AgentContext
  /** The run-wide pieces one setup reads; the run groups come in `group`. */
  services: Pick<ExploreSetupServices, 'dataEnv' | 'lockedOutRoles' | 'nextPass'>
  testCase: Pick<TestCaseRow, '_id' | 'name' | 'role'>
  /** The test's own spec file, where the seed goes. */
  file: string
  /** The test's run group, whose project the seed runs under. */
  group: RunGroup
  /** Each chain test's name by its spec file, to name a failed one. */
  namesByFile: ReadonlyMap<string, string>
  /** The sign-in steps the setup runs, with their roles
   * (`signInStepsOfSetup`). */
  signInSteps: ReadonlyArray<{ role: string; name: string; file: string }>
  plan: string
  startUrl?: string
  log: RunLog
}): Promise<ExplorationSetup> {
  const { ctx, services, testCase, file, group, namesByFile, signInSteps, log } = opts
  let client: PlaywrightMcpClient | undefined
  const fail = async (reason: string, kind: BlockedKind = 'generation'): Promise<ExplorationSetup> => {
    await client?.close().catch(() => undefined)
    logRunLine(log, 'warn', { stage: 'setup', result: 'failed', test: testCase.name, said: [reason.trim().replace(/\.$/, ''), "so it wasn't explored"] })
    return { ok: false, reason, kind }
  }
  const locked = signInSteps.find(s => services.lockedOutRoles.has(s.role))
  if (locked) {
    return {
      ok: false,
      kind: 'sign-in',
      reason: `Setting this test up signs in as "${locked.role}", which was locked out earlier in this run, so it wasn't explored.`,
    }
  }
  const pass = services.nextPass()
  const role = testCase.role && !isNoLoginRole(testCase.role) ? testCase.role : undefined
  logRunLine(log, 'info', { stage: 'setup', result: 'started', test: testCase.name, said: ['running its prerequisite tests before exploring it'] })
  let seed: SetupSeed | undefined
  let result: Awaited<ReturnType<PlaywrightMcpClient['callTool']>>
  try {
    seed = writeSetupSeed(ctx.runDir, file, { testName: testCase.name, role, startUrl: opts.startUrl })
    const env = { ...(await services.dataEnv()), [RUN_PASS_ENV]: pass }
    client = await createAgentMcpClient(ctx, { env })
    trimMcpCatalog(client, GENERATOR_MCP_ALLOWLIST, 'Generator', () => undefined)
    result = await client.callTool(
      'generator_setup_page',
      // The group's project as the run's config names it, browser and all.
      { plan: opts.plan, project: browserGroupProjectName(ctx.browserConfig.type, group.name), seedFile: file },
      { timeoutMs: EXPLORATION_SETUP_TIMEOUT_MS, ownSeed: true },
    )
  } catch {
    return fail(SETUP_FAILED_REASON)
  } finally {
    try {
      if (seed) removeSetupSeed(seed)
    } catch { /* the sweep before the run step removes it */ }
  }

  if (result.isError || !/Paused at end of test/i.test(result.content)) {
    const failed = failedSpecFilesInSetup(result.content)
    const failedSignIns = signInSteps.filter(s => failed.includes(s.file))
    if (failedSignIns.length > 0 && matchLockoutSignal(result.content)) {
      for (const s of failedSignIns) services.lockedOutRoles.add(s.role)
      logRunLine(log, 'warn', { stage: 'setup', result: 'stopped', test: testCase.name, said: [`a sign-in lockout showed for ${failedSignIns.map(s => s.role).join(', ')} while setting it up`, `no later setup in this run signs in as ${failedSignIns.length === 1 ? 'it' : 'them'}`] })
      return fail(`Setting this test up signs in as "${failedSignIns[0]!.role}", which was locked out, so it wasn't explored.`, 'sign-in')
    }
    if (failedSignIns.length > 0) {
      return fail(`The sign-in step "${failedSignIns[0]!.name}" failed while setting up this test, so it wasn't explored.`, 'sign-in')
    }
    // The seed itself failing (no saved session for the role, a start page
    // that won't open) names no prerequisite: it is the general reason.
    const failedPrerequisite = failed.filter(f => f !== file).map(f => namesByFile.get(f)).find((n): n is string => n !== undefined)
    if (failedPrerequisite) {
      return fail(`The prerequisite test "${failedPrerequisite}" failed while setting up this test, so it wasn't explored.`)
    }
    return fail(SETUP_FAILED_REASON)
  }

  // In the test's own copy when its group is one (ADR 0041), where the
  // setup's prerequisite tests handed their values on.
  const values = await resolveFromValuesForPass(ctx.runId, testCase._id, pass, group.copy).catch(() => null)
  if (!values) return fail(SETUP_FAILED_REASON)
  if (values.kind === 'error') return fail(values.message)
  const keys = Object.keys(values.values)
  logRunLine(log, 'info', { stage: 'setup', result: 'done', test: testCase.name, said: [keys.length > 0 ? `set up; it explores with ${countSaid(keys.length, 'value')} its prerequisite tests made` : 'set up'] })
  return { ok: true, client: client!, pass, values: values.values }
}

/** The test a write line links to: its proposed test, whose steps the
 * person reads, when it came from one; else the test itself. */
export function writeLineRef(testCase: { _id: string; candidateTestId?: string | null }): RunLogTestRef | undefined {
  return testCase.candidateTestId ? { kind: 'proposed', id: testCase.candidateTestId } : writtenTestRef(testCase._id)
}

/** Most words of what the writer tried that a step it can't name is
 * quoted by. */
const TRIED_WORDS_SHOWN = 8

/** A field of an item as text, or '' when it isn't text: an item read out
 * of a refused report was never checked against the schema. */
const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** What a bullet says when the writer gave no plain words on the app. */
export const NOT_SEEN_IN_APP = "OttoTester couldn't see this step working in the app."

/**
 * How the person knows the step an item not seen working is for: the
 * proposed test's own step, by number and first words, when the writer's
 * step maps to one; else what the writer tried for it, which says what
 * was done better than the plan's own wording does.
 */
function notSeenStepName(
  item: ReturnType<typeof itemsNotSeenWorking>[number],
  step: NotSeenStep,
): string {
  if (step?.number !== undefined) return step.words ? `Step ${step.number} ("${step.words}")` : `Step ${step.number}`
  const tried = (textOf(item.approach) || textOf(item.hypothesis)).split(/\s+/).filter(Boolean)
  const said = tried.length > TRIED_WORDS_SHOWN ? `${tried.slice(0, TRIED_WORDS_SHOWN).join(' ').replace(/[,;:.]+$/, '')}…` : tried.join(' ')
  return `The step where OttoTester tried "${said}"`
}

/** The step an item not seen working is for (`proposedStepOf`), looked up
 * once, so the saved reason and the run log name the same step. */
type NotSeenStep = ReturnType<typeof proposedStepOf>

/** Each item's step, as the person knows it: the proposed test's own step
 * where there is one. A test not made from a proposed test is known by its
 * plan, so its step keeps the plan's number (`byPlan`). */
function notSeenStepsOf(
  notSeen: ReadonlyArray<Pick<ReturnType<typeof itemsNotSeenWorking>[number], 'step'>>,
  planSteps: NonNullable<TestCaseRow['mcpSteps']>,
  proposed: Parameters<typeof proposedStepOf>[2],
  byPlan: boolean,
): NotSeenStep[] {
  return notSeen.map(item => {
    if (typeof item.step !== 'number') return undefined
    const step = proposedStepOf(item.step, planSteps, proposed)
    return step && byPlan && step.number === undefined ? { ...step, number: item.step } : step
  })
}

/**
 * Plan step numbers as the run log numbers a test's steps: the proposed
 * test's own, by the not-seen lines' lookup (`notSeenStepsOf`), or the
 * plan's for a test not made from one. A step with no number there is left
 * out. Each once, in order.
 */
export function shownStepNumbers(
  planNumbers: readonly number[],
  planSteps: NonNullable<TestCaseRow['mcpSteps']>,
  proposed: Parameters<typeof proposedStepOf>[2],
  byPlan: boolean,
): number[] {
  const shown = notSeenStepsOf(planNumbers.map(step => ({ step })), planSteps, proposed, byPlan)
  return [...new Set(shown.flatMap(s => (s?.number !== undefined ? [s.number] : [])))].sort((a, b) => a - b)
}

/** The steps a script's compile errors fall in, and the steps whose checks
 * of the team's own it dropped or changed, as the run log numbers them
 * (`shownStepNumbers`). The errors' plan steps come from the `test.step`
 * around each (`planStepsOfErrors`); the checks' from the saved plan, each
 * check's own step. Never the compiler's or the script's text. */
export function sentBackStepsOf(
  testCase: Pick<TestCaseRow, 'mcpSteps' | 'candidateTestId'>,
  proposed: Parameters<typeof proposedStepOf>[2],
): {
    errors: (code: string, at: ReadonlyArray<{ line: number; column: number }>) => ErrorSteps | undefined
    teamChecks: (planSteps: { dropped: readonly number[]; changed: readonly number[] } | undefined) => TeamCheckSteps | undefined
  } {
  const planSteps = testCase.mcpSteps ?? []
  const byPlan = !testCase.candidateTestId
  const shown = (numbers: readonly number[]) => {
    try { return shownStepNumbers(numbers, planSteps, proposed, byPlan) } catch { return [] }
  }
  return {
    errors: (code, at) => {
      if (at.length === 0) return undefined
      const found = planStepsOfErrors(code, at, planSteps)
      const numbers = shown(found.steps)
      // A plan step with no number on the line makes the list partial. Two
      // plan steps may be one shown step: that's still all of them.
      return numbers.length === 0 ? undefined : { numbers, all: found.all && found.steps.every(n => shown([n]).length > 0) }
    },
    teamChecks: checks => (checks ? { dropped: shown(checks.dropped), changed: shown(checks.changed) } : undefined),
  }
}

/**
 * The learning model's settings, or undefined when this install can't use
 * that model: learning is then skipped for the run, said once in fixed
 * words, and the run goes on. Any other error is thrown as before.
 */
export function learningConfigOrSkip<T>(resolve: () => T, log: Parameters<typeof logRunLineOnce>[0]): T | undefined {
  try {
    return resolve()
  } catch (err) {
    if (!(err instanceof ModelUnavailableError)) throw err
    logRunLineOnce(log, 'warn', learningSkippedParts(skippedWhyOf(err)))
    return undefined
  }
}

export async function sendBackNotSeenWorking(opts: {
  testCase: TestCaseRow
  notSeen: ReturnType<typeof itemsNotSeenWorking>
  hadScript: boolean
  scriptPath: string
  runId: string
  log: (level: 'info' | 'warn' | 'error', msg: string) => void
}): Promise<void> {
  const { testCase, notSeen, hadScript, scriptPath, runId, log } = opts
  const count = notSeen.length === 1 ? 'one step' : `${notSeen.length} steps`
  const reason = `OttoTester couldn't see ${count} working in the app, so it didn't save a test with guessed checks.`
  try { fs.unlinkSync(scriptPath) } catch { /* not on disk is fine */ }
  // The writer numbered this test's steps, and the person reads the
  // proposed test's, which a plan often splits. A proposed test that can't
  // be read leaves the writer's own steps.
  const proposed = testCase.candidateTestId
    ? await candidateTestRepo.findById(testCase.candidateTestId).catch(() => null)
    : null
  // One lookup for the saved reason, the proposed test's panel and the run
  // log's lines, so all three name the same steps.
  let stepsOf: NotSeenStep[]
  const byPlan = !testCase.candidateTestId
  try { stepsOf = notSeenStepsOf(notSeen, testCase.mcpSteps ?? [], proposed, byPlan) } catch { stepsOf = notSeenStepsOf(notSeen, testCase.mcpSteps ?? [], null, byPlan) }
  const names = notSeen.map((i, n) => notSeenStepName(i, stepsOf[n]))
  // Each bullet is the step, then what the app did instead. The writer's
  // notes are about its own work as often as the app's, so they stay out.
  const steps = notSeen.map((i, n) => `${names[n]}: ${textOf(i.seenInApp) || NOT_SEEN_IN_APP}`)
  // A test with a Provides label is kept like a setup step: tests that
  // require it link to it by id. Its saved reason names the steps the same
  // way, so a test with no proposed test shows them too.
  const keep = hadScript || testCase.type === 'fixture' || providesState(testCase)
  try {
    if (keep) await testCaseRepo.markBlocked(testCase._id, [reason, ...steps].join('\n'), 'generation')
    else await testCaseRepo.deleteById(testCase._id)
  } catch (err: any) {
    log('warn', `Failed to set aside "${testCase.name}": ${err?.message ?? err}`)
  }
  if (testCase.candidateTestId) {
    try {
      await candidateTestRepo.recordWriteProblem(testCase.candidateTestId, { reason, steps, runId })
    } catch (err: any) {
      log('warn', `Failed to record why "${testCase.name}" was not written: ${err?.message ?? err}`)
    }
  }
  // The run log in fixed words: each step it couldn't see working, then
  // what became of the test and what to do next. The writer's own notes stay
  // on the saved reason above, never in the log.
  const lineSteps = stepsOf.map(step => (step ? { ...(step.number !== undefined ? { number: step.number } : {}), words: step.words } : undefined))
  // Its steps are the proposed test's when that was read, so the lines
  // link there; else to the test itself, while it's kept.
  const lineRef: RunLogTestRef | undefined = proposed && testCase.candidateTestId
    ? { kind: 'proposed', id: testCase.candidateTestId }
    : keep ? writtenTestRef(testCase._id) : undefined
  for (const step of lineSteps) logRunLine(log, 'warn', withTestRef(notSeenParts(testCase.name, step), lineRef))
  const kept: NotWrittenKept = hadScript ? 'script'
    : testCase.type === 'fixture' ? 'setup'
      : isPrerequisiteTest(testCase) ? 'prerequisite'
        : testCase.candidateTestId ? 'proposed' : 'removed'
  // About the first step it couldn't see; an unnamed one is "that step".
  logRunLine(log, 'warn', withTestRef(notWrittenParts(testCase.name, kept, lineSteps[0]), lineRef))
}

export async function runGeneratorPhase(
  ctx: AgentContext,
  testCases: TestCaseRow[],
  variantId: string,
  checkpoint: CheckpointService,
  /** Max TESTS to write this pass. Set on a resume, where the
   * operator's "Max test cases (this pass)" is a spend bound; undefined
   * in discovery mode, where the planner already bounded the plan.
   *
   * Counts tests only — sign-in helpers a retained test depends on ride
   * along on top, matching what the number means during planning. Without
   * that, slicing could strand a test whose helper was cut and fail it at
   * preflight; today the plan sweep below is what silently rescues that
   * case, and capping removes the rescue.
   *
   * 0 is a real limit: only `alsoNeeded`'s chains are written. A Resume
   * whose retries took every slot can still need a retried test's unwritten
   * prerequisite written. */
  maxTestsThisPass?: number,
  /** Links of tests the pass keeps outside this list (a Resume's retried
   * tests). Their prerequisites in the list are written without a slot. */
  alsoNeeded: readonly string[] = [],
): Promise<GeneratorPhaseResult> {
  const { request, progress, log, runDir } = ctx
  // The address this run opens: the prompt shows it, step paths join to it,
  // and the rewrites resolve against it.
  const runAddress = runAppAddress(request)

  // Capture the active OTel context BEFORE opening `agent:generator`.
  // The orchestrator runs this call inside `context.with(generationCtx,
  // ...)`, so `otelContext.active()` here returns the `phase:generation`
  // context. We hold onto it so the mid-run `agent:extractor` span
  // (opened below from inside the generator-context wrap) can re-enter
  // the phase context and parent itself to `phase:generation` — the
  // locked design is for the mid-run extractor to be a SIBLING of
  // `agent:generator` under `phase:generation`, not a child of it.
  const phaseCtx = otelContext.active()

  // Agent span (two-level phase→agent hierarchy) —
  // wraps the whole generator loop. The orchestrator opens the
  // level-1 `phase:generation` OTel span and runs the generator call
  // inside `context.with(generationCtx, ...)`, so `startAgentSpan`
  // here auto-parents to `phase:generation` via OTel context.
  //
  // Body runs inside `context.with(agentSpanCtx, ...)` so AI SDK
  // iteration spans and any tool spans inherit `agent:generator` as
  // their OTel parent — instead of landing as trace-root siblings
  // (which is what the Langfuse-SDK emission path produced). The
  // mid-run `agent:extractor` span opened below is the deliberate
  // exception: it re-enters `phaseCtx` so it lands as a sibling of
  // `agent:generator` rather than a child.
  const agentStarted = getProvider().startAgentSpan({ agent: 'generator' })
  const { span: agentSpan, ctx: agentSpanCtx } = agentStarted

  let scriptsGenerated = 0
  /** Set while the write stage is open: from its first line to its last. */
  let writeOpen: { total: number } | undefined
  let totalHintsAdded = 0
  const generationFailed: Array<{ name: string; reason: string }> = []
  /** Why a fixture failed, by its test-case id.
   *
   * Fixtures are sorted first in this loop, so by the time a regular
   * test's preflight runs, any fixture it depends on has already had its
   * turn. The dependent's block used to say "inspect the dependency's own
   * testcase row for the upstream failure reason" — but a failed
   * generation resets that row to `planned` and records nothing, on
   * purpose, because it is retried next run. So the message named a place
   * the answer would never be.
   *
   * In memory, for this run only. It does not need to outlive the loop:
   * the dependents it serves are blocked a few iterations later, and a
   * later run re-derives everything. */
  const fixtureFailureReasons = new Map<string, { name: string; reason: string }>()
  // Captured on first per-test iteration of the loop; model +
  // temperature + prompt are resolved-once-per-phase (the per-test
  // loop doesn't re-resolve). iterationsConsumed accumulates across
  // tests + retries so the AgentExecution row carries the actual
  // total iteration count, not a per-test snapshot. Set at the very
  // end of the function from `totalIterationsConsumed`.
  let executionRecord: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload | undefined
  let totalIterationsConsumed = 0
 try {
  return await otelContext.with(agentSpanCtx, async () => {

  // Own the `generating` phase marker. The orchestrator stamps
  // every log line's agent from `progress.phase`; the generator must
  // set its own phase here rather than inherit it from the planner.
  // Resume runs skip the planner entirely, so the planner's
  // end-of-phase `progress.phase = 'generating'` never ran and every
  // generator log line collapsed to `system`. Mirrors how the planner
  // and healer stamp their own phase at their start.
  progress.phase = 'generating'
  ctx.onProgress(progress)

  const generatorMaxIterations = await resolveGeneratorBudget(ctx.orgId)

  // Per-agent model + temperature resolution. Generator and the
  // mid-run extractor have separate chains — the generator gets
  // `request.agentConfig.generator`, the extractor gets
  // `request.agentConfig.extractor`. Pre-resolve here so the per-test
  // loop below doesn't re-run env reads on every iteration.
  const generatorConfig = resolveAgentConfig('generator', request, ctx.orgAgentModels)
  // Learning is optional: a learning model this install can't use skips
  // learning for the run, said once, and writing goes on.
  const extractorConfig = learningConfigOrSkip(() => resolveAgentConfig('extractor', request, ctx.orgAgentModels), log)

  // Capability gate for the generator, before the per-test loop makes
  // any billable call. The extractor is NOT gated here: it declares no hard
  // requirement yet (structured-output enforcement is deferred until
  // its mechanism is proven), so checking it would be a no-op.
  const generatorGate = await checkAgentModelCapabilities('generator', generatorConfig.model)
  if (generatorGate.outcome === 'blocked') {
    logRunLine(log, 'error', { stage: 'write', result: 'skipped', said: [capabilityBlockedMessage('generator', generatorGate.modelSpec).trim().replace(/\.$/, '')] })
    // Every planned test case is lost, so report each one through the existing
    // `generationFailed` channel rather than returning a bare zero. The
    // orchestrator surfaces these in the run summary specifically so a user
    // sees WHICH tests went missing instead of a silently smaller pass count.
    return {
      scriptsGenerated: 0,
      generationFailed: testCases.map(tc => ({
        name: tc.name,
        reason: "The generator's model can't use tools, so no test could be written.",
      })),
      // No attempts were made — the gate fired before the first billable call.
      generatorAttempts: [],
    }
  }
  if (generatorGate.outcome === 'allowed-by-override') {
    log('debug', capabilityOverrideInUseMessage('generator', generatorGate.modelSpec))
  }
  // Surface which model this phase will use so the activity-log
  // viewer can see it on the generator-attributed row. Cost rollup
  // is computed against the same model spec via TokenTracker.byModel.
  // Pass the model as the structured 5th arg so the persisted row
  // carries `modelSpec` (not just text), enabling future model-chip
  // rendering and direct queries.
  log('debug', `Generator — using ${generatorConfig.model}`, undefined, undefined, generatorConfig.model)

  const existingScripts = await testScriptRepo.findExistingForVariantLean(variantId)
  const blockingScriptCaseIds = casesBlockedByExistingScript(testCases, existingScripts)
  // The plan sweep below still treats any-script as "exists" because a
  // case awaiting a script has an in-progress generation attempt that the
  // attempt budget is tracking — independent of execution health.
  const allExistingTestCaseIds = new Set(existingScripts.map(s => s.testCaseId))

  const generationCandidates = testCases.filter(tc => !blockingScriptCaseIds.has(tc._id))
  // Generator pre-check (defense-in-depth): materialize curated sign-in
  // helpers for any fixture-typed case whose login URL matches the
  // catalog, and drop them from generation so no run hand-records a
  // login.gov walk. The run-start L2 resolver catches most; this is the
  // backstop for a fixture the planner composed itself.
  const preMaterialized = await prematerializeLibraryFixtures(ctx, variantId, generationCandidates)
  const newTestCases = preMaterialized.size > 0
    ? generationCandidates.filter(tc => !preMaterialized.has(tc._id))
    : generationCandidates

  const planForOrphans = await planRepo.find(request.applicationId, variantId)
  const awaitingScriptCases: TestCaseRow[] = planForOrphans
    ? await testCaseRepo.getPlannedCasesAwaitingScript(planForOrphans._id, allExistingTestCaseIds, MAX_GENERATION_ATTEMPTS)
    : []

  // Variant-level fixture manifest. Every authenticated
  // regular test gets the FULL menu of scripted fixtures available for
  // this variant — file path + role + name + id. The agent picks the
  // fixture matching its test's role and passes it as `seedFile` to
  // `generator_setup_page`. Multi-role tests (e.g. "admin makes change
  // → subscriber observes") pick one as the seed and switch the other
  // via `fill_login_step` or in-app role-switching. The planner's
  // per-test `dependencies` is still rendered as a recommendation hint
  // (mostly definitive in practice — the menu just covers the cases
  // where the recommendation is wrong or insufficient). Resolved once
  // here so the per-test loop doesn't re-query Mongo.
  // Mutable: refreshed once between the fixtures sub-segment and the
  // regular-tests sub-segment of the sorted loop (see the
  // testCasesToGenerate sort below) so subsequent regular tests'
  // preflight + LLM prompt see fixtures freshly scripted in this
  // phase rather than the pre-phase snapshot. This closes a
  // within-this-run race that once blocked first-time generations where
  // the Planner produced both a new fixture and regular tests that
  // depend on it.
  let availableFixtures: Array<{ id: string; file: string; role: string; name: string }> =
    await loadAvailableFixturesFromPlan(planForOrphans?._id ?? null)
  // Single-shot guard: flips true the first time we're about to
  // preflight a regular test. Sign-in steps are sorted first, so one
  // refresh covers them. A setup step or prerequisite test written later
  // in chain order is found by the disk check through
  // `allFixtureFilesById` below instead.
  let availableFixturesRefreshedForRegulars = false
  // All fixtures' id→file, regardless of plan status. The
  // dependency preflight uses this to fall back to a disk check for a
  // fixture that's planned-but-materialized (absent from the
  // scripted-only menu above). Loaded once at the same transition.
  let allFixtureFilesById = new Map<string, string>()

  const newTestCaseIds = new Set(newTestCases.map(tc => tc._id))
  const awaitingNotAlreadyListed = awaitingScriptCases.filter(tc => !newTestCaseIds.has(tc._id))
  let testCasesToGenerate = [...newTestCases, ...awaitingNotAlreadyListed]
  // Here, after the plan sweep, because this is the first place the real
  // work list exists: re-link tests whose sign-in step was deleted, and add
  // the sign-in steps they link to, blocked ones included. Before the cap
  // below, which keeps a kept test's linked steps.
  testCasesToGenerate = await withLinkedSignInSteps(variantId, testCasesToGenerate, allExistingTestCaseIds, log)

  const skippedExisting = testCases.length - newTestCases.length
  if (skippedExisting > 0) logRunLine(log, 'info', { stage: 'write', result: 'skipped', said: [`${countSaid(skippedExisting, 'test')} already ${skippedExisting === 1 ? 'has a script that doesn\'t' : 'have scripts that don\'t'} fail, so ${skippedExisting === 1 ? 'it isn\'t' : 'they aren\'t'} written again`] })
  // The old wording said "orphaned test cases from previous runs".
  // Neither half was true: these are simply plan cases with no script yet,
  // and on a freshly seeded variant that is all of them. The claim about
  // previous runs sent one investigation down the wrong path entirely.
  if (awaitingNotAlreadyListed.length > 0) {
    log('debug', `Also generating ${awaitingNotAlreadyListed.length} planned test case(s) from this plan that have no script yet`)
  }

  // Cap what actually gets WRITTEN, not just what was picked.
  // The orchestrator's resume batch is capped, but the sweep above then
  // appends the rest of the plan, so an operator who asked for 2 could get
  // 30. Applied here, after the sweep, because that is the only place the
  // real work list exists — and before the fixture-first sort below, so
  // ordering never decides what gets dropped.
  // The links of every row the work list's chains reach, saved rows outside
  // the list included, so the cap and the sort below follow whole chains.
  // Best-effort: without them, both follow the links inside the list.
  let chainLinks = new Map<string, string[]>()
  try {
    chainLinks = await loadChainLinks(testCasesToGenerate.map(tc => tc._id))
  } catch (err) {
    log('debug', `Could not read the chains of the tests to write: ${err instanceof Error ? err.message : String(err)}`)
  }
  const linksOf = (id: string) => chainLinks.get(id)
  if (maxTestsThisPass !== undefined && maxTestsThisPass >= 0) {
    testCasesToGenerate = capTestsKeepingDependencies(testCasesToGenerate, maxTestsThisPass, log, alsoNeeded, linksOf)
  }
  if (testCasesToGenerate.length === 0) { logRunLine(log, 'info', { stage: 'write', result: 'skipped', said: ['every test already has a script, so nothing was written'] }); return { scriptsGenerated: 0, generationFailed: [], generatorAttempts: [] } }

  // The stage's first line, before the checks below leave any test out, so
  // its count and the last line's (`writeDoneParts`) are over the same list.
  const writingTotal = testCasesToGenerate.length
  logRunLine(log, 'info', writeStartedParts(writingTotal))
  writeOpen = { total: writingTotal }

  // Fail-loud preflight. For every regular test case
  // with fixture dependencies, verify the dependency's spec file
  // exists on disk in this runDir. Without this check an upstream
  // materialize-ordering regression manifests as the generator agent
  // burning iteration budget against cryptic "seed test not found"
  // MCP errors — exactly the silent failure mode the user flagged.
  // We checkpoint missing-dep cases as `failed` with a clear reason
  // BEFORE invoking the MCP, so the run report surfaces the
  // orchestrator regression instead of an opaque agent dead-end.
  const generationFailedPreflight: Array<{ name: string; reason: string }> = []

  // Helper: shared blocked-by-preflight side-effect path. Both
  // preflights (fixture-spec-on-disk + credentials-for-role) need to
  // checkpoint as failed, mark the TestCase blocked, and accumulate
  // into `generationFailedPreflight` with the same shape — extract
  // once so the two preflight blocks stay symmetric and any future
  // preflight inherits the behavior for free.
  const stopTestCase = createBlockTestCase({
    checkpoint,
    log,
    runId: ctx.runId,
    workspaceId: ctx.workspaceId,
    applicationId: request.applicationId,
    variantId,
    phase: 'generating',
    onBlocked: b => generationFailedPreflight.push(b),
  })
  /** Stops a test before it is written, and says so in the run log in fixed
   * words: the saved reason can quote another test's failure. A test held
   * back for a setup step or prerequisite test it needs says that. */
  const blockTestCase = async (id: string, name: string, reason: string, kind: BlockedKind, needsPrerequisite = false): Promise<void> => {
    await stopTestCase(id, name, reason, kind)
    logRunLine(log, 'warn', withTestRef(skippedNotWrittenParts(name, kind === 'sign-in' ? 'sign-in' : kind === 'prerequisite' || needsPrerequisite ? 'needs-prerequisite' : 'setup'), writtenTestRef(id)))
  }

  // Fail-loud preflight #1 — fixture spec files on disk. Deferred
  // to per-test (inside the loop below) because a fresh first-time
  // generation has all fixtures at `status='pending'` at phase start;
  // an upfront check would block every dependent regular test before
  // the loop had a chance to script the fixture. The per-test
  // check fires against a freshly-refreshed `availableFixtures` AFTER
  // any earlier fixture iterations have processed, which catches the
  // genuine failure modes:
  //   - dep was never scripted in this phase OR any prior run
  //     (planner mis-wiring, or this-phase fixture generation failed)
  //   - dep is scripted but its spec file isn't on disk in this
  //     runDir (the regression this check was first added for — a
  //     real materialize-ordering bug)
  // and admits the legitimate within-phase case (fixture scripted
  // this iteration, dependent processed in a later iteration).
  //
  // Sort so by the time a test reaches its preflight, everything it
  // could depend on has already had its loop iteration: sign-in steps
  // first, then everything else in chain order. Since ADR 0041 a test can
  // need another test, and setup steps can chain, so a two-tier
  // fixtures-first sort is no longer enough: setup steps and prerequisite
  // tests go before the tests that link to them, each chain in order. A
  // prerequisite test's script then exists before the tests that need it
  // are written.
  testCasesToGenerate = [
    ...testCasesToGenerate.filter(tc => isSignInStep(tc)),
    ...orderByLinks(testCasesToGenerate.filter(tc => !isSignInStep(tc)), linksOf),
  ]

  // Fail-loud sign-in preflight — every role-tagged test that
  // cannot sign in, stopped before the agent is invoked. The three checks
  // (no details saved / details but no sign-in setup / a curated helper
  // with no address) and their operator-facing wording live in
  // `findSignInPreflightBlocks`, because the EXECUTE phase runs the exact
  // same sequence for a resume/replay run that never reaches this phase.
  // Keeping it in one place is what stops the two drifting; keeping it in
  // BOTH phases is deliberate defense in depth — this one protects agent
  // budget, the execute-phase one protects replay.
  //
  // The sign-in-fixture lookup goes through `findFixturePlanByRole`, the
  // SAME variant-scoped lookup the planner's persist-time join uses, so the
  // two layers can't disagree about whether a role has a setup (and it
  // already excludes state fixtures that merely run AS a role). One
  // lookup per DISTINCT role, and only when something is actually
  // role-tagged: an unauthenticated suite does no sign-in reads at all.
  if (hasRoleTaggedTests(testCasesToGenerate)) {
    // The environment this phase signs in with, as is: no saved address
    // is added to it here.
    const blocked = await findSignInBlocksForTests(variantId, testCasesToGenerate, { authEnv: ctx.authEnv, addSavedAddresses: false })
    if (blocked.length > 0) {
      for (const b of blocked) await blockTestCase(b.testCaseId, b.testCaseName, b.reason, 'sign-in')
      const blockedIds = new Set(blocked.map(b => b.testCaseId))
      testCasesToGenerate = testCasesToGenerate.filter(tc => !blockedIds.has(tc._id))
    }
  }

  // A test that needs a deleted prerequisite test, directly or through
  // another, can't be set up, so it is stopped before any model call
  // (ADR 0041). Only a plan that saves a test setting up the same thing
  // lifts this. A test already blocked for another reason keeps that
  // block (`markBlocked`), and is still left out.
  const cutOff = await findDeletedPrerequisiteBlocks(variantId, testCasesToGenerate)
  if (cutOff.length > 0) {
    for (const b of cutOff) await blockTestCase(b.testCaseId, b.testCaseName, b.reason, 'prerequisite')
    const cutOffIds = new Set(cutOff.map(b => b.testCaseId))
    testCasesToGenerate = testCasesToGenerate.filter(tc => !cutOffIds.has(tc._id))
  }
  // So is a test whose prerequisite can't be read at all (gone without a
  // note, or another workspace's): it would be explored without its setup.
  // Left out and counted, naming no test, since the prerequisite may be
  // another workspace's.
  const unread = await findUnreadPrerequisiteCutOffs(testCasesToGenerate)
  if (unread.length > 0) {
    const unreadIds = new Set(unread.map(b => b.testCaseId))
    testCasesToGenerate = testCasesToGenerate.filter(tc => !unreadIds.has(tc._id))
    logRunLine(log, 'warn', unreadPrerequisiteParts(unread.length, 'write'))
  }

  if (testCasesToGenerate.length === 0 && generationFailedPreflight.length > 0) {
    logRunLine(log, 'info', writeDoneParts(0, writingTotal, generationFailedPreflight.length))
    writeOpen = undefined
    return { scriptsGenerated: 0, generationFailed: generationFailedPreflight, generatorAttempts: [] }
  }

  // A test written this pass can require a saved prerequisite test that is
  // not written again, because its script passes (ADR 0041). Put that
  // script in the folder now, so the setup check below finds it instead of
  // blocking the test, and the run runs it first. Best-effort: without it,
  // the check blocks the test with a reason, as before.
  //
  // The same walk says, for each test, which prerequisites anywhere up its
  // chain have no saved script. The loop below blocks a test when one of
  // those was not written earlier in this pass: its own links can all be
  // ready while one further up is not.
  let missingUpstream = new Map<string, Array<{ _id: string; name: string }>>()
  try {
    // No stand-ins: a prerequisite with no script must stay missing so the
    // setup check blocks the tests that need it, with the reason.
    const prerequisites = await writePrerequisiteScripts(testCasesToGenerate.map(tc => tc._id), runDir, { standIns: false })
    missingUpstream = prerequisites.missingUpstream
    if (prerequisites.written.size > 0) {
      log('debug', `Added ${prerequisites.written.size} saved prerequisite test(s) the tests being written need: ${[...prerequisites.written.keys()].map(n => `"${n}"`).join(', ')}`)
    }
  } catch (err) {
    log('debug', `Could not add the saved prerequisite tests to this run: ${err instanceof Error ? err.message : String(err)}`)
  }

  // A test with a Requires is set up before it is explored: its
  // prerequisite tests run first, under its run group (ADR 0041). The run
  // groups, and each chain test's name by its file to name a failed one,
  // are the ones the run's config was written from, so the group is always
  // a project of that config: a test with its own copy is set up in that
  // copy. A test with no Requires explores as before.
  const exploreSetup = ctx.exploreSetup
  let runChains: RunChains | undefined
  // When the chains can't be read, no test may be explored without its
  // setup: each test that links to anything is checked on its own below,
  // as is a chain test a loop left with no run group.
  let chainsUnread = false
  // The tests some other test requires, whose data the run removes once
  // the pass's tests are done (`testPlansCleanup`). Unknown without the
  // chains, and then every test with a Provides label counts as required.
  // Either way a test with cleanup steps writes its cleanup the same way.
  let requiredTests: ReadonlySet<string> | undefined
  if (exploreSetup) {
    try {
      runChains = await exploreSetup.runChains()
      requiredTests = runChains.required
    } catch (err) {
      log('debug', `Could not read the run's prerequisite chains: ${err instanceof Error ? err.message : String(err)}`)
      logRunLine(log, 'warn', { stage: 'write', result: 'error', said: ["couldn't read the run's prerequisite tests, so a test that needs one isn't explored"] })
      chainsUnread = true
    }
  }
  const isRequired = (id: string): boolean => !requiredTests || requiredTests.has(id)

  let initialGuidanceHintCount: number | null = null

  // Per-test-case generator attempts collected during this phase.
  // Each completed test case (whether it produced a script or not)
  // pushes one `GeneratorAttempt`, with `plan` set when the agent
  // published one via `update_plan`. Drained at end-of-phase by
  // `extractFromGenerationPlans` for verified-items-only hint
  // extraction. Discarded after that drain — plans don't persist
  // beyond the phase.
  const generatorAttempts: GeneratorAttempt[] = []

  // Per-artifact token capture. One entry per test case the
  // loop processes; the delta is computed around the silent-done
  // retry loop below.
  const tokensByTestCaseId = new Map<string, ArtifactTokenUsage>()
  // Per-artifact duration, captured with the same bracket.
  const durationMsByTestCaseId = new Map<string, number>()
  // The cases a script was actually written for. See the result
  // type for why this is written-only rather than attempted.
  const writtenTestCaseIds: string[] = []
  const writtenFileByTestCaseId: Record<string, string> = {}
  const setupBlockedTestCaseIds: string[] = []
  const teamCodeOf = openSavedSuites({ agent: 'generator', model: generatorConfig.model, log })
  // The scripts written for tests made from a team's own, and which of their
  // checks each runs only sometimes, though the team's code doesn't say so.
  const teamTests: Array<{ name: string; checks: number; sometimes: string[] }> = []
  const sayTeamTests = (): void => {
    if (teamTests.length === 0) return
    const made = teamTests.filter(t => t.sometimes.length > 0)
    const count = (of: (t: { checks: number; sometimes: string[] }) => number) => teamTests.reduce((n, t) => n + of(t), 0)
    logRunLine(log, made.length > 0 ? 'warn' : 'info', { stage: 'write', result: 'done', said: [`your own tests' checks put under a condition their code doesn't have: ${count(t => t.sometimes.length)} of ${count(t => t.checks)}, in ${made.length} of ${teamTests.length} tests`] })
    for (const t of made) for (const what of t.sometimes) logRunLine(log, 'warn', { stage: 'write', result: 'done', test: t.name, said: [what.trim().replace(/\.$/, '')] })
  }

  for (const picked of testCasesToGenerate) {
    // A test made from a team's own may have been planned when a value only
    // a check names was still its data. It is written without those fields,
    // and they leave its plan when its script is saved.
    const checkedOnly = picked.keepsAllChecks ? (picked.plannedDataFields ?? []).filter(onlyChecked) : []
    const testCase = checkedOnly.length > 0
      ? { ...picked, plannedDataFields: picked.plannedDataFields!.filter(f => !onlyChecked(f)) }
      : picked
    if (ctx.isCancelled()) break

    // The account refused to spend while writing this test. Held until
    // this test has been saved, so a spec the writer already put on disk
    // goes through the same salvage as any other stopped writer, then
    // rethrown so the run stops before the next test.
    let refusedToSpend: unknown
    // A browser action ran past the run's limit while writing this test.
    // Same path as a spending refusal: whatever spec is on disk is
    // salvaged, the test is not counted as failed, and the run stops
    // before the next test, which would most likely wait just as long.
    let tooSlow: BrowserStepTooSlowError | undefined
    // The writer found a setup or error page in place of the app
    // (`report_app_unavailable`). Unlike a slow step, the spec on disk was
    // written against the wrong page, so it is not saved. The run stops
    // before the next test, which would meet the same page.
    let appUnavailable: AppUnavailableError | undefined

    // What the generator noticed while writing this test. It
    // used to file these itself; now it reports them and the analyzer
    // decides which are worth keeping. Declared at loop scope because
    // the `done` payload is parsed deep inside the success branch and
    // the attempt is pushed well after it.
    let observations: GeneratorLearning[] = []

    // Per-test fixture-spec preflight. Fixtures are sorted
    // first in the loop, so the first time we reach a regular test,
    // every fixture iteration has already run. We refresh the menu
    // once at that transition — captures fixtures scripted earlier
    // in this phase (the within-run case the upfront preflight used
    // to mis-handle) AND any failed fixtures are correctly absent
    // from the refresh (their `status` stayed pending/blocked, so
    // `loadAvailableFixturesFromPlan`'s `status='scripted'` filter
    // excludes them — the dependent test then blocks with a clearer
    // reason than the old `<unknown>` sentinel).
    if (testCase.type === 'test') {
      if (!availableFixturesRefreshedForRegulars) {
        availableFixtures = await loadAvailableFixturesFromPlan(planForOrphans?._id ?? null)
        // Every fixture plan's id→file (any status) for this
        // plan, so the preflight can disk-check a planned-but-
        // materialized fixture the scripted-only menu doesn't list.
        // Same repo source as the menu above (findByPlan), just without
        // the status filter — keeps the data path consistent and goes
        // through the domain repo rather than the raw model.
        const allFixturePlans = planForOrphans?._id
          ? await testCaseRepo.findByPlan(planForOrphans._id)
          : []
        // A prerequisite test is a setup step for the tests that require
        // it, so its file is checked the same way. Its file is where its
        // spec is written: its declared file, or the one `specFileFor`
        // makes from its name when it has none. A setup step's file is
        // always declared.
        const setupFileOf = (tc: { type?: string; stateId?: string; name: string; file?: string }): string | undefined =>
          isPrerequisiteTest(tc) ? specFileFor(tc.name, tc.file) : tc.type === 'fixture' && tc.file ? tc.file : undefined
        allFixtureFilesById = new Map(
          allFixturePlans.flatMap(tc => {
            const file = setupFileOf(tc)
            return file ? [[tc._id, file] as const] : []
          }),
        )
        // A prerequisite test saved under another plan is linked by the
        // variant-wide label lookup, so its file is added from there too.
        for (const p of await testCaseRepo.findProvidersForVariant(variantId)) {
          const file = setupFileOf(p)
          if (file && !allFixtureFilesById.has(p._id)) allFixtureFilesById.set(p._id, file)
        }
        availableFixturesRefreshedForRegulars = true
      }
      if (testCase.dependencies && testCase.dependencies.length > 0) {
        const missing = findMissingFixtureSpecsOnDisk(runDir, [testCase], availableFixtures, allFixtureFilesById)
        if (missing.length > 0) {
          for (const m of missing) {
            const reason = await describeMissingSetupSteps(variantId, testCase, m.missingDeps, fixtureFailureReasons)
            await blockTestCase(testCase._id, testCase.name, reason, 'generation', true)
          }
          continue
        }
      }
      // A prerequisite further up the chain with no saved script, and not
      // written earlier in this pass. Described the same way as a missing
      // link, so a failure this pass is quoted.
      const upstreamNotReady = (missingUpstream.get(testCase._id) ?? []).filter(p => !writtenTestCaseIds.includes(p._id))
      if (upstreamNotReady.length > 0) {
        const reason = await describeMissingSetupSteps(
          variantId, testCase,
          upstreamNotReady.map(p => ({ fixtureId: p._id, file: '<unknown>', expectedPath: '<unknown>' })),
          fixtureFailureReasons,
        )
        await blockTestCase(testCase._id, testCase.name, reason, 'generation', true)
        continue
      }
    }

    await checkpoint.checkpoint({
      runId: ctx.runId, workspaceId: ctx.workspaceId, applicationId: request.applicationId, variantId,
      phase: 'generating', testCaseId: testCase._id, status: 'started',
    })

    logRunLine(log, 'info', { stage: 'write', result: 'started', test: testCase.name, said: ['writing it'] })
    // What the live run card names. Set here, where the work on this test
    // actually starts, not from the checkpoint above.
    progress.currentTest = {
      name: testCase.name,
      position: testCasesToGenerate.indexOf(picked) + 1,
      total: testCasesToGenerate.length,
      activity: 'writing',
    }
    ctx.onProgress(progress)

    // Latest plan the agent published via `update_plan` during this
    // test case's generation. Scoped to the per-testCase iteration —
    // every iteration starts with `undefined` so a plan from the
    // previous test case doesn't leak. Closed over by the
    // `additionalToolHandler` below (inside the silent-done retry
    // loop); latest call across all retry attempts wins. Read at end
    // of iteration to populate the `GeneratorAttempt` carrier.
    let latestPlan: AgentEmittedPlan | undefined
    // Items flagged as not seen working in the latest REFUSED `update_plan`
    // call, until an accepted one replaces them. See the save gate.
    let notSeenInRefusedReport: ReturnType<typeof itemsNotSeenWorking> = []
    // This test's `handOn` fields (ADR 0041). A plan item that hands one on
    // is exempt from "seen working"; one naming any other key is refused.
    const handOnKeys: ReadonlySet<string> = new Set(
      (testCase.plannedDataFields ?? []).filter(f => f.source === 'handOn').map(f => f.key),
    )
    const updatePlanInputSchema = generatorUpdatePlanInputSchemaFor(handOnKeys, testCase.mcpSteps?.length || undefined)

    // The test's run group when it has a Requires (ADR 0041). Such a test
    // gets its browser tool session from each attempt's setup, with that
    // setup's own pass, instead of one session for every attempt.
    const testFile = specFileFor(testCase.name, testCase.file)
    // Read again for a test the chains hold: a prerequisite written earlier
    // in this pass may open a session its config didn't sign in for yet.
    if (exploreSetup && runChains?.namesByFile.has(testFile)) {
      try {
        runChains = await exploreSetup.runChains()
      } catch (err) {
        log('debug', `Could not read the run's prerequisite chains again, so "${testCase.name}" is set up as they were: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const setupGroup = exploreSetup && testCase.type !== 'fixture' ? setupGroupFor(runChains?.groups ?? [], testFile) : undefined
    let setupBlocked = false
    // A test blocked for its setup leaves no spec of its own, so the run
    // step never runs a script an earlier run or attempt left at its file.
    const blockForSetup = async (reason: string, kind: BlockedKind) => {
      await blockTestCase(testCase._id, testCase.name, reason, kind)
      // Checked first, outside the try: a file outside the run folder stops
      // the run rather than being removed.
      const blockedSpec = specPathIn(runDir, testFile, testCase.name)
      try { fs.rmSync(blockedSpec, { force: true }) } catch { /* nothing there */ }
      setupBlockedTestCaseIds.push(testCase._id)
    }
    // A test with a Requires is only explored after its setup. With no
    // setup group to run it under, because the chains couldn't be read or a
    // loop among their labels left them ungrouped, it is blocked rather than
    // explored without its prerequisites. A test that links to a test
    // providing a label has a Requires; one whose links can't be read is
    // taken to have one. Checked for any test when the chains couldn't be
    // read, else only for one the chains hold.
    const mayRequire = chainsUnread || Boolean(runChains?.namesByFile.has(testFile))
    if (exploreSetup && !setupGroup && mayRequire && testCase.type !== 'fixture' && (testCase.dependencies?.length ?? 0) > 0) {
      const linked = await testCaseRepo.findByIds(testCase.dependencies!).catch(() => null)
      if (!linked || linked.some(providesState)) {
        await blockForSetup(SETUP_FAILED_REASON, 'generation')
        continue
      }
    }

    let generatorMcpClient: PlaywrightMcpClient | undefined
    try {
      if (!setupGroup) {
        generatorMcpClient = await createAgentMcpClient(ctx)
        // Trim MCP catalog to the generator's allowlist.
        // The MCP catalog exposes 80+ tools by default; the generator
        // actually needs ~25. Saves ~10-20K tokens per iteration of
        // unused tool schema. Same shape + helper as the planner side.
        trimMcpCatalog(generatorMcpClient, GENERATOR_MCP_ALLOWLIST, 'Generator', log)
      }
    } catch (err: any) {
      log('debug', `Failed to start MCP client for ${testCase.name}: ${err.message}`)
      logRunLine(log, 'error', { stage: 'write', result: 'error', test: testCase.name, said: ["the browser for writing it couldn't start, so it wasn't written", 'run it again'] })
      await checkpoint.checkpoint({
        runId: ctx.runId, workspaceId: ctx.workspaceId, applicationId: request.applicationId, variantId,
        phase: 'generating', testCaseId: testCase._id, status: 'failed',
        data: { error: `MCP client startup failed: ${err.message}` },
      })
      // MCP-client startup failure is a generation-phase failure even
      // though the LLM never ran — record it on the tracker so it
      // contributes to end-of-pipeline hint extraction.
      ctx.hintTracker.recordFailure({
        phase: 'generation',
        error: `MCP client startup failed: ${err.message}`,
        testName: testCase.name,
      })
      continue
    }

    try {
      // Fetch hints through the mode-aware wrapper so retrieval mode
      // (`HINT_RETRIEVAL_MODE`) controls topk vs RAG vs dual. Same
      // injection behavior as before in `topk` and `dual` modes;
      // RAG-ranked hints in `rag` mode.
      //
      // `provenance` is per-call retrieval metadata. Logged at info
      // so run logs answer "where did these hints come from?"
      // without re-running locally; cross-run analysis pulls the
      // same data from the `hintRetrievals` collection.
      const { hints, provenance } = await fetchHintsForAgent({
        // Meter the query embed this retrieval performs.
        usageSink: ctx.tokenTracker.asUsageSink(),
        runId: ctx.runId,
        workspaceId: ctx.workspaceId,
        applicationId: request.applicationId,
        variantId,
        testCaseId: testCase._id,
        testScriptId: null,
        agentPhase: 'generator',
        queryText: buildHintQueryText({
          stage: 'generator',
          lines: [
            { label: 'Test script:', value: testCase.name },
            { value: testCase.description },
            { label: 'Workflow:', value: testCase.workflow },
            { label: 'Agent prompt:', value: ctx.agentPromptText, maxLen: 500 },
          ],
        }),
        log,
      })
      log('debug', `Hint retrieval provenance: mode=${provenance.mode}${
        provenance.retrieverKind ? ` retriever=${provenance.retrieverKind}` : ''
      } kRequested=${provenance.kRequested} kReturned=${provenance.kReturned}${
        provenance.efficacyRerankEnabled !== undefined
          ? ` efficacyRerank=${provenance.efficacyRerankEnabled}`
          : ''
      }${
        provenance.failed ? ` failed=true reason="${provenance.failureReason ?? ''}"` : ''
      }`)
      const verifiedExamples = await loadVerifiedScripts({ variantId, excludeTestCaseId: testCase._id })
      if (verifiedExamples.length > 0) {
        log('debug', `Injected ${verifiedExamples.length} verified reference test(s) into generator context:`)
        for (const ex of verifiedExamples) log('debug', `  • ${ex.name}`)
      }
      if (initialGuidanceHintCount === null) {
        initialGuidanceHintCount = hints.length
        if (hints.length > 0) {
          log('debug', `Injected ${hints.length} guidance hint(s) into generator context:`)
        }
      } else if (hints.length > initialGuidanceHintCount) {
        log('debug', `Guidance rules grew from ${initialGuidanceHintCount} to ${hints.length} — new entries:`)
        initialGuidanceHintCount = hints.length
      }

      // The generator reads only the variant's
      // credentials here. The legacy per-test-case embedded data
      // (`TestData.testCases.rows` + `sharedSets` defaults, formerly
      // merged by `resolve`) was a generator-only self-feeding loop
      // fully superseded by the unified TestDataSet: the spec reads its
      // data at runtime via `readData('<testCaseId>')`, and the planner-
      // named `plannedDataFields` drive the prompt's data guidance. The
      // embedded loop and its `resolve`/`save` repo functions were
      // retired; credentials live on the (now credentials-only) TestData
      // doc and flow through `getCredentials`.
      const credentials = await getCredentials(variantId)

      // Thread the project name through both prompts so
      // the `generator_setup_page({ project })` call the LLM emits matches
      // the project the generated `playwright.config.ts` defines for
      // this run. Same shape as planner.ts:133. Without this the model
      // defaults to the lowercase `"chromium"` form from Playwright
      // docs and runs error at MCP setup with "Project chromium not
      // found".
      const projectName = BROWSER_TO_PROJECT_NAME[ctx.browserConfig.type]

      // Generator skips applicationSummary — feature listing tempts
      // it to expand a single test case into multiple. Helper enforces
      // this even if a caller passes summary in.
      //
      // Async because the body is fetched from Mongo via
      // `promptRepo.getActive('generator.system')`. The
      // repo caches in-process so this is a single Map lookup after the
      // first call per process; the round-trip to Mongo only happens on
      // cold start or after a publish-bust / TTL expiry.
      //
      // The returned `ComposedPrompt` carries the version metadata
      // alongside the composed body. Stamp it on the agent span so a
      // Phoenix viewer can answer "which prompt version produced this
      // output" by reading the trace — same shape as planner.ts.
      const composedSystemPrompt = await buildGeneratorSystemPrompt(
        {
          applicationDomain: ctx.applicationDomain,
          applicationUsageContext: ctx.applicationUsageContext,
        },
        projectName,
      )
      stampPromptOnSpan(agentSpan, composedSystemPrompt)
      // Capture the AgentExecution payload on first iteration —
      // model / temperature / prompt are stable across the loop.
      // iterationsConsumed is patched at end-of-phase from
      // `totalIterationsConsumed` so it carries the true sum across
      // every test + retry.
      if (!executionRecord) {
        executionRecord = {
          agentModel: generatorConfig.model,
          temperature: generatorConfig.temperature ?? null,
          promptName: composedSystemPrompt.name,
          promptVersion: composedSystemPrompt.version,
          promptVersionId: composedSystemPrompt.versionId,
          maxIterations: generatorMaxIterations,
          iterationsConsumed: 0, // patched at end-of-phase
          applicationContext: {
            applicationDomain: ctx.applicationDomain,
            applicationUsageContext: ctx.applicationUsageContext,
          },
          toolAllowlist: [...GENERATOR_MCP_ALLOWLIST],
          // The `agent:generator` span id — phoenixSpanId on the
          // AgentExecution row points HERE (the agent's work), not at
          // `phase:generation` which the orchestrator wraps around it.
          agentSpanId: agentSpan.spanContext().spanId,
        }
      }
      const systemPrompt = composedSystemPrompt.body
      // The generated spec reads its data through a
      // single `readData('<testCaseId>')` call: the test passes its OWN
      // stable testCaseId, the runtime resolves it via the test's one
      // DataBinding to the bound flat Set (values it types AND checks).
      // Replaces the legacy two-set `readInputs`/`readExpectedValues`
      // emission. Fixtures are exempt — they emit credential reads, not
      // data-driven fills/assertions, so no readData and no provisioning.
      const dataTestCaseId =
        testCase.type === 'fixture' ? undefined : testCase._id
      // A "new value each run" field gets its own value to type while
      // exploring, so writing never collides with a name an earlier attempt
      // or run left in the app. The bound set's column flag decides when
      // the test has one; a failed lookup falls back to the planned flags.
      // The values are made per attempt below: each retry explores afresh,
      // and the attempt before it may already have created the thing.
      //
      // A test that reads a Set the tester picked explores with that Set's
      // first row: each field's value is the row's value for its column,
      // a secret one is typed by `fill_from_test_data` and never shown, and
      // a "new value each run" column is made unique as runs do it. No row
      // is taken, so the run after exploration still has row 1.
      const chosenSet = dataTestCaseId !== undefined
        ? await loadChosenSetForTest(ctx.workspaceId, variantId, testCase, log).catch((err: unknown) => {
            log('debug', `Could not read the Test Data Set chosen for "${testCase.name}": ${err instanceof Error ? err.message : String(err)}`)
            logRunLine(log, 'warn', { stage: 'write', result: 'error', test: testCase.name, said: ["couldn't read the Test Data Set chosen for it, so it's written without it"] })
            return null
          })
        : null
      // What exploration reads: the test's linked Set through its link's
      // mapping once the link exists, so a column the tester remapped or
      // renamed is what both exploration and the run use; before then, the
      // chosen Set through the planned columns.
      const exploreSource = chosenSet
        ? await setForExploration(ctx.workspaceId, variantId, testCase._id, chosenSet).catch(() => ({ set: chosenSet, mappings: {} }))
        : null
      const exploreSet = exploreSource?.set ?? null
      // The run hid its picked Sets' secret values at start; a test the
      // tester linked to another Set hides that Set's too.
      if (exploreSet) ctx.hideValues?.(secretValuesOf(exploreSet))
      const savedPlannedDataFields = dataTestCaseId !== undefined ? testCase.plannedDataFields : undefined
      const plannedDataFields = savedPlannedDataFields && exploreSource
        ? fieldsReadingPickedSet(savedPlannedDataFields, exploreSource.set, exploreSource.mappings)
        : savedPlannedDataFields
      let columns: Awaited<ReturnType<typeof findBoundColumns>> = null
      if (plannedDataFields?.length) {
        try {
          columns = await findBoundColumns(ctx.workspaceId, testCase._id)
        } catch (err: any) {
          log('debug', `Could not read the Test Data for "${testCase.name}"; using its planned fields: ${err?.message ?? err}`)
        }
      }
      // Before its first link, a test reading a picked Set takes the column
      // flags from that Set.
      if (!columns && exploreSet) {
        columns = new Map(exploreSet.columns.filter((c) => !c.system).map((c) => [c.name, c]))
      }
      // A file the test uploads from its picked Set is put on disk once,
      // before exploring, by the same step runs use. A file field the Set
      // has no file column for, or whose file isn't there, blocks the test
      // with a reason naming the Set and the file, rather than exploring
      // with a sample the run would never have.
      let pickedFiles: Awaited<ReturnType<typeof materializeRowFileCells>> = null
      let pickedFileProblem: string | undefined
      if (exploreSet) {
        const fileFields = (plannedDataFields ?? []).filter((f) => f.kind === 'file' && !f.from)
        const fileColumns = fileFields.map((f) => ({
          field: f,
          column: exploreSet.columns.find((c) => c.name === (f.column ?? f.key) && c.type === 'file' && !c.system),
        }))
        const noColumn = fileColumns.find((fc) => !fc.column)
        if (noColumn) {
          pickedFileProblem = `The Test Data Set "${exploreSet.name}" has no file column for "${noColumn.field.column ?? noColumn.field.key}", so this test wasn't written. Add a file column with that name and a file in each row on Test Data, then run again.`
        } else if (fileColumns.length > 0) {
          const row = exploreSet.rows[0]
          pickedFiles = row
            ? await materializeRowFileCells({ runId: ctx.runId, run: { workspaceId: ctx.workspaceId, variantId }, set: exploreSet, row, testCaseId: testCase._id })
                .catch(() => null)
            : null
          const missing = fileColumns.find((fc) => !pickedFiles?.[fc.column!.name]?.path)
          if (missing) {
            pickedFileProblem = `The Test Data Set "${exploreSet.name}" has no file for "${missing.column!.name}" in its first row, or the file couldn't be found, so this test wasn't written. Add the file on Test Data and run again.`
          }
        }
        if (pickedFileProblem) logRunLine(log, 'warn', { stage: 'write', result: 'not-written', test: testCase.name, said: [pickedFileProblem.trim().replace(/\.$/, '')] })
      }
      const exploreFor = (attempt: number): Map<string, string> =>
        plannedDataFields?.length
          ? explorationValues(plannedDataFields, columns, [ctx.runId, testCase._id, String(attempt)], inferColumnType)
          : new Map<string, string>()
      // The planned fields as this test reads them: from a picked Set, each
      // field holds that Set's first-row value.
      const baseDataFields = plannedDataFields ?? testCase.plannedDataFields
      // Fields the plan didn't name, found while writing this test: named by
      // the writer with `add_test_data_field`, or made by the typed-value
      // rewrite for a value it typed as quoted text. Kept across attempts,
      // so a retry reuses a field instead of making a second one, and saved
      // on the plan with the script, for the ones the script reads. Kept
      // apart from the planned fields: the planned-value swap and the
      // contract check find a planned value wherever it is quoted, a test's
      // title included, and a found field is only read where the typed-value
      // rewrite and check B look.
      const addedDataFields: IPlannedDataField[] = []
      const dataFieldsNow = (): IPlannedDataField[] => [...(baseDataFields ?? []), ...addedDataFields]
      // The test's Test Data as it stands, so a typed value already in it
      // reads its column; its sensitive values, and a picked Set's secret
      // values, join the sign-in values that never become Test Data.
      let boundValues: Awaited<ReturnType<typeof findBoundValues>> = null
      if (dataTestCaseId !== undefined) {
        boundValues = await findBoundValues(ctx.workspaceId, testCase._id).catch((err: any) => {
          log('debug', `Could not read the Test Data for "${testCase.name}": ${err?.message ?? err}`)
          return null
        })
      }
      // Before its first link, a test reading a picked Set compares with
      // that Set's first row.
      if (!boundValues && exploreSet) boundValues = storedTextValues(exploreSet)
      const secretValues = [
        ...credentials.flatMap(c => c.steps.flatMap(s => [s.username, s.password, s.token].filter(Boolean) as string[])),
        ...(boundValues?.secrets ?? []),
        ...(exploreSet ? secretValuesOf(exploreSet) : []),
      ]
      // What the plan's steps say, for the check on records picked by a
      // name the plan never gave.
      const planText = [
        ...[...(testCase.mcpSteps ?? []), ...(testCase.cleanupSteps ?? [])].flatMap(s => [s.perform ?? '', ...(s.expect ?? []).map(renderAssertion)]),
        // A name the team's own code looks for is the plan's too.
        ...(testCase.sourceChecks ?? []).map(c => c.code),
      ].join('\n')
      // What the literal-value checks look for: the planned values plus
      // this attempt's exploration values (see `withExplorationValues`).
      // A secret value is in neither list: it is never typed into a script.
      let checkedDataFields = baseDataFields
      // A test made from a team's own checks exactly what that test checks:
      // the plan's checks as they are saved now, a person's edits included.
      const keptTest = testCase.keepsAllChecks && testCase.type !== 'fixture' ? keptTestOfSaved(testCase, appAddressesOf(request)) : undefined
      // The proposed test a run log line numbers this test's steps by, read
      // once, when a line first needs it. One that can't be read numbers none.
      let proposedRead: Promise<Parameters<typeof proposedStepOf>[2]> | undefined
      const proposedForLines = () => (proposedRead ??= testCase.candidateTestId
        ? candidateTestRepo.findById(testCase.candidateTestId).catch(() => null)
        : Promise.resolve(null))
      // ADR 0041 — the prerequisite test each `from` field's value comes
      // from, by name, so the prompt can say which test provides it.
      const fromTestNames = new Map<string, string>()
      for (const stateId of new Set((plannedDataFields ?? []).flatMap(f => (f.from ? [f.from.stateId] : [])))) {
        const provider = await testCaseRepo.findProviderByStateId(variantId, stateId).catch(() => null)
        if (provider?.name) fromTestNames.set(stateId, provider.name)
      }
      // Their own code, found at the first attempt. Null where there is none.
      let teamCode: string | null | undefined
      const userPromptFor = (explore: Map<string, string>, repair = false): string => {
        return buildGeneratorUserPrompt({
        appName: ctx.applicationName || request.applicationId,
        baseUrl: runAddress,
        projectName,
        testCase: {
          name: testCase.name,
          // The same rule the run groups and the script writer use, so a
          // test with no declared file is written where its group looks.
          file: specFileFor(testCase.name, testCase.file),
          // Saved steps name pages of the app by path; the prompt shows
          // each one in full under the run's address, so the browser the
          // model explores with never works out a relative address.
          mcpSteps: stepsWithFullAddresses(testCase.mcpSteps, runAddress),
          role: testCase.role,
          ...(keptTest ? { teamChecks: checkStepsOf(keptTest).map(c => ({ title: c.words, ...(c.code !== undefined ? { code: c.code } : {}), ...(c.runs === 'sometimes' ? { sometimes: true } : {}) })) } : {}),
          ...(teamCode ? { teamCode } : {}),
          type: testCase.type,
          dependencies: testCase.dependencies,
          availableFixtures,
          ...(dataTestCaseId !== undefined ? { dataTestCaseId } : {}),
          // The planned keys so the prompt lists the
          // exact data.<key> names, with any field an earlier attempt
          // added. Fixtures carry none.
          ...(plannedDataFields || (dataTestCaseId !== undefined && addedDataFields.length > 0)
            ? {
                plannedDataFields: [...(plannedDataFields ?? []), ...addedDataFields].map(f => ({
                  ...f,
                  ...(explore.has(f.key) ? { exploreValue: explore.get(f.key)! } : {}),
                  ...(f.from && fromTestNames.has(f.from.stateId) ? { fromTestName: fromTestNames.get(f.from.stateId)! } : {}),
                })),
              }
            : {}),
          ...(exploreSet
            ? { pickedSet: { id: exploreSet._id, name: exploreSet.name, ...(exploreSet.refusedRowsOf ? { refused: true as const } : {}) } }
            : {}),
          ...(testCase.stateId ? { stateId: testCase.stateId } : {}),
          // Set up before exploring (ADR 0041): the page is ready.
          ...(setupGroup ? { setUp: true } : {}),
          // A repair ends by saying to fix the quoted script, not to set
          // the page up and run the steps.
          ...(repair ? { repair: true } : {}),
          // What the test removes, when its plan says so: the one rule
          // (`testPlansCleanup`), whose answer for a test another test
          // requires says only when the run runs its cleanup.
          ...(testPlansCleanup(testCase, isRequired(testCase._id)) ? { cleanupSteps: stepsWithFullAddresses(testCase.cleanupSteps ?? [], runAddress) } : {}),
        },
        hints: hints.map(l => ({
          category: l.category || 'selector',
          description: l.pattern || '',
          element: l.element,
          selector: l.selector,
          antipattern: l.antipattern,
        })),
        verifiedExamples,
        framework: (request.variant as any).scan?.framework,
        testData: credentials.length > 0 ? { credentials } : undefined,
        })
      }

      // The generator used to append a second "Hints from Previous
      // Failures" block here, sourced from `HintsManager.getPromptContext`
      // which combined the DB-loaded hint corpus with any mid-run
      // novel-error extractions. Both inputs are now covered upstream:
      // the DB corpus arrives via `fetchHintsForAgent` (already wired
      // into `userPrompt` above as `hints`); mid-run extraction
      // collapsed into the orchestrator's end-of-pipeline drain. No
      // injection point needed here.

      // Silent-done-without-file retry loop. On each
      // attempt past the first, prepend a corrective addendum to the
      // user prompt explaining what went wrong. We rebuild the
      // AgentRunner per attempt so each retry starts with a clean
      // message history — re-using the runner would leave the previous
      // (empty) recording's tool transcript in context. The recording
      // session itself is reset by the AgentRunner's first
      // `generator_setup_page` call inside the loop.
      let result: Awaited<ReturnType<AgentRunner['run']>> | undefined
      // Checked to stay inside the run folder, which stops the run for a
      // test saved with a file outside it before such a file was refused.
      const scriptPath = testCase.file ? specPathIn(runDir, testCase.file, testCase.name) : ''
      // The browser tool writes the spec as the run's user, who can't make
      // files in the run's tests folder: the server makes this one for it
      // (`prepareSpecForTestCode`). It starts empty, so "written" below
      // means it has something in it.
      if (testCase.file) prepareSpecForTestCode(runDir, testCase.file, ctx.runUser)
      const specHasContent = (): boolean => {
        try { return fs.statSync(scriptPath).size > 0 } catch { return false }
      }
      // The post-write verdict on the spec on disk. One function for the
      // attempt loop and the decision to save, so both ask the same.
      const contractOf = () => evaluateSpecContract(scriptPath, {
        testCaseId: testCase._id,
        plannedFields: checkedDataFields,
        plansCleanup: testPlansCleanup(testCase, isRequired(testCase._id)),
        foundFields: addedDataFields,
        appAddresses: appAddressesOf(request),
        ...(keptTest ? { kept: { test: keptTest, runsSignedIn } } : {}),
        // Its plan steps, for the check that no check expects the opposite
        // of the step it is in.
        planSteps: testCase.mcpSteps ?? [],
        // Whether it is a sign-in step, and its plan steps, for the check
        // on the sign-in page.
        context: scriptCheckContextOf(testCase, testCase.file),
      })
      // The deterministic source rewrites (`applySourceRewrites`), applied
      // to the spec on disk. The attempt loop runs them on every spec the
      // writer finishes. The salvage branch runs them on a spec kept after
      // the writer stopped early, which leaves the loop before it gets
      // here: without them a call to `readData(` keeps no import and the
      // spec fails on its first line. One function for both, so a kept
      // spec gets exactly the same rewrite as a finished one.
      const rewriteSpecOnDisk = (): void => {
        const preRewrite = readSpecAt(runDir, scriptPath) ?? ''
        const rewritten = applySourceRewrites(preRewrite, {
          file: testCase.file!,
          plannedDataFields: checkedDataFields,
          // Found so far, the writer's own included, so a value typed again
          // keeps its field.
          foundDataFields: addedDataFields,
          // A sign-in helper has no Test Data, so no typed-value rewrite.
          ...(dataTestCaseId !== undefined ? { testCaseId: dataTestCaseId } : {}),
          testDataValues: boundValues?.values,
          secretValues,
          // Not for a sign-in step: its first step can name an outside
          // sign-in page whose address carries one-time parameters, and
          // forcing the goto there would bake a stale request into it. A
          // data setup step starts on the app, so it gets the rewrite. The
          // healer draws the same line with `isSignInStep`.
          planStartUrl: isSignInStep(testCase) ? undefined : planStartUrl(testCase.mcpSteps, runAddress),
          baseUrl: runAddress,
          variantAddress: request.variant.baseUrl,
        })
        if (rewritten.changed) {
          writeSpecIn(runDir, testCase.file!, testCase.name, rewritten.code)
          // The write makes the file new, owned by the server: hand it back,
          // so the browser tool can still write it on a retry.
          prepareSpecForTestCode(runDir, testCase.file!, ctx.runUser)
          // Bounded: transform names and counts only, never a selector,
          // a value or a URL. Same line shape as the healer's.
          log('debug', `Rewrote ${testCase.file}: ${JSON.stringify(rewritten.stats)}`)
        }
        // A value the script typed that no field held now has one. Its key
        // is the field's name; its value is page data, kept out of the log.
        if (rewritten.addedDataFields.length > 0) {
          addedDataFields.push(...rewritten.addedDataFields)
          log('debug', `Made ${rewritten.addedDataFields.length} Test Data field(s) for values ${testCase.file} typed as fixed text`)
        }
      }
      // Snapshot of every `*.spec.ts` already in the run's tests/
      // directory before this iteration starts. Used by
      // `removeStraySpecsAfterSuccess` to delete any wrong-path
      // duplicate the LLM may have written alongside the expected
      // file. See the function header for the full rationale.
      const testsDir = path.join(runDir, 'tests')
      const specFilesBefore = collectSpecFiles(testsDir)
      // Last reason `generator_write_test` was rejected by the
      // tool-level precondition (missing-step, over-assertion or
      // wrong-path). Captured
      // across attempts so the silent-done failure path can surface
      // the actual quality issue instead of the generic
      // "called done without producing a spec file" message.
      const writeRejectionRecorder: { lastReason: WriteTestRejectionReason | null } = { lastReason: null }
      // Per-artifact token capture: snapshot the run's
      // TokenTracker around the silent-done retry loop ONLY — not the
      // whole test-case iteration — so the mid-run extractor's tokens
      // (it fires later in this iteration) are not mis-attributed to
      // the script. Retries are deliberately included: they are
      // genuinely part of the cost of producing this script.
      const tokensBeforeGen = snapshotTokens(ctx.tokenTracker)
      // Same bracket as the tokens above, deliberately: retries are part
      // of what it cost to produce this script, in time as well as spend.
      const genStartedAtMs = Date.now()
      // Corrective addendum carried into the NEXT loop attempt. `null`
      // on attempt 1 (clean prompt). Set when an attempt produced a
      // retryable defect — a silent-done (no file) or a typecheck
      // failure — so the retry prompt explains what to fix. One
      // loop handles both shapes; the addendum is the only thing that
      // differs per retry cause.
      let correctiveAddendum: string | null = null
      // Whether the one retry for values outside the plan and Test Data
      // (a value still typed as fixed text, a record picked by a name
      // the plan never gave) has been used.
      let outsideRetried = false
      // What the try before this one was refused for, by the plan's checks
      // (`refusedFor`), for a test made from a team's own. A try refused for
      // exactly that again ends the tries: the writer got the reasons and
      // changed nothing they are about, and each try is a whole new session.
      // Unset by a try with no script, or none refused.
      let refusedBefore: string | undefined
      // Set when the last attempt's script didn't keep the team's checks:
      // the next attempt repairs that script in the same browser session,
      // with the same values, instead of exploring from the start.
      let repairing = false
      // The values the last attempt explored with, for a repair to reuse.
      let lastExplore: Map<string, string> | undefined
      // The attempt whose exploration a repair carries on: a secret value
      // made fresh for it is made from this number, so the repair types the
      // same value the script was written with.
      let exploreAttempt = 1
      // The check's summary, when a repair attempt ended without writing
      // anything: the test fails as a refused script does, and no more
      // attempts run.
      let repairNotWritten: string | undefined
      // The check's summary for the script a repair attempt is fixing.
      let repairSummary = ''
      // Reads the test mailbox while this test is written: only mail that
      // arrived after its writing started counts, and each email is given
      // once across the attempts.
      const mailbox = mailboxToolForRun({
        workspaceId: ctx.workspaceId,
        since: mailboxSince(Date.now()),
        log: (level, msg, ...rest) => log(level, msg, ...rest),
        isCancelled: ctx.isCancelled,
      })
      // One for this test's attempts: a report in any attempt ends them all.
      // Hidden values are hidden by the current attempt's runner, with the
      // same list and rule as every tool answer.
      let hideNow: (text: string) => string = (text) => text
      let diagnoseNow: (label: string, text: string) => void = () => {}
      const appUnavailableReport = appUnavailableForRun({ hide: (text) => hideNow(text), diagnose: (label, text) => diagnoseNow(label, text), stage: 'write', log })
      let attempt = 0
      // Operator-tunable retry budget: AppSettings doc →
      // GENERATOR_RETRY_BUDGET env → built-in 3. Read per test case so a
      // Global-Admin change takes effect on the next run.
      const retryBudget = resolveGeneratorRetryBudget()
      for (attempt = 1; attempt <= retryBudget; attempt++) {
        if (ctx.isCancelled()) break
        // Each try's own refusal: a try that never calls the write tool
        // has none, and mustn't show an earlier try's.
        writeRejectionRecorder.lastReason = null

        if (pickedFileProblem) {
          await blockForSetup(pickedFileProblem, 'generation')
          setupBlocked = true
          break
        }
        // A repair reuses the last attempt's values and session.
        if (!repairing) exploreAttempt = attempt
        const explore = repairing && lastExplore ? lastExplore : exploreFor(attempt)
        lastExplore = explore
        // A test with a Requires is set up again for every attempt, each
        // with a pass of its own, in a session of its own (ADR 0041). Its
        // `from` values are what that setup made, in place of made-up ones.
        // A failed setup blocks the test before any model call. A repair
        // keeps the session the last attempt left open, so it isn't set up
        // again.
        if (!repairing && setupGroup && exploreSetup && runChains) {
          await generatorMcpClient?.close().catch(() => undefined)
          generatorMcpClient = undefined
          const setup = await setUpForExploration({
            ctx,
            services: exploreSetup,
            testCase,
            file: testFile,
            group: setupGroup,
            namesByFile: runChains.namesByFile,
            signInSteps: signInStepsOfSetup(runDir, runChains, setupGroup),
            plan: buildTestPlanJson({ name: testCase.name, file: testFile, mcpSteps: stepsWithFullAddresses(testCase.mcpSteps, runAddress) }),
            startUrl: planStartUrl(testCase.mcpSteps, runAddress),
            log,
          })
          if (!setup.ok) {
            await blockForSetup(setup.reason, setup.kind)
            setupBlocked = true
            break
          }
          generatorMcpClient = setup.client
          for (const [key, value] of Object.entries(setup.values)) explore.set(key, value)
        }
        checkedDataFields = withExplorationValues(baseDataFields, explore)
        const generator: AgentRunner = new AgentRunner({
        orgId: ctx.orgId,
          // This agent loops, so the loop already does the
          // deliberating. Per-call thinking largely repeats it and is
          // billed on every iteration. The answer reserve applies
          // regardless; this is the extra ask.
          reduceThinking: true,
          // Set by now: before the loop, or by this attempt's setup.
          mcpClient: generatorMcpClient!,
          tokenTracker: ctx.tokenTracker, systemPrompt, agentName: 'generator', runDir,
          model: generatorConfig.model,
          ...(generatorConfig.temperature !== undefined ? { temperature: generatorConfig.temperature } : {}),
          notifyContext: {
            workspaceId: ctx.workspaceId,
            runId: ctx.runId,
            applicationId: request.applicationId,
            variantId,
          },
          additionalTools: [
            getGeneratorDoneTool(), getUpdatePlanTool(), getMakeSampleFileTool(), ...getAuthTools(), mailbox.tool, appUnavailableReport.tool,
            // Types the chosen Set's secret values; only for a test reading one.
            ...(exploreSet ? [getFillFromTestDataTool()] : []),
            // A test that reads Test Data can add a field to it. A sign-in
            // helper has no Test Data.
            ...(dataTestCaseId !== undefined ? [getAddTestDataFieldTool()] : []),
          ],
          // An email's text, links and code reach the model but not the logs.
          unloggedToolResults: [READ_TEST_MAILBOX_TOOL],
          // The page's description is logged cleaned, by its handler, and only so.
          unloggedToolArgs: [REPORT_APP_UNAVAILABLE_TOOL],
          // Secret values and passwords never reach the model, a page snapshot included.
          ...(ctx.hiddenValues ? { hiddenValues: ctx.hiddenValues } : {}),
          additionalToolHandler: async (name, args) => {
            if (name === 'done') return JSON.stringify(args)
            if (name === READ_TEST_MAILBOX_TOOL) return mailbox.handle(args)
            if (name === REPORT_APP_UNAVAILABLE_TOOL) return appUnavailableReport.handle(args)
            if (name === ADD_TEST_DATA_FIELD_TOOL && dataTestCaseId !== undefined) {
              return handleAddTestDataField({
                args,
                existingKeys: new Set([...dataFieldsNow().map(f => f.key), ...Object.keys(boundValues?.values ?? {})]),
                secretValues: new Set(secretValues),
                keepsAllChecks: testCase.keepsAllChecks === true,
                onAdd: field => {
                  addedDataFields.push(field)
                  log('debug', `The writer added a Test Data field for "${testCase.name}"`)
                },
              })
            }
            if (name === FILL_FROM_TEST_DATA_TOOL && exploreSet) {
              return handleFillFromTestData({
                args,
                mcpClient: generatorMcpClient!,
                workspaceId: ctx.workspaceId,
                variantId,
                allowedSetIds: new Set([exploreSet._id]),
                // A secret column that gets a new value each run gets one per
                // attempt here too, as runs freshen it.
                freshToken: (column: string) => deriveFreshToken([ctx.runId, testCase._id, String(exploreAttempt), column, 'explore']),
                hideValue: (value: string) => ctx.hideValues?.([value]),
              })
            }
            // Give the agent a real file for an upload control,
            // written into this run's worktree. `runDir` is in scope above.
            if (name === 'make_sample_file') {
              return handleMakeSampleFile({
                args,
                runDir,
                log,
                // A test reading a picked Set uploads that Set's first-row
                // file, the same step runs use to put it on disk.
                ...(exploreSet
                  ? {
                      pickedFile: async (fieldKey: string) => {
                        const field = plannedDataFields?.find((f) => f.key === fieldKey)
                        const columnName = field?.column ?? fieldKey
                        const column = exploreSet.columns.find((c) => c.name === columnName && c.type === 'file' && !c.system)
                        if (!column) return null
                        // Put on disk before exploring (`pickedFiles`).
                        const file = pickedFiles?.[column.name]
                        return file?.path
                          ? { path: file.path }
                          : { error: `The Test Data Set "${exploreSet.name}" has no file in its first row for ${JSON.stringify(column.name)}, or the file couldn't be found.` }
                      },
                    }
                  : {}),
              })
            }
            if (name === 'update_plan') {
              // Shared parse-and-ack with the healer; see
              // `captureUpdatePlanCall`. Validation errors are returned
              // as the tool result so the LLM can self-correct on the
              // next iteration rather than tearing the runner down.
              const captured = captureUpdatePlanCall(args, updatePlanInputSchema)
              if (captured.ok) {
                latestPlan = captured.plan
                notSeenInRefusedReport = []
              } else {
                // A refused report still says what the writer could not
                // see. Keep that until an accepted report replaces it, so
                // a writer that stops after a refusal is not judged by an
                // earlier report that never mentioned it.
                notSeenInRefusedReport = itemsNotSeenWorkingInRawCall(args, handOnKeys)
              }
              return captured.ack
            }
            const auth = await dispatchAuthTool(name, args, { variantId, mcpClient: generatorMcpClient! })
            if (auth !== null) return auth
            return `Unknown tool: ${name}`
          },
          // Tool-level precondition on `generator_write_test` (step and
          // assertion-ratio rules + wrong-path guard). Defined here (not in
          // the additional tool handler) so it intercepts at the MCP-tool
          // layer ahead of the Playwright server's write — i.e. the
          // file is never written to disk when rejected. Threading
          // `testCase.file` in lets the precondition reject any write
          // call whose `fileName` arg disagrees with the planned path
          // (preventing the dual-write that produces duplicate
          // entries in the Playwright report).
          toolPreconditions: {
            generator_write_test: buildGeneratorWriteTestPrecondition(writeRejectionRecorder, testCase.file, { keepsAllChecks: testCase.keepsAllChecks === true }),
            // The pipeline already set this test up, so the chain doesn't
            // run twice (ADR 0041).
            // A repair may set the page up again to reach a step it
            // changed, except for a test its prerequisites set up.
            ...(setupGroup
              ? { generator_setup_page: (refusal => () => refusal)(repairing ? REPAIR_SETUP_PAGE_REFUSAL : SETUP_PAGE_REFUSAL) }
              : {}),
          },
          log: (level, msg, ...rest) => log(level, msg, ...rest),
          // A report that the app isn't there stops the loop like a cancel,
          // so the runner returns unsuccessful and no retry follows.
          isCancelled: () => appUnavailableReport.stopped() || ctx.isCancelled(),
          logLevel: (request.logLevel as LogLevel) || undefined,
          maxIterations: generatorMaxIterations,
          // Attach per-iteration generations to the run trace.
          // Parentage is set automatically by OTel context propagation
          // — the iteration spans pick up `agent:generator` as their
          // parent via `parentSpanId` from the active context at
          // `generateText` time, which is what langfuse-vercel reads
          // to build the observation tree.
          traceId: ctx.runId,
        })

        hideNow = (text) => generator.hide(text)
        diagnoseNow = (label, text) => generator.diagnose(label, text)
        // The corrective text quotes the script the last attempt wrote. The
        // model reads it; no log of this attempt does.
        if (correctiveAddendum) generator.doNotLog(correctiveAddendum)

        if (keptTest && teamCode === undefined) {
          const found = await teamCodeOf(testCase, generator.charsBeside() + userPromptFor(explore).length)
          teamCode = found ? teamCodeBlock(found) : null
        }
        const userPrompt = userPromptFor(explore, repairing)
        const attemptPrompt = correctiveAddendum
          ? `${correctiveAddendum}\n\n${userPrompt}`
          : userPrompt
        try {
          result = await generator.run(attemptPrompt, teamCode ? { unlogged: teamCode } : {})
        } catch (err) {
          if (!isSpendingRefusal(err)) throw err
          refusedToSpend = err
          result = { success: false, message: null, iterations: 0, stopReason: 'error', error: (err as Error).message }
        }
        if (result.failure === 'browserTimeout' && !ctx.isCancelled()) {
          tooSlow = new BrowserStepTooSlowError(generatorMcpClient!.stepTimeoutMs, { testName: testCase.name })
        }
        totalIterationsConsumed += result.iterations

        // Hard failure — a generator error is its own failure path and
        // falls through below. We only retry the two soft-defect shapes
        // (silent-done, typecheck failure).
        if (!result.success) break

        // A repair that wrote nothing ends the tries. Another attempt would
        // start over, and that is the try that explores the whole app and
        // then writes nothing.
        if (repairing && !(testCase.file && specHasContent())) {
          repairNotWritten = repairSummary
          logRunLine(log, 'warn', withTestRef(writeStoppedParts(testCase.name, 'repair-wrote-nothing'), writeLineRef(testCase)))
          break
        }
        repairing = false
        // Silent-done: the agent claimed success but wrote no spec.
        if (!(testCase.file && specHasContent())) {
          correctiveAddendum = SILENT_DONE_CORRECTIVE_ADDENDUM(attempt + 1, retryBudget)
          refusedBefore = undefined
          if (attempt < retryBudget) {
            logRunLine(log, 'warn', withTestRef(sentBackParts(testCase.name, { check: 'no-script', refused: writeRejectionRecorder.lastReason }, 'rewrite'), writeLineRef(testCase)))
          }
          continue
        }

        // Ensure `import { claimRow } from '...'` is
        // present if the LLM emitted `claimRow(...)` calls. Path is
        // computed mechanically from the spec's location (counting
        // depth under `tests/`), so the LLM doesn't have to guess
        // relative paths. Runs BEFORE the typecheck gate so a missing
        // import doesn't burn a retry. No-op when the spec doesn't
        // use the helper. Idempotent across retries — the import is
        // not added a second time if a prior attempt already added it
        // and the LLM kept it through a rewrite.
        // The deterministic source rewrites run through one
        // shared helper (`ensureHelperImports`, then the
        // planned-value parameterization). The healer calls the SAME
        // helper before it captures its output, so a heal can no longer
        // reintroduce a defect a transform exists to prevent. Order and
        // behavior are exactly the prior inline sequence: import first
        // (its `readData` import backs the swapped `data.<key>`
        // references), then parameterize, all before the gates so a
        // fixable hardcode is corrected on THIS attempt rather than
        // burning the retry budget on the identical contract violation.
        rewriteSpecOnDisk()

        // Typecheck gate. The spec is on disk — run `tsc
        // --noEmit` against the Playwright type definitions before
        // handoff. Type-invalid code (hallucinated/garbled APIs) passes
        // lint and only fails at runtime as a TypeError, wasting a
        // browser run and a heal LLM call. On failure we feed the
        // diagnostics back through THIS retry loop. After the budget is
        // exhausted we fall through to the executor as today — a
        // defense-in-depth gate, not a hard wall.
        const typeCheck = await typeCheckSpec(runDir, testCase.file)
        // The post-write contract (coverage, the data contract and, for a
        // test made from a team's own, its checks), INSIDE the retry loop,
        // so a fixable slip is fed back and re-attempted rather than
        // discarded terminally. Same budget and corrective-addendum
        // mechanism as the typecheck gate. The post-loop block remains the
        // authority that persists-or-fails; this only adds the retry. Unlike
        // a type error (which hands off to the executor when the budget is
        // spent), a contract violation that survives the budget falls
        // through and is FAILED there — a contract-breaking spec must
        // never run.
        const contract = contractOf()
        // Count only: a script step whose title names no plan step isn't
        // judged against one.
        if (contract.ok && contract.unjudgedSteps) log('debug', `${contract.unjudgedSteps} step(s) of ${testCase.file} match no plan step, so their checks weren't compared with one`)
        if (contract.ok && contract.keptOutcomes) log('debug', `Kept ${contract.keptOutcomes} check(s) of the team's own in ${testCase.file} as written, though they expect the opposite of their plan step`)
        // A value the typed-value rewrite couldn't swap, or a record
        // picked by a name in neither the plan nor Test Data, gets ONE
        // retry that names it, then the script is kept and the count
        // logged, never the values, which can be typed sign-in values:
        // retrying until it is gone can burn the whole budget.
        const outside = dataTestCaseId === undefined ? [] : findValuesOutsideTestData(readSpecAt(runDir, scriptPath) ?? '', {
          // A name the team's own code looks for is the plan's too.
          planText: teamCode ? `${planText}\n${teamCode}` : planText,
          knownValues: [
            ...[...(checkedDataFields ?? []), ...addedDataFields].flatMap(f => (f.value ? [f.value] : [])),
            ...Object.values(boundValues?.values ?? {}),
          ],
          secretValues,
        })
        const diagnosticsBlock = typeCheck.ok ? '' : formatTypeCheckDiagnostics(testCase.file, typeCheck.diagnostics)
        // Refused for the same plan checks as the try before, each the same
        // way: the reasons, given once already, changed nothing they are
        // about, so another try would cost a whole session for the same
        // refusal. Compared by `refusedFor`, never by the words, which quote
        // the script's code. The script stays on disk, so the check after the
        // loop refuses it and the test ends as when the budget runs out. A
        // type error is told on its own and may change the script, so its
        // tries go on.
        const refusedFor = !contract.ok && contract.refusedFor ? JSON.stringify(contract.refusedFor) : undefined
        const refusedAgain = refusedFor !== undefined && refusedFor === refusedBefore && typeCheck.ok
        refusedBefore = refusedFor
        if (refusedAgain && attempt < retryBudget) {
          logRunLine(log, 'warn', withTestRef(writeStoppedParts(testCase.name, 'same-checks'), writeLineRef(testCase)))
          break
        }
        // All of it at once: an attempt told of one kind of problem fixes
        // that one, and a script with three kinds used the whole budget.
        const addenda: string[] = []
        // A script that didn't keep the team's checks is repaired: the next
        // attempt gets it, read here, with every reason the check gave.
        // Hidden values are taken out first, as from any tool answer.
        const draft = !contract.ok && contract.refusedTeamChecks && attempt < retryBudget
          ? hideNow(readSpecAt(runDir, scriptPath) ?? '')
          : undefined
        // What sent this try back, said in one line once all are known.
        const sentBack: SentBackFor[] = []
        // The steps the line names. The proposed test is read once a line
        // needs it.
        const linesSteps = !typeCheck.ok || (!contract.ok && contract.teamChecks)
          ? sentBackStepsOf(testCase, await proposedForLines())
          : undefined
        const errorSteps = !typeCheck.ok ? linesSteps?.errors(readSpecAt(runDir, scriptPath) ?? '', typeCheck.diagnostics) : undefined
        if (attempt < retryBudget) {
          if (!typeCheck.ok) {
            // The count, and the steps the errors fall in: the compiler's
            // own words quote the script, so they go to the retry prompt and
            // never into the run log.
            sentBack.push({ check: 'types', errors: typeCheck.diagnostics.length, ...(errorSteps ? { steps: errorSteps } : {}) })
            addenda.push(TYPECHECK_CORRECTIVE_ADDENDUM(attempt + 1, retryBudget, diagnosticsBlock, draft !== undefined))
          }
          if (!contract.ok) {
            const teamChecks = linesSteps?.teamChecks(contract.teamChecks)
            sentBack.push({ check: 'contract', summary: contract.summary, ...(teamChecks ? { teamChecks } : {}) })
            addenda.push(CONTRACT_CORRECTIVE_ADDENDUM(attempt + 1, retryBudget, contract.error, draft))
            if (draft !== undefined && latestPlan) addenda.push(REPAIR_REPORT_ADDENDUM(latestPlan))
          }
          if (outside.length > 0 && !outsideRetried) {
            outsideRetried = true
            sentBack.push({ check: 'values', count: outside.length })
            addenda.push(OUTSIDE_TEST_DATA_CORRECTIVE_ADDENDUM(attempt + 1, retryBudget, outside, draft !== undefined))
          }
        }
        if (sentBack.length > 0) logRunLine(log, 'warn', withTestRef(sentBackParts(testCase.name, sentBack, draft !== undefined ? 'repair' : 'rewrite'), writeLineRef(testCase)))
        if (addenda.length > 0) {
          correctiveAddendum = addenda.join('\n\n')
          // Empty a spec the contract rejected so the next attempt starts
          // from a clean slate: if the agent then calls `done` without
          // writing a new file, the silent-done check fires instead of
          // silently re-evaluating (and possibly persisting) this stale,
          // contract-violating file. Any other stays on disk, so a retry
          // that writes nothing keeps it. Emptied, not just deleted: the
          // browser tool writes as the run's test user, who can't make the
          // file, so the server makes it again (`prepareSpecForTestCode`).
          if (!contract.ok) {
            try { fs.unlinkSync(scriptPath) } catch { /* best effort */ }
            prepareSpecForTestCode(runDir, testCase.file!, ctx.runUser)
          }
          repairing = draft !== undefined
          if (!contract.ok) repairSummary = contract.summary
          continue
        }
        if (typeCheck.ok) {
          if (contract.ok && outside.length > 0) {
            log('warn',
              `Kept ${testCase.file} for "${testCase.name}", though it still uses ${outside.length} value(s) ` +
              `that aren't in its plan or Test Data`)
          }
          break
        }
        // Budget exhausted with the spec still type-invalid. Log it and
        // let the spec fall through to the executor — the gate never
        // blocks an artifact, it only tries to improve it.
        // The count only: the compiler's own words quote the script.
        logRunLine(log, 'warn', withTestRef(stillNotCompilingParts(testCase.name, retryBudget, typeCheck.diagnostics.length, errorSteps), writeLineRef(testCase)))
        break
      }
      // Record the per-script token delta unconditionally — the
      // auditor only reads entries for scripts that actually
      // persisted, so a zero-token entry for a canceled case is
      // harmless.
      tokensByTestCaseId.set(
        testCase._id,
        deltaTokens(tokensBeforeGen, snapshotTokens(ctx.tokenTracker)),
      )
      durationMsByTestCaseId.set(testCase._id, elapsedMs(genStartedAtMs, Date.now()))

      // Blocked by its setup (ADR 0041): the reason is recorded already, and
      // nothing the model wrote is kept.
      if (setupBlocked) continue

      if (!result) {
        // Canceled before any attempt ran.
        continue
      }

      // Salvage decision: gate persistence on whether the spec is
      // actually on disk, not on the runner's exit flag. The agent may
      // have completed `generator_write_test` in its last iteration
      // before hitting the iteration cap (Phoenix trace evidence
      // showed result.success=false with stopReason=
      // 'max_iterations' AND a successfully-written spec on disk; the
      // old else branch discarded the artifact). File-on-disk is
      // the real contract; result.success is a signal about HOW the
      // runner stopped, not a verdict on the artifact's existence.
      // A spec written before the writer found a setup or error page is
      // not saved: it was written against that page, not the app.
      appUnavailable = appUnavailableReport.error() ?? undefined
      if (appUnavailable) {
        if (testCase.file && fs.existsSync(scriptPath)) fs.rmSync(scriptPath, { force: true })
      }
      const specWritten = !!(testCase.file && specHasContent())
      // A test whose script the check refused at the end: the one way such a
      // test fails, whether a script is on disk or a repair wrote none.
      const failedItsChecks = async (reason: string): Promise<void> => {
        await checkpoint.checkpoint({
          runId: ctx.runId, workspaceId: ctx.workspaceId, applicationId: request.applicationId, variantId,
          phase: 'generating', testCaseId: testCase._id, status: 'failed',
          data: { error: reason },
        })
        ctx.hintTracker.recordFailure({
          phase: 'generation',
          error: reason,
          testName: testCase.name,
        })
        logRunLine(log, 'warn', withTestRef(refusedNotWrittenParts(testCase.name, reason), writeLineRef(testCase)))
        generationFailed.push({ name: testCase.name, reason })
      }
      // The empty file the server made for the browser tool goes again
      // when nothing was written into it.
      if (!specWritten && testCase.file) fs.rmSync(scriptPath, { force: true })

      if (!specWritten && repairNotWritten !== undefined) {
        // A repair that wrote nothing: the test ends as a script the check
        // still refuses at the end does, not as a silent done, so it isn't
        // blocked from the next run.
        await failedItsChecks(`${repairNotWritten}. ${REPAIR_NOT_WRITTEN}`)
      } else if (!specWritten) {
        // TEMP DIAGNOSTIC — investigating the case where the MCP tool
        // logs "Test written to <path>" but the salvage check finds
        // nothing on disk at the seemingly-identical path. Remove once
        // root cause is identified. Logs the exact path being checked,
        // testCase.file as stored, runner exit state, and a directory
        // listing of scriptPath's parent so we can see what IS on disk.
        //
        // Narrowed to `result.success`: the shape being hunted is
        // the runner reporting success with nothing written. It had fired
        // six times and every one was an ordinary hard failure — a
        // provider error, a hit iteration cap — whose cause is already on
        // the line above it. That is noise on a path we understand, and
        // it made the diagnostic look like it had found something when it
        // had not.
        if (result.success) try {
          const parent = scriptPath ? path.dirname(scriptPath) : runDir
          const parentExists = fs.existsSync(parent)
          const siblings = parentExists ? fs.readdirSync(parent) : []
          log('debug',
            `[salvage-diag] testCase.file=${JSON.stringify(testCase.file)} ` +
            `scriptPath=${JSON.stringify(scriptPath)} existsSync=false ` +
            `runDirExists=${fs.existsSync(runDir)} parent=${JSON.stringify(parent)} ` +
            `parentExists=${parentExists} parentEntries=${JSON.stringify(siblings)} ` +
            `result.success=${result.success} result.stopReason=${JSON.stringify(result.stopReason)}`
          )
        } catch (diagErr: any) {
          log('debug', `[salvage-diag] failed: ${diagErr?.message ?? diagErr}`)
        }


        // No artifact — distinguish silent-done (success but no file)
        // from hard failure for clearer run-summary remediation.
        if (result.success) {
          // Silent-done. Prefer the assertion-ratio / missing-step
          // rejection reason when the precondition
          // fired on the last attempt. Otherwise fall back to the
          // generic silent-done message. The two reasons are distinct
          // enough that the run summary can drive different
          // remediations off them.
          const reason = writeRejectionRecorder.lastReason
            ? `${writeRejectionRecorder.lastReason} (after ${attempt - 1} attempt(s))`
            : `Generator called done without producing a spec file after ${attempt - 1} attempt(s)`
          log('debug', `${reason}: ${testCase.file ?? '<no file path>'}`)
          logRunLine(log, 'error', { stage: 'write', result: 'not-written', test: testCase.name, said: [writeRejectionRecorder.lastReason ? `${writeRejectionRecorder.lastReason.trim().replace(/\.$/, '')}, after ${countSaid(attempt - 1, 'try', 'tries')}` : `the writer finished without writing a script, after ${countSaid(attempt - 1, 'try', 'tries')}`] })
          generationFailed.push({ name: testCase.name, reason })
          if (testCase.type === 'fixture' || providesState(testCase)) fixtureFailureReasons.set(testCase._id, { name: testCase.name, reason })
          await checkpoint.checkpoint({
            runId: ctx.runId, workspaceId: ctx.workspaceId, applicationId: request.applicationId, variantId,
            phase: 'generating', testCaseId: testCase._id, status: 'failed',
            data: { error: reason },
          })
          // Independently mark the TestCase doc 'blocked' with the
          // failure reason. The checkpoint handler increments attempts
          // and only blocks at MAX_GENERATION_ATTEMPTS; for this
          // silent-done failure we've already retried in-loop, so the
          // case is definitively lost for this run regardless of the
          // cross-run attempt counter — record that fact on the doc so
          // the run summary can see it.
          try { await testCaseRepo.markBlocked(testCase._id, reason, 'generation') } catch (err: any) {
            log('debug', `Failed to mark test case blocked: ${err?.message ?? err}`)
          }
        } else if (refusedToSpend) {
          // Not this test's failure: no failed checkpoint, which would count
          // toward blocking the test, and no hint learned from a billing
          // message. The run stops right after this test.
          logRunLine(log, 'warn', { stage: 'write', result: 'limit', test: testCase.name, said: ['stopped before it was written: the account may not spend'] })
        } else if (tooSlow) {
          // Not this test's failure either: the site was slow. Nothing that
          // would block the test or teach a hint. The run stops right after.
          logRunLine(log, 'warn', { stage: 'write', result: 'stopped', test: testCase.name, said: ['stopped before it was written', tooSlow.message.trim().replace(/\.$/, '')] })
        } else if (appUnavailable) {
          // Not this test's failure: the app wasn't there. Nothing that
          // would block the test or teach a hint. The run stops right after.
          logRunLine(log, 'warn', { stage: 'write', result: 'app-down', test: testCase.name, said: ['stopped before it was written', appUnavailable.message.trim().replace(/\.$/, '')] })
        } else {
          // Hard failure with no artifact (max_iterations before any
          // write, or runner error).
          const errorMsg = result.stopReason === 'max_iterations'
            ? generatorOutOfStepsReason(generatorMaxIterations)
            : result.error || result.stopReason || 'Unknown error'
          await checkpoint.checkpoint({
            runId: ctx.runId, workspaceId: ctx.workspaceId, applicationId: request.applicationId, variantId,
            phase: 'generating', testCaseId: testCase._id, status: 'failed',
            data: { error: errorMsg },
          })
          ctx.hintTracker.recordFailure({ phase: 'generation', error: errorMsg, testName: testCase.name })
          log('debug', `Failed to generate ${testCase.name}: ${errorMsg}`)
          logRunLine(log, 'warn', { stage: 'write', result: 'not-written', test: testCase.name, said: [result.stopReason === 'max_iterations' ? errorMsg.trim().replace(/\.$/, '') : 'the writer stopped before it wrote a script', 'run it again'] })
          generationFailed.push({ name: testCase.name, reason: errorMsg })
          if (testCase.type === 'fixture' || providesState(testCase)) fixtureFailureReasons.set(testCase._id, { name: testCase.name, reason: errorMsg })
        }
      } else {
        // Spec on disk — validate and persist regardless of result.success.
        if (!result.success) {
          const stopHint = result.stopReason ?? result.error ?? 'unknown'
          log('debug', `Generator stopped (${stopHint}) but ${testCase.file} was written; salvaging.`)
          // The attempt loop stopped before its rewrite, so run it here,
          // before the contract check and before the script is read to save.
          rewriteSpecOnDisk()
        }

        // Defense-in-depth cleanup paired with the wrong-path
        // precondition above. The precondition normally stops a
        // dual-write at the tool layer, but if anything slipped past
        // it (e.g., the LLM wrote to a path that looks the same after
        // normalization but actually isn't), this sweep removes any
        // unexpected `*.spec.ts` that landed in `tests/` during this
        // iteration so Playwright doesn't run a stale duplicate.
        removeStraySpecsAfterSuccess(testsDir, scriptPath, specFilesBefore, log, runDir)

        let testResult: { passed: boolean; error?: string }
        let scriptCode = ''
        // The post-write contract verdict (coverage + the unified
        // data-contract), via the single source of truth shared with
        // the in-loop corrective retry above. Reaching here with a
        // violation means the spec STILL breaks the contract after the
        // retry budget — terminal: discard it so the executor never runs a
        // contract-breaking spec. (`evaluateSpecContract` enforces both the
        // retired-helper guards and the positive rule that a
        // test with planned data fields must read them via `data.<key>`
        // rather than hardcode a planned value. Fixtures carry none.)
        const contract = contractOf()
        if (!contract.ok) {
          // Its line comes with the refusal below (`failedItsChecks`).
          try { fs.unlinkSync(scriptPath) } catch { /* best effort */ }
          testResult = { passed: false, error: contract.summary }
        } else {
          const rawScriptCode = readSpecAt(runDir, scriptPath) ?? ''
          log('debug', `Generated: ${testCase.file}`)
          testResult = { passed: true }
          scriptCode = ensureProvenanceHeader(rawScriptCode, testCase._id)
          if (scriptCode !== rawScriptCode) {
            writeSpecIn(runDir, testCase.file!, testCase.name, scriptCode)
            prepareSpecForTestCode(runDir, testCase.file!, ctx.runUser)
          }
        }

        // The writer says it could not see some steps working in the app,
        // so the checks it wrote for them are guesses. Don't keep a test
        // that will fail on something nobody saw: discard the spec, and
        // send the suggestion back with the writer's reason so the person
        // can change its steps. Read from the writer's own exploration
        // report, not from a Playwright run, which has not happened yet.
        // Checked whether or not the spec also failed its contract: either
        // way it is not kept, and the person should get the writer's reason.
        const notSeen = notSeenInRefusedReport.length > 0 ? notSeenInRefusedReport : itemsNotSeenWorking(latestPlan, handOnKeys)
        if (notSeen.length > 0) {
          await sendBackNotSeenWorking({
            testCase, notSeen, hadScript: allExistingTestCaseIds.has(testCase._id),
            scriptPath, runId: ctx.runId, log,
          })
          generationFailed.push({ name: testCase.name, reason: `couldn't see ${notSeen.length} step(s) working; not saved` })
        } else if (testResult.passed) {
          await checkpoint.checkpoint({
            runId: ctx.runId, workspaceId: ctx.workspaceId, applicationId: request.applicationId, variantId,
            phase: 'generating', testCaseId: testCase._id, status: 'completed',
            // `generatedByModel`: the resolved per-agent model
            // for this run's generator. Flows through CheckpointData
            // → GeneratingHandler → ScriptRepoWrapper → upsertByTestCase
            // so the TestScript carries model attribution; the auditor
            // copies it onto runScore for the model-comparison surface.
            data: { scriptCode, scriptFile: testCase.file, generatedByModel: generatorConfig.model },
          })
          scriptsGenerated++
          // A test now exists for this suggestion, so an earlier reason
          // for not writing one no longer applies.
          if (testCase.candidateTestId) {
            await candidateTestRepo.clearWriteProblem(testCase.candidateTestId).catch((err: any) => {
              log('debug', `Failed to clear the earlier write problem for ${testCase.name}: ${err?.message ?? err}`)
            })
          }
          // Recorded at the same point as the counter above, so
          // "how many scripts this run wrote" and "which cases they were"
          // can never disagree.
          writtenTestCaseIds.push(testCase._id)
          if (testCase.file) writtenFileByTestCaseId[testCase._id] = testCase.file
          if (keptTest) teamTests.push({ name: testCase.name, checks: checkStepsOf(keptTest).length, sometimes: checksMadeSometimes(keptTest, scriptCode) })
          logRunLine(log, 'info', { stage: 'write', result: 'done', test: testCase.name, said: ['wrote its script'] })

          // Write the generation-context snapshot (per-assertion
          // input provenance). Best-effort: a failure here does not roll
          // back the spec emission.
          //
          // Input-row provenance is empty for now. Its only
          // source was the legacy embedded per-test-case row (via the
          // retired `resolve`); the unified TestDataSet equivalent is
          // left to a later auditor realignment. Until
          // then `deriveAssertionInputContext` runs on no rows and adds
          // no patches — a quality-signal gap, not a correctness break.
          await captureGenerationContext({
            planId: planForOrphans?._id ?? null,
            testCaseId: testCase._id,
            testCaseName: testCase.name,
            workspaceId: ctx.workspaceId,
            variantId,
            mcpSteps: testCase.mcpSteps,
            inputRows: [],
            log,
          })

          // Auto-create Test Data on first generation, or
          // stamp a pending diff on regeneration with a shifted
          // field shape. Best-effort: a failure here doesn't roll
          // back the spec emission. This is the sole Test Data
          // provisioning path now — the `TEST_DATA_UNIFY_ENABLED` gate
          // and the legacy embedded surface it guarded were removed.
          // The script id needed here is the persisted TestScript._id,
          // which the checkpoint pipeline computes from (variantId, testCaseId)
          // and stamps on the row. The auto-create hook re-resolves
          // it via the testScripts repository inside.
          //
          // Fields found while writing go on the plan first, the ones the
          // saved script reads, so provisioning gives each a column like
          // any planned field. A failed save is logged and leaves the
          // script as written; the next write of the test adds them again.
          if (checkedOnly.length > 0) {
            try {
              const gone = await testCaseRepo.removePlannedDataFields(testCase._id, checkedOnly)
              if (gone.length > 0) log('debug', `Took ${gone.length} Test Data field(s) only its checks name off "${testCase.name}": ${gone.join(', ')}`)
            } catch (err: any) {
              log('debug', `Could not take the Test Data fields only its checks name off "${testCase.name}": ${err?.message ?? err}`)
            }
          }
          const savedAddedFields = addedFieldsReadBy(scriptCode, addedDataFields, testCase.plannedDataFields)
          if (savedAddedFields.length > 0) {
            try {
              const recorded = await testCaseRepo.addPlannedDataFields(testCase._id, savedAddedFields)
              if (recorded.length > 0) logRunLine(log, 'info', { stage: 'write', result: 'done', test: testCase.name, said: [`saved ${countSaid(recorded.length, 'Test Data field')} found while writing it`] })
            } catch (err: any) {
              log('debug', `Could not save the Test Data fields found while writing "${testCase.name}": ${err?.message ?? err}`)
            }
          }
          try {
            // Not for a sign-in or setup step: a run gives it no Test Data.
            const persistedScript = dataTestCaseId !== undefined ? await testScriptRepo.findByTestCaseId(testCase._id) : null
            if (persistedScript) {
              await autoCreateOrDiffTestData({
                workspaceId: ctx.workspaceId,
                scriptId: persistedScript._id,
                // Stable binding identity — the binding
                // is keyed on the test, not the content-hash scriptId,
                // so regeneration reuses the one binding + Set.
                testCaseId: testCase._id,
                testCaseName: testCase.name,
                // The only source of the Set's columns + seeds: the
                // plan's fields, with those found while writing, so each
                // gets its column.
                plannedDataFields: [...(testCase.plannedDataFields ?? []), ...savedAddedFields],
                // The picked Set this test reads: provisioning links the
                // test to it instead of making a Set.
                ...(chosenSet ? { chosenSet } : {}),
                // Stamp the owning variant + app so the Test Data
                // catalog can filter to this app/variant's Sets.
                variantId,
                applicationId: request.applicationId,
                // Generator runs in a pipeline; no logged-in user owns
                // the auto-create. Stamp 'system' so the audit /
                // creator field reads consistently — the operator can
                // see who really created the Set via the audit log if
                // they need to (the auto-create row carries the runId).
                createdBy: SYSTEM_SET_CREATOR,
                log,
              })
            }
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err)
            log('debug', `Test Data auto-create skipped: ${message}`)
          }

          // Collect what the generator noticed. It does NOT store any
          // of it — these are observations handed to the
          // analyzer after Playwright verification, and the analyzer
          // decides which become lessons. The generator used to write
          // them straight to the corpus, past the per-test cap and
          // past the judge, and 594 of the 617 notes it filed that way
          // were never adopted by any agent.
          try {
            const doneResult = JSON.parse(result.message || '{}')
            // The writer's summary isn't logged: it's the AI's own text, which
            // can repeat or reword a value the run log must not show.
            const reported: GeneratorLearning[] = []
            if (doneResult.learnings?.length > 0) reported.push(...doneResult.learnings)
            if (doneResult.selectorLearnings?.length > 0) {
              for (const sl of doneResult.selectorLearnings) {
                reported.push({
                  category: 'selector', description: sl.note || `Selector for ${sl.element}`,
                  element: sl.element, selector: sl.selector, antipattern: sl.antipattern,
                })
              }
            }
            observations = reported
            if (reported.length > 0) {
              log('debug', `Generator reported ${reported.length} observation(s) from "${testCase.name}" for the analyzer to judge`)
            }
          } catch { /* observations are optional */ }
        } else {
          await failedItsChecks(testResult.error || 'Generator output failed validation')
        }
      }
    } finally {
      await generatorMcpClient?.close().catch((err: any) => {
        log('debug', `MCP client close failed for ${testCase.name}: ${err?.message ?? err}`)
      })
    }

    if (refusedToSpend || tooSlow || appUnavailable) sayTeamTests()
    if (refusedToSpend) throw refusedToSpend
    if (tooSlow) throw tooSlow
    if (appUnavailable) throw appUnavailable

    // Mid-run hint extraction. Drain failures recorded during this
    // test case, extract candidates, persist via the unified policy
    // layer. Lets later test cases in the same run benefit from this
    // case's novel failures before end-of-pipeline extraction. The
    // tracker's dedup set persists across drains, so identical errors
    // from later iterations don't re-queue. (Pre-AI-SDK there was an
    // `if (ctx.llmClient)` guard here; the `extractFromFailures` path
    // now goes through `callLlm` and doesn't need a client injection.)
    {
      // Filtered after the evidence loads: a limit can show only in the
      // page snapshot or the network log.
      const pending = dropRateLimitedFailures(
        ctx.hintTracker.drainPending().map(f => ({
          ...f,
          ...loadFailureGrounding({ runDir, file: f.file, testName: f.testName, ...(f.artifacts ? { artifacts: f.artifacts } : {}) }),
        })),
        test => logRunLine(log, 'warn', rateLimitedParts('write', test)),
      )
      if (pending.length > 0 && extractorConfig) {
        // Two-level phase→agent hierarchy: this mid-run extractor
        // call is a first-class `agent:extractor` span nested inside
        // the active `phase:generation` (sibling of `agent:generator`,
        // both children of the same phase span). The `kind: 'gen-hints'`
        // metadata distinguishes it from the residual-hints extractor
        // the orchestrator opens at the closing beat of `phase:healing`.
        // There will be one `agent:extractor { kind: 'gen-hints' }`
        // span per test case that produced pending failures.
        // (Future: `kind: 'heal-hints'` for mid-run extraction inside
        // the healing phase — tracked separately.)
        //
        // Sibling-shape preservation: this code runs inside the
        // `otelContext.with(agentSpanCtx, ...)` wrap above, so a naive
        // `startAgentSpan` call here would parent the extractor to
        // `agent:generator`. The locked design is sibling-not-child, so
        // we re-enter `phaseCtx` (captured at function entry, before
        // `startAgentSpan` opened `agent:generator`) just for the
        // `startAgentSpan` call — its `startSpan` reads the active OTel
        // context to derive `parentSpanId`, so re-entering `phaseCtx`
        // makes `phase:generation` the parent. The body of the extractor
        // then re-enters `extractorCtx` so the LLM call inside attaches
        // under the extractor span (not under the phase).
        const extractorStarted = otelContext.with(phaseCtx, () =>
          getProvider().startAgentSpan({
            agent: 'extractor',
            metadata: { kind: 'gen-hints' },
          }),
        )
        const { span: extractorSpan, ctx: extractorCtx } = extractorStarted
        let extractorSuccess = false
        let extractorError: string | undefined
        const extractorStartDate = new Date()
        try {
         await otelContext.with(extractorCtx, async () => {
          // Gate failure screenshots on the extractor model's image
          // capability (cached lookup). A text-only model gets text only.
          const extractorImageInput = (await getModelCapabilities(extractorConfig.model)).imageInput
          const extracted = await extractFromFailures(pending, {
            appName: ctx.applicationName || request.applicationId,
            orgId: ctx.orgId,
            // variantId scopes the pre-extraction
            // analyzer-context retrieval to this variant. Same
            // `variantId` the in-loop `upsertHints` calls use — the
            // "do not restate" set and the persist target are
            // guaranteed-consistent.
            variantId,
            // Mid-run extraction inside the generator phase loop —
            // collapses to `agent:extractor:gen-hints` as the AI SDK
            // telemetry label. Matches the `kind: 'gen-hints'`
            // metadata tag on the surrounding `agent:extractor` span.
            kind: 'gen-hints',
            // Per-agent model + temperature. Resolved once
            // above; both mid-run and end-of-pipeline extractor calls
            // see the same config because they're the same agent
            // semantically — the user shouldn't have to specify
            // `extractor` twice. (If we ever want different config for
            // mid-run vs residual extraction, that's a kind-level
            // override on top of this, not a request-level fork.)
            config: extractorConfig,
            imageInputSupported: extractorImageInput,
            applicationContext: {
              applicationDomain: ctx.applicationDomain,
              applicationUsageContext: ctx.applicationUsageContext,
            },
            agentPromptText: ctx.agentPromptText,
            log: (level, msg, ...rest) => log(level, msg, ...rest),
            // Attach extractor generations under the run trace.
            // Parentage is set automatically by OTel context propagation
            // — the LLM call inside `extractFromFailures` fires while the
            // active context is `agent:extractor`, so langfuse-vercel
            // reads that span's id as `parentSpanId` and nests the
            // generation correctly.
            traceId: ctx.runId,
            // Meter the extractor's calls, its judge and its embedding to
            // this run, like the hint save below.
            usageSink: ctx.tokenTracker.asUsageSink(),
          })
          // Learning that didn't happen says so, once a run, in fixed words.
          if (extracted.failedWith !== undefined) logRunLineOnce(log, 'warn', learningSkippedParts(skippedWhyOf(extracted.failedWith), extracted.candidates.length > 0))
          if (extracted.candidates.length > 0) {
            // Group by sourceTestName so per-test provenance reaches
            // the persisted hint doc — same shape as the orchestrator's
            // end-of-pipeline upsert. Mid-run drains typically have a
            // single group (this test case's failures), but the grouping
            // is preserved for the rare case where dedup ordering left a
            // queued item with a different testName.
            const groups = groupBySourceTest(extracted.candidates)
            let inserted = 0
            for (const [sourceTestName, candidates] of groups) {
              const r = await upsertHints({
                workspaceId: ctx.workspaceId, variantId, runId: ctx.runId,
                // What taught it, not who wrote it. This drain reads failures.
                source: 'failure-analysis', sourceTestName, applicationId: request.applicationId,
                candidates, log: (level, msg, ...rest) => log(level, msg, ...rest),
                // Meter the embeds these hints trigger. `AgentContext`
                // carries the run's tracker rather than a sink, so this is the
                // same accessor the planner and the orchestrator use.
                usageSink: ctx.tokenTracker.asUsageSink(),
              })
              inserted += r.inserted
            }
            if (inserted > 0) log('debug', `Mid-run: extracted ${inserted} new hint(s) from "${testCase.name}"`)
          }
          // Write the extractor's AgentExecution row so the
          // analyzer's reasoning + prompt/model provenance lands on the
          // run's BI rollup. Same (runId,
          // agent='extractor') unique key as the orchestrator's residual
          // call below — the LAST upsert per run wins, which means the
          // residual flush (end of healing phase) overwrites these
          // mid-run writes on a complete run. The mid-run writes still
          // matter for runs that abort BEFORE residual flush fires:
          // they keep the BI row populated with whatever the last
          // mid-run extraction captured. `agent: 'extractor'` is in
          // the BI model's enum; `stage` stays undefined (stage is
          // auditor-only).
          if (extracted.executionRecord) {
            await recordAgentExecution({
              ctx: {
                runId: ctx.runId,
                workspaceId: ctx.workspaceId,
                applicationId: request.applicationId,
                variantId,
                // Generator phase only runs in discovery mode (replay
                // skips the generator entirely), so runType is
                // unconditionally 'discovery' here.
                runType: 'discovery',
                isResume: Boolean(request.resumeMode),
                request: {
                  aiInstructions: request.aiInstructions,
                  additionalInstructions: request.additionalInstructions,
                },
                span: extractorSpan,
                startedAt: extractorStartDate,
                endedAt: new Date(),
              },
              agent: 'extractor',
              payload: extracted.executionRecord,
              log: (level, msg, ...rest) => log(level, msg, ...rest),
            })
          }
          extractorSuccess = true
         })
        } catch (err) {
          extractorError = err instanceof Error ? err.message : String(err)
          logRunLineOnce(log, 'warn', learningSkippedParts(skippedWhyOf(err)))
        } finally {
          endAndRecordAgentSpan(extractorStarted, 'extractor', {
            success: extractorSuccess,
            ...(extractorError ? { error: extractorError } : {}),
          }, ctx.tokenTracker)
        }
      }
    }

    // Record per-test plan for end-of-phase extraction. Pushed
    // unconditionally so the count of attempts matches the count of
    // testCases processed in this run. `agentEmittedPlan` is
    // `undefined` when the agent didn't call `update_plan`. The
    // canonical `plan` field gets populated by the orchestrator after
    // the post-loop Playwright run; pre-canonicalization it stays
    // undefined. The extractor reads `plan` (canonical) and skips
    // attempts without one — no plan, no verified items, no signal
    // to extract (generator side has no diff-based fallback analogous
    // to the heal-side legacy path).
    generatorAttempts.push({
      file: testCase.file ?? '',
      testName: testCase.name,
      testCaseId: testCase._id,
      ...(latestPlan ? { agentEmittedPlan: latestPlan } : {}),
      ...(observations.length > 0 ? { observations } : {}),
    })

    const progressPct = 30 + Math.round((scriptsGenerated / testCasesToGenerate.length) * 20)
    progress.progress = progressPct
    ctx.onProgress(progress)
  }
  progress.currentTest = undefined
  ctx.onProgress(progress)

  log('debug', `Generator produced ${scriptsGenerated}/${testCasesToGenerate.length} test scripts (${skippedExisting} with existing scripts, ${awaitingNotAlreadyListed.length} added from plan)`)
  // The stage's last line, in fixed words: each test in this pass was
  // written, or not, by the write loop or a preflight that stopped it.
  logRunLine(log, 'info', writeDoneParts(scriptsGenerated, writingTotal, new Set([...generationFailed, ...generationFailedPreflight].map(g => g.name)).size))
  writeOpen = undefined
  sayTeamTests()
  if (generationFailed.length > 0) {
    log('debug', `${generationFailed.length} test case(s) failed generation: ${generationFailed.map(g => g.name).join(', ')}`)
  }

  // End-of-phase plan-driven hint extraction moved to a
  // separate orchestrator step that runs AFTER the post-loop Playwright
  // run — see `runPostVerifyGeneratorHintExtraction` below. Before that,
  // this block extracted against the agent's self-claimed `'verified'`
  // items, which captured MCP-during-exploration observation but NOT the
  // end-to-end Playwright outcome on the assembled spec (they can
  // disagree on flaky tests, state-leakage, timing). Moving extraction
  // post-Playwright centralizes verification authority in the verifier
  // and grounds extracted hints in actual run truth. The orchestrator
  // takes `result.generatorAttempts` and threads it through the verifier
  // + extraction sequence after `runPlaywright` completes.

  if (totalHintsAdded > 0) log('debug', `Captured ${totalHintsAdded} new hint(s) from mid-run failure extraction`)
  // Merge preflight failures into the loop's failures so the run
  // report surfaces both. Preflight cases never reached the MCP, so
  // they're absent from `generationFailed` collected inside the loop.
  // Patch the accumulated iteration total onto the execution record
  // (the record was initialized on first iteration with 0; tests +
  // retries accumulated into `totalIterationsConsumed` in the loop).
  if (executionRecord) executionRecord.iterationsConsumed = totalIterationsConsumed
  return {
    scriptsGenerated,
    generationFailed: [...generationFailedPreflight, ...generationFailed],
    executionRecord,
    tokensByTestCaseId,
    durationMsByTestCaseId,
    writtenTestCaseIds,
    writtenFileByTestCaseId,
    setupBlockedTestCaseIds,
    generatorAttempts,
  }
  })
 } finally {
  // Writing that stopped on an error, such as a spending refusal or the app
  // going down, still ends its stage. The lines before it say why.
  if (writeOpen) logRunLine(ctx.log, 'warn', writeEndedEarlyParts(scriptsGenerated, writeOpen.total))
  // Per-case failures are recorded inside the loop via ctx.hintTracker
  // and surfaced in the run summary; no outer catch propagates here, so
  // the agent as a whole is "ran cleanly" even when scriptsGenerated=0
  // (e.g. all test cases already had scripts → early return).
  endAndRecordAgentSpan(agentStarted, 'generator', {
    success: true,
    output: { scriptsGenerated, hintsAdded: totalHintsAdded, generationFailed: generationFailed.length },
  }, ctx.tokenTracker)
 }
}

/* ── Post-verify generator hint extraction ──────────────────────────── */

/** Context the orchestrator threads to the post-verify extractor. Mirrors
 * what the old inline extraction block consumed from `AgentContext`;
 * pulled out as a named shape so the orchestrator's call site is explicit
 * about everything the extractor needs. */
export interface PostVerifyGeneratorExtractionContext {
  runId: string
  workspaceId: string
  /** Who pays for the extractor's calls: the run's organization. */
  orgId: string
  applicationId: string
  variantId: string
  applicationName?: string
  applicationDomain?: string
  applicationUsageContext?: string
  agentPromptText?: string
  request: TestRunRequest
  /** Run org's effective per-agent model selection — threaded
   * to `resolveAgentConfig('extractor', request, orgAgentModels)` so the
   * post-verify extractor honors the run org's `'org'` model tier. */
  orgAgentModels?: IAgentModelDefaults
  /** The run's `TokenTracker` as a usage sink — threaded
   * from the orchestrator so the mid-run gen-hints extraction's spend
   * lands in `RunMetrics`. */
  usageSink?: import('@server/infrastructure/llm/usageSink.js').LlmUsageSink
  /** The same run tracker the `usageSink` above is derived from, for
   * recording how long the extractor ran. Both are present
   * because they serve different layers: the sink is the port the LLM
   * gate persists through (infrastructure must not see a tracker),
   * while the duration is recorded from here, in the application
   * layer, on span close. */
  tokenTracker?: TokenTracker
  /** The run's trace, so the extractor span starts under the run's top
   * span. It runs after generation, outside any phase, and nothing makes
   * the run span the active context; without this it starts a trace of
   * its own. */
  runTrace?: TraceHandle | null
  log: LogFn
}

/** Result surfaced to the orchestrator. `hintsAdded` is the count of hints
 * inserted across all `upsertHints` group commits; `attemptsVerified` is
 * the count of attempts whose canonical plan was successfully materialized
 * (attempts with no agent-emitted plan are skipped silently and don't count
 * toward this number). */
export interface PostVerifyGeneratorExtractionResult {
  hintsAdded: number
  attemptsVerified: number
}

/**
 * Verifier + extraction pass over the generator's per-test attempts, run
 * by the orchestrator AFTER `runPlaywright` so the verifier has actual
 * end-to-end test outcomes to ratify each agent-emitted plan against.
 * This used to live inside `runGeneratorPhase` and run against the
 * agent's self-claimed `'verified'` items — see the comment block where
 * the inline extraction USED to live for why that drifted from canonical
 * truth.
 *
 * For each attempt with an `agentEmittedPlan`, calls
 * `materializeCanonicalPlan` to rewrite `'tried'` items to canonical
 * `'verified'` or `'failed'` based on the Playwright result for that
 * attempt's `testName`. The canonical plan goes on `attempt.plan`; the
 * existing `extractFromGenerationPlans` then processes only attempts
 * whose canonical plan carries at least one `'verified'` item. Hints
 * are upserted via the same path the inline version used; AgentExecution
 * is recorded once for the batched extractor call.
 *
 * Best-effort posture matches the old inline version: verifier
 * exceptions on individual attempts are logged and the attempt is
 * skipped (extraction continues for the others). LLM/extraction failures
 * are caught at the outer level and surfaced as a warn log; the
 * extractor span is marked failed for observability.
 */
export async function runPostVerifyGeneratorHintExtraction(
  attempts: GeneratorAttempt[],
  results: TestResult[],
  ctx: PostVerifyGeneratorExtractionContext,
): Promise<PostVerifyGeneratorExtractionResult> {
  if (attempts.length === 0) return { hintsAdded: 0, attemptsVerified: 0 }

  // Index Playwright results by test name so we can pre-check membership
  // cheaply per attempt.
  const resultsByName = new Map(results.map(r => [r.name, r]))

  // Canonicalize each attempt's plan. Mutates in-place; attempts the
  // verifier couldn't ratify keep `plan: undefined` and drop out of
  // extraction below. Two distinct skip cases:
  //
  //   1. No matching Playwright row for the attempt's test — typically
  //      means the generator produced no runnable script (silent done,
  //      generation error). The missing-script case is already captured
  //      via `generationFailed` in the orchestrator, so surfacing it
  //      again here as a verifier warning would be noise. Skip silently.
  //   2. The verifier itself throws `PlanVerifierError` AFTER finding a
  //      result — this is a true contract / transformer bug (the
  //      canonicalization produced an invalid plan). Warn-log it; that
  //      asymmetry preserves the verifier's contract as "if you call me
  //      with a matching result, the only reason I throw is a bug."
  let attemptsVerified = 0
  for (const attempt of attempts) {
    if (!attempt.agentEmittedPlan) continue
    if (!resultsByName.has(attempt.testName)) continue
    try {
      attempt.plan = materializeCanonicalPlan(
        { testName: attempt.testName, plan: attempt.agentEmittedPlan },
        results,
      )
      attemptsVerified++
    } catch (err) {
      if (err instanceof PlanVerifierError) {
        ctx.log('debug', `Plan verifier failed for generator attempt "${attempt.testName}": ${err.message}`)
        continue
      }
      throw err
    }
  }

  // Attempts with observations but no plan qualify too —
  // otherwise a test that passed cleanly would have nothing extracted
  // from it, which is exactly the case whose lessons used to be
  // written directly by the generator.
  const plansToExtract = attempts.filter(a => a.plan || (a.observations?.length ?? 0) > 0)
  if (plansToExtract.length === 0) return { hintsAdded: 0, attemptsVerified }

  const extractorConfig = learningConfigOrSkip(() => resolveAgentConfig('extractor', ctx.request, ctx.orgAgentModels), ctx.log)
  if (!extractorConfig) return { hintsAdded: 0, attemptsVerified }

  // Sibling-of-generator span pattern preserved across the move.
  // The old inline version parented this under `phase:generation`
  // via `phaseCtx` re-entry. Post-move the span is a direct child of the
  // run's top span — extraction is logically a step that follows
  // generation but uses post-Playwright ground truth, so a sibling of
  // `phase:generation` rather than a child is the correct shape. The run
  // is passed as `parent` explicitly: the run span is never the active
  // context, so leaving it out starts a separate trace.
  const extractorStarted = getProvider().startAgentSpan({
    agent: 'extractor',
    metadata: {
      kind: 'gen-hints',
      source: 'generation-plans',
      attempts: plansToExtract.length,
    },
    parent: ctx.runTrace,
  })
  const { span: extractorSpan, ctx: extractorCtx } = extractorStarted
  let extractorSuccess = false
  let extractorError: string | undefined
  let hintsAdded = 0
  /** Accepted by the analyzer and written in some form: inserted,
   * reinforced, or superseded. Distinct from `hintsAdded`, which counts
   * only new rows. */
  let kept = 0
  const extractorStartDate = new Date()
  try {
    await otelContext.with(extractorCtx, async () => {
      const extracted = await extractFromGenerationPlans(plansToExtract, {
        appName: ctx.applicationName || ctx.applicationId,
        orgId: ctx.orgId,
        variantId: ctx.variantId,
        kind: 'gen-hints',
        config: extractorConfig,
        applicationContext: {
          ...(ctx.applicationDomain !== undefined ? { applicationDomain: ctx.applicationDomain } : {}),
          ...(ctx.applicationUsageContext !== undefined ? { applicationUsageContext: ctx.applicationUsageContext } : {}),
        },
        ...(ctx.agentPromptText !== undefined ? { agentPromptText: ctx.agentPromptText } : {}),
        log: ctx.log,
        traceId: ctx.runId,
        // The run's tracker as the sink (threaded onto this
        // post-verify context from the orchestrator) so the mid-run
        // gen-hints extraction's spend lands in RunMetrics.
        usageSink: ctx.usageSink,
      })
      // Learning that didn't happen says so, in fixed words.
      if (extracted.failedWith !== undefined) logRunLineOnce(ctx.log, 'warn', learningSkippedParts(skippedWhyOf(extracted.failedWith), extracted.candidates.length > 0))
      if (extracted.candidates.length > 0) {
        // Partial-failure semantics preserved from the inline version:
        // each `upsertHints` group commits independently; a later group
        // throwing leaves earlier inserts persisted; `hintsAdded` only
        // counts groups that committed successfully.
        const groups = groupBySourceTest(extracted.candidates)
        for (const [sourceTestName, candidates] of groups) {
          const r = await upsertHints({
            workspaceId: ctx.workspaceId,
            variantId: ctx.variantId,
            runId: ctx.runId,
            // Post-verify: the artifact is a script that was written and passed,
            // plus whatever the generator reported noticing.
            source: 'generated-script',
            sourceTestName,
            applicationId: ctx.applicationId,
            candidates,
            log: ctx.log,
            // Meter the embeds these hints trigger.
            usageSink: ctx.usageSink,
          })
          hintsAdded += r.inserted
          // "Kept" is wider than "inserted". An observation the
          // analyzer accepted that reinforced or superseded an existing
          // lesson was kept; counting only inserts would report "kept 0"
          // for a run where every accepted observation matched something
          // already stored, which is the opposite of what happened.
          // `hintsAdded` keeps its own meaning — it feeds the return
          // value and the "new hint(s)" line, both of which mean new.
          kept += r.inserted + r.reinforced + r.superseded
        }
        if (hintsAdded > 0) {
          ctx.log('debug', `Post-verify: extracted ${hintsAdded} new hint(s) from ${plansToExtract.length} verifier-grounded generator plan(s)`)
        }
      }
      // Offered vs kept, so the run log answers "did the generator's
      // observations earn their place" without a database query.
      // Deliberately OUTSIDE the candidates branch: an offer
      // where the analyzer kept nothing is the case most worth seeing,
      // and it is exactly the case where that branch does not run.
      const offered = plansToExtract.reduce((n, a) => n + (a.observations?.length ?? 0), 0)
      if (offered > 0) {
        ctx.log('debug', `Post-verify: the generator offered ${offered} observation(s); the analyzer kept ${kept} as lesson(s)`)
      }
      if (extracted.executionRecord) {
        await recordAgentExecution({
          ctx: {
            runId: ctx.runId,
            workspaceId: ctx.workspaceId,
            applicationId: ctx.applicationId,
            variantId: ctx.variantId,
            runType: 'discovery',
            isResume: Boolean(ctx.request.resumeMode),
            request: {
              ...(ctx.request.aiInstructions !== undefined ? { aiInstructions: ctx.request.aiInstructions } : {}),
              ...(ctx.request.additionalInstructions !== undefined ? { additionalInstructions: ctx.request.additionalInstructions } : {}),
            },
            span: extractorSpan,
            startedAt: extractorStartDate,
            endedAt: new Date(),
          },
          agent: 'extractor',
          payload: extracted.executionRecord,
          log: ctx.log,
        })
      }
      extractorSuccess = true
    })
  } catch (err) {
    extractorError = err instanceof Error ? err.message : String(err)
    ctx.log('debug', `Post-verify generator extraction failed: ${extractorError}`)
    logRunLineOnce(ctx.log, 'warn', learningSkippedParts(skippedWhyOf(err)))
  } finally {
    endAndRecordAgentSpan(extractorStarted, 'extractor', {
      success: extractorSuccess,
      ...(extractorError ? { error: extractorError } : {}),
    }, ctx.tokenTracker)
  }
  return { hintsAdded, attemptsVerified }
}
