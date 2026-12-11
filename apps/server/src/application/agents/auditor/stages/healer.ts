/**
 * Healer-stage auditor (ADR 0014).
 *
 * Fires at the end of the healing phase, once per healed test, after
 * the heal loop and the healer's `recordAgentExecution` write. For each
 * healed test:
 *
 *   1. A deterministic delta pre-scan (`healer.preScan.ts`) runs server-
 *      side, diffing the test as it entered this run's healer against
 *      the healer's final output — it reports the three `introduced*`
 *      anti-pattern flags, whether the test was removed/skipped, the
 *      assertion-count delta, and carries through the re-execution
 *      pass/fail result.
 *   2. The LLM judge receives the pre-heal source + the healed source +
 *      the failure context + the pre-scan facts in its user prompt as
 *      authoritative facts, then scores the four HQI dimensions with a
 *      structured evidence block.
 *   3. SERVER-SIDE: caps are applied (before the composite), the HQI
 *      composite is computed as a plain integer-weighted sum (no
 *      N/A-able dimension remains), the result is persisted to the
 *      canonical `RunHealScore` collection, and a best-effort Phoenix
 *      mirror is posted via `postScores`.
 *
 * Best-effort. Each healed test is audited in its own try/catch so one
 * judge failure doesn't poison the rest of the batch; the outer call
 * site is itself wrapped (defense in depth) but this function is
 * designed never to throw — the inner helpers (`runJudge`,
 * `postScores`) return on error rather than rethrow.
 */
import type { TestRunRequest } from '@server/types/index.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import { parseAuditorEnabled } from '../config.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { runJudge, postScores, recordCanonicalWriteFailure, writeErrorName, type AuditorScore } from '../judge.js'
import { maskRecursive } from '@server/infrastructure/observability/redaction.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import { testPositionIn } from './generator.prompt.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import {
  buildHealerJudgeSystemPrompt,
  buildHealerJudgeUserPrompt,
  DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT,
  auditHealerSchema,
  type AuditHealerResult,
} from './healer.prompt.js'
import { scanHealDelta } from './healer.preScan.js'
import { hasReadableScores } from '../schemas.js'
import { slugifyTestName } from '../slug.js'
import { fetchAuditorPrompt } from '../promptFallback.js'
import { getMetricsRepository, type RunHealScoreInput } from '@server/infrastructure/bi/index.js'
import { computeArtifactCostCents } from '@server/infrastructure/bi/pricing.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import type { RunHealScoreDeltaFlags } from '@server/db/biModels/RunHealScore.js'
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import type { TypedAssertion } from '@server/db/models/mcpStep.js'
import type { ScriptCheckContext } from '@server/application/scriptProcessing/index.js'
import { recordAgentExecution } from '@server/application/bi/agentExecutionHelpers.js'
import type { PostHealFailure } from '@server/application/agents/healer.js'
import {
  loadTraceNeighborhood,
  resolveHealAuditTraceNeighborhoodEnabled,
  resolveHealAuditTraceNeighborhoodCount,
  type TraceAction,
} from '@server/infrastructure/playwright/traceNeighborhood.js'
import { trace as otelTrace } from '@opentelemetry/api'
import { logRunLine, reviewScoresNotSavedParts } from '@server/application/pipeline/runLogLines.js'

// ── HQI weights + composite ───────────────────────────────────────

/** HQI weights. Fixed sum to 100 — no N/A-able dimension remains
 * after `robustnessImprovement` was removed, so HQI is a plain
 * integer-weighted sum with no redistribution. Encoded as integer
 * percentages so the composite math is integer end-to-end (no
 * floating-point drift across runtimes / providers). Exported so the
 * test asserts on the constants directly. */
export const HQI_WEIGHTS = {
  repairCorrectness: 35,
  oraclePreservation: 30,
  intentPreservation: 25,
  patchMinimality: 10,
} as const

/** Audit schema version stamped on every batch + persisted on the
 * `RunHealScore` row's `schemaVersion`. Bump when the dimension set,
 * ranges, or composite formula changes. v2: consolidated the
 * healer rubric to 4 dimensions (removed `robustnessImprovement`,
 * sharpened `repairCorrectness` to absorb the masking signal). v3: the
 * `introduced*` flags count by occurrence within each test, not by
 * whether the pattern is anywhere in the file, so a heal that adds a
 * second whole-page check fires and one that moves a check doesn't. v4:
 * the plan check counts a kind as dropped only when the script had a
 * matcher for it before the heal, so a heal is no longer capped for a
 * check the script never had. */
export const AUDITOR_HEALER_SCHEMA_VERSION = 4

/** The five capped dimension scores for one heal — the LLM result with
 * the ADR 0014 §6 caps applied (now 4 dimensions). */
export interface CappedHealerScores {
  intentPreservation: number
  repairCorrectness: number
  oraclePreservation: number
  patchMinimality: number
}

/** The four scores a repair review must carry. */
const HEALER_SCORE_FIELDS = ['intentPreservation', 'repairCorrectness', 'oraclePreservation', 'patchMinimality'] as const

/**
 * Apply the healer caps (ADR 0014 §6) to the LLM's raw dimension
 * scores. Caps run BEFORE the composite — they bound a sibling
 * dimension regardless of intrinsic merit:
 *
 *   - `!healedTestPassed`         → `repairCorrectness = 0`
 *   - `testRemovedOrSkipped` OR `introducedEmptyAssertion`
 *       → `oraclePreservation = 0`
 *   - `introducedSilentSkipGuard` → `oraclePreservation ≤ 1`
 *   - oracle-conformance miss     → `oraclePreservation ≤ 1`
 *   - `introducedUrlRegexOr`      → `intentPreservation ≤ 1`
 *
 * The conformance cap is the deterministic enforcement
 * of `canWeakenAssertions: false`: when the deterministic guard finds a
 * plan-declared assertion kind with no matcher in the healed script,
 * `oraclePreservation` is capped at 1 — a guaranteed low score, not
 * just prompt advice. Capped at 1 (not 0) deliberately: the
 * kind→matcher mapping is approximate (it cannot bind a planned target
 * to a script locator), so a false positive must NEVER hard-fail a
 * legitimate heal — 1 still composes with the `oraclePreservation ≤ 1
 * → HQI ≤ 25` composite cap below to make the consequence guaranteed,
 * while leaving the heal scored rather than rejected.
 *
 * The composite cap (`oraclePreservation ≤ 1 → HQI ≤ 25`) is NOT
 * applied here — it bounds the composite, not a dimension, so it lives
 * in `computeHqi`.
 *
 * Exported for unit testing — the stage test asserts each cap fires.
 */
export function applyHealerCaps(
  result: AuditHealerResult,
  flags: RunHealScoreDeltaFlags,
): CappedHealerScores {
  let oraclePreservation = result.oraclePreservation
  let intentPreservation = result.intentPreservation
  let repairCorrectness = result.repairCorrectness

  // repairCorrectness = 0 — `healedTestPassed` is a deterministic pre-
  // scan fact (the re-execution result). A heal whose test still fails
  // has repaired nothing, whatever the judge scored; per ADR 0014 §3
  // the deterministic fact is authoritative, so this cap corrects a
  // judge misfire rather than trusting the LLM to honor the prompt's
  // "still failing → repairCorrectness 0" rule.
  if (!flags.healedTestPassed) {
    repairCorrectness = 0
  }

  // oraclePreservation = 0 — a removed/skipped test, or a newly-
  // introduced empty assertion, guts the oracle entirely.
  if (flags.testRemovedOrSkipped || flags.introducedEmptyAssertion) {
    oraclePreservation = 0
  }
  // oraclePreservation ≤ 1 — a newly-introduced silent-skip guard lets
  // the test pass silently when the element is missing. Applied AFTER
  // the =0 cap so a heal that does both still lands at 0, not 1.
  if (flags.introducedSilentSkipGuard) {
    oraclePreservation = Math.min(oraclePreservation, 1)
  }
  // oraclePreservation ≤ 1 — an oracle-conformance miss:
  // the deterministic guard found a plan-declared assertion kind with
  // no corresponding matcher in the healed script — the heal dropped a
  // planned check. The deterministic enforcement of
  // `canWeakenAssertions: false`. Capped at 1 (not 0) because the
  // kind→matcher mapping is approximate: a false positive must never
  // hard-fail a legitimate heal, but 1 + the composite cap still
  // guarantees the scoring consequence. `?` guards a heal with no
  // conformance check (plan-less / untyped) — that leg never caps.
  if ((flags.oracleConformance?.missingKinds.length ?? 0) > 0) {
    oraclePreservation = Math.min(oraclePreservation, 1)
  }
  // intentPreservation ≤ 1 — a newly-introduced URL regex alternation
  // masks "wrong page navigated to", invalidating the validation premise.
  if (flags.introducedUrlRegexOr) {
    intentPreservation = Math.min(intentPreservation, 1)
  }

  return {
    intentPreservation,
    repairCorrectness,
    oraclePreservation,
    patchMinimality: result.patchMinimality,
  }
}

/** The scores a healer cap can lower, each with the reason it gives. */
export type HealerCapReasons = Partial<Record<'repairCorrectness' | 'oraclePreservation' | 'intentPreservation', string>>

/**
 * The plain reason for a repair that lost a check its plan asks for. Before
 * `AUDITOR_HEALER_SCHEMA_VERSION` 4 the plan check also counted a kind the
 * script never had, so for an older row it says only what is true either
 * way.
 */
export function planCheckMissReason(schemaVersion: number | undefined): string {
  return (schemaVersion ?? 0) >= 4
    ? 'The repair removed a check the plan asks for.'
    : 'The script has no check of a kind its plan asks for.'
}

/**
 * Why each code cap in `applyHealerCaps` lowered a repair's score, in plain
 * words for the Tests page, by the score it lowered. A score no cap touched
 * has no entry. Kept beside `applyHealerCaps` so a cap and its reason change
 * together.
 *
 * For `oraclePreservation` the first cap that sets the score names it, the
 * way the caps run: removing the test or adding an empty check (to 0) wins
 * over a lower cap of 1. The Script badge shows that reason instead of the
 * judge's sentence, which may praise a repair the rules marked down.
 *
 * `healedTestPassed` is read only when saved as false: a row without it
 * says nothing about the re-run.
 */
export function healerCapReasons(flags: RunHealScoreDeltaFlags, schemaVersion: number | undefined): HealerCapReasons {
  const out: HealerCapReasons = {}
  if (flags.healedTestPassed === false) out.repairCorrectness = 'The test still failed after the repair.'
  if (flags.testRemovedOrSkipped) out.oraclePreservation = 'The repair removed or skipped the test.'
  else if (flags.introducedEmptyAssertion) out.oraclePreservation = 'The repair added a check that checks nothing.'
  else if (flags.introducedSilentSkipGuard) out.oraclePreservation = 'The repair lets a step skip itself when what it needs is missing.'
  else if ((flags.oracleConformance?.missingKinds.length ?? 0) > 0) out.oraclePreservation = planCheckMissReason(schemaVersion)
  if (flags.introducedUrlRegexOr) out.intentPreservation = 'The repair added a URL check that accepts other addresses.'
  return out
}

/**
 * Compute the Healer Quality Index from the CAPPED dimension scores.
 *
 * Weighted sum, integer math throughout: each dimension score is 0–4,
 * weights are integer percentages, so `Σ(score × weight)` is an integer
 * in [0, 400] and dividing by 4 (the per-dimension max) lands the
 * result in [0, 100] before rounding.
 *
 * Fixed-weight: no N/A-able dimension remains after
 * `robustnessImprovement` was removed, so HQI is a plain weighted sum —
 * `Σ(score × weight) × 25 / 100`, rounded.
 *
 * Composite cap (ADR 0014 §6 — the one cap that bounds the composite
 * directly): when `oraclePreservation` ≤ 1, HQI cannot exceed 25. A
 * heal that guts the assertion is a bad heal no matter how correct or
 * surgical the rest of the patch is; a flat weighted sum would float
 * such a heal into the high-50s, so the composite cap is what makes
 * heal-by-deletion read as the failure it is.
 *
 * Exported for unit testing.
 */
export function computeHqi(scores: CappedHealerScores): number {
  const present: Array<{ score: number; weight: number }> = [
    { score: scores.repairCorrectness, weight: HQI_WEIGHTS.repairCorrectness },
    { score: scores.oraclePreservation, weight: HQI_WEIGHTS.oraclePreservation },
    { score: scores.intentPreservation, weight: HQI_WEIGHTS.intentPreservation },
    { score: scores.patchMinimality, weight: HQI_WEIGHTS.patchMinimality },
  ]

  const totalWeight = present.reduce((a, w) => a + w.weight, 0)
  // Defensive — the weights above never sum to 0, but guard the divide.
  if (totalWeight === 0) return 0
  const numerator = present.reduce((a, w) => a + w.score * w.weight, 0)
  // numerator ∈ [0, 4 × totalWeight]; divide by (4 × totalWeight) and
  // scale to 0–100 → numerator × 25 / totalWeight, rounded.
  let hqi = Math.round((numerator * 25) / totalWeight)

  // Composite cap: a gutted oracle bounds the whole heal at 25.
  if (scores.oraclePreservation <= 1) {
    hqi = Math.min(hqi, 25)
  }
  return hqi
}

// ── Oracle-conformance evidence ───────────────────────────────────

/**
 * Augment the judge's `oracleEvidence` with the deterministic oracle-
 * conformance finding so a capped `oraclePreservation` is EXPLAINED in
 * the persisted Evidence and the score-row comment — not just asserted.
 *
 * The conformance result is a deterministic pre-scan fact, not an LLM
 * judgment, so the explanation is suffixed in code rather than asked of
 * the judge (which sees the same fact in its `## System pre-scan`
 * section). Returns the evidence unchanged when no conformance check
 * ran (plan-less / untyped / all-`freeform` heal) or when the heal was
 * conformant — additive, never rewrites the judge's prose.
 */
export function withConformanceEvidence(
  evidence: AuditHealerResult['evidence'],
  conformance: RunHealScoreDeltaFlags['oracleConformance'],
): AuditHealerResult['evidence'] {
  // No check ran, or the heal carried every planned kind — leave the
  // judge's evidence verbatim.
  if (!conformance || conformance.missingKinds.length === 0) return evidence
  const note =
    `[Oracle-conformance guard] Planned check(s) ` +
    `[${conformance.missingKinds.join(', ')}] that the script had before the heal ` +
    `are gone from the healed script — the heal dropped ` +
    `${conformance.missingKinds.length} of ${conformance.checkedKinds.length} ` +
    `planned, machine-checkable assertion kind(s). oraclePreservation ` +
    `cannot exceed 1 (another deterministic cap may lower it further).`
  return { ...evidence, oracleEvidence: `${evidence.oracleEvidence}\n\n${note}` }
}

// ── Score fan-out ─────────────────────────────────────────────────

/** Score-name prefix. Matches the `auditor.{stage}.*` convention the
 * generator (`auditor.generator.*`) and planner (`auditor.planner.*`)
 * use — the analyzer stage slots in as a sibling without collision. */
const SCORE_PREFIX = 'auditor.healer'

/** Render the per-heal evidence into a multi-line comment for the HQI
 * score row. Mirrors the generator's `renderEvidenceComment` and the
 * planner's `renderPlanEvidenceComment` — operators get the "why"
 * without drilling into the structured evidence field directly.
 *
 * Coalesces each field to `''` before interpolation: the zod schema
 * types every evidence field as a non-optional `string`, but `runJudge`
 * still returns an answer whose only problems sit inside its top-level
 * fields (it warns on the `safeParse` mismatch, and drops only an
 * answer whose top-level list or group is unusable), so a stale/mismatched
 * prompt version can yield a missing field at runtime. Coalescing keeps the comment
 * stable ("Repair evidence: ") rather than leaking "undefined" into a
 * user-facing string. `evStr` takes `string | undefined` so the `?? ''`
 * is honest about the runtime risk the static type denies. */
function renderHealEvidenceComment(result: AuditHealerResult): string {
  const evStr = (v: string | undefined): string => v ?? ''
  const ev = result.evidence
  const lines = [
    `Failure context: ${evStr(ev.failureContext)}`,
    `Repair evidence: ${evStr(ev.repairEvidence)}`,
    `Intent evidence: ${evStr(ev.intentEvidence)}`,
    `Oracle evidence: ${evStr(ev.oracleEvidence)}`,
    `Patch evidence: ${evStr(ev.patchEvidence)}`,
  ]
  // Post-heal failure diagnosis — included only when the re-run
  // failed (the judge emits null on a passed re-run, so a successful
  // heal's comment is unchanged).
  // `!= null` (not a truthy check) — an empty-string diagnosis is a
  // valid `string` and a failed-re-run signal worth surfacing, not
  // something to silently drop. Null means the re-run passed.
  if (ev.postHealFailureDiagnosis != null) {
    lines.push(`Post-heal failure: ${ev.postHealFailureDiagnosis}`)
  }
  return lines.join('\n')
}

/** Walk one heal's capped result + the pre-scan, emit per-dimension
 * `AuditorScore` objects for the Phoenix mirror. Each healed test
 * contributes:
 *
 *   - 1 HQI composite (0–100), comment = the evidence summary
 *   - 4 capped dimension scores (intentPreservation, repairCorrectness,
 *     oraclePreservation, patchMinimality)
 *   - 3 delta-flag scores (introduced* anti-patterns), encoded 0/1
 *   - 2 numeric delta facts (assertionCountDelta, healedTestPassed 0/1)
 *
 * Score names follow `auditor.healer.{slug}.{dimension}`. The slug is
 * derived from the test name via the shared `slugifyTestName` helper.
 *
 * Exported for unit testing — the stage test asserts the score set +
 * names against the mocked scoring client.
 */
export function flattenResultToDimensions(
  testName: string,
  result: AuditHealerResult,
  capped: CappedHealerScores,
  flags: RunHealScoreDeltaFlags,
  hqi: number,
  idx: number,
): AuditorScore[] {
  const slug = slugifyTestName(testName, idx)
  const base = `${SCORE_PREFIX}.${slug}`
  const scores: AuditorScore[] = []

  scores.push({
    name: `${base}.hqi`,
    value: hqi,
    // Evidence flattened onto the headline score's comment so a
    // dashboard row at the HQI level surfaces the model's reasoning
    // without forcing reviewers to drill into every dimension.
    comment: renderHealEvidenceComment(result),
  })
  // Capped dimension scores — what the composite was computed from.
  scores.push({ name: `${base}.intentPreservation`, value: capped.intentPreservation })
  scores.push({ name: `${base}.repairCorrectness`, value: capped.repairCorrectness })
  scores.push({ name: `${base}.oraclePreservation`, value: capped.oraclePreservation })
  scores.push({ name: `${base}.patchMinimality`, value: capped.patchMinimality })
  // Delta-flag scores — the deterministic pre-scan facts, fanned out
  // as their own 0/1 score family for forensic clean-signal analysis
  // (separate from the LLM-judged dimensions).
  scores.push({ name: `${base}.introducedEmptyAssertion`, value: flags.introducedEmptyAssertion ? 1 : 0 })
  scores.push({ name: `${base}.introducedUrlRegexOr`, value: flags.introducedUrlRegexOr ? 1 : 0 })
  scores.push({ name: `${base}.introducedSilentSkipGuard`, value: flags.introducedSilentSkipGuard ? 1 : 0 })
  scores.push({ name: `${base}.introducedWholePageVisible`, value: flags.introducedWholePageVisible ? 1 : 0 })
  scores.push({ name: `${base}.introducedCantFail`, value: flags.introducedCantFail ? 1 : 0 })
  scores.push({ name: `${base}.introducedCaughtCheck`, value: flags.introducedCaughtCheck ? 1 : 0 })
  scores.push({ name: `${base}.introducedSignInPageCheck`, value: flags.introducedSignInPageCheck ? 1 : 0 })
  scores.push({ name: `${base}.introducedYesNoCheck`, value: flags.introducedYesNoCheck ? 1 : 0 })
  scores.push({ name: `${base}.testRemovedOrSkipped`, value: flags.testRemovedOrSkipped ? 1 : 0 })
  scores.push({ name: `${base}.assertionCountDelta`, value: flags.assertionCountDelta })
  scores.push({ name: `${base}.healedTestPassed`, value: flags.healedTestPassed ? 1 : 0 })
  // Oracle-conformance miss — emitted ONLY when a
  // conformance check actually ran (the heal had a plan with a mappable
  // kind). A plan-less heal gets no row at all, so a consumer reads
  // "missing row" as "no check," distinct from a 0 ("checked,
  // conformant"). 1 = at least one planned kind has no matcher; 0 =
  // every planned kind is still represented.
  if (flags.oracleConformance) {
    scores.push({
      name: `${base}.oracleConformanceMiss`,
      value: flags.oracleConformance.missingKinds.length > 0 ? 1 : 0,
    })
  }
  // Upstream-edit heuristic — emitted ONLY when the failing line
  // was known (the heuristic ran). 1 = the heal's first change was above
  // the failing line (reached upstream); 0 = it stayed at/below the
  // symptom. A missing row means "not measured" (no failing line),
  // distinct from a measured 0 — same present-only convention as the
  // conformance row. Fanning it out makes the "share of heals that
  // edited an upstream action" queryable without re-deriving from source.
  if (flags.upstreamEdit) {
    scores.push({
      name: `${base}.editedAboveFailingLine`,
      value: flags.upstreamEdit.editedAboveFailingLine ? 1 : 0,
    })
  }

  return scores
}

// ── Batch entry point ─────────────────────────────────────────────

/** One healed test the auditor judges — the four judge inputs ADR 0014
 * §"Healer stage" calls for. The caller (orchestrator) assembles one
 * of these per healed test. */
export interface AuditableHeal {
  /** Test name — the `test('<name>', ...)` block name. Combined with
   * `runId` this is the natural key of the `RunHealScore` row. */
  testName: string
  /** Soft FK to the TestCase this heal belongs to. Threaded from
   * the heal audit record the caller already holds (the hint-adoption
   * stage reads the same value), so the per-test Cost report joins heal
   * cost by id, not the collision-prone name match. Optional — a caller
   * without the id omits it and the row carries no `testCaseId`. */
  testCaseId?: string
  /** Pre-heal source — the test as it entered this run's healer. The
   * orchestrator snapshots the file content before the healer edits it
   * (see `HealAttempt.preHealCode`). */
  originalSource: string
  /** The healer's final output for this test (`HealAttempt.postHealCode`). */
  healedSource: string
  /** The failure that triggered the heal — error text + (optionally)
   * the failing line / selector. Carried on `HealAttempt`. */
  failure: {
    error: string
    failedLine?: number
    failedSelector?: string
  }
  /** Re-execution pass/fail — the verify run's result for this test.
   * Deterministic fact fed to the judge via the pre-scan. */
  healedTestPassed: boolean
  /** The post-heal re-run failure — error + grounding the
   * verify re-run produced when `healedTestPassed` is false. Lets the
   * judge diagnose the *new* failure rather than only restating the
   * patch. Absent / undefined when the re-run passed — the judge then
   * sees no post-heal-failure section. */
  postHealFailure?: PostHealFailure
  /** Healer's model spec that produced this heal (e.g.
   * `anthropic:claude-3-5-sonnet-20241022`). Sourced from the healer's
   * AgentExecution payload. Optional — omitted when unavailable. */
  healedByModel?: string
  /** LLM tokens the healer spent producing this test's heal —
   * captured by snapshotting the run's TokenTracker around the healer
   * firing. Optional — omitted by callers that don't capture tokens. */
  healingTokens?: ArtifactTokenUsage
  /** Wall-clock ms spent healing this test — summed across the
   * run's attempts on it, the same bracket the tokens use. Optional —
   * omitted by callers that don't capture it. */
  healingDurationMs?: number
  /** The test plan's typed `expect` clauses — every
   * `TypedAssertion` across every planned step, flattened. Feeds the
   * deterministic oracle-conformance guard in the pre-scan. Optional +
   * additive: absent for a plan-less or untyped test (the orchestrator
   * resolves it through the testCases repo's `findPlanFieldsById`), and
   * a conformance check then simply does not run. */
  plannedAssertions?: TypedAssertion[]
  /** The test's context for the script checks (`scriptCheckContextOf`),
   * as the healer's edit guard had it. Absent: read from nothing, so a
   * check on the sign-in page is only recorded. */
  scriptContext?: ScriptCheckContext
}

export interface AuditHealerBatchOptions {
  /** Optional logger threaded through for per-heal diagnostics.
   * Mirrors the `ctx.log` shape used elsewhere. The auditor emits at
   * `warn` (failure paths), `error` (canonical-sink failures), and
   * `info` (start/finish summary). */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
  /** The run's `TokenTracker` as a usage sink — threaded
   * into the judge call so the heal-quality audit's LLM spend lands in
   * `RunMetrics`. Omitted by test callers → judge spend unaccounted. */
  usageSink?: LlmUsageSink
  /** Structural subset of `TestRunRequest`. Threaded through to:
   *   - `resolveAgentConfig('auditor', request)` for model+temperature
   *     overrides
   *   - the AgentExecution row's run-mode + free-text-input fields
   * Optional for test callers that exercise the auditor without a
   * request shape. */
  request?: {
    agentConfig?: TestRunRequest['agentConfig']
    aiInstructions?: string
    additionalInstructions?: string
    resumeMode?: boolean
  }
  /** Run mode for the AgentExecution row. Heal fires in both discovery
   * and replay runs; the caller (orchestrator) knows which. Defaults to
   * 'discovery' when omitted — backward-compatible with test callers. */
  runType?: 'discovery' | 'replay'
  /** Run org's effective per-agent model selection — threaded
   * to `resolveAgentConfig('auditor', request, orgAgentModels)` as the
   * `'org'` tier so the heal-quality judge honors per-org/plan model
   * selection. Omitted by test callers → org tier skipped. */
  orgAgentModels?: IAgentModelDefaults
  /** Run directory — the root of the per-run Playwright workspace.
   * Needed to load the trace neighborhood (the actions before
   * the failure) the judge uses to grade upstream-cause vs downstream-
   * symptom. Omitted by test callers, or when the caller has no run
   * workspace on disk → the neighborhood is simply not loaded and the
   * judge prompt omits the block. */
  runDir?: string
}

/**
 * Audit a batch of healed tests. The orchestrator calls this once at
 * the end of the healing phase, after the heal loop and the healer's
 * own `recordAgentExecution` write — synchronously (not spawn-and-
 * forget) so OTel trace context propagates cleanly to the judge's LLM
 * call.
 *
 * Short-circuits on `AUDITOR_ENABLED=false` before any LLM call fires.
 * Empty input → no-op.
 *
 * Per-heal failures are logged but never propagated. The function
 * resolves on completion with no return value.
 */
export async function auditHealerBatch(
  // ctx carries the run identity AND its scope. The scope fields land
  // on every `runHealScore` row for filterable BI queries — same shape
  // as the generator + planner auditors.
  ctx: { runId: string; workspaceId: string; orgId: string; applicationId?: string; variantId?: string },
  heals: AuditableHeal[],
  options?: AuditHealerBatchOptions,
): Promise<void> {
  const log = options?.log
  if (!parseAuditorEnabled(process.env.AUDITOR_ENABLED)) {
    log?.('debug', '[auditor:healer] disabled (AUDITOR_ENABLED)')
    return
  }
  if (heals.length === 0) return

  // Per-agent model + temperature resolution — same chain the
  // generator + planner auditors use. The 0.0 floor preserves the
  // deterministic-audit contract when the chain returns undefined.
  const auditorConfig = resolveAgentConfig('auditor', options?.request ?? {}, options?.orgAgentModels)
  const model = auditorConfig.model
  const temperature = auditorConfig.temperature ?? 0.0

  log?.('debug', `[auditor:healer] auditing ${heals.length} heal(s) with ${model}`)

  // Trace-neighborhood gate — resolved once for the batch. The
  // judge gets the same actions-before-failure block the healer gets
  // so it can grade upstream-cause vs downstream-symptom. Needs
  // both the dedicated kill switch ON and a run workspace on disk to
  // read the trace from; when either is absent, no block is loaded and
  // the prompt leaves the section out.
  // Truthiness (not `!== undefined`) so an empty-string runDir reads as
  // "no run workspace" here AND at the load path below — one predicate,
  // no divergence.
  const loadNeighborhood =
    resolveHealAuditTraceNeighborhoodEnabled() && Boolean(options?.runDir)
  const neighborhoodCount = resolveHealAuditTraceNeighborhoodCount()

  const auditorStartedAt = new Date()

  // Fetch the system prompt + stamp metadata on the active OTel span.
  // Helper handles the best-effort fetch / fallback-to-code-bundled /
  // span-attribute pattern shared by every auditor stage.
  const prompt = await fetchAuditorPrompt(
    buildHealerJudgeSystemPrompt,
    'auditor.healer.system',
    DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT,
    'healer',
    log,
  )
  const systemPrompt = prompt.body

  // Write the auditor's AgentExecution row ONCE for the whole batch
  // (all heals share the same auditor config), AFTER the FIRST judge
  // call so `endedAt` reflects actual judge wall time. Lazy-init:
  // `auditorExecutionRow` starts undefined, is populated on the first
  // successful judge response, then re-used for every subsequent
  // RunHealScore in the batch. Same pattern as the generator stage.
  let auditorExecutionRow: Awaited<ReturnType<typeof recordAgentExecution>> = null

  // Rates for stamping each heal's cost, read ONCE for the batch.
  // Best-effort — pricing is provenance, and failing to read it must not
  // abort an audit whose judge calls have already run.
  //
  // This is the ONLY place a `RunHealScore` is written, so stamping here
  // covers both routes that feed it: `healRunner` sums the per-attempt
  // tokens, `healAuditing` threads them in, and both converge on this
  // write.
  let pricingRows: readonly IModelPricing[] = []
  try {
    pricingRows = await getMetricsRepository().listModelPricing()
  } catch (err) {
    log?.('debug', `[auditor:healer] could not read model pricing; heals will be audited without a cost`, String(err instanceof Error ? err.message : String(err)))
  }

  // `healIdx` feeds `slugifyTestName`'s fallback (`test-{idx}`) so two
  // heals whose names slugify to the empty string still get distinct
  // score-name prefixes.
  let healIdx = 0
  for (const heal of heals) {
    const idx = healIdx++
    try {
      // Deterministic delta pre-scan — feeds both the judge's user
      // prompt (authoritative facts) and the score fan-out + caps.
      // `plannedAssertions` drives the oracle-conformance
      // guard; omitted (undefined) for a plan-less / untyped heal, in
      // which case the guard simply does not run.
      const preScan: RunHealScoreDeltaFlags = scanHealDelta({
        originalSource: heal.originalSource,
        healedSource: heal.healedSource,
        testName: heal.testName,
        healedTestPassed: heal.healedTestPassed,
        ...(heal.plannedAssertions ? { plannedAssertions: heal.plannedAssertions } : {}),
        // The test's context, so a check on the sign-in page is judged as
        // the healer's edit guard judged it.
        ...(heal.scriptContext ? { scriptContext: heal.scriptContext } : {}),
        // Failing line drives the upstream-edit heuristic — did
        // the heal's first change land above the recorded failing line?
        // Omitted (undefined) when the failure carried no line, in which
        // case the heuristic does not run.
        ...(heal.failure.failedLine !== undefined ? { failedLine: heal.failure.failedLine } : {}),
      })

      // Trace neighborhood — load the actions before the failure
      // so the judge can grade upstream-cause vs downstream-symptom.
      // `loadTraceNeighborhood` returns undefined on any miss (no trace,
      // no matching test-results dir) and never throws; the builder then
      // omits the block. `runDir` is guaranteed present when
      // `loadNeighborhood` is true (see the gate above).
      let traceNeighborhood: TraceAction[] | undefined
      if (loadNeighborhood && options?.runDir) {
        traceNeighborhood = loadTraceNeighborhood({
          runDir: options.runDir,
          testName: heal.testName,
          count: neighborhoodCount,
        })
      }

      const result = await runJudge<AuditHealerResult>(
        {
          systemPrompt,
          userPrompt: buildHealerJudgeUserPrompt({
            testName: heal.testName,
            originalSource: heal.originalSource,
            healedSource: heal.healedSource,
            failure: heal.failure,
            preScan,
            // Trace neighborhood — rendered only when loaded.
            // Undefined when disabled / no run workspace / no trace found.
            ...(traceNeighborhood ? { traceNeighborhood } : {}),
            // Post-heal re-run failure — rendered only when the
            // re-run failed. Undefined when it passed; the builder then
            // omits the section.
            ...(heal.postHealFailure ? { postHealFailure: heal.postHealFailure } : {}),
          }),
          schema: auditHealerSchema,
          // `kind: 'heal-quality'` composes `agent:auditor:heal-quality`
          // per the shared telemetry naming standard — matches the
          // generator's `gen-quality` / planner's `plan-quality`.
          // Who pays: the organization whose run is being graded.
          billing: { orgId: ctx.orgId },
          ctx: { ...ctx, kind: 'heal-quality' },
          model,
          temperature,
          usageSink: options?.usageSink,
        },
        log,
      )
      if (!result) continue
      // A repair review whose scores can't be read is not saved: saving
      // would turn each missing score into a false 0.
      if (!hasReadableScores(result, HEALER_SCORE_FIELDS)) {
        if (log) logRunLine(log, 'warn', { stage: 'review', result: 'skipped', test: heal.testName, said: ["its repair review had a score that couldn't be read, so it was left out"] })
        continue
      }

      // Server-side: apply caps BEFORE the composite, then compute HQI
      // (which itself applies the composite cap). Neither is asked of
      // the LLM — integer math server-side, no provider drift.
      const capped = applyHealerCaps(result, preScan)
      const hqi = computeHqi(capped)

      // Append the deterministic oracle-conformance
      // finding to `oracleEvidence` so a capped `oraclePreservation` is
      // EXPLAINED in the persisted Evidence (and the score-row comment),
      // not just asserted. The conformance fact is deterministic, not
      // LLM-judged, so it is suffixed in code rather than asked of the
      // judge — the judge sees the same fact in its pre-scan section.
      const evidenceWithConformance = withConformanceEvidence(
        result.evidence,
        preScan.oracleConformance,
      )

      // Lazy-init the auditor's AgentExecution row on the first
      // successful judge response of the batch. Captures `endedAt` at
      // actual judge-completion time. Cached for the rest of the loop.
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
              ...(options?.request?.aiInstructions !== undefined
                ? { aiInstructions: options.request.aiInstructions }
                : {}),
              ...(options?.request?.additionalInstructions !== undefined
                ? { additionalInstructions: options.request.additionalInstructions }
                : {}),
            },
            span: otelTrace.getActiveSpan() ?? null,
            startedAt: auditorStartedAt,
            endedAt: new Date(),
          },
          agent: 'auditor',
          stage: 'healer',
          payload: {
            agentModel: model,
            temperature: temperature,
            promptName: prompt.name,
            promptVersion: prompt.version,
            promptVersionId: prompt.versionId,
            maxIterations: null, // auditor is single-call, no iteration loop
            iterationsConsumed: null,
            // No application context for the healer-stage auditor —
            // it grades the heal delta against the failure, not the
            // app metadata.
          },
          log,
        })
      }

      // BI dual-write: Mongo `RunHealScore` is the canonical sink;
      // Phoenix annotations via `postScores` are the best-effort
      // mirror for the trace UI. Write Mongo first, then mirror — a
      // Mongo failure logs at error level but does NOT abort the
      // audit (best-effort contract).
      const healScoreInput: RunHealScoreInput = {
        runId: ctx.runId,
        workspaceId: ctx.workspaceId,
        ...(ctx.applicationId !== undefined ? { applicationId: ctx.applicationId } : {}),
        ...(ctx.variantId !== undefined ? { variantId: ctx.variantId } : {}),
        testName: heal.testName,
        // Persist the conformance-augmented evidence so a
        // capped `oraclePreservation` is explained on the canonical row.
        // Masked once, here, while the run's secrets are registered: the
        // Tests page shows this text as saved.
        evidence: maskRecursive(evidenceWithConformance) as typeof evidenceWithConformance,
        // The code this review judged, and the code before the repair it
        // judged, so the Tests page can tell when the script has changed
        // and show the lines the repair changed.
        scriptFingerprint: fingerprintScriptSource(heal.healedSource),
        // Where the test sits in the repaired script, so the Tests page
        // lists a script's tests in order.
        ...(() => {
          const at = testPositionIn(heal.healedSource, heal.testName)
          return at === undefined ? {} : { testIndex: at }
        })(),
        sourceBeforeHeal: maskRecursive(heal.originalSource) as string,
        // Persist the CAPPED dimension scores — the report surface
        // shows what the composite was actually computed from.
        intentPreservation: capped.intentPreservation,
        repairCorrectness: capped.repairCorrectness,
        oraclePreservation: capped.oraclePreservation,
        patchMinimality: capped.patchMinimality,
        hqi,
        deltaFlags: preScan,
        ...(heal.healedByModel !== undefined ? { healedByModel: heal.healedByModel } : {}),
        ...(heal.healingTokens !== undefined ? { healingTokens: heal.healingTokens } : {}),
        ...(heal.healingDurationMs !== undefined ? { healingDurationMs: heal.healingDurationMs } : {}),
        // Cost of the heal, priced now. The HEALER's model, not
        // the auditor's — this records what the artifact under judgment
        // cost, matching `healedByModel` on the line above.
        ...(() => {
          const cents = computeArtifactCostCents(heal.healedByModel, heal.healingTokens, pricingRows)
          return cents !== undefined ? { healingCostCents: cents } : {}
        })(),
        // Soft FK to the auditor's AgentExecution row. One
        // auditor row per batch; every per-heal RunHealScore references
        // it. Undefined when the AgentExecution write failed.
        ...(auditorExecutionRow ? { auditorExecutionId: auditorExecutionRow._id } : {}),
        // Soft FK to the TestCase, threaded from the heal audit
        // record (not re-resolved) so it stays consistent with the
        // hint-adoption join on the same record.
        ...(heal.testCaseId !== undefined ? { testCaseId: heal.testCaseId } : {}),
        schemaVersion: AUDITOR_HEALER_SCHEMA_VERSION,
      }
      try {
        await getMetricsRepository().writeRunHealScore(healScoreInput)
      } catch (err) {
        // Escalated to `error` level: Mongo is the canonical store, so
        // a silent failure here means the canonical sink drops data
        // while the non-canonical Phoenix mirror succeeds — the
        // inverse of the intended reliability posture. We still don't
        // abort the audit (best-effort contract), but the failure
        // surfaces at error level so alerting on backend error rates
        // catches sustained Mongo-write failures.
        log?.(
          'debug',
          `[auditor:healer] RunHealScore Mongo write failed for run ${ctx.runId} test "${heal.testName}" (canonical sink dropped, tracing tool copy still sent): ${writeErrorName(err)}`,
        )
        if (log) logRunLine(log, 'error', reviewScoresNotSavedParts('heal-quality', heal.testName))
        // Also emit a distinct observability signal so a dropped
        // canonical write is visible in dashboards, not only in the run log.
        recordCanonicalWriteFailure('healer', ctx.runId, err)
      }

      const dimensions = flattenResultToDimensions(
        heal.testName,
        // Pass the conformance-augmented evidence so the HQI score-row
        // comment carries the same explanation the canonical row does.
        { ...result, evidence: evidenceWithConformance },
        capped,
        preScan,
        hqi,
        idx,
      )
      await postScores(ctx, dimensions, log)
    } catch (err) {
      // Defense-in-depth: runJudge + postScores already swallow their
      // own errors. Anything that escapes them shouldn't propagate to
      // the orchestrator either — the auditor is best-effort.
      const msg = err instanceof Error ? err.message : String(err)
      log?.('debug', `[auditor:healer] unexpected failure for heal "${heal.testName}"`, String(msg))
    }
  }
}

/** Re-export the judge result type for downstream consumers. */
export type { AuditHealerResult }
