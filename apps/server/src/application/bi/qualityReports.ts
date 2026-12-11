/**
 * qualityReports — fine-grained, row-level detail reports for the
 * Plan quality and Test quality analytics surfaces, plus the
 * per-test Cost report for the Cost tab's "By test" lens.
 *
 * The chart endpoints in `dashboardService.ts` aggregate the audit
 * collections into chart shapes. This module instead projects them
 * row-by-row: every audited test script (`RunScore`) and every
 * audited `(plan, test)` pair (`RunPlanScore` flattened) becomes one
 * report row carrying its per-category scores, evidence, per-artifact
 * tokens, and the cost stamped on it when it was audited.
 *
 * `getTestCostReport` is the odd one out: not a quality projection but a
 * cross-stage COST assembly — one row per test summing what it cost across
 * proposal, plan, generation, and heal. It lives here to reuse this
 * module's scope-resolution, window, and envelope internals rather than
 * export them; the module's role — row-level detail reports for the
 * analytics surfaces — accommodates it despite the "quality" in the name.
 *
 * Both reports are ~90% the same shape, so the two public functions
 * (`getTestQualityReport`, `getPlanQualityReport`) are thin: they
 * pick a collection and map rows, while the scope-name resolution,
 * the efficiency computation, the window default, and the response
 * envelope are shared internals below.
 *
 * Volume: each report caps its underlying score-doc query at
 * `REPORT_ROW_CAP`. The frontend loads the whole (capped) set and
 * sorts / filters / paginates client-side. When the cap
 * is hit, `truncated` is set so the UI can tell the operator to
 * narrow the filter.
 */
import { getMetricsRepository, isGradedCandidateScore, planObjectiveOf } from '@server/infrastructure/bi/index.js'
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import type { CandidateNotSavedBy } from '@server/db/biModels/CandidateScore.js'
import type { DashboardFilter } from './dashboardService.js'
import { resolveModelScopeRunIds } from './dashboardService.js'
import { scoreBand, type ScoreBand } from './scoreBands.js'
import { findManyByIds as findWorkspacesByIds } from '@server/domain/workspaces/workspaceRepository.js'
import { findManyByIds as findApplicationsByIds } from '@server/domain/applications/applicationRepository.js'
import { findManyByIds as findVariantsByIds } from '@server/domain/variants/variantRepository.js'
import { getOrgsByIdsIncludingDeleted } from '@server/domain/orgs/orgRepository.js'

/** Underlying score-doc query cap. The frontend holds the whole set
 * in memory for client-side sort/filter/paginate, so this also bounds
 * the report payload. 3000 audited artifacts is a very wide window in
 * practice; a real filter narrows it far below this. */
export const REPORT_ROW_CAP = 3000

/** Resolved org → workspace → application → variant scope for one
 * report row. Ids always present (from the score doc); names are
 * null when the entity was deleted or otherwise unresolvable — the
 * UI renders a null name as a dash. Shared by both report row types. */
export interface ReportScope {
  orgId: string | null
  orgName: string | null
  workspaceId: string
  workspaceName: string | null
  applicationId: string | null
  applicationName: string | null
  variantId: string | null
  variantName: string | null
}

/**
 * Cost / efficiency block for one row.
 *
 * The cost is READ from the row, stamped when the artifact was audited.
 * This used to be computed here on every request from the current
 * pricing table, on the reasoning that "pricing drifts, so freezing it
 * would mislead" — which had it backwards. Pricing drifting is precisely
 * why the figure must be frozen: recomputing meant a row was repriced
 * every time the catalog moved, and since model prices generally fall,
 * older work reported a cost lower than was ever paid for it.
 */
export interface RowEfficiency {
  /** What this artifact cost in integer cents, at the rates in force when
   * it was audited. Null when nothing was recorded — the row predates the
   * stamp, the model had no rate card at the time, or tokens were never
   * captured. Null renders as a dash; it is never inferred from today's
   * prices. Computed without a cache-read discount (per-artifact capture
   * does not split cache tokens), so it is a slight upper bound —
   * consistent across rows. */
  costCents: number | null
  /** Composite quality (TQI / PQI, 0-100) per US dollar. Null when
   * cost is unavailable. Higher is better. */
  qiPerDollar: number | null
  /** Composite quality per 1,000,000 total tokens. Pricing-
   * independent — available whenever tokens were captured. Higher is
   * better. This is the purer "model efficiency" signal. */
  qiPer1MTokens: number | null
}

/** Per-category evidence for a test-script row — the six fields the
 * generator-stage auditor emits. */
export interface TestQualityEvidence {
  actionPerformed: string
  strongestAssertion: string
  behaviorEvidence: string
  flakeEvidence: string
  locatorEvidence: string
  maintainabilityEvidence: string
}

/** One row of the Test quality report — one audited test script. */
export interface TestQualityReportRow {
  runId: string
  testName: string
  /** ISO 8601 — when the auditor recorded this score. */
  auditedAt: string
  scope: ReportScope
  /** Generator model spec (`RunScore.generatedByModel`). Null on rows
   * predating model attribution. */
  model: string | null
  /** Per-script generation tokens. Null on rows predating
   * per-artifact token capture. */
  tokens: ArtifactTokenUsage | null
  /** Wall-clock ms spent producing this artifact. Normalized to
   * one DTO name across the three reports even though the stored fields
   * are artifact-specific, so the table and CSV builders stay uniform.
   * Null on rows predating duration capture. */
  durationMs: number | null
  tqi: number
  /** 4-band classification of `tqi` — derived server-side so the
   * frontend maps band→color without re-deriving thresholds. */
  band: ScoreBand
  behaviorCorrectness: number
  assertionQuality: number
  flakeResistance: number
  locatorStrategy: number
  maintainability: number
  antiPatterns: {
    emptyAssertion: boolean
    urlRegexOr: boolean
    silentSkipGuard: boolean
    wholePageVisible: boolean
    cantFail: boolean
    caughtCheck: boolean
    signInPageCheck: boolean
    yesNoCheck: boolean
  }
  evidence: TestQualityEvidence
  efficiency: RowEfficiency
}

/** One row of the Plan quality report — one `(plan, test)` pair. A
 * plan with zero tests still yields a single row, with the per-test
 * fields null, so a bad (test-less) plan stays visible. */
export interface PlanQualityReportRow {
  runId: string
  auditedAt: string
  scope: ReportScope
  /** Planner model spec, resolved from the planner's `AgentExecution`
   * row. Null when no such row exists (older plans). */
  model: string | null
  /** Per-plan planning tokens. Repeats across the per-test
   * rows of the same plan. Null on plans predating token capture. */
  tokens: ArtifactTokenUsage | null
  /** Wall-clock ms spent producing this artifact. Normalized to
   * one DTO name across the three reports even though the stored fields
   * are artifact-specific, so the table and CSV builders stay uniform.
   * Null on rows predating duration capture. */
  durationMs: number | null
  /** Plan-level scores — repeat across every test row of the plan. */
  pqi: number
  /** 4-band classification of `pqi` — derived server-side. */
  band: ScoreBand
  /** "Covers test objective" for this row and the review's words for it:
   * the test's own on a plan scored per test, or the plan's one score on
   * an older plan, repeated on each of its rows (`planObjectiveOf`). Null
   * on a per-test plan's zero-test placeholder row, or when unreadable. */
  objectiveCompletion: number | null
  objectiveEvidence: string | null
  /** True when the objective score and words are an older plan's one
   * plan-wide score, not this test's own, so the report shows them with
   * the plan's evidence. */
  objectivePlanWide: boolean
  /** Per-test fields — null for the placeholder row of a zero-test plan. */
  testName: string | null
  oracleQuality: number | null
  stepExecutability: number | null
  /** Deterministic pre-scan flag counts — plan-level, repeat per row. */
  flags: {
    testWithNoExpects: number
    outcomeStepMissingExpect: number
    weakExpect: number
    duplicateTestNames: number
    missingFixtureForRole: number
  }
  planEvidence: {
    requestSummary: string
  }
  testEvidence: {
    representativeStep: string
    strongestExpect: string
  } | null
  efficiency: RowEfficiency
}

/** Per-test healer-stage evidence — the five fields the healer-stage
 * auditor emits (mirrors `RunHealScore.evidence`). */
export interface HealQualityEvidence {
  failureContext: string
  repairEvidence: string
  intentEvidence: string
  oracleEvidence: string
  patchEvidence: string
}

/** One row of the Heal quality report — one audited healed test (one
 * `RunHealScore`). Mirrors `TestQualityReportRow`: per-(run, test)
 * grain, carries the same `model` / `band` facet fields. */
export interface HealQualityReportRow {
  runId: string
  testName: string
  /** ISO 8601 — when the auditor recorded this score. */
  auditedAt: string
  scope: ReportScope
  /** Healer model spec (`RunHealScore.healedByModel`). Null on rows
   * predating model attribution. */
  model: string | null
  /** Per-test healing tokens. Null on rows predating
   * per-artifact token capture. */
  tokens: ArtifactTokenUsage | null
  /** Wall-clock ms spent producing this artifact. Normalized to
   * one DTO name across the three reports even though the stored fields
   * are artifact-specific, so the table and CSV builders stay uniform.
   * Null on rows predating duration capture. */
  durationMs: number | null
  hqi: number
  /** 4-band classification of `hqi` — derived server-side so the
   * frontend maps band→color without re-deriving thresholds. */
  band: ScoreBand
  /** Four HQI dimensions. */
  intentPreservation: number
  repairCorrectness: number
  oraclePreservation: number
  patchMinimality: number
  /** Deterministic delta-scan facts from the healer-stage pre-scan. */
  deltaFlags: {
    introducedEmptyAssertion: boolean
    introducedUrlRegexOr: boolean
    introducedSilentSkipGuard: boolean
    introducedWholePageVisible: boolean
    introducedCantFail: boolean
    introducedCaughtCheck: boolean
    introducedSignInPageCheck: boolean
    introducedYesNoCheck: boolean
    testRemovedOrSkipped: boolean
    assertionCountDelta: number
    healedTestPassed: boolean
  }
  evidence: HealQualityEvidence
  efficiency: RowEfficiency
}

/** One graded pass of a candidate. Present on the report
 * row when that pass was scored. A test is graded after the refiner only
 * when it was saved, so the refiner block is absent (null) for any test
 * that was not, whichever step stopped it. */
export interface CandidatePassBlock {
  /** True when the judge replied but its scores could not be read. The
   * block then has its evidence and null scores, CQI and band. */
  notGraded: boolean
  cqi: number | null
  /** 4-band classification of `cqi`, derived server-side. Null when not
   * graded. */
  band: ScoreBand | null
  requirementsFidelity: number | null
  testability: number | null
  /** The model that produced this pass. Null on an after-refiner pass of a
   * test no refiner read. */
  producedByModel: string | null
  /** True on an after-refiner pass whose grade is the proposer's, since the
   * test was the same to the judge both times. */
  sameGrade: boolean
  /** Soft FK to the persisted CandidateTest; null for a test that was not
   * saved, whichever step stopped it. The row's `notSaved` says which. */
  candidateTestId: string | null
  evidence: {
    requestSummary: string
    fidelityEvidence: string
    testabilityEvidence: string
  }
}

/** One row of the CQI report — one candidate, both passes side by side
 * Grain is `(proposalId, candidateOrdinal)`: the proposer
 * pass and the refiner pass of the SAME candidate. `refiner` is null for a
 * test that was not saved; `proposer` is effectively always present (every kept
 * candidate is scored on the proposer pass). No efficiency block — candidate
 * scores carry no token/cost capture. */
export interface CandidateQualityReportRow {
  proposalId: string
  candidateOrdinal: number
  candidateName: string
  intent: string
  /** ISO 8601 — the most recent of the two passes' score timestamps. */
  auditedAt: string
  scope: ReportScope
  /** Top-level facet fields (satisfy the shared `ReportFacetRow` contract).
   * Keyed on the after-refiner pass — the headline CQI: `model` is the
   * refiner pass's producing model (null when the test was not saved, so a
   * Model filter excludes those); `band` is the refiner band, falling back
   * to the proposer band only when the test was not saved. Null
   * when the pass it comes from is not graded: an earlier grade must not
   * stand for an unreadable later one, so such a row matches no band. */
  model: string | null
  band: ScoreBand | null
  proposer: CandidatePassBlock | null
  refiner: CandidatePassBlock | null
  /** Whether the test was saved: either pass carries a `candidateTestId`.
   * An exact copy the save matched to an existing test counts,
   * since it carries that test's id. */
  saved: boolean
  /** Why the test was not saved. Null when it was saved. `by` is
   * null for a row graded before the reason was recorded; `reason` is the
   * refiner's own line, present only when the refiner removed it. */
  notSaved: { by: CandidateNotSavedBy | null; reason: string | null } | null
  /** Whether its grades rest on only the start of its source. Both passes are
   * graded on one text, so it is the test's. */
  sourceTooLong: boolean
}

/** Report envelope shared by both reports. */
export interface QualityReport<TRow> {
  rows: TRow[]
  /** True when the score-doc query hit `rowCap` — the report shows the
   * most-recent `rowCap` artifacts; narrow the filter to see the rest. */
  truncated: boolean
  rowCap: number
  /** ISO 8601 — when this report was generated (for the CSV header). */
  generatedAt: string
}

// ── Shared internals ────────────────────────────────────────────────

/** Default 30-day window when the filter carries no lower bound —
 * matches the chart endpoints in `dashboardService.ts`. */
function defaultWindowStart(): Date {
  return new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function distinct(ids: readonly (string | undefined)[]): string[] {
  return [...new Set(ids.filter((id): id is string => !!id))]
}

/** Common scope + window filter both reports apply to their score
 * collection. `RunScoreFilter` and `RunPlanScoreFilter` both accept
 * this exact subset. */
function toScoreQueryFilter(filter: DashboardFilter) {
  return {
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    createdAfter: filter.completedAfter ?? defaultWindowStart(),
    createdBefore: filter.completedBefore,
    limit: REPORT_ROW_CAP,
  }
}

interface ScopeIndex {
  workspaces: Map<string, { name: string; orgId: string }>
  orgs: Map<string, string>
  applications: Map<string, string>
  variants: Map<string, string>
}

/** Batch-resolve display names for every distinct workspace /
 * application / variant id in a report's result set (and, via the
 * workspaces, their orgs). Bounded work — one query per entity type
 * over the DISTINCT ids, not one per row. */
async function buildScopeIndex(
  workspaceIds: string[],
  applicationIds: string[],
  variantIds: string[],
): Promise<ScopeIndex> {
  const [workspaceDocs, appDocs, variantDocs] = await Promise.all([
    findWorkspacesByIds(workspaceIds),
    findApplicationsByIds(applicationIds),
    findVariantsByIds(variantIds),
  ])
  const workspaces = new Map<string, { name: string; orgId: string }>()
  for (const w of workspaceDocs) workspaces.set(w._id, { name: w.name, orgId: w.orgId })
  const orgIds = distinct(workspaceDocs.map(w => w.orgId))
  const orgDocs = await getOrgsByIdsIncludingDeleted(orgIds)
  const orgs = new Map<string, string>()
  for (const o of orgDocs) orgs.set(o._id, o.name)
  const applications = new Map<string, string>()
  for (const a of appDocs) applications.set(a._id, a.name)
  const variants = new Map<string, string>()
  for (const v of variantDocs) {
    variants.set(v._id, v.name || v.baseUrl || v._id.slice(0, 8))
  }
  return { workspaces, orgs, applications, variants }
}

function buildScope(
  index: ScopeIndex,
  workspaceId: string,
  applicationId: string | undefined,
  variantId: string | undefined,
): ReportScope {
  const ws = index.workspaces.get(workspaceId)
  const orgId = ws?.orgId ?? null
  return {
    orgId,
    orgName: orgId ? index.orgs.get(orgId) ?? null : null,
    workspaceId,
    workspaceName: ws?.name ?? null,
    applicationId: applicationId ?? null,
    applicationName: applicationId ? index.applications.get(applicationId) ?? null : null,
    variantId: variantId ?? null,
    variantName: variantId ? index.variants.get(variantId) ?? null : null,
  }
}

/**
 * Derive the cost / efficiency block for one row from its composite score,
 * per-artifact tokens, and the cost STAMPED on the row when it was audited.
 *
 * The cost is read, not computed. It used to be re-derived here on
 * every request from the live pricing catalog, which meant a row was
 * repriced whenever the price list moved. Model prices generally fall, so
 * historical work claimed to have been cheaper than it was, and its
 * quality-per-dollar — cost in the denominator — looked better than it was.
 * The same run also reported one cost in the analytics drill-down, which
 * reads the stamped run rollup, and a different one here.
 *
 * `ModelPricing` states the rule this now follows: cost is persisted at the
 * time the work happened so a later price change does not rewrite history.
 *
 * `costCents` absent means genuinely unknown — the row predates the stamp,
 * the model had no rate card when it was audited, or the model was unknown.
 * All render as a dash. Nothing is inferred from today's catalog, because
 * anything inferred now would be the old bug with extra steps.
 */
function computeEfficiency(
  composite: number,
  tokens: ArtifactTokenUsage | null,
  storedCostCents: number | undefined,
): RowEfficiency {
  if (!tokens || tokens.totalTokens <= 0) {
    return { costCents: null, qiPerDollar: null, qiPer1MTokens: null }
  }
  const qiPer1MTokens = round2((composite * 1_000_000) / tokens.totalTokens)
  const costCents = storedCostCents ?? null
  const qiPerDollar =
    costCents !== null && costCents > 0
      ? round2(composite / (costCents / 100))
      : null
  return { costCents, qiPerDollar, qiPer1MTokens }
}

// ── Test quality report ─────────────────────────────────────────────

export async function getTestQualityReport(
  filter: DashboardFilter,
): Promise<QualityReport<TestQualityReportRow>> {
  const repo = getMetricsRepository()
  // Row-level Model filter: the generator stamps its model on each
  // score, so push it to the DB (cap-safe). Rows with no generator model are
  // excluded by a concrete selection (the intended "Unknown excluded").
  const scores = await repo.findRunScores({
    ...toScoreQueryFilter(filter),
    ...(filter.modelSpec ? { generatedByModel: filter.modelSpec } : {}),
  })
  const truncated = scores.length >= REPORT_ROW_CAP

  // No pricing read: cost is stamped on the row at audit time.
  const index = await buildScopeIndex(
    distinct(scores.map(s => s.workspaceId)),
    distinct(scores.map(s => s.applicationId)),
    distinct(scores.map(s => s.variantId)),
  )

  const rows: TestQualityReportRow[] = scores.map(s => {
    const tokens = s.generationTokens ?? null
    const durationMs = s.generationDurationMs ?? null
    const model = s.generatedByModel ?? null
    return {
      runId: s.runId,
      testName: s.testName,
      auditedAt: new Date(s.createdAt).toISOString(),
      scope: buildScope(index, s.workspaceId, s.applicationId, s.variantId),
      model,
      tokens,
      durationMs,
      tqi: s.tqi,
      band: scoreBand(s.tqi),
      behaviorCorrectness: s.behaviorCorrectness,
      assertionQuality: s.assertionQuality,
      flakeResistance: s.flakeResistance,
      locatorStrategy: s.locatorStrategy,
      maintainability: s.maintainability,
      antiPatterns: {
        emptyAssertion: s.antiPatterns.emptyAssertion,
        urlRegexOr: s.antiPatterns.urlRegexOr,
        silentSkipGuard: s.antiPatterns.silentSkipGuard,
        wholePageVisible: s.antiPatterns.wholePageVisible,
        cantFail: s.antiPatterns.cantFail,
        caughtCheck: s.antiPatterns.caughtCheck,
        signInPageCheck: s.antiPatterns.signInPageCheck,
        yesNoCheck: s.antiPatterns.yesNoCheck,
      },
      evidence: {
        actionPerformed: s.evidence.actionPerformed,
        strongestAssertion: s.evidence.strongestAssertion,
        behaviorEvidence: s.evidence.behaviorEvidence,
        flakeEvidence: s.evidence.flakeEvidence,
        locatorEvidence: s.evidence.locatorEvidence,
        maintainabilityEvidence: s.evidence.maintainabilityEvidence,
      },
      efficiency: computeEfficiency(s.tqi, tokens, s.generationCostCents),
    }
  })

  return {
    rows,
    truncated,
    rowCap: REPORT_ROW_CAP,
    generatedAt: new Date().toISOString(),
  }
}

// ── Heal quality report ─────────────────────────────────────────────

export async function getHealQualityReport(
  filter: DashboardFilter,
): Promise<QualityReport<HealQualityReportRow>> {
  const repo = getMetricsRepository()
  // Row-level Model filter pushed to the DB via the healer's model.
  const scores = await repo.findRunHealScores({
    ...toScoreQueryFilter(filter),
    ...(filter.modelSpec ? { healedByModel: filter.modelSpec } : {}),
  })
  const truncated = scores.length >= REPORT_ROW_CAP

  // No pricing read: cost is stamped on the row at audit time.
  const index = await buildScopeIndex(
    distinct(scores.map(s => s.workspaceId)),
    distinct(scores.map(s => s.applicationId)),
    distinct(scores.map(s => s.variantId)),
  )

  const rows: HealQualityReportRow[] = scores.map(s => {
    const tokens = s.healingTokens ?? null
    const durationMs = s.healingDurationMs ?? null
    const model = s.healedByModel ?? null
    return {
      runId: s.runId,
      testName: s.testName,
      auditedAt: new Date(s.createdAt).toISOString(),
      scope: buildScope(index, s.workspaceId, s.applicationId, s.variantId),
      model,
      tokens,
      durationMs,
      hqi: s.hqi,
      band: scoreBand(s.hqi),
      intentPreservation: s.intentPreservation,
      repairCorrectness: s.repairCorrectness,
      oraclePreservation: s.oraclePreservation,
      patchMinimality: s.patchMinimality,
      deltaFlags: {
        introducedEmptyAssertion: s.deltaFlags.introducedEmptyAssertion,
        introducedUrlRegexOr: s.deltaFlags.introducedUrlRegexOr,
        introducedSilentSkipGuard: s.deltaFlags.introducedSilentSkipGuard,
        introducedWholePageVisible: s.deltaFlags.introducedWholePageVisible,
        introducedCantFail: s.deltaFlags.introducedCantFail,
        introducedCaughtCheck: s.deltaFlags.introducedCaughtCheck,
        introducedSignInPageCheck: s.deltaFlags.introducedSignInPageCheck,
        introducedYesNoCheck: s.deltaFlags.introducedYesNoCheck,
        testRemovedOrSkipped: s.deltaFlags.testRemovedOrSkipped,
        assertionCountDelta: s.deltaFlags.assertionCountDelta,
        healedTestPassed: s.deltaFlags.healedTestPassed,
      },
      evidence: {
        failureContext: s.evidence.failureContext,
        // `?? ''` — lean reads bypass the schema default, so an older
        // row (carried `robustnessEvidence`, no `repairEvidence`) surfaces
        // undefined; coalesce in the reader.
        repairEvidence: s.evidence.repairEvidence ?? '',
        intentEvidence: s.evidence.intentEvidence,
        oracleEvidence: s.evidence.oracleEvidence,
        patchEvidence: s.evidence.patchEvidence,
      },
      efficiency: computeEfficiency(s.hqi, tokens, s.healingCostCents),
    }
  })

  return {
    rows,
    truncated,
    rowCap: REPORT_ROW_CAP,
    generatedAt: new Date().toISOString(),
  }
}

// ── Plan quality report ─────────────────────────────────────────────

export async function getPlanQualityReport(
  filter: DashboardFilter,
): Promise<QualityReport<PlanQualityReportRow>> {
  const repo = getMetricsRepository()
  // The planner model comes from AgentExecution (not the plan-score
  // doc), so the row-level Model filter can't be a DB field predicate. When a
  // model is selected, pre-narrow to runs that USED it BEFORE the cap, then
  // filter rows exactly by the resolved planner model below.
  const modelRunIds = await resolveModelScopeRunIds(filter)
  const planScores = await repo.findRunPlanScores({
    ...toScoreQueryFilter(filter),
    ...(modelRunIds ? { runIds: modelRunIds } : {}),
  })
  const truncated = planScores.length >= REPORT_ROW_CAP

  const runIds = distinct(planScores.map(p => p.runId))
  // No pricing read: cost is stamped on the row at audit time. The
  // AgentExecution read stays — it still supplies the model COLUMN, which
  // this row has never carried.
  const [index, agentExecs] = await Promise.all([
    buildScopeIndex(
      distinct(planScores.map(p => p.workspaceId)),
      distinct(planScores.map(p => p.applicationId)),
      distinct(planScores.map(p => p.variantId)),
    ),
    repo.findAgentExecutionsByRunIds(runIds),
  ])

  // Planner model per run — the plan audit's `RunPlanScore` carries no
  // model field, so resolve it from the planner's AgentExecution row.
  const plannerModelByRun = new Map<string, string>()
  for (const ae of agentExecs) {
    if (ae.agent === 'planner') plannerModelByRun.set(ae.runId, ae.agentModel)
  }

  const rows: PlanQualityReportRow[] = []
  for (const p of planScores) {
    const model = plannerModelByRun.get(p.runId) ?? null
    const tokens = p.planningTokens ?? null
    const durationMs = p.planningDurationMs ?? null
    // Plan-level fields are computed once and shared by reference
    // across every per-test row of this plan — the response is
    // read-only and serialized once.
    const shared = {
      runId: p.runId,
      auditedAt: new Date(p.createdAt).toISOString(),
      scope: buildScope(index, p.workspaceId, p.applicationId, p.variantId),
      model,
      tokens,
      durationMs,
      pqi: p.pqi,
      band: scoreBand(p.pqi),
      flags: {
        testWithNoExpects: p.flags.testWithNoExpects,
        outcomeStepMissingExpect: p.flags.outcomeStepMissingExpect,
        weakExpect: p.flags.weakExpect,
        duplicateTestNames: p.flags.duplicateTestNames,
        missingFixtureForRole: p.flags.missingFixtureForRole,
      },
      planEvidence: {
        requestSummary: p.evidence.requestSummary,
      },
      efficiency: computeEfficiency(p.pqi, tokens, p.planningCostCents),
    }
    const objectiveOf = (t: (typeof p.tests)[number] | undefined) => {
      const { score, evidence, planWide } = planObjectiveOf(p, t)
      return { objectiveCompletion: score ?? null, objectiveEvidence: evidence ?? null, objectivePlanWide: planWide }
    }
    if (p.tests.length === 0) {
      // A test-less plan still gets one row so a bad plan stays
      // visible in the report rather than vanishing.
      rows.push({
        ...shared,
        ...objectiveOf(undefined),
        testName: null,
        oracleQuality: null,
        stepExecutability: null,
        testEvidence: null,
      })
    } else {
      for (const t of p.tests) {
        rows.push({
          ...shared,
          ...objectiveOf(t),
          testName: t.testName,
          oracleQuality: t.oracleQuality,
          stepExecutability: t.stepExecutability,
          testEvidence: {
            representativeStep: t.evidence.representativeStep,
            strongestExpect: t.evidence.strongestExpect,
          },
        })
      }
    }
  }

  // Exact row-level filter by the resolved planner model. The
  // pre-narrow above is a superset (runs that used the model by ANY agent);
  // this keeps only rows the PLANNER produced with it. `row.model === spec`
  // also excludes unresolved (`null`, "Unknown") rows, as intended.
  const filteredRows = filter.modelSpec
    ? rows.filter(r => r.model === filter.modelSpec)
    : rows

  return {
    rows: filteredRows,
    truncated,
    rowCap: REPORT_ROW_CAP,
    generatedAt: new Date().toISOString(),
  }
}

// ── CQI report (candidate quality) ──────────────────────────────────

export async function getCandidateQualityReport(
  filter: DashboardFilter,
): Promise<QualityReport<CandidateQualityReportRow>> {
  const repo = getMetricsRepository()
  // A candidate is up to TWO score docs (proposer + refiner). A plain
  // REPORT_ROW_CAP doc cap would cap the report to ~half as many candidates
  // and misreport truncation, so the doc cap is sized for two passes.
  const DOC_CAP = REPORT_ROW_CAP * 2
  const scopeFilter = toScoreQueryFilter(filter)

  let scores: Awaited<ReturnType<typeof repo.findCandidateScores>>
  let truncated: boolean
  if (filter.modelSpec) {
    // The Model filter keys on the after-refiner pass. Pre-narrow to the
    // refiner rows produced by that model (cap-safe: the cap is spent on
    // MATCHING candidates, not on all rows), then fetch the paired proposer
    // rows for their proposals. Mirrors the plan report's model pre-narrow.
    // Dropped candidates have no refiner row, so they are excluded, by
    // design.
    const refinerRows = await repo.findCandidateScores({
      ...scopeFilter,
      producedByModel: filter.modelSpec,
      pass: 'refiner',
      limit: REPORT_ROW_CAP,
    })
    truncated = refinerRows.length >= REPORT_ROW_CAP
    const proposalIds = distinct(refinerRows.map(r => r.proposalId))
    const proposerRows =
      proposalIds.length > 0
        ? await repo.findCandidateScores({ ...scopeFilter, pass: 'proposer', proposalIds, limit: DOC_CAP })
        : []
    // A proposal can hold other candidates the model filter didn't match —
    // keep only the proposer rows whose candidate has a matching refiner row.
    const refinerKeys = new Set(refinerRows.map(r => `${r.proposalId}::${r.candidateOrdinal}`))
    scores = [
      ...refinerRows,
      ...proposerRows.filter(p => refinerKeys.has(`${p.proposalId}::${p.candidateOrdinal}`)),
    ]
  } else {
    // No model filter: fetch both passes in scope. `producedByModel` is NOT
    // pushed to the DB (it would wrongly drop a proposer pass produced by a
    // different model than the refiner).
    scores = await repo.findCandidateScores({ ...scopeFilter, limit: DOC_CAP })
    truncated = scores.length >= DOC_CAP
  }

  const index = await buildScopeIndex(
    distinct(scores.map(s => s.workspaceId)),
    distinct(scores.map(s => s.applicationId)),
    distinct(scores.map(s => s.variantId)),
  )

  // Group the two passes by candidate, preserving first-seen order (the
  // fetch is already sorted newest-first).
  type ScoreDoc = (typeof scores)[number]
  const groups = new Map<string, { proposer?: ScoreDoc; refiner?: ScoreDoc }>()
  const order: string[] = []
  for (const s of scores) {
    const key = `${s.proposalId}::${s.candidateOrdinal}`
    let g = groups.get(key)
    if (!g) {
      g = {}
      groups.set(key, g)
      order.push(key)
    }
    if (s.pass === 'proposer') g.proposer = s
    else g.refiner = s
  }

  const toBlock = (s: ScoreDoc): CandidatePassBlock => ({
    ...(isGradedCandidateScore(s)
      ? {
          notGraded: false,
          cqi: s.cqi,
          band: scoreBand(s.cqi),
          requirementsFidelity: s.requirementsFidelity,
          testability: s.testability,
        }
      : { notGraded: true, cqi: null, band: null, requirementsFidelity: null, testability: null }),
    producedByModel: s.producedByModel ?? null,
    sameGrade: s.sameGrade === true,
    candidateTestId: s.candidateTestId ?? null,
    evidence: {
      requestSummary: s.evidence.requestSummary,
      fidelityEvidence: s.evidence.fidelityEvidence,
      testabilityEvidence: s.evidence.testabilityEvidence,
    },
  })

  const rows: CandidateQualityReportRow[] = []
  for (const key of order) {
    const g = groups.get(key)!
    const head = g.proposer ?? g.refiner!
    const proposer = g.proposer ? toBlock(g.proposer) : null
    const refiner = g.refiner ? toBlock(g.refiner) : null
    const saved = typeof g.proposer?.candidateTestId === 'string' || typeof g.refiner?.candidateTestId === 'string'
    // Only an unsaved test has a refiner-less pair, so the reason is on
    // its proposer row.
    const reasonRow = g.proposer ?? g.refiner
    const notSaved = saved
      ? null
      : { by: reasonRow?.notSavedBy ?? null, reason: reasonRow?.notSavedReason ?? null }
    const auditedAtMs = Math.max(
      g.proposer ? new Date(g.proposer.createdAt).getTime() : 0,
      g.refiner ? new Date(g.refiner.createdAt).getTime() : 0,
    )
    rows.push({
      proposalId: head.proposalId,
      candidateOrdinal: head.candidateOrdinal,
      candidateName: head.candidateName,
      intent: head.intent,
      auditedAt: new Date(auditedAtMs).toISOString(),
      scope: buildScope(index, head.workspaceId, head.applicationId, head.variantId),
      // Headline facet = after-refiner pass. Model null when dropped so a
      // Model filter excludes drops; band falls back to the proposer band
      // only for a drop. A not-graded pass gives a null band, never the
      // other pass's.
      model: refiner?.producedByModel ?? null,
      band: refiner ? refiner.band : proposer ? proposer.band : null,
      proposer,
      refiner,
      saved,
      notSaved,
      sourceTooLong: g.proposer?.sourceTooLong === true || g.refiner?.sourceTooLong === true,
    })
  }

  // Row-level Model filter on the after-refiner pass. A null model (dropped
  // candidate) never equals a selected spec, so drops are excluded whenever
  // a model is chosen — matching the slice's decision.
  const filteredRows = filter.modelSpec ? rows.filter(r => r.model === filter.modelSpec) : rows

  return {
    rows: filteredRows,
    truncated,
    rowCap: REPORT_ROW_CAP,
    generatedAt: new Date().toISOString(),
  }
}

// ── Test cost report ────────────────────────────────────────────────

/** One row of the per-test Cost report: a test and what it cost across
 * every stage, within the shared filter window.
 *
 * Figures are in CENTS (fractional, because shared stages are divided). A
 * stage is `null` — the UI renders a dash — when no PRICED work of that
 * stage is on record for the test in the window: the stage did not happen,
 * or every contributing model was unpriced. An unpriced contribution is
 * excluded from the sum, never counted as free (matching how the quality
 * reports render an unpriced artifact as "—"). Proposal and plan carry the
 * test's fair SHARE: each is one LLM call's cost divided across the
 * candidates / tests that shared it. */
export interface TestCostRow {
  testCaseId: string
  /** The test's name, most recently seen on a score row. */
  testName: string
  scope: ReportScope
  /** Proposal share — the test's slice of each proposal pass that produced
   * it. Null when the test has no in-window priced proposal. */
  proposalCents: number | null
  /** Plan share — summed over the runs that generated the test, each run's
   * plan cost ÷ the plan's test count. Null when no priced plan is known. */
  planCents: number | null
  /** Generation cost — one script cost per generating run, summed. */
  generationCents: number | null
  /** Heal cost — summed over every in-window heal of the test. */
  healCents: number | null
  /** Sum of the known stage costs; null only when none of the four is
   * known (no priced work on record for the test in the window). */
  totalCents: number | null
  /** "÷ N" hints for the UI: the candidate count of the test's proposal
   * (proposer pass), the plan's test count when the test had exactly one
   * generating run (else null — the divisor varies per run), and the
   * number of heals summed. */
  proposalCandidateCount: number | null
  planTestCount: number | null
  healCount: number
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

/** Sum the known (numeric) contributors; null when none are known, so an
 * absent or unpriced contributor is excluded, never read as zero. */
function sumKnownCents(values: readonly (number | null | undefined)[]): number | null {
  let sum = 0
  let seen = false
  for (const v of values) if (typeof v === 'number') { sum += v; seen = true }
  return seen ? round4(sum) : null
}

/**
 * Assemble one cost figure per test across all four stages.
 *
 * Windowed like every sibling report: the shared scope + date filter bounds
 * which score rows are summed (the "Windowed, not lifetime" decision). The
 * join is by `testCaseId`, stamped on the run scores, so a test's
 * generation and heal rows match by id, not the collision-prone
 * `testName`. Older rows carry no `testCaseId` and are skipped.
 *
 * Four bounded fetches: generation + heal scores in scope enumerate the
 * tests; the plan fetch is narrowed to the runs those tests generated in;
 * the proposal fetch is narrowed to the tests' surviving candidates, then
 * to their proposals — to recover the candidate-count denominator, since
 * unsaved candidates keep a proposer-pass row and so make the count exact.
 */
export async function getTestCostReport(
  filter: DashboardFilter,
): Promise<QualityReport<TestCostRow>> {
  const repo = getMetricsRepository()
  const scopeWindow = toScoreQueryFilter(filter)

  // 1. Enumerate the tests with cost in the window: generation + heal scores
  //    in scope. Only rows carrying a testCaseId are attributable to a test.
  const [genScores, healScores] = await Promise.all([
    repo.findRunScores(scopeWindow),
    repo.findRunHealScores(scopeWindow),
  ])
  const truncated =
    genScores.length >= REPORT_ROW_CAP || healScores.length >= REPORT_ROW_CAP

  interface Acc {
    testCaseId: string
    testName: string
    latestAtMs: number
    workspaceId: string
    applicationId: string | undefined
    variantId: string | undefined
    /** runId → the run's generation (script) cost, one per generating run.
     *  A multi-test script writes the same cost on each per-test row, so
     *  keying by run dedupes it to once per (run, test). */
    genCostByRun: Map<string, number | null>
    /** One entry per in-window heal score of the test. */
    healCosts: (number | null)[]
  }
  const byTest = new Map<string, Acc>()

  const touch = (
    testCaseId: string,
    testName: string,
    createdAt: Date,
    workspaceId: string,
    applicationId: string | undefined,
    variantId: string | undefined,
  ): Acc => {
    let a = byTest.get(testCaseId)
    if (!a) {
      a = {
        testCaseId, testName, latestAtMs: -1, workspaceId,
        applicationId, variantId,
        genCostByRun: new Map(), healCosts: [],
      }
      byTest.set(testCaseId, a)
    }
    // Keep the most-recent name + scope for the row label.
    const ms = new Date(createdAt).getTime()
    if (ms >= a.latestAtMs) {
      a.latestAtMs = ms
      a.testName = testName
      a.workspaceId = workspaceId
      a.applicationId = applicationId
      a.variantId = variantId
    }
    return a
  }

  for (const s of genScores) {
    if (!s.testCaseId) continue
    const a = touch(s.testCaseId, s.testName, s.createdAt, s.workspaceId, s.applicationId, s.variantId)
    a.genCostByRun.set(s.runId, s.generationCostCents ?? null)
  }
  for (const s of healScores) {
    if (!s.testCaseId) continue
    const a = touch(s.testCaseId, s.testName, s.createdAt, s.workspaceId, s.applicationId, s.variantId)
    a.healCosts.push(s.healingCostCents ?? null)
  }

  const accs = [...byTest.values()]

  // 2. Plan share — every plan for the runs the tests generated in; each
  //    run's plan cost is divided by that plan's test count.
  //    Windowed too: runIds narrow to in-window generating runs, but a run
  //    re-audited in-window can have an out-of-window plan audit, so the
  //    date bounds keep an out-of-window plan cost from leaking in.
  const allRunIds = distinct(accs.flatMap(a => [...a.genCostByRun.keys()]))
  const planByRun = new Map<string, { cost: number | null; testCount: number }>()
  if (allRunIds.length > 0) {
    const planScores = await repo.findRunPlanScores({
      workspaceId: filter.workspaceId,
      workspaceIds: filter.workspaceIds,
      createdAfter: scopeWindow.createdAfter,
      createdBefore: scopeWindow.createdBefore,
      runIds: allRunIds,
      limit: allRunIds.length,
    })
    for (const p of planScores) {
      planByRun.set(p.runId, { cost: p.planningCostCents ?? null, testCount: p.tests.length })
    }
  }

  // 3. Proposal share — find each test's surviving candidate (→ its
  //    proposal), then read every candidate of those proposals to divide the
  //    per-pass proposal cost by the candidate count.
  const allTestIds = accs.map(a => a.testCaseId)
  const testToProposal = new Map<string, string>() // testCaseId → proposalId
  const passStats = new Map<string, { count: number; cost: number | null }>() // `${proposalId}::${pass}`
  if (allTestIds.length > 0) {
    // Windowed: a proposal scored before the window yields no survivor row,
    // so its cost reads as a dash — the "windowed" contract.
    const survivors = await repo.findCandidateScores({ ...scopeWindow, candidateTestIds: allTestIds })
    for (const s of survivors) {
      if (s.candidateTestId) testToProposal.set(s.candidateTestId, s.proposalId)
    }
    // Exact, cap-free candidate count + cost per (proposalId, pass). NOT
    // windowed on purpose: the survivor fetch already selected the in-window
    // proposals, and the denominator needs EVERY candidate of those
    // proposals — a windowed or capped find could drop rows and overstate
    // the cost by dividing by too few candidates.
    const proposalIds = distinct(survivors.map(s => s.proposalId))
    for (const st of await repo.aggregateCandidatePassStats(proposalIds)) {
      passStats.set(`${st.proposalId}::${st.pass}`, { count: st.count, cost: st.costCents })
    }
  }

  const proposalShare = (
    proposalId: string | undefined,
  ): { cents: number | null; candidateCount: number | null } => {
    if (!proposalId) return { cents: null, candidateCount: null }
    const proposer = passStats.get(`${proposalId}::proposer`)
    const refiner = passStats.get(`${proposalId}::refiner`)
    const share = (st: { count: number; cost: number | null } | undefined): number | null =>
      st && st.count > 0 && typeof st.cost === 'number' ? st.cost / st.count : null
    return {
      cents: sumKnownCents([share(proposer), share(refiner)]),
      candidateCount: proposer ? proposer.count : null,
    }
  }

  // 4. Resolve scope names once over the distinct ids, then build the rows.
  const index = await buildScopeIndex(
    distinct(accs.map(a => a.workspaceId)),
    distinct(accs.map(a => a.applicationId)),
    distinct(accs.map(a => a.variantId)),
  )

  const rows: TestCostRow[] = accs.map(a => {
    const generationCents = sumKnownCents([...a.genCostByRun.values()])
    const healCents = sumKnownCents(a.healCosts)
    const runIds = [...a.genCostByRun.keys()]
    const planShares = runIds.map(runId => {
      const p = planByRun.get(runId)
      return p && typeof p.cost === 'number' && p.testCount > 0 ? p.cost / p.testCount : null
    })
    const planCents = sumKnownCents(planShares)
    const planTestCount =
      runIds.length === 1 ? planByRun.get(runIds[0])?.testCount ?? null : null
    const prop = proposalShare(testToProposal.get(a.testCaseId))
    return {
      testCaseId: a.testCaseId,
      testName: a.testName,
      scope: buildScope(index, a.workspaceId, a.applicationId, a.variantId),
      proposalCents: prop.cents,
      planCents,
      generationCents,
      healCents,
      totalCents: sumKnownCents([prop.cents, planCents, generationCents, healCents]),
      proposalCandidateCount: prop.candidateCount,
      planTestCount,
      healCount: a.healCosts.length,
    }
  })

  // Sort by total cost desc; unknown totals sort last.
  rows.sort((x, y) => (y.totalCents ?? -1) - (x.totalCents ?? -1))

  return {
    rows,
    truncated,
    rowCap: REPORT_ROW_CAP,
    generatedAt: new Date().toISOString(),
  }
}
