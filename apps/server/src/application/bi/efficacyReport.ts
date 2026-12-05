/**
 * efficacyReport — the workspace-scoped hint-efficacy detail report.
 *
 * The hint-efficacy feedback loop is closed: the `Hint`
 * collection's `injectedCount` / `adoptedCount` / `effectiveCount`
 * counters are now populated by the heal pipeline, and
 * `efficacyWeight()` (in `domain/hints/efficacy.ts`) smooths the raw
 * `effective / adopted` rate with a Beta prior. This module surfaces
 * that data, read-only, in workspace Analytics — a sibling of the
 * Plan / Test / Heal quality detail reports in `qualityReports.ts`.
 *
 * It produces two things from one corpus read:
 *
 *   1. A per-hint **table** — one row per hint with its raw counters
 *      and the smoothed efficacy rate. The rate is `efficacyWeight()`
 *      verbatim — this module does NOT recompute the Beta posterior.
 *
 *   2. A corpus **rollup** — corpus size and a 3-way bucket count
 *      (effective / dead-weight / unrated). The bucket rule applies a
 *      sample-size floor: a hint is only "rated" once it has been
 *      adopted enough times for its rate to mean something. Rated +
 *      above the neutral prior → effective; rated + below → dead
 *      weight; under the floor → unrated. See `classifyHint` for the
 *      exact thresholds and the decision they implement.
 *
 * The scope-name resolution, the window-free filter, and the response
 * envelope mirror `qualityReports.ts` so the surface reads as a
 * sibling report. Unlike the quality reports there is NO time window:
 * efficacy counters are lifetime totals on the hint document, so a
 * 30-day window would be meaningless — a hint adopted 14 times last
 * quarter is still unrated today.
 */
import {
  findForEfficacyReport,
  type EfficacyReadFilter,
} from '@server/domain/hints/hintRepository.js'
import {
  efficacyWeight,
  efficacyPriorMean,
  classifyHint,
  adoptionRate,
  adoptionRateForPhase,
  resolveEfficacyPriorAlpha,
  resolveEfficacyPriorBeta,
  EFFICACY_RATED_MIN_ADOPTIONS,
  type EfficacyBucket,
} from '@server/domain/hints/efficacy.js'
import { findManyByIds as findWorkspacesByIds } from '@server/domain/workspaces/workspaceRepository.js'
import { findManyByIds as findApplicationsByIds } from '@server/domain/applications/applicationRepository.js'
import { findManyByIds as findVariantsByIds } from '@server/domain/variants/variantRepository.js'
import { getOrgsByIdsIncludingDeleted } from '@server/domain/orgs/orgRepository.js'
import type { IHint } from '@server/db/models/Hint.js'
import type { DashboardFilter } from './dashboardService.js'
import type { ReportScope } from './qualityReports.js'

/** Cap on the per-hint TABLE returned to the client — bounds the
 * response payload. The corpus READ is uncapped: the rollup must
 * count every hint in scope, so only the table is sliced to this. The
 * corpus is sorted by `adoptedCount` desc, so when the cap bites it
 * drops the long never-adopted tail, not the rated hints the report
 * is about. Matches `REPORT_ROW_CAP` in `qualityReports.ts`. */
export const EFFICACY_REPORT_ROW_CAP = 3000

/** One row of the hint-efficacy table — one hint. */
export interface HintEfficacyRow {
  hintId: string
  scope: ReportScope
  category: string
  /** One-line human label — `element: pattern` (or whichever of the
   * two is present), so the operator can tell hints apart without
   * expanding the row. */
  summary: string
  /** Raw lifetime counters straight off the `Hint` document. */
  injectedCount: number
  adoptedCount: number
  effectiveCount: number
  failureCount: number
  /** Smoothed efficacy rate in (0, 1) — `efficacyWeight(hint)`, the
   * Beta posterior mean. NOT the raw `effective / adopted` rate. */
  efficacyRate: number
  /** Combined adoption rate `adoptedCount / injectedCount`, or null
   * when never injected. Kept for back-compat; the per-phase rates
   * below are the HONEST ones to display — this combined rate divides
   * heal-only adoptions by all-phase injections and under-reports. */
  adoptionRate: number | null
  /** Per-phase raw heal counters. */
  injectedCountHealer: number
  adoptedCountHealer: number
  effectiveCountHealer: number
  /** Honest heal-phase adoption rate `adoptedCountHealer /
   * injectedCountHealer`, or null when never injected during a heal. */
  healAdoptionRate: number | null
  /** Honest generator-phase adoption rate, or null when never injected
   * during generation — "not yet measured". */
  generatorAdoptionRate: number | null
  /** This hint's rollup bucket — same classification the corpus
   * rollup counts, carried per-row so the table can color it. */
  bucket: EfficacyBucket
  /** Soft-delete flag — an inactive hint is no longer injected. */
  active: boolean
  /** ISO 8601 — when the hint was first created. */
  createdAt: string
}

/** Corpus-level rollup — the headline numbers above the table. */
export interface EfficacyCorpusRollup {
  /** Total hints in scope (active + inactive). */
  corpusSize: number
  /** Hints with `adoptedCount >= EFFICACY_RATED_MIN_ADOPTIONS` AND a
   * smoothed efficacy at or above the neutral prior — proven to
   * help. */
  effectiveCount: number
  /** Rated hints whose smoothed efficacy is below the prior — proven
   * dead weight. */
  deadWeightCount: number
  /** Hints under the adoption floor — not enough evidence to rate. */
  unratedCount: number
  /** Total adoptions summed across the corpus — context for how much
   * evidence the rollup rests on. */
  totalAdoptions: number
  /** The thresholds this rollup was computed with, echoed so the UI
   * can explain the buckets without hard-coding the numbers. */
  thresholds: {
    /** `EFFICACY_RATED_MIN_ADOPTIONS`. */
    ratedMinAdoptions: number
    /** The neutral prior mean `alpha / (alpha + beta)` — the cut
     * point between effective and dead-weight for a rated hint. */
    priorMean: number
  }
}

/** Report envelope — mirrors `QualityReport<TRow>` in
 * `qualityReports.ts`. */
export interface HintEfficacyReport {
  rows: HintEfficacyRow[]
  rollup: EfficacyCorpusRollup
  /** True when the per-hint table was capped at `rowCap`. The rollup
   * is computed over the full corpus and is unaffected by this. */
  truncated: boolean
  rowCap: number
  /** ISO 8601 — when this report was generated. */
  generatedAt: string
}

// ── Shared internals ────────────────────────────────────────────────

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

/** Round a rate to 4dp, preserving the `null` "never injected" signal. */
function roundOrNull(r: number | null): number | null {
  return r === null ? null : round4(r)
}

function distinct(ids: readonly (string | undefined)[]): string[] {
  return [...new Set(ids.filter((id): id is string => !!id))]
}

/** One-line label for a hint — `element: pattern`, falling back to
 * whichever field is present, then the antipattern, then the bare
 * category. Mirrors the spirit of the Agent Memory summary without
 * importing it (that one is private to `dashboardService`). */
function hintSummary(hint: IHint): string {
  const head = hint.element || hint.selector || ''
  const body = hint.pattern || hint.antipattern || ''
  if (head && body) return `${head}: ${body}`
  return head || body || hint.category
}

interface ScopeIndex {
  workspaces: Map<string, { name: string; orgId: string }>
  orgs: Map<string, string>
  applications: Map<string, string>
  variants: Map<string, string>
}

/** Batch-resolve display names for every distinct workspace /
 * application / variant id across the result set. One query per
 * entity type over the DISTINCT ids — same shape as
 * `qualityReports.ts`'s `buildScopeIndex`. */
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

/** Project the shared `DashboardFilter` onto the corpus reader's
 * scope filter. There is NO date window — see the module header. */
function toEfficacyReadFilter(filter: DashboardFilter): EfficacyReadFilter {
  // No `limit`: the rollup must count the WHOLE corpus, so the read is
  // uncapped. The corpus is domain-bounded anyway — `enforceCap` holds
  // each variant to <=60 hints — so a scoped read is `60 x variants`,
  // modest. Only the per-hint table is capped, in the builder below.
  return {
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds ? [...filter.workspaceIds] : undefined,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
  }
}

// ── Report builder ──────────────────────────────────────────────────

/**
 * Build the workspace-scoped hint-efficacy report — the per-hint
 * table plus the corpus rollup, from one corpus read.
 *
 * The prior is resolved ONCE here and threaded into every per-row
 * `efficacyWeight` / `classifyHint` call, so the whole report — every
 * row's rate, every bucket, and the rollup's `priorMean` — is
 * computed against a single consistent prior even if the env knob
 * were flipped mid-request.
 */
export async function getHintEfficacyReport(
  filter: DashboardFilter,
): Promise<HintEfficacyReport> {
  const hints = await findForEfficacyReport(toEfficacyReadFilter(filter))
  // The per-hint table is capped; the rollup below is computed over
  // the FULL corpus regardless, so its counts never under-report.
  const truncated = hints.length > EFFICACY_REPORT_ROW_CAP

  const index = await buildScopeIndex(
    distinct(hints.map(h => h.workspaceId)),
    distinct(hints.map(h => h.applicationId)),
    distinct(hints.map(h => h.variantId)),
  )

  // Resolve the prior once — every row and the rollup share it.
  const alpha = resolveEfficacyPriorAlpha()
  const beta = resolveEfficacyPriorBeta()
  const priorMean = efficacyPriorMean(alpha, beta)

  let effectiveCount = 0
  let deadWeightCount = 0
  let unratedCount = 0
  let totalAdoptions = 0

  // One pass over the full corpus: the rollup counters accumulate for
  // EVERY hint, while `rows` (the per-hint table) is capped at
  // `EFFICACY_REPORT_ROW_CAP`. The corpus is sorted by `adoptedCount`
  // desc, so when the cap bites it drops the never-adopted tail — the
  // rated hints the report is about are always in the table.
  const rows: HintEfficacyRow[] = []
  for (const h of hints) {
    const injectedCount = Math.max(0, h.injectedCount ?? 0)
    const adopted = Math.max(0, h.adoptedCount ?? 0)
    const effective = Math.max(0, h.effectiveCount ?? 0)
    const failureCount = Math.max(0, h.failureCount ?? 0)
    const counts = { injectedCount, adoptedCount: adopted, effectiveCount: effective }
    const bucket = classifyHint(counts, alpha, beta)

    // Per-phase counters — the honest adoption denominators.
    const injectedHealer = Math.max(0, h.injectedCountHealer ?? 0)
    const adoptedHealer = Math.max(0, h.adoptedCountHealer ?? 0)
    const effectiveHealer = Math.max(0, h.effectiveCountHealer ?? 0)
    const phaseCounts = {
      injectedCountHealer: injectedHealer,
      injectedCountGenerator: Math.max(0, h.injectedCountGenerator ?? 0),
      adoptedCountHealer: adoptedHealer,
      adoptedCountGenerator: Math.max(0, h.adoptedCountGenerator ?? 0),
    }

    // Rollup accumulates over the whole corpus, uncapped.
    totalAdoptions += adopted
    if (bucket === 'effective') effectiveCount++
    else if (bucket === 'deadWeight') deadWeightCount++
    else unratedCount++

    // The table is capped — skip building rows past the cap.
    if (rows.length >= EFFICACY_REPORT_ROW_CAP) continue
    rows.push({
      hintId: h._id,
      scope: buildScope(index, h.workspaceId, h.applicationId, h.variantId),
      category: h.category,
      summary: hintSummary(h),
      injectedCount,
      adoptedCount: adopted,
      effectiveCount: effective,
      failureCount,
      efficacyRate: round4(efficacyWeight(counts, alpha, beta)),
      adoptionRate: roundOrNull(adoptionRate(counts)),
      injectedCountHealer: injectedHealer,
      adoptedCountHealer: adoptedHealer,
      effectiveCountHealer: effectiveHealer,
      healAdoptionRate: roundOrNull(adoptionRateForPhase(phaseCounts, 'healer')),
      generatorAdoptionRate: roundOrNull(adoptionRateForPhase(phaseCounts, 'generator')),
      bucket,
      active: h.active,
      createdAt: new Date(h.createdAt).toISOString(),
    })
  }

  return {
    rows,
    rollup: {
      corpusSize: hints.length,
      effectiveCount,
      deadWeightCount,
      unratedCount,
      totalAdoptions,
      thresholds: {
        ratedMinAdoptions: EFFICACY_RATED_MIN_ADOPTIONS,
        priorMean: round4(priorMean),
      },
    },
    truncated,
    rowCap: EFFICACY_REPORT_ROW_CAP,
    generatedAt: new Date().toISOString(),
  }
}
