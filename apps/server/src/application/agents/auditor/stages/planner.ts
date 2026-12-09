/**
 * Planner-stage auditor (ADR 0014).
 *
 * Fires at the end of the planner phase, after the planner emits its
 * JSON plan via the `done` tool. For each plan:
 *
 *   1. A deterministic pre-scan (`planner.preScan.ts`) runs server-
 *      side over the plan's JSON shape, identifying the five
 *      structural failure flags.
 *   2. The LLM judge receives the plan + request context + application
 *      context + the pre-scan results in its user prompt as
 *      authoritative facts, then scores the four LLM dimensions
 *      (one validation, three verification) with a structured
 *      evidence block.
 *   3. Per-dimension scores fan out to the scoring backend via
 *      `postScores` (Phoenix mirror). Pre-scan flag counts also fan
 *      out as separate `auditor.planner.flags.*` rows. The BI dashboard
 *      reads the same counts from the `RunPlanScore` row.
 *
 * Best-effort. Each plan audit is wrapped in try/catch so one judge
 * failure doesn't poison the orchestrator; the outer call site is
 * itself wrapped (defense in depth) but this function is designed
 * never to throw — the inner helpers (`runJudge`, `postScores`) return
 * on error rather than rethrow.
 *
 * Mongo BI persistence uses its own collection (the existing `RunScore`
 * is generator-audit-shaped: behaviorCorrectness/assertionQuality/etc.
 * don't fit a planner audit). This stage dual-writes: the
 * `RunPlanScore` row is the canonical copy, and `postScores` sends the
 * mirror.
 */
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import type { TestRunRequest } from '@server/types/index.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import { parseAuditorEnabled } from '../config.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { runJudge, postScores, recordCanonicalWriteFailure, writeErrorName, type AuditorScore } from '../judge.js'
import { maskRecursive } from '@server/infrastructure/observability/redaction.js'
import { fingerprintTestSteps } from '@server/domain/testCases/stepsFingerprint.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import {
  buildPlannerJudgeSystemPrompt,
  buildPlannerJudgeUserPrompt,
  DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT,
  auditPlannerSchema,
  type AuditPlannerResult,
  type AuditPlannerTestResult,
  type CandidateSummary,
} from './planner.prompt.js'
import type { AgentContext } from '@server/application/agents/types.js'
import { scanPlannerPlan, type PlannerPreScanResult, type PlanLinkContext } from './planner.preScan.js'
import { hasReadableScores, isReadableScore } from '../schemas.js'
import type { KeptSavedTest, SavedProvider } from '@server/domain/testPlans/checks/linkChecks.js'
import { slugifyTestName } from '../slug.js'
import { fetchAuditorPrompt } from '../promptFallback.js'
import { getMetricsRepository, type RunPlanScoreInput } from '@server/infrastructure/bi/index.js'
import { computeArtifactCostCents } from '@server/infrastructure/bi/pricing.js'
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import { recordAgentExecution } from '@server/application/bi/agentExecutionHelpers.js'
import { trace as otelTrace } from '@opentelemetry/api'
import type { ApplicationContextInputs } from '@server/application/agents/prompts/applicationContext.js'
import { countSaid, logRunLine, reviewScoresNotSavedParts } from '@server/application/pipeline/runLogLines.js'

// ── PQI weights + composite ───────────────────────────────────────

/** PQI weights, applied to each test's three scores. Fixed sum to 100 —
 * no N/A-able dimension remains after `instructionAdherence` merged into
 * `objectiveCompletion`. The validation (grounded-judgment) +
 * defect-catching axes carry the weight; buildability is secondary.
 * Tunable. */
export const PQI_WEIGHTS = {
  objectiveCompletion: 40,
  oracleQuality: 35,
  stepExecutability: 25,
} as const

/** Audit schema version stamped on every batch (mirrors the
 * generator's AUDIT_SCHEMA_VERSION). Bump when the dimension set,
 * ranges, or composite formula changes. v2: consolidated the
 * planner rubric to 3 dimensions (merged `instructionAdherence`, dropped
 * `coverageContribution`, sharpened `oracleQuality`, re-pinned
 * `objectiveCompletion` to grounded expert judgment). v3: per-test
 * `evidence.faultCheck`, and `oracleQuality` capped at 1 in code when it
 * says no check catches the test's named fault. v4: the pre-scan's caps
 * are applied in code too (`capScores`), not only stated in the rubric,
 * so a flagged test's stored scores never exceed them. v5:
 * `objectiveCompletion` and its evidence are scored per test, inside
 * `tests[]`, not once for the plan, and PQI is the mean of the tests'
 * weighted scores. */
export const AUDITOR_PLANNER_SCHEMA_VERSION = 5

/** The version an older-shape answer is saved under: the last one that
 * scored the objective once for the whole plan. */
const PLAN_WIDE_OBJECTIVE_SCHEMA_VERSION = 4

/** An answer in the shape the instructions asked for before audit schema
 * v5: a readable objective score at the top level and none on any test.
 * Its plan-wide words come along when the judge wrote them. Undefined
 * for an answer in the current shape. The zod schema has no top-level
 * score, so this reads past the type: the judge returns the whole answer,
 * extra fields included (`checkJudgeAnswer`). */
export function planWideObjectiveOf(judged: AuditPlannerResult): { score: number; evidence?: string } | undefined {
  const raw = judged as unknown as { objectiveCompletion?: unknown; planEvidence?: { objectiveEvidence?: unknown } }
  if (!isReadableScore(raw.objectiveCompletion)) return undefined
  if (judged.tests.some(t => (t as { objectiveCompletion?: unknown }).objectiveCompletion !== undefined)) return undefined
  const evidence = raw.planEvidence?.objectiveEvidence
  return { score: raw.objectiveCompletion as number, ...(typeof evidence === 'string' && evidence.trim() ? { evidence } : {}) }
}

/** Matches a `faultCheck` saying no check would fail under the fault. */
const NO_CHECK_CATCHES_FAULT = /^\s*none\b/i

/** Whether a saved `faultCheck` says no check catches the test's named
 * fault, which caps `oracleQuality` at 1. A missing `faultCheck` (a judge
 * that skipped the field) says nothing either way. The Tests page reads
 * the same test to name the cap. */
export function faultCheckSaysNoneCatches(faultCheck: string | undefined): boolean {
  return typeof faultCheck === 'string' && NO_CHECK_CATCHES_FAULT.test(faultCheck)
}

/** `faultCheckSaysNoneCatches` on a judged test. */
function faultCheckSaysMissed(t: AuditPlannerTestResult): boolean {
  return faultCheckSaysNoneCatches(t.evidence?.faultCheck)
}

/** Lower a score to `cap`, leaving a missing or non-numeric score as it
 * is. `Math.min` would turn `undefined` into `NaN`, and the PQI and the
 * saved row each handle a bad score their own way. */
function capAt(score: number, cap: number): number {
  return typeof score === 'number' && Number.isFinite(score) ? Math.min(score, cap) : score
}

/** Names of the tests the pre-scan flagged as not checking their own
 * outcome: no expects at all, an outcome step without one, or an empty
 * check. These are the flags that cap `oracleQuality`. */
function oracleFlaggedNames(preScan: PlannerPreScanResult): Set<string> {
  return new Set([
    ...preScan.testWithNoExpects.offenders.map(o => o.testName),
    ...preScan.outcomeStepMissingExpect.offenders.map(o => o.testName),
    ...preScan.weakExpect.locations.map(l => l.testName),
  ])
}

/** The three scores each test row of a plan review must carry. */
const PLAN_TEST_SCORE_FIELDS = ['objectiveCompletion', 'oracleQuality', 'stepExecutability'] as const

/** Apply every score cap this stage has, in code, whatever the model
 * scored:
 *
 * - `faultCheck` says no check catches the named fault: `oracleQuality` at most 1.
 * - pre-scan `testWithNoExpects`: `oracleQuality` 0.
 * - pre-scan `outcomeStepMissingExpect` or `weakExpect`: `oracleQuality` at most 1.
 * - pre-scan `missingFixtureForRole` or `requiresNothingProvides`: `stepExecutability` at most 1.
 *
 * The rubric states the same caps, and the judge usually applies them.
 * This makes them hold for any model. `duplicateTestNames` and
 * `splitIdentityFields` cap nothing.
 *
 * Caps are matched by test name, because the judge's scores carry no
 * suite. Two plan tests with one name are both capped: duplicate names
 * are flagged on their own, and a cap only lowers a score. Each cap is a
 * `Math.min`, so the lowest one wins and a later cap of 1 never raises an
 * earlier 0. A missing or non-numeric score is left as it is. Pure;
 * returns a new result. */
export function capScores(result: AuditPlannerResult, preScan: PlannerPreScanResult): AuditPlannerResult {
  const namesOf = (offenders: Array<{ testName: string }>) => new Set(offenders.map(o => o.testName))
  const noExpects = namesOf(preScan.testWithNoExpects.offenders)
  const weakOracle = new Set([
    ...namesOf(preScan.outcomeStepMissingExpect.offenders),
    ...namesOf(preScan.weakExpect.locations),
  ])
  const notRunnable = new Set([
    ...namesOf(preScan.missingFixtureForRole.offenders),
    ...namesOf(preScan.requiresNothingProvides.offenders),
  ])
  return {
    ...result,
    tests: result.tests.map(t => {
      let { oracleQuality, stepExecutability } = t
      if (faultCheckSaysMissed(t) || weakOracle.has(t.testName)) oracleQuality = capAt(oracleQuality, 1)
      if (noExpects.has(t.testName)) oracleQuality = capAt(oracleQuality, 0)
      if (notRunnable.has(t.testName)) stepExecutability = capAt(stepExecutability, 1)
      return oracleQuality === t.oracleQuality && stepExecutability === t.stepExecutability
        ? t
        : { ...t, oracleQuality, stepExecutability }
    }),
  }
}

/** Tests where the pre-scan and the judge disagree about whether the
 * test checks its own outcome, by name. */
export interface PlannerScoreDisagreements {
  /** Flagged by the pre-scan (no expects, an outcome step without one, or
   * an empty check), but the judge's `faultCheck` names a check that
   * would catch the fault. */
  flaggedButModelCatches: string[]
  /** The judge's `faultCheck` says no check catches the fault, but the
   * pre-scan flagged none of those three. */
  modelMissesButNotFlagged: string[]
}

/** True when the judge gave a real answer about the test's fault. A blank
 * answer, or the `"no description"` answer the prompt asks for when a test
 * has no description, says nothing about whether a check catches it. */
function faultCheckAnswered(faultCheck: unknown): faultCheck is string {
  return typeof faultCheck === 'string'
    && faultCheck.trim() !== ''
    && !/^\s*["']?no description\b/i.test(faultCheck)
}

/** Find where the pre-scan and the judge disagree, so the pre-scan's
 * phrase list can be kept current from data: a test the model says
 * catches nothing, with no flag, often shows an empty wording the
 * pre-scan doesn't know yet.
 *
 * Reads only `faultCheck` and the pre-scan, never the scores, so it gives
 * the same answer before or after `capScores`. Each test counts once, by
 * name, however many flags or empty checks it has. A test whose
 * `faultCheck` is missing, blank, or the prompt's `"no description"`
 * answer counts in neither group: the judge made no claim either way, and
 * reading that as "caught" would inflate the first count. The saved row,
 * the trace scores and the log line all read this one result. */
export function scoreDisagreements(result: AuditPlannerResult, preScan: PlannerPreScanResult): PlannerScoreDisagreements {
  const flagged = oracleFlaggedNames(preScan)
  const catches = new Set<string>()
  const misses = new Set<string>()
  for (const t of result.tests) {
    if (!faultCheckAnswered(t.evidence?.faultCheck)) continue
    const missed = faultCheckSaysMissed(t)
    if (flagged.has(t.testName) && !missed) catches.add(t.testName)
    if (!flagged.has(t.testName) && missed) misses.add(t.testName)
  }
  return { flaggedButModelCatches: [...catches], modelMissesButNotFlagged: [...misses] }
}

/** Compute the Plan Quality Index from a planner-stage audit result.
 *
 * Each test's three scores are weighted by `PQI_WEIGHTS` and scaled to
 * 0–100 (`Σ(score × 25 × weight) / 100`). PQI is the mean of those
 * per-test figures, rounded once at the end, so a plan's PQI is the same
 * whether its tests are read one by one or together. This mirrors the
 * script review, where every score belongs to one test.
 *
 * A plan with no tests scores 0: it gives nothing to check.
 *
 * A missing or non-numeric per-test score counts as 0 for that test
 * rather than turning the PQI into NaN. `runJudge` returns answers whose
 * only problems sit below the top level (judge.ts), and a NaN `pqi`
 * would fail the Mongo Number cast and drop the whole review. The batch
 * drops unreadable rows before this runs; this is the backstop. */
export function computePqi(result: AuditPlannerResult): number {
  const finite = (v: number): number => (Number.isFinite(v) ? v : 0)
  if (result.tests.length === 0) return 0
  const perTest = result.tests.map(t =>
    (finite(t.objectiveCompletion) * PQI_WEIGHTS.objectiveCompletion
      + finite(t.oracleQuality) * PQI_WEIGHTS.oracleQuality
      + finite(t.stepExecutability) * PQI_WEIGHTS.stepExecutability) * 25 / 100,
  )
  const pqi = Math.round(perTest.reduce((a, v) => a + v, 0) / perTest.length)
  // Final backstop — never emit a non-finite or out-of-range composite.
  return Number.isFinite(pqi) ? Math.max(0, Math.min(100, pqi)) : 0
}

// ── Score fan-out ─────────────────────────────────────────────────

/** Score-name prefix. Matches the `auditor.{stage}.*` convention the
 * generator uses (`auditor.generator.*`) — Phase 2 stages slot in as
 * siblings without collision. */
const SCORE_PREFIX = 'auditor.planner'

/** Walk the judge's structured result + the pre-scan, emit per-
 * dimension `AuditorScore` objects. Each plan contributes:
 *
 *   - 1 PQI composite (0–100), comment = the request summary
 *   - 1 testCount (count of tests in the plan, integer)
 *   - 5 pre-scan flag counts (auditor.planner.flags.<flagName>Count), and
 *     2 counts of where the pre-scan and the judge disagree
 *   - per test: 3 dimension scores (objectiveCompletion, oracleQuality,
 *     stepExecutability) — slug-suffixed
 *
 * Exported for unit testing — the integration test asserts the exact
 * score name set against the mocked scoring client.
 */
export function flattenResultToDimensions(
  result: AuditPlannerResult,
  preScan: PlannerPreScanResult,
  disagreements: PlannerScoreDisagreements,
  /** An older-shape answer's one plan-wide objective score. Mirrored at
   * plan level, as it was scored, instead of per test. */
  planWideObjective?: number,
): AuditorScore[] {
  const scores: AuditorScore[] = []

  // Composite + plan-level dimensions
  scores.push({
    name: `${SCORE_PREFIX}.pqi`,
    value: computePqi(result),
    // Evidence-rationale on the headline score so dashboards surface
    // the model's reasoning without forcing drill-down to per-dim.
    comment: renderPlanEvidenceComment(result),
  })
  if (planWideObjective !== undefined) scores.push({ name: `${SCORE_PREFIX}.objectiveCompletion`, value: planWideObjective })
  scores.push({ name: `${SCORE_PREFIX}.testCount`, value: result.tests.length })

  // Pre-scan flag counts. Per ADR 0014: deterministic flags fan out
  // as their own score family for forensic clean-signal analysis
  // (separate from the LLM-judged dimensions).
  scores.push({
    name: `${SCORE_PREFIX}.flags.testWithNoExpectsCount`,
    value: preScan.testWithNoExpects.offenders.length,
  })
  scores.push({
    name: `${SCORE_PREFIX}.flags.outcomeStepMissingExpectCount`,
    value: preScan.outcomeStepMissingExpect.offenders.length,
  })
  scores.push({
    name: `${SCORE_PREFIX}.flags.weakExpectCount`,
    value: preScan.weakExpect.locations.length,
  })
  scores.push({
    name: `${SCORE_PREFIX}.flags.signInPageCheckCount`,
    value: preScan.signInPageCheck.locations.length,
  })
  scores.push({
    name: `${SCORE_PREFIX}.flags.duplicateTestNamesCount`,
    value: preScan.duplicateTestNames.duplicates.length,
  })
  scores.push({
    name: `${SCORE_PREFIX}.flags.missingFixtureForRoleCount`,
    value: preScan.missingFixtureForRole.offenders.length,
  })
  // Where the pre-scan and the judge disagree (`scoreDisagreements`).
  scores.push({
    name: `${SCORE_PREFIX}.flags.flaggedButModelCatchesCount`,
    value: disagreements.flaggedButModelCatches.length,
  })
  scores.push({
    name: `${SCORE_PREFIX}.flags.modelMissesButNotFlaggedCount`,
    value: disagreements.modelMissesButNotFlagged.length,
  })

  // Schema-version stamp folded into the same batch as everything else
  // so the audit produces a single backend round-trip rather than two.
  // Mirrors the generator-stage `auditor.schemaVersion` purpose (lets
  // longitudinal analytics partition by `WHERE schemaVersion = N` per
  // stage) but lands as part of the same write — separate call would
  // double the per-audit network cost for no gain.
  scores.push({
    name: `${SCORE_PREFIX}.schemaVersion`,
    value: planWideObjective !== undefined ? PLAN_WIDE_OBJECTIVE_SCHEMA_VERSION : AUDITOR_PLANNER_SCHEMA_VERSION,
  })

  // Per-test dimensions.
  result.tests.forEach((test, idx) => {
    const slug = slugifyTestName(test.testName, idx)
    const base = `${SCORE_PREFIX}.tests.${slug}`
    if (planWideObjective === undefined) scores.push({ name: `${base}.objectiveCompletion`, value: test.objectiveCompletion })
    scores.push({ name: `${base}.oracleQuality`, value: test.oracleQuality })
    scores.push({ name: `${base}.stepExecutability`, value: test.stepExecutability })
  })

  return scores
}

/** Render the per-plan evidence into a multi-line comment for the
 * PQI score row. Mirrors the generator-stage `renderEvidenceComment`
 * pattern — operators get the "why" without drilling into the
 * structured evidence field directly. */
function renderPlanEvidenceComment(result: AuditPlannerResult): string {
  return `Request summary: ${result.planEvidence.requestSummary}`
}

/**
 * The saved test a plan review's row is about, by name within the run:
 * its id and a fingerprint of its steps. Nothing when no saved test has
 * the name, or when two do, since the review can't say which it meant.
 * Exported for its test.
 */
export function reviewedTestOf(
  testName: string,
  savedTests: AuditPlannerBatchInput['savedTests'],
): { testCaseId?: string; stepsFingerprint?: string } {
  const named = (savedTests ?? []).filter(t => t.name === testName)
  if (named.length !== 1) return {}
  return { testCaseId: named[0]!._id, stepsFingerprint: fingerprintTestSteps(named[0]!.mcpSteps ?? []) }
}

// ── Batch entry point ─────────────────────────────────────────────

export interface AuditPlannerBatchInput {
  /** The plan to audit. */
  plan: PlaywrightPlan
  /** The tests the run saved from this plan. Each reviewed test is matched
   * to one by name and its row stamped with that test's id and a
   * fingerprint of its steps (`reviewedTestOf`), so the Tests page can
   * show the review while the steps are the ones it judged. */
  savedTests?: ReadonlyArray<{ _id: string; name: string; mcpSteps?: ReadonlyArray<{ perform?: string; expect?: readonly unknown[] }> }>
  /** Request context for the rubric. Threaded straight from the
   * `TestRunRequest` the planner phase consumed. */
  request: TestRunRequest
  /** Application context (variant-scan-derived). When undefined, the
   * audit lacks the senior-tester-on-this-app grounding — judge gets
   * generic guidance only. */
  applicationContext?: ApplicationContextInputs
  /** Variant's existing-fixture roles list. Used for the pre-scan
   * `missingFixtureForRole` flag and rendered in the user prompt. */
  existingFixtureRoles?: readonly string[]
  /** The variant's saved tests that provide a label, and the saved tests
   * the plan sends again (ADR 0041), as the planner loaded them before
   * planning: the lists its `done` check read. Used for the pre-scan's
   * `requiresNothingProvides` flag and the counted tests, and rendered in
   * the user prompt. */
  savedProviders?: readonly SavedProvider[]
  keptSavedTests?: readonly KeptSavedTest[]
  /** Every role of every login, which the save reads to tell a sign-in
   * step from a test (`savedRoleAndType`). Used for the counted tests. */
  availableRoles?: readonly string[]
  /** The user's explicitly-selected candidate tests — the
   * directives the plan is graded against. Resolved from
   * `request.pickedCandidateIds` by the orchestrator. Omitted when the
   * user picked none. */
  pickedCandidates?: ReadonlyArray<CandidateSummary>
  /** The RAG-suggested candidates + reference-doc background the planner
   * was shown — auditor↔planner input parity. Produced by
   * `selectPlannerAuditContext(agentCtx.augmentation)` so one place owns
   * the mapping; omitted when the run had no augmentation. */
  suggestedCandidates?: ReadonlyArray<CandidateSummary>
  backgroundContext?: ReadonlyArray<{ filename: string; text: string }>
  /** LLM tokens the planner spent producing this plan —
   * captured by the orchestrator snapshotting the run's TokenTracker
   * around the planner phase. Stored on the `RunPlanScore` row.
   * Omitted by callers that don't capture tokens (unit tests). */
  planningTokens?: ArtifactTokenUsage
  /** Wall-clock ms the planner spent producing this plan — the
   * same bracket as the tokens. Omitted by callers that don't capture it. */
  planningDurationMs?: number
  /**
   * The model the PLANNER ran with — threaded in from the orchestrator so
   * this stage can price the plan it is judging.
   *
   * Passed in rather than read locally, and this is the whole point: the
   * `model` in scope inside this stage is the AUDITOR's judge model. It is
   * written as `payload.agentModel` on an `AgentExecution` row stamped
   * `agent: 'auditor'`, and pricing the planner's tokens with it would
   * silently bill the plan at the judge's rate. `RunPlanScore` carries no
   * model of its own — the report resolves the planner's model from the
   * run's planner `AgentExecution` — so the value has to come from
   * the caller that already holds it.
   *
   * Omitted by callers that don't have it (unit tests); the plan is then
   * stored with no cost rather than a wrong one.
   */
  plannerModel?: string
}

export interface AuditPlannerBatchOptions {
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
  /** The run's `TokenTracker` as a usage sink — threaded
   * into the judge call so the plan-quality audit's LLM spend lands in
   * `RunMetrics`. Omitted by test callers → judge spend unaccounted. */
  usageSink?: LlmUsageSink
  /** Run org's effective per-agent model selection — threaded
   * to `resolveAgentConfig('auditor', request, orgAgentModels)` as the
   * `'org'` tier so the plan-quality judge honors per-org/plan model
   * selection. Omitted by test callers → resolution skips the org tier
   * (AppSettings → env → hardcoded), same as before. */
  orgAgentModels?: IAgentModelDefaults
}

/**
 * Map the planner's RAG augmentation — the SAME object the planner agent
 * rendered into its own prompt — into the auditor's parity inputs:
 * the suggested-candidate summaries and the reference-doc
 * background the planner was shown. ONE place owns this transform so the
 * orchestrator passes it through rather than hand-rolling the union
 * mapping at the call site (and a future second caller reuses it).
 *
 * Candidates are reduced to `CandidateSummary` (name + description +
 * intent; no step scaffolds — the judge grades the finished plan, not
 * the scaffolds). Both augmentation kinds collapse to the same
 * `{filename,text}` background shape so the legacy-raw reference-docs
 * path and the rag summaries reach the judge uniformly. `'none'` /
 * absent → `{}` (a bare-objective run feeds the auditor nothing extra,
 * exactly as before these parity inputs existed).
 *
 * Exported for unit testing — the batch test pins each union kind.
 */
export function selectPlannerAuditContext(
  augmentation: AgentContext['augmentation'],
): {
  suggestedCandidates?: CandidateSummary[]
  backgroundContext?: Array<{ filename: string; text: string }>
} {
  if (!augmentation || augmentation.kind === 'none') return {}

  if (augmentation.kind === 'legacy-raw') {
    if (augmentation.referenceDocs.length === 0) return {}
    // Sort by filename to mirror the planner's own render and keep the
    // prompt deterministic run-to-run. Text is trimmed
    // at render time (`renderBackgroundContext`), as the planner does.
    return {
      backgroundContext: [...augmentation.referenceDocs]
        .sort((a, b) => a.filename.localeCompare(b.filename))
        .map(d => ({ filename: d.filename, text: d.text })),
    }
  }

  // kind === 'rag'. Mirror the planner's own `renderAugmentationSections`
  // so the auditor sees the SAME surface the planner did and the prompt
  // is deterministic: sort candidates by name, sort
  // background by filename, skip empty-summary docs, and carry the
  // `(truncated)` marker the planner shows on a clipped background doc.
  const out: {
    suggestedCandidates?: CandidateSummary[]
    backgroundContext?: Array<{ filename: string; text: string }>
  } = {}
  const candidates: CandidateSummary[] = [...augmentation.suggestedCandidates]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(c => ({
      name: c.name,
      ...(c.description ? { description: c.description } : {}),
      ...(c.intent ? { intent: c.intent } : {}),
    }))
  if (candidates.length > 0) out.suggestedCandidates = candidates
  const bg = augmentation.backgroundContexts
    .filter(b => b.backgroundContext.length > 0)
    .map(b => ({
      filename: b.truncated ? `${b.filename} (truncated)` : b.filename,
      text: b.backgroundContext,
    }))
    .sort((a, b) => a.filename.localeCompare(b.filename))
  if (bg.length > 0) out.backgroundContext = bg
  return out
}

/**
 * Audit a single plan emitted by the planner phase. The orchestrator
 * calls this once after the planner completes — synchronously (not
 * spawn-and-forget) so OTel trace context propagates cleanly.
 *
 * Short-circuits on `AUDITOR_ENABLED=false` before any LLM call fires
 * (consistent with the generator-stage auditor). Empty plan (zero
 * tests) still runs — produces an honest low PQI rather than skipping
 * silently.
 *
 * Failures are logged but never propagated.
 */
export async function auditPlannerBatch(
  ctx: { runId: string; workspaceId: string; orgId: string; applicationId?: string; variantId?: string },
  input: AuditPlannerBatchInput,
  options?: AuditPlannerBatchOptions,
): Promise<void> {
  const log = options?.log
  if (!parseAuditorEnabled(process.env.AUDITOR_ENABLED)) {
    log?.('debug', '[auditor:planner] disabled (AUDITOR_ENABLED)')
    return
  }

  // Per-agent model + temperature resolution — same chain the
  // generator-stage auditor uses. Per-stage breakout (separate model
  // for planner vs generator audits) is not built yet.
  const auditorConfig = resolveAgentConfig('auditor', input.request, options?.orgAgentModels)
  const model = auditorConfig.model
  const temperature = auditorConfig.temperature ?? 0.0

  const testCount = (input.plan.suites ?? []).reduce((a, s) => a + (s.tests?.length ?? 0), 0)
  log?.('debug', `[auditor:planner] auditing plan with ${testCount} test(s) using ${model}`)

  // (Schema-version stamp is folded into the final postScores batch
  // in `flattenResultToDimensions` so we avoid a redundant network
  // round-trip per audit.)

  // Deterministic pre-scan first — feeds both the judge's user prompt
  // (as authoritative facts) and the score fan-out (as flag counts).
  // The links are checked against what the planner's `done` check read,
  // and with the template's prerequisite setting, which the save follows.
  const linkContext: PlanLinkContext = {
    ...(input.savedProviders ? { savedProviders: input.savedProviders } : {}),
    ...(input.keptSavedTests ? { keptSavedTests: input.keptSavedTests } : {}),
    ...(input.request.planPrerequisiteTests !== undefined ? { planPrerequisiteTests: input.request.planPrerequisiteTests } : {}),
    ...(input.availableRoles ? { availableRoles: input.availableRoles } : {}),
  }
  const preScan = scanPlannerPlan({
    plan: input.plan,
    context: {
      ...(input.existingFixtureRoles ? { existingFixtureRoles: [...input.existingFixtureRoles] } : {}),
      ...linkContext,
      // The picked proposed tests, so the scan reproduces `done`'s
      // opposite-outcome check on the same sources.
      ...(input.pickedCandidates ? { pickedCandidates: input.pickedCandidates } : {}),
    },
  })

  const auditorStartedAt = new Date()

  // Fetch the system prompt + stamp metadata on the active OTel span.
  // Helper handles the best-effort fetch / fallback-to-code-bundled /
  // span-attribute pattern that's identical across every auditor stage.
  const prompt = await fetchAuditorPrompt(
    buildPlannerJudgeSystemPrompt,
    'auditor.planner.system',
    DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT,
    'planner',
    log,
  )
  const systemPrompt = prompt.body

  try {
    // The category-based input filter has been retired.
    // The auditor's judge now reads the same steering signals the
    // planner did: `aiInstructions` + `additionalInstructions` +
    // `maxTestCases`.
    const judged = await runJudge<AuditPlannerResult>(
      {
        systemPrompt,
        userPrompt: buildPlannerJudgeUserPrompt({
          plan: input.plan,
          request: {
            aiInstructions: input.request.aiInstructions,
            additionalInstructions: input.request.additionalInstructions,
            maxTestCases: input.request.maxTestCases,
          },
          applicationContext: input.applicationContext,
          existingFixtureRoles: input.existingFixtureRoles,
          ...(input.pickedCandidates ? { pickedCandidates: input.pickedCandidates } : {}),
          ...(input.suggestedCandidates ? { suggestedCandidates: input.suggestedCandidates } : {}),
          ...(input.backgroundContext ? { backgroundContext: input.backgroundContext } : {}),
          preScan,
          linkContext,
        }),
        schema: auditPlannerSchema,
        // `kind: 'plan-quality'` composes `agent:auditor:plan-quality`
        // per the shared telemetry naming standard. Matches the
        // generator-stage's `gen-quality` shape.
        // Who pays: the organization whose run is being graded.
        billing: { orgId: ctx.orgId },
        ctx: { ...ctx, kind: 'plan-quality' },
        model,
        temperature,
        usageSink: options?.usageSink,
      },
      log,
    )
    if (!judged) return
    // Instructions an admin edited before the objective was scored per
    // test can lead the judge to answer in the old shape: one objective
    // score for the whole plan, none on any test. That review is saved in
    // the older shape (`planWideObjective`), which every reader already
    // shows: no Tests page objective, one Analytics sample per plan. The
    // plan's score stands in for each test's below, so PQI is exactly the
    // old formula. Copying it onto each test as a per-test score would
    // claim a judgment the judge never made.
    const planWideObjective = planWideObjectiveOf(judged)
    if (planWideObjective) {
      if (log) logRunLine(log, 'warn', { stage: 'review', result: 'done', said: [`the plan review's instructions (${prompt.name}, version ${prompt.version}) scored the objective once for the whole plan, so it was saved in the older shape`, "copy the current default's per-test wording into them on the prompt screen"] })
      judged.tests = judged.tests.map(t => ({ ...t, objectiveCompletion: planWideObjective.score }))
    }
    // Scores that can't be read are never saved as a false 0. They are
    // checked before `capScores`, which could turn an invalid score into a
    // valid one. A test row with one is dropped; the whole review is
    // skipped when a plan with tests loses every row, since its PQI would
    // be built from nothing.
    const readableTests = judged.tests.filter(t => hasReadableScores(t, PLAN_TEST_SCORE_FIELDS))
    if (readableTests.length < judged.tests.length) {
      if (log) logRunLine(log, 'warn', { stage: 'review', result: 'skipped', said: [`${countSaid(judged.tests.length - readableTests.length, 'test review')} had a score that couldn't be read, so ${judged.tests.length - readableTests.length === 1 ? 'it was' : 'they were'} left out`] })
      if (readableTests.length === 0) {
        if (log) logRunLine(log, 'warn', { stage: 'review', result: 'skipped', said: ["the plan review was left out: none of its test scores could be read"] })
        return
      }
      judged.tests = readableTests
    }
    // Every score below, stored and mirrored, is read from the capped
    // result, so the report and the trace agree.
    const result = capScores(judged, preScan)
    const disagreements = scoreDisagreements(judged, preScan)
    if (disagreements.flaggedButModelCatches.length > 0 || disagreements.modelMissesButNotFlagged.length > 0) {
      // Names, so a new empty wording can be found from the log. The saved
      // row and the trace keep only the counts, like the other flags.
      log?.('debug', `[auditor:planner] pre-scan and judge disagree: ${disagreements.flaggedButModelCatches.length} flagged that the judge says a check catches, ${disagreements.modelMissesButNotFlagged.length} the judge says nothing catches that weren't flagged`)
    }

    // Write the auditor's AgentExecution row AFTER the judge call so
    // `endedAt` reflects the actual judge wall time, not just the
    // prompt-fetch moment. The audit row
    // below stamps the returned _id as `auditorExecutionId`. Best-
    // effort: helper logs + swallows Mongo failures; audit row still
    // writes (without the FK in that case).
    const auditorExecutionRow = await recordAgentExecution({
      ctx: {
        runId: ctx.runId,
        workspaceId: ctx.workspaceId,
        ...(ctx.applicationId !== undefined ? { applicationId: ctx.applicationId } : {}),
        ...(ctx.variantId !== undefined ? { variantId: ctx.variantId } : {}),
        runType: 'discovery', // planner audit only fires on discovery runs (planner phase only runs in discovery)
        isResume: Boolean(input.request.resumeMode),
        request: {
          ...(input.request.aiInstructions !== undefined ? { aiInstructions: input.request.aiInstructions } : {}),
          ...(input.request.additionalInstructions !== undefined ? { additionalInstructions: input.request.additionalInstructions } : {}),
        },
        span: otelTrace.getActiveSpan() ?? null,
        startedAt: auditorStartedAt,
        endedAt: new Date(),
      },
      agent: 'auditor',
      stage: 'planner',
      payload: {
        agentModel: model,
        temperature: temperature,
        promptName: prompt.name,
        promptVersion: prompt.version,
        promptVersionId: prompt.versionId,
        maxIterations: null, // auditor is single-call, no iteration loop
        iterationsConsumed: null,
        ...(input.applicationContext ? { applicationContext: input.applicationContext } : {}),
        // No toolAllowlist — auditor doesn't use MCP; forced-tool LLM call only.
      },
      log,
    })

    // What the plan cost to produce, priced now. Best-effort:
    // pricing is provenance, and a failed read must not abort an audit
    // whose judge call has already run — the plan is then stored without
    // a cost, which the report renders as a dash.
    let planCostCents: number | undefined
    try {
      planCostCents = computeArtifactCostCents(
        input.plannerModel,
        input.planningTokens,
        await getMetricsRepository().listModelPricing(),
      )
    } catch (err) {
      log?.('debug', `[auditor:planner] could not read model pricing; plan will be audited without a cost`, String(err instanceof Error ? err.message : String(err)))
    }

    // BI dual-write (mirrors the generator-stage pattern in
    // `auditGeneratorBatch`): Mongo `RunPlanScore` is the canonical
    // sink; Phoenix annotations via `postScores` are the best-effort
    // mirror for the trace UI. Write Mongo first, then mirror — a
    // Mongo failure logs at error level but does NOT abort the audit
    // (best-effort contract). The Phoenix mirror still fires so the
    // trace surface stays consistent with what the LLM produced even
    // if the canonical store is briefly broken.
    const pqi = computePqi(result)
    // An older-shape answer keeps its plan-wide score and words at the
    // top, its tests without one, and the older schema version.
    const legacyTest = <T extends { objectiveCompletion?: number; evidence: object }>(t: T) => {
      if (!planWideObjective) return t
      const { objectiveCompletion: _standIn, ...rest } = t
      return rest
    }
    // One of the two shapes, chosen by `planWideObjective` above; TypeScript
    // can't follow that choice through the spreads, so the type is stated.
    const planScoreInput = {
      runId: ctx.runId,
      workspaceId: ctx.workspaceId,
      ...(ctx.applicationId !== undefined ? { applicationId: ctx.applicationId } : {}),
      ...(ctx.variantId !== undefined ? { variantId: ctx.variantId } : {}),
      // Masked once, here, like each test's evidence below.
      evidence: maskRecursive({ requestSummary: result.planEvidence.requestSummary }) as typeof result.planEvidence,
      ...(planWideObjective ? { planWideObjective: maskRecursive(planWideObjective) as typeof planWideObjective } : {}),
      pqi,
      tests: result.tests.map(t => legacyTest({
        testName: t.testName,
        // Masked once, here, while the run's secrets are registered: the
        // Tests page shows this text as saved.
        evidence: maskRecursive(t.evidence) as typeof t.evidence,
        objectiveCompletion: t.objectiveCompletion,
        oracleQuality: t.oracleQuality,
        stepExecutability: t.stepExecutability,
        ...reviewedTestOf(t.testName, input.savedTests),
      })),
      flags: {
        testWithNoExpects: preScan.testWithNoExpects.offenders.length,
        outcomeStepMissingExpect: preScan.outcomeStepMissingExpect.offenders.length,
        weakExpect: preScan.weakExpect.locations.length,
        signInPageCheck: preScan.signInPageCheck.locations.length,
        duplicateTestNames: preScan.duplicateTestNames.duplicates.length,
        missingFixtureForRole: preScan.missingFixtureForRole.offenders.length,
        flaggedButModelCatches: disagreements.flaggedButModelCatches.length,
        modelMissesButNotFlagged: disagreements.modelMissesButNotFlagged.length,
      },
      schemaVersion: planWideObjective ? PLAN_WIDE_OBJECTIVE_SCHEMA_VERSION : AUDITOR_PLANNER_SCHEMA_VERSION,
      // Soft FK to the auditor's AgentExecution row. Undefined
      // when the AgentExecution write failed (helper is best-effort);
      // RunPlanScore stays writable + auditable but loses the join
      // path to "which auditor model/prompt produced this score" for
      // that specific row. Phoenix span attributes remain the
      // fallback for that drill-down.
      ...(auditorExecutionRow ? { auditorExecutionId: auditorExecutionRow._id } : {}),
      // Per-artifact planning tokens — the planner fires once
      // per run, so this run-level figure is accurate at plan grain.
      ...(input.planningTokens !== undefined ? { planningTokens: input.planningTokens } : {}),
      ...(input.planningDurationMs !== undefined ? { planningDurationMs: input.planningDurationMs } : {}),
      // Cost of the plan, priced now. `input.plannerModel` — NOT
      // the `model` in scope here, which is the auditor's own. See the
      // field's docstring on `AuditPlannerBatchInput`.
      ...(planCostCents !== undefined ? { planningCostCents: planCostCents } : {}),
    } as RunPlanScoreInput
    try {
      await getMetricsRepository().writeRunPlanScore(planScoreInput)
    } catch (err) {
      // Escalated to `error` level: same reasoning as the
      // generator-stage's RunScore write — Mongo is the canonical
      // store, so a silent failure here means the canonical sink
      // drops data while the non-canonical Phoenix mirror succeeds.
      // We still continue (best-effort contract) but the failure
      // surfaces at error level so alerting on backend error rates
      // catches sustained Mongo-write failures.
      log?.(
        'debug',
        `[auditor:planner] RunPlanScore Mongo write failed for run ${ctx.runId} (canonical sink dropped, tracing tool copy still sent): ${writeErrorName(err)}`,
      )
      if (log) logRunLine(log, 'error', reviewScoresNotSavedParts('plan-quality'))
      // Also emit a distinct observability signal so a dropped
      // canonical write is visible in dashboards, not only in the run log.
      recordCanonicalWriteFailure('planner', ctx.runId, err)
    }

    const scores = flattenResultToDimensions(result, preScan, disagreements, planWideObjective?.score)
    await postScores(ctx, scores, log)
  } catch (err) {
    // Defense-in-depth: runJudge + postScores already swallow their
    // own errors. Anything that escapes them shouldn't propagate.
    const msg = err instanceof Error ? err.message : String(err)
    log?.('debug', `[auditor:planner] unexpected failure`, String(msg))
  }
}

/** Re-export the per-test result type for downstream consumers. */
export type { AuditPlannerResult, AuditPlannerTestResult }
