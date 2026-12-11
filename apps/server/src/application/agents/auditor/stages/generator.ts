/**
 * Generator-stage auditor.
 *
 * Fires at the end of the generator phase, after all TestScripts have
 * been persisted. For each script:
 *
 *   1. A deterministic anti-pattern scan runs server-side over
 *      the script's TypeScript AST, identifying `emptyAssertion`,
 *      `urlRegexOr`, `silentSkipGuard` and `wholePageVisible` occurrences.
 *   2. The LLM judge receives the script + the pre-scan results in its
 *      user prompt as authoritative facts, then scores robustness + the
 *      four contributing dimensions + a rationale.
 *   3. Per-dimension scores fan out to the scoring backend. Anti-pattern
 *      flag scores come from the detector (not the LLM); dimension
 *      scores come from the LLM.
 *
 * Best-effort. Each script is audited in its own try/catch so one
 * judge failure doesn't poison the rest of the batch; the outer
 * `auditGeneratorBatch` is itself wrapped in try/catch at the
 * orchestrator call site (defense in depth) but is designed never to
 * throw — the inner loop swallows + logs, and the helpers it depends
 * on (`runJudge`, `postScores`) return on error rather than rethrow.
 */
import { renderAssertion } from '@server/db/models/TestPlan.js'
import { z } from 'zod'
import type { ITestScript } from '@server/db/models/TestScript.js'
import type { TestRunRequest } from '@server/types/index.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import { parseAuditorEnabled } from '../config.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { runJudge, postScores, recordCanonicalWriteFailure, writeErrorName, type AuditorScore } from '../judge.js'
import { maskRecursive } from '@server/infrastructure/observability/redaction.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import {
  buildGeneratorJudgeSystemPrompt,
  buildGeneratorJudgeUserPrompt,
  DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT,
  type GeneratorJudgeDataFieldsInput,
} from './generator.prompt.js'
import { scanAntiPatterns, type AntiPatternScan } from '@server/application/scriptProcessing/antiPatterns.js'
import { extractTestBlocks } from './generator.prompt.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { getMetricsRepository, type RunScoreInput } from '@server/infrastructure/bi/index.js'
import { computeArtifactCostCents } from '@server/infrastructure/bi/pricing.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import { renderEvidenceComment } from '../evidenceComment.js'
import { slugifyTestName } from '../slug.js'
import { fetchAuditorPrompt } from '../promptFallback.js'
import { AUDIT_SCORE_SCHEMA, hasReadableScores } from '../schemas.js'
import { recordAgentExecution } from '@server/application/bi/agentExecutionHelpers.js'
import { trace as otelTrace } from '@opentelemetry/api'
import { countSaid, logRunLine, reviewScoresNotSavedParts } from '@server/application/pipeline/runLogLines.js'

/** Per-test audit record. Five
 * customer-style quality dimensions on a uniform 0–4 scale, with an
 * evidence-first structured-output schema that grounds the scores
 * before they're assigned. The anti-pattern flags (emptyAssertion etc.)
 * come from `scanAntiPatterns`, not the LLM, and the TQI composite is
 * computed server-side from the five leaves — neither appears in this
 * schema.
 *
 * Field naming mirrors the V&V split the prompt explains: evidence
 * fields named `<dimension>Evidence` ground exactly one dimension —
 * `behaviorEvidence` for the validation dimension (behaviorCorrectness),
 * `flakeEvidence` / `locatorEvidence` / `maintainabilityEvidence` for
 * three of the four verification dimensions. `strongestAssertion` is
 * shared between behaviorCorrectness and its sibling verification
 * dimension (assertionQuality) because the assertion text is the same
 * fact for both "right thing?" and "deep enough?".
 *
 * Ranges are encoded as `int().min(0).max(4)` uniformly so the histogram
 * bucketing in the scoring backend renders consistently across all
 * dimensions. `maintainabilityEvidence` is required-with-sentinel (model
 * writes `"none observed"` when nothing notable) so downstream parsing
 * sees a stable shape across providers regardless of optional-field
 * quirks. */
export const auditTestSchema = z.object({
  testName: z.string(),
  evidence: z.object({
    /** Context for all dimensions — the user flow the test exercises. */
    actionPerformed: z.string(),
    /** Grounds behaviorCorrectness (right thing?) + assertionQuality
     * (deep enough reach?). The assertion text is the load-bearing fact
     * for both the validation and primary-verification dimensions. */
    strongestAssertion: z.string(),
    /** Grounds behaviorCorrectness — the validation question. Does the
     * strongest assertion prove the claim the test name makes? */
    behaviorEvidence: z.string(),
    /** Grounds flakeResistance — verification against timing/state
     * nondeterminism. Locator fragility is graded separately. */
    flakeEvidence: z.string(),
    /** Grounds locatorStrategy — verification against DOM change. */
    locatorEvidence: z.string(),
    /** Grounds maintainability — verification of debug-friendliness
     * for the next engineer reading a failure. Required-with-sentinel
     * (`"none observed"` when nothing notable). */
    maintainabilityEvidence: z.string(),
  }),
  /** Validation: does the assertion target the right behavior? */
  behaviorCorrectness: AUDIT_SCORE_SCHEMA,
  /** Verification: how deep into the system does the strongest
   * assertion reach? */
  assertionQuality: AUDIT_SCORE_SCHEMA,
  /** Verification: how robust is the test against timing/state
   * nondeterminism? */
  flakeResistance: AUDIT_SCORE_SCHEMA,
  /** Verification: how robust are the locators against DOM change? */
  locatorStrategy: AUDIT_SCORE_SCHEMA,
  /** Verification: will a new engineer be able to diagnose a future
   * failure without re-running the test? */
  maintainability: AUDIT_SCORE_SCHEMA,
})

export const auditSchema = z.object({
  tests: z.array(auditTestSchema),
})

export type AuditTestResult = z.infer<typeof auditTestSchema>
export type AuditResult = z.infer<typeof auditSchema>

/** TQI weight table — primary (60%) + operational (20%) + hygiene (20%).
 * Encoded as integer percentages so `computeTqi` can do integer math
 * end-to-end (no floating-point drift across runtimes / providers).
 * Exported so the test asserts on the constants directly. */
/** The five scores each test of the answer must carry. */
const GENERATOR_SCORE_FIELDS = ['behaviorCorrectness', 'assertionQuality', 'flakeResistance', 'locatorStrategy', 'maintainability'] as const

export const TQI_WEIGHTS = {
  behaviorCorrectness: 30,
  assertionQuality: 30,
  flakeResistance: 20,
  locatorStrategy: 10,
  maintainability: 10,
} as const

/** Audit schema version stamped on every emitted score's trace so
 * longitudinal analysis can distinguish the older rubric (v1) from the
 * current one (v2).
 * Bump when the dimension set, ranges, or composite formula changes. */
export const AUDIT_SCHEMA_VERSION = 2

/** Compute the Test Quality Index from a per-test result. Weighted sum
 * of the five leaves, integer math throughout: weights are integer
 * percentages, inputs are integers 0–4, so the numerator is an integer
 * in [0, 400] and dividing by 4 (the per-leaf max) lands the result
 * in [0, 100] exactly before rounding. No floating-point drift. */
export function computeTqi(test: AuditTestResult): number {
  const numerator =
    TQI_WEIGHTS.behaviorCorrectness * test.behaviorCorrectness +
    TQI_WEIGHTS.assertionQuality * test.assertionQuality +
    TQI_WEIGHTS.flakeResistance * test.flakeResistance +
    TQI_WEIGHTS.locatorStrategy * test.locatorStrategy +
    TQI_WEIGHTS.maintainability * test.maintainability
  return Math.round(numerator / 4)
}

/** Score-name convention for Langfuse. One prefix per stage so Phase 2
 * auditors can register their own (e.g. `auditor.planner.*`) without
 * colliding. The `{testName}` segment is slugified via the shared
 * `slugifyTestName` helper (auditor/slug.ts) so the rule stays
 * identical across stages — the helper was extracted once the
 * planner-stage auditor needed the same slug convention. */
const SCORE_PREFIX = 'auditor.generator'

/** Walk the judge's structured result and emit per-dimension
 * `AuditorScore` objects. Each test contributes (9 scores total):
 *   - 5 integer leaf scores (behaviorCorrectness, assertionQuality,
 *     flakeResistance, locatorStrategy, maintainability) — from the LLM.
 *   - 3 anti-pattern flags, encoded as 0/1 — from `scanAntiPatterns`,
 *     NOT the LLM. Per-script values mirrored onto every test row in
 *     the script (the scan is currently script-level, not per-test).
 *   - 1 composite TQI score (0–100, weighted formula) — computed
 *     server-side from the five leaves. The evidence section is
 *     flattened into the TQI score's `comment` so dashboard rows for
 *     the headline metric show the "why".
 *
 * Score names follow `auditor.generator.{slug}.{dimension}`. The slug
 * is derived from the test name (see `slugifyTestName`); index is the
 * tie-breaker for tests whose name slugifies to the empty string.
 *
 * Exported for unit testing — the integration test asserts the exact
 * score set + names against the mocked scoring client. */
export function flattenResultToDimensions(
  result: AuditResult,
  scansByTest: ReadonlyMap<string, AntiPatternScan>,
  fallbackScan?: AntiPatternScan,
): AuditorScore[] {
  const scores: AuditorScore[] = []
  result.tests.forEach((test, idx) => {
    const slug = slugifyTestName(test.testName, idx)
    const base = `${SCORE_PREFIX}.${slug}`
    // Per-test scan lookup with fallback chain: per-test entry → fallback
    // scan (when extractTestBlocks couldn't split the script) → empty
    // scan (no flags). Per-test data was added as a correctness fix: a
    // multi-test script with an emptyAssertion on test A's line would
    // previously cap test B's assertionQuality too.
    const scan = scansByTest.get(test.testName) ?? fallbackScan ?? EMPTY_SCAN
    const tqi = computeTqi(test)
    scores.push({
      name: `${base}.tqi`,
      value: tqi,
      // Evidence flattened onto the headline score's comment so a
      // dashboard row at the TQI level surfaces the model's reasoning
      // without forcing reviewers to drill into every dimension.
      comment: renderEvidenceComment(test.evidence),
    })
    scores.push({ name: `${base}.behaviorCorrectness`, value: test.behaviorCorrectness })
    scores.push({ name: `${base}.assertionQuality`, value: test.assertionQuality })
    scores.push({ name: `${base}.flakeResistance`, value: test.flakeResistance })
    scores.push({ name: `${base}.locatorStrategy`, value: test.locatorStrategy })
    scores.push({ name: `${base}.maintainability`, value: test.maintainability })
    scores.push({ name: `${base}.emptyAssertion`, value: scan.emptyAssertion.matched ? 1 : 0 })
    scores.push({ name: `${base}.urlRegexOr`, value: scan.urlRegexOr.matched ? 1 : 0 })
    scores.push({ name: `${base}.silentSkipGuard`, value: scan.silentSkipGuard.matched ? 1 : 0 })
    scores.push({ name: `${base}.wholePageVisible`, value: scan.wholePageVisible.matched ? 1 : 0 })
    scores.push({ name: `${base}.cantFail`, value: scan.cantFail.matched ? 1 : 0 })
    scores.push({ name: `${base}.caughtCheck`, value: scan.caughtCheck.matched ? 1 : 0 })
    scores.push({ name: `${base}.signInPageCheck`, value: scan.signInPageCheck.matched ? 1 : 0 })
    scores.push({ name: `${base}.yesNoCheck`, value: scan.yesNoCheck.matched ? 1 : 0 })
  })
  return scores
}

const EMPTY_SCAN: AntiPatternScan = {
  emptyAssertion: { matched: false, locations: [] },
  urlRegexOr: { matched: false, locations: [] },
  silentSkipGuard: { matched: false, locations: [] },
  wholePageVisible: { matched: false, locations: [] },
  cantFail: { matched: false, locations: [] },
  caughtCheck: { matched: false, locations: [] },
  signInPageCheck: { matched: false, locations: [] },
  yesNoCheck: { matched: false, locations: [] },
}

/** Subset of `ITestScript` fields the auditor actually reads. Declared
 * separately so unit tests don't need to construct full Mongoose
 * documents (id + name + scriptCode is enough). The orchestrator
 * passes live `ITestScript` instances; structural compatibility means
 * no cast is needed at the call site. */
export interface AuditableScript {
  _id: string
  name: string
  scriptCode: string
  /** TestCase this script implements. Used to look up the script's
   * per-artifact generation tokens from the map the generator
   * phase threads in via `AuditGeneratorBatchOptions`. Optional —
   * unit-test callers that don't exercise token capture omit it; the
   * orchestrator passes live `ITestScript` docs which always carry it. */
  testCaseId?: string
  /** LLM that produced this script's code. Optional because legacy
   * scripts predating model attribution have none — those rows
   * land on `runScore.generatedByModel = undefined` and the model-
   * comparison dashboards filter them out. */
  generatedByModel?: string
}

export interface AuditGeneratorBatchOptions {
  /** Optional logger threaded through for per-script diagnostics.
   * Mirrors the `ctx.log` shape used elsewhere — same level set, same
   * call convention. The auditor only emits at `warn` (failure paths)
   * and `info` (start/finish summary). */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
  /** The run's `TokenTracker` as a usage sink — threaded
   * into the judge call so the gen-quality audit's LLM spend lands in
   * `RunMetrics`. Omitted by test callers → judge spend unaccounted. */
  usageSink?: LlmUsageSink
  /** Structural subset of `TestRunRequest` (widened from the
   * agentConfig-only shape). Threaded through to:
   *   - `resolveAgentConfig('auditor', request)` for model+temperature
   *     overrides
   *   - The AgentExecution row's run-mode + free-text-input fields
   *     so the auditor's execution context is fully recorded
   * Optional for test callers that exercise the auditor without a
   * request shape; omitted → empty resolution path + null run-mode
   * defaults on the execution row. */
  request?: {
    agentConfig?: TestRunRequest['agentConfig']
    aiInstructions?: string
    additionalInstructions?: string
    resumeMode?: boolean
  }
  /** Run mode for the AgentExecution row. The
   * generator-stage auditor fires after generator work in BOTH
   * discovery and replay (rare: replay regenerating a script). The
   * caller (orchestrator) knows which; pass it explicitly so the
   * AgentExecution row carries the correct runType. Defaults to
   * 'discovery' when omitted — backward-compatible with test callers
   * that don't have a TestRun handy. */
  runType?: 'discovery' | 'replay'
  /** Per-artifact generation tokens, keyed by TestCase id.
   * Built by the generator phase by snapshotting the run's
   * TokenTracker around each generator firing. The auditor copies
   * the entry for each script's `testCaseId` onto its `runScore`
   * row. Omitted by callers that don't capture tokens (unit tests,
   * legacy paths) — those rows simply get no `generationTokens`. */
  tokensByTestCaseId?: ReadonlyMap<string, ArtifactTokenUsage>
  /** Wall-clock ms spent producing each script, keyed by
   * `testCaseId` like the token map and measured with the same bracket.
   * Omitted by callers that don't capture it — those rows simply get no
   * `generationDurationMs`. */
  durationMsByTestCaseId?: ReadonlyMap<string, number>
  /** Run org's effective per-agent model selection — threaded
   * to `resolveAgentConfig('auditor', request, orgAgentModels)` as the
   * `'org'` tier so the gen-quality judge honors per-org/plan model
   * selection. Omitted by test callers → org tier skipped. */
  orgAgentModels?: IAgentModelDefaults
}

/**
 * Audit a batch of TestScripts persisted by the generator phase. The
 * orchestrator calls this once after the generator completes and
 * before the executor phase — synchronously (not spawn-and-forget) so
 * OTel trace context propagates cleanly to the auditor's LLM call.
 *
 * Short-circuits on `AUDITOR_ENABLED=false` before any LLM call fires
 * (the integration test relies on this). Empty input → no-op.
 *
 * Per-script failures are logged but never propagated. The function
 * resolves on completion with no return value — the caller treats
 * success and "every script failed individually" as the same path.
 */
export async function auditGeneratorBatch(
  // ctx carries the run identity AND its scope (workspaceId, plus
  // optional applicationId / variantId). The scope fields land on
  // every `runScore` row for filterable BI queries — eval-harness
  // time series filters by (workspaceId, testName); per-app and
  // per-variant trends use the corresponding ids. workspaceId is
  // required at the type level so the orchestrator can't silently
  // emit unscoped scores; applicationId / variantId are optional
  // because legacy callers (and unit tests) may not have them
  // resolved.
  ctx: { runId: string; workspaceId: string; orgId: string; applicationId?: string; variantId?: string },
  scripts: AuditableScript[],
  options?: AuditGeneratorBatchOptions,
): Promise<void> {
  const log = options?.log
  if (!parseAuditorEnabled(process.env.AUDITOR_ENABLED)) {
    log?.('debug', '[auditor:generator] disabled (AUDITOR_ENABLED)')
    return
  }
  if (scripts.length === 0) return

  // Per-agent model + temperature resolution. The legacy
  // `AUDITOR_MODEL` / `AUDITOR_TEMPERATURE` env vars now flow through
  // the shared `resolveAgentConfig` chain alongside the other
  // configurable agents — same precedence (per-run override → per-agent
  // env → global env → fallback). The auditor's old
  // `parseAuditorTemperature` defaulted to 0.0; the new chain may
  // return `undefined` (caller lets the AI SDK pick the provider
  // default). For backwards-compat with the audit-must-be-deterministic
  // contract we keep the 0.0 default when nothing else applies.
  const auditorConfig = resolveAgentConfig('auditor', options?.request ?? {}, options?.orgAgentModels)
  const model = auditorConfig.model
  const temperature = auditorConfig.temperature ?? 0.0

  log?.('debug', `[auditor:generator] auditing ${scripts.length} script(s) with ${model}`)

  // Stamp the audit schema version once per run as a standalone score.
  // Lets longitudinal analytics split the timeline on
  // `WHERE auditor.schemaVersion = 2` without having to inspect the
  // shape of each score's name. Best-effort: `postScores` swallows
  // its own errors so a stamp failure doesn't block the audit.
  await postScores(
    ctx,
    [{ name: 'auditor.schemaVersion', value: AUDIT_SCHEMA_VERSION }],
    log,
  )

  // Fetch the auditor system prompt once for the entire batch. Every
  // script in this batch is judged with the same rubric
  // body + version, so a single fetch (cached in-process) feeds all
  // iterations; the runner inside `runJudge` re-uses the string. The
  // returned `ComposedPrompt` carries name + version metadata — stamp
  // it on the active `agent:auditor` span (opened by the orchestrator
  // and wrapped via `otelContext.with(auditorCtx, ...)`) so a Phoenix
  // trace viewer can answer "which prompt version produced this
  // output" by reading the trace. Mirrors the planner's stamping
  // pattern. `trace.getActiveSpan()` returns the auditor span
  // automatically because the orchestrator runs us inside its
  // `otelContext.with(auditorCtx, ...)` block — no parameter threading.
  //
  // Best-effort wrapping: `getActive` can
  // throw on data-integrity errors (e.g. broken-pointer condition —
  // Prompt.activeVersionId set but the PromptVersion row is missing,
  // which promptRepository.ts throws on deliberately so an operator
  // notices). Without this wrap, a single broken pointer would abort
  // EVERY auditor batch until the operator repaired Mongo — the
  // inverse of the documented best-effort contract (`auditor/index.ts`:
  // "Lifecycle: best-effort, never blocking"). On a throw we log error
  // (so the broken-pointer condition is still loud enough for
  // operator alerting on backend error rates), fall back to the
  // registered code-bundled rubric body verbatim, and continue
  // auditing with `version=0 / versionId=null` stamped on the span
  // (the same shape the repo uses for fallback paths).
  const auditorStartedAt = new Date()

  // Fetch the system prompt + stamp metadata on the active OTel span.
  // Helper (auditor/promptFallback.ts) handles the best-effort
  // fetch / fallback-to-code-bundled / span-attribute pattern used by
  // every auditor stage.
  const prompt = await fetchAuditorPrompt(
    buildGeneratorJudgeSystemPrompt,
    'auditor.generator.system',
    DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT,
    'generator',
    log,
  )
  const systemPrompt = prompt.body

  // Write the auditor's AgentExecution row ONCE for the whole batch
  // (all scripts share the same auditor config), AFTER the FIRST
  // judge call so `endedAt` reflects actual judge wall time rather
  // than the prompt-fetch moment. Lazy-init
  // pattern: `auditorExecutionRow` starts undefined, is populated on
  // first iteration's first successful judge response, then re-used
  // for every subsequent per-test RunScore in the batch.
  let auditorExecutionRow: Awaited<ReturnType<typeof recordAgentExecution>> = null

  // Rates for stamping each script's cost, read ONCE for the whole
  // batch rather than per script — every row in this batch is priced at the
  // same moment anyway, and a per-script read would hit Mongo once per test.
  // Best-effort: pricing is provenance, and failing to read it must not
  // abort an audit that has already run its judge calls.
  let pricingRows: readonly IModelPricing[] = []
  try {
    pricingRows = await getMetricsRepository().listModelPricing()
  } catch (err) {
    log?.('debug', `[auditor:generator] could not read model pricing; scripts will be audited without a cost`, String(err instanceof Error ? err.message : String(err)))
  }

  for (const script of scripts) {
    try {
      // Per-test deterministic pre-scan:
      // each `test('<name>', ...)` block is scanned independently so a
      // flag in one test never caps another test's dimensions. When
      // `extractTestBlocks` can't parse the script into blocks, we
      // fall back to a single whole-script scan and let the prompt
      // render it once under the unstructured fence.
      const blocks = extractTestBlocks(script.scriptCode)
      const scansByTest = new Map<string, AntiPatternScan>()
      for (const block of blocks) {
        scansByTest.set(block.testName, scanAntiPatterns(block.body))
      }
      const fallbackScan =
        blocks.length === 0 ? scanAntiPatterns(script.scriptCode) : undefined

      // Test data fields. The unified contract: a test reads all
      // of its data through one `readData('<testCaseId>')` call, and the
      // planner names every value it uses on `TestCase.plannedDataFields`.
      // Render those fields per test so the judge can verify the spec
      // references each as `data.<key>` (vs hardcoding the seed value).
      // Best-effort fetch: a missing testCaseId, a deleted testCase, or
      // any read failure yields an empty map and the prompt renders
      // without the block (the judge's parameterization check no-ops for
      // that test). Replaces the retired generationContext coupling read.
      const dataFieldsByTest = new Map<string, GeneratorJudgeDataFieldsInput>()
      // The planner's step text per test, so the judge can tell a
      // planner-INTENDED literal from a value frozen off the page after a
      // data-driven type (it needs the INTENT behind a selection, not just
      // the code). Same `tc` fetch as the data fields below.
      const planStepsByTest = new Map<string, string[]>()
      try {
        if (script.testCaseId && blocks.length > 0) {
          const tc = await testCaseRepo.findById(script.testCaseId)
          const plannedDataFields = (tc?.plannedDataFields ?? []).map(f => ({
            key: f.key,
            ...(f.value !== undefined ? { value: f.value } : {}),
            source: f.source,
            ...(f.kind !== undefined ? { kind: f.kind } : {}),
          }))
          if (plannedDataFields.length > 0) {
            // A test case maps to one spec; every parsed test block in
            // that spec shares the same planned data fields.
            for (const block of blocks) {
              dataFieldsByTest.set(block.testName, { plannedDataFields })
            }
          }
          // Only attach the plan steps when the spec has a SINGLE test
          // block (the norm: one TestCase → one spec → one `test()`).
          // The steps belong to the whole TestCase, so in a rare
          // multi-block spec attributing the same list to each block
          // would be ambiguous AND duplicate the step text N times,
          // inflating judge tokens.
          // Each step with what it checks, so the grader reads the outcome
          // the step asks for, as the generator's own check does.
          const planSteps = (tc?.mcpSteps ?? [])
            .map(s => {
              const checks = (s.expect ?? []).map(e => String(renderAssertion(e) ?? '')).filter(c => c.trim().length > 0)
              const perform = s.perform?.trim() ?? ''
              return checks.length > 0 ? `${perform}${perform ? ' ' : ''}(expect: ${checks.join('; ')})` : perform
            })
            .filter(p => p.length > 0)
          if (planSteps.length > 0 && blocks.length === 1) {
            planStepsByTest.set(blocks[0]!.testName, planSteps)
          }
        }
      } catch (err: any) {
        log?.('debug', `[auditor:generator] planned-data-fields fetch skipped for ${script.name}`, String(err?.message ?? err))
      }

      const result = await runJudge<AuditResult>(
        {
          systemPrompt,
          userPrompt: buildGeneratorJudgeUserPrompt({
            scriptName: script.name,
            scriptCode: script.scriptCode,
            scansByTest,
            fallbackScan,
            dataFieldsByTest,
            planStepsByTest,
          }),
          schema: auditSchema,
          // `kind: 'gen-quality'` composes the AI SDK telemetry label
          // `agent:auditor:gen-quality` inside `runJudge`. The other
          // stages pass their own kinds (`plan-quality`,
          // `heal-quality`, and so on) and reuse this shape.
          // Who pays: the organization whose run is being graded.
          billing: { orgId: ctx.orgId },
          ctx: { ...ctx, kind: 'gen-quality' },
          model,
          temperature,
          usageSink: options?.usageSink,
        },
        log,
      )
      if (!result) continue
      // A test whose scores can't be read is not saved, and none of its
      // scores go to the trace: saving would turn each missing score into
      // a false 0. The rest of the answer is kept.
      const readable = result.tests.filter(t => hasReadableScores(t, GENERATOR_SCORE_FIELDS))
      if (readable.length < result.tests.length) {
        if (log) logRunLine(log, 'warn', { stage: 'review', result: 'skipped', said: [`${countSaid(result.tests.length - readable.length, 'script review')} had a score that couldn't be read, so ${result.tests.length - readable.length === 1 ? 'it was' : 'they were'} left out`] })
      }
      if (readable.length === 0) continue
      result.tests = readable

      // Lazy-init the auditor's AgentExecution row on the first
      // successful judge response of the batch. Captures `endedAt` at
      // actual judge-completion time
      // rather than at the prompt-fetch moment. Cached for the rest
      // of the loop so every per-test RunScore stamps the same FK.
      if (!auditorExecutionRow) {
        auditorExecutionRow = await recordAgentExecution({
          ctx: {
            runId: ctx.runId,
            workspaceId: ctx.workspaceId,
            ...(ctx.applicationId !== undefined ? { applicationId: ctx.applicationId } : {}),
            ...(ctx.variantId !== undefined ? { variantId: ctx.variantId } : {}),
            runType: options?.runType ?? 'discovery',
            isResume: Boolean(options?.request?.resumeMode),
            request: {
              ...(options?.request?.aiInstructions !== undefined ? { aiInstructions: options.request.aiInstructions } : {}),
              ...(options?.request?.additionalInstructions !== undefined ? { additionalInstructions: options.request.additionalInstructions } : {}),
            },
            span: otelTrace.getActiveSpan() ?? null,
            startedAt: auditorStartedAt,
            endedAt: new Date(),
          },
          agent: 'auditor',
          stage: 'generator',
          payload: {
            agentModel: model,
            temperature: temperature,
            promptName: prompt.name,
            promptVersion: prompt.version,
            promptVersionId: prompt.versionId,
            maxIterations: null,
            iterationsConsumed: null,
            // No application context for generator-stage auditor —
            // grades against the script alone, not the app metadata.
          },
          log,
        })
      }

      // BI dual-write: Mongo is now the canonical
      // source of scores; Phoenix annotations are a best-effort
      // mirror for the trace UI. Write per-test runScore docs first,
      // then call postScores for Phoenix. A Mongo write failure
      // logs but does not abort the audit — same best-effort
      // contract as everywhere else in the auditor.
      // Per-artifact generation tokens — one figure per script,
      // looked up by the script's TestCase id from the map the
      // generator phase threaded in. A script with multiple `test()`
      // blocks attributes the same script-level token figure to each
      // of its per-test runScore rows (the tokens produced the whole
      // script). Undefined when token capture wasn't threaded.
      const scriptTokens: ArtifactTokenUsage | undefined =
        script.testCaseId !== undefined
          ? options?.tokensByTestCaseId?.get(script.testCaseId)
          : undefined
      // Same lookup, same key — a script's cost and its duration
      // come from one bracket, so they are present or absent together.
      const scriptDurationMs: number | undefined =
        script.testCaseId !== undefined
          ? options?.durationMsByTestCaseId?.get(script.testCaseId)
          : undefined
      // What this script cost to generate, priced NOW. Stamped so
      // the quality report reads a figure instead of re-deriving one from
      // whatever the catalog says on the day it is opened. Attributed to
      // the GENERATOR's model, not the auditor's — we are recording the
      // cost of the artifact being judged, the same distinction
      // `generatedByModel` draws.
      const scriptCostCents = computeArtifactCostCents(
        script.generatedByModel,
        scriptTokens,
        pricingRows,
      )

      const scoreInputs: RunScoreInput[] = result.tests.map(test => {
        const scan = scansByTest.get(test.testName) ?? fallbackScan ?? EMPTY_SCAN
        return {
          runId: ctx.runId,
          workspaceId: ctx.workspaceId,
          applicationId: ctx.applicationId,
          variantId: ctx.variantId,
          testName: test.testName,
          // Masked once, here, while the run's secrets are registered: the
          // Tests page shows this text as saved.
          evidence: maskRecursive(test.evidence) as typeof test.evidence,
          // The code this review judged, so the Tests page can tell when
          // the script has changed since.
          scriptFingerprint: fingerprintScriptSource(script.scriptCode),
          // Where the test sits in the script, so the Tests page lists a
          // script's tests in order. Left out when its call isn't found.
          ...(() => {
            const at = blocks.findIndex(b => b.testName === test.testName)
            return at === -1 ? {} : { testIndex: at }
          })(),
          behaviorCorrectness: test.behaviorCorrectness,
          assertionQuality: test.assertionQuality,
          flakeResistance: test.flakeResistance,
          locatorStrategy: test.locatorStrategy,
          maintainability: test.maintainability,
          tqi: computeTqi(test),
          antiPatterns: {
            emptyAssertion: scan.emptyAssertion.matched,
            urlRegexOr: scan.urlRegexOr.matched,
            silentSkipGuard: scan.silentSkipGuard.matched,
            wholePageVisible: scan.wholePageVisible.matched,
            cantFail: scan.cantFail.matched,
            caughtCheck: scan.caughtCheck.matched,
            signInPageCheck: scan.signInPageCheck.matched,
            yesNoCheck: scan.yesNoCheck.matched,
          },
          // Copy the generator's model attribution from the
          // TestScript onto each runScore so the BI surface can answer
          // "average TQI per model per dimension". The auditor's OWN
          // model is not what we record here — we're attributing the
          // artifact being judged, not the judge.
          ...(script.generatedByModel !== undefined
            ? { generatedByModel: script.generatedByModel }
            : {}),
          // Per-artifact generation tokens — same value on
          // every per-test row of a multi-test script.
          ...(scriptTokens !== undefined ? { generationTokens: scriptTokens } : {}),
          ...(scriptDurationMs !== undefined ? { generationDurationMs: scriptDurationMs } : {}),
          ...(scriptCostCents !== undefined ? { generationCostCents: scriptCostCents } : {}),
          schemaVersion: AUDIT_SCHEMA_VERSION,
          // Soft FK to the auditor's AgentExecution row. One
          // auditor row per batch; every per-test RunScore in the
          // batch references it. Undefined when the AgentExecution
          // write failed — Phoenix span attributes remain the
          // trace-level "which auditor produced this" link.
          ...(auditorExecutionRow ? { auditorExecutionId: auditorExecutionRow._id } : {}),
          // Soft FK to the TestCase, the id join the per-test Cost
          // report uses instead of matching on testName. Same value on
          // every per-test row of a multi-test script (like the cost above),
          // so the report dedups generation cost per (runId, testCaseId).
          ...(script.testCaseId !== undefined ? { testCaseId: script.testCaseId } : {}),
        } as RunScoreInput
      })
      try {
        await getMetricsRepository().writeRunScores(scoreInputs)
      } catch (err) {
        // Escalated to `error` level:
        // Mongo is now the canonical store for auditor results, so a
        // silent failure here means the canonical sink drops data
        // while the non-canonical Phoenix mirror succeeds — the
        // inverse of the intended reliability posture. We still
        // don't abort the audit (best-effort contract),
        // but the failure surfaces at error level so alerting on
        // backend error rates catches sustained Mongo-write failures.
        // Includes script id and per-test count so the log entry
        // pins down which audit batch lost data.
        log?.(
          'debug',
          `[auditor:generator] runScore Mongo write failed for script ${script._id} (${scoreInputs.length} score(s) dropped from canonical sink, tracing tool copy still sent): ${writeErrorName(err)}`,
        )
        if (log) logRunLine(log, 'error', reviewScoresNotSavedParts('gen-quality'))
        // Also emit a distinct observability signal so a dropped
        // canonical write is visible in dashboards, not only in the run log.
        recordCanonicalWriteFailure('generator', ctx.runId, err)
      }

      const dimensions = flattenResultToDimensions(result, scansByTest, fallbackScan)
      await postScores(ctx, dimensions, log)
    } catch (err) {
      // Defense-in-depth: runJudge + postScores already swallow their
      // own errors. Anything that escapes them shouldn't propagate to
      // the orchestrator either — the auditor is best-effort.
      const msg = err instanceof Error ? err.message : String(err)
      log?.('debug', `[auditor:generator] unexpected failure for script ${script._id}`, String(msg))
    }
  }
}

/** Adapter for the orchestrator's typical call site, which has live
 * `ITestScript` Mongoose documents in hand. Structural typing means
 * `AuditableScript` already accepts these, but exposing this thin
 * alias keeps the orchestrator's intent clear in the call site. */
export type AuditGeneratorBatchInput = ITestScript | AuditableScript
