/**
 * Auditor score retrieval — application-side parsing of the auditor's
 * scores, graded on the TQI rubric.
 *
 * The auditor (see `judge.ts` → `postScores`) emits each per-dimension
 * quality score during the run via `provider.recordScore(...)`, keyed
 * by `runId`. Reads do not go to the provider: `fetchScoresForRun`
 * reads the copy saved in `bi.runScore`.
 *
 * This module turns the raw records into the
 * `RunScoresResponse` shape consumed by the API route + the eval
 * harness: prefix-filtered, parsed into `{ testName, dimension }`,
 * normalized for the per-dimension averages, sorted deterministically.
 *
 * The HTTP fetch + pagination + credential reading once lived here
 * directly (talking to Langfuse's REST API). Those concerns moved out,
 * leaving this file focused on auditor-domain interpretation only.
 *
 * Score-name convention (set by `auditor/stages/generator.ts`):
 *   `auditor.generator.{slug}.{dimension}`
 *
 * Current dimension set (`schemaVersion: 2`). The five quality
 * dimensions are V&V applied to the test as artifact: one validation
 * dimension (right thing?) and four verification dimensions (built
 * right?). Composite weights validation at 30% and verification, in
 * aggregate, at 70%.
 *
 *   - `behaviorCorrectness`  0..4 — **Validation: right thing?** Does
 *     the assertion validate the action the test name claims?
 *   - `assertionQuality`     0..4 — **Verification: deep enough reach?**
 *     Depth of state the strongest assertion reaches.
 *   - `flakeResistance`      0..4 — **Verification: timing-robust?**
 *     Resistance to timing / state nondeterminism. Higher is better.
 *   - `locatorStrategy`      0..4 — **Verification: DOM-robust?**
 *     Semantic locator usage.
 *   - `maintainability`      0..4 — **Verification: debug-friendly?**
 *     Code-shape readability + atomicity.
 *   - `tqi`                  0..100 — composite, server-computed via
 *     weighted formula (30/30/20/10/10).
 *   - `emptyAssertion` / `urlRegexOr` / `silentSkipGuard` /
 *     `wholePageVisible` / `cantFail` / `caughtCheck` /
 *     `signInPageCheck` / `yesNoCheck` 0..1 — anti-
 *     pattern flags, server-detected by `scriptProcessing/antiPatterns.ts`.
 *
 * No backward-compat shim for the older (v1) dimension set: old
 * runs in the scoring backend keep their old score names; new runs
 * emit the new shape; consumers split on the `auditor.schemaVersion`
 * stamp.
 */
import { getMetricsRepository, type MetricsRepository } from '@server/infrastructure/bi/index.js'
import type { IRunScore } from '@server/db/biModels/RunScore.js'
import { renderEvidenceComment } from './evidenceComment.js'

const QUALITY_DIMENSIONS = [
  'behaviorCorrectness',
  'assertionQuality',
  'flakeResistance',
  'locatorStrategy',
  'maintainability',
] as const

export type QualityDimension = (typeof QUALITY_DIMENSIONS)[number]

const QUALITY_DIMENSION_SET = new Set<string>(QUALITY_DIMENSIONS)

/** Single per-dimension score entry surfaced on the API response. */
export interface ScoreEntry {
  testName: string
  dimension: string
  value: number
  comment?: string
}

export interface RunScoresSummary {
  /** Mean TQI across every test in the run. Read from the per-test
   * `tqi` scores emitted by the auditor (computed server-side at
   * audit-write time, NOT recomputed here). 0–100, integer. Zero when
   * no `tqi` scores are present (legacy / failed audits). */
  tqi: number
  /** Mean per-dimension RAW value across every test. e.g.
   * `perDimension.behaviorCorrectness = 2.8` reads as "average
   * behavior-correctness score across this run's tests was 2.8 / 4". */
  perDimension: Partial<Record<QualityDimension, number>>
  testCount: number
  /** Audit-schema version of the run's emitted scores. Read from
   * the run-scoped `auditor.schemaVersion` stamp the auditor emits once
   * per batch. `2` for runs on the current rubric; absent for older runs
   * that had no stamp emitted. Lets analytics consumers fork on rubric
   * version without inspecting individual score names. */
  schemaVersion?: number
}

export interface RunScoresResponse {
  runId: string
  scores: ScoreEntry[]
  summary: RunScoresSummary
  /** True when the provider returned fewer records than were available
   * (hit an internal page cap or similar safety limit). The returned
   * `scores` + `summary` are computed on a partial set and may be
   * biased. The provider's cap (Langfuse: 50 pages × 50 rows = 2,500
   * scores) is well above what the current auditor emits (5 tests × 9
   * scores per test ≈ 45), so this should never fire in practice; flag
   * exists so callers / dashboards can detect quirky overflow rather
   * than silently consume biased data. */
  partial?: boolean
  /** Human-readable explanation when `partial: true`. */
  partialReason?: string
}

/** Normalize a raw dimension score to the [0, 1] "higher = better"
 * axis used by analytics consumers. All five dimensions are
 * on a uniform 0–4 scale with higher = better, so normalization is
 * just `value / 4`. Kept as a named function (rather than inlined) so
 * future dimensions with different ranges have an obvious extension
 * point, and so tests can pin the mapping.
 *
 * Returns null for unknown dimensions so the caller can skip them
 * rather than poison the perDimension averages. */
export function normalizeDimensionValue(
  dimension: string,
  value: number,
): number | null {
  if (!QUALITY_DIMENSION_SET.has(dimension)) return null
  return clamp01(value / 4)
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0
  if (n < 0) return 0
  if (n > 1) return 1
  return n
}

/** Build the `{ scores, summary }` envelope from a flat list of
 * score entries. Separated from the provider fetch so it's
 * unit-testable without provider mocking.
 *
 * Aggregation rules:
 *   - `scores`: pass-through, sorted by (testName, dimension) for
 *     deterministic output. Includes ALL entries the parser
 *     recognized (graded dimensions + anti-pattern flags + tqi).
 *   - `summary.perDimension`: simple unweighted average of the RAW
 *     value per graded dimension across all tests (so reviewers can
 *     see "average behaviorCorrectness was 2.8" without doing math).
 *   - `summary.tqi`: unweighted mean of the per-test `tqi` scores.
 *     This is NOT a re-derivation of the weighted formula — the
 *     formula already ran at audit-write time and the per-test
 *     `tqi` values were persisted. We just average them here.
 *     Zero when no `tqi` entries are present.
 *   - `summary.testCount`: count of distinct testNames present in
 *     any score entry.
 */
export function buildResponseFromScores(
  runId: string,
  scores: ScoreEntry[],
): RunScoresResponse {
  const sortedScores = [...scores].sort((a, b) => {
    if (a.testName !== b.testName) return a.testName < b.testName ? -1 : 1
    return a.dimension < b.dimension ? -1 : a.dimension > b.dimension ? 1 : 0
  })

  const testNames = new Set<string>()
  const perDimensionSum: Record<string, { sum: number; count: number }> = {}
  let tqiSum = 0
  let tqiCount = 0

  for (const s of scores) {
    testNames.add(s.testName)
    if (QUALITY_DIMENSION_SET.has(s.dimension)) {
      const acc = (perDimensionSum[s.dimension] ??= { sum: 0, count: 0 })
      acc.sum += s.value
      acc.count += 1
    } else if (s.dimension === 'tqi') {
      tqiSum += s.value
      tqiCount += 1
    }
  }

  const perDimension: Partial<Record<QualityDimension, number>> = {}
  for (const dim of QUALITY_DIMENSIONS) {
    const acc = perDimensionSum[dim]
    if (acc && acc.count > 0) {
      perDimension[dim] = acc.sum / acc.count
    }
  }

  return {
    runId,
    scores: sortedScores,
    summary: {
      tqi: tqiCount > 0 ? tqiSum / tqiCount : 0,
      perDimension,
      testCount: testNames.size,
    },
  }
}

/** Flatten a Mongo `runScore` document into the `ScoreEntry` shape
 * `buildResponseFromScores` consumes. Mirrors the
 * `flattenResultToDimensions` shape used by the Phoenix-write path
 * so the API response is byte-for-byte the same regardless of where
 * the data came from. */
function runScoreToScoreEntries(score: IRunScore): ScoreEntry[] {
  const tqiComment = renderEvidenceComment(score.evidence)
  const entries: ScoreEntry[] = [
    { testName: score.testName, dimension: 'tqi', value: score.tqi, comment: tqiComment },
    { testName: score.testName, dimension: 'behaviorCorrectness', value: score.behaviorCorrectness },
    { testName: score.testName, dimension: 'assertionQuality', value: score.assertionQuality },
    { testName: score.testName, dimension: 'flakeResistance', value: score.flakeResistance },
    { testName: score.testName, dimension: 'locatorStrategy', value: score.locatorStrategy },
    { testName: score.testName, dimension: 'maintainability', value: score.maintainability },
    { testName: score.testName, dimension: 'emptyAssertion', value: score.antiPatterns.emptyAssertion ? 1 : 0 },
    { testName: score.testName, dimension: 'urlRegexOr', value: score.antiPatterns.urlRegexOr ? 1 : 0 },
    { testName: score.testName, dimension: 'silentSkipGuard', value: score.antiPatterns.silentSkipGuard ? 1 : 0 },
    { testName: score.testName, dimension: 'wholePageVisible', value: score.antiPatterns.wholePageVisible ? 1 : 0 },
    { testName: score.testName, dimension: 'cantFail', value: score.antiPatterns.cantFail ? 1 : 0 },
    { testName: score.testName, dimension: 'caughtCheck', value: score.antiPatterns.caughtCheck ? 1 : 0 },
    { testName: score.testName, dimension: 'signInPageCheck', value: score.antiPatterns.signInPageCheck ? 1 : 0 },
    { testName: score.testName, dimension: 'yesNoCheck', value: score.antiPatterns.yesNoCheck ? 1 : 0 },
  ]
  return entries
}

/** Fetch all auditor scores for a run and build the API response
 * envelope. Reads from `bi.runScore` via the `MetricsRepository`
 * interface (the Slice B atomic-swap landing point — pre-Slice-B
 * this read the observability provider's annotations).
 *
 * Phoenix annotations are still written as a side-effect by the
 * auditor's `postScores` call, but reads no longer go there: the
 * provider's per-process span map made annotation reads partial-by-
 * design for any run whose process restarted between audit emit and
 * fetch. Mongo doesn't have that limitation.
 *
 * Returns an empty envelope when the run has no scores (audit ran
 * but produced nothing, or never ran at all — same "no scores yet"
 * semantics).
 *
 * `opts.repo` is a test seam — production callers omit it and the
 * function uses the configured singleton from `getMetricsRepository()`. */
export async function fetchScoresForRun(
  runId: string,
  opts?: { repo?: MetricsRepository },
): Promise<RunScoresResponse> {
  const repo = opts?.repo ?? getMetricsRepository()
  const scores = await repo.findRunScoresByRunId(runId)
  if (scores.length === 0) {
    return buildResponseFromScores(runId, [])
  }
  const entries: ScoreEntry[] = []
  for (const score of scores) {
    entries.push(...runScoreToScoreEntries(score))
  }
  const response = buildResponseFromScores(runId, entries)
  // Schema version: take the max across all rows so a partial
  // re-audit at a newer `AUDIT_SCHEMA_VERSION` is correctly
  // reported. Today the batch writer stamps every row identically,
  // but a future per-test re-judge could land rows at different
  // versions in the same run; max is the defensive answer.
  response.summary.schemaVersion = scores.reduce(
    (acc, s) => Math.max(acc, s.schemaVersion),
    0,
  )
  return response
}
