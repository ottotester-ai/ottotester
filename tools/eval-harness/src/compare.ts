/**
 * Pairwise comparison of successive eval rows.
 *
 * Each successful row is compared against the previous successful row
 * (chronological order in the input CSV) to surface deltas in
 * composite score, per-dimension averages, and latency.
 *
 * "Better" thresholds (composite delta):
 *   > +0.15  → CLEAR WIN
 *   > +0.05  → SMALL WIN
 *   [-0.05, +0.05] → TIE
 *   < -0.05  → SMALL REGRESSION
 *   < -0.15  → CLEAR REGRESSION
 *
 * These thresholds are intentionally generous on the "tie" band —
 * single-run auditor scores carry meaningful variance, so deltas in
 * the noise floor should NOT register as wins.
 */

export interface EvalResultRow {
  knobId: string
  status: 'completed' | 'failed' | 'cancelled' | 'timeout'
  runId?: string
  composite?: number
  perDimension?: {
    robustness?: number
    assertionMateriality?: number
    oracleAlignment?: number
    flakinessRisk?: number
  }
  testCount?: number
  wallClockSeconds?: number
}

export type Verdict =
  | 'clear-win'
  | 'small-win'
  | 'tie'
  | 'small-regression'
  | 'clear-regression'

export interface PairwiseDelta {
  baseline: string
  candidate: string
  compositeDelta: number
  perDimensionDelta: {
    robustness?: number
    assertionMateriality?: number
    oracleAlignment?: number
    flakinessRisk?: number
  }
  /** Wall-clock delta as a percentage of the baseline (positive ↔
   * candidate took longer). `null` when the baseline ran in zero
   * wall-clock or wall-clock isn't recorded for either row. */
  latencyPctDelta: number | null
  verdict: Verdict
  /** Human-friendly one-liner summarizing the verdict — composes the
   * composite delta with the latency cost, ready for the report. */
  verdictText: string
}

/** Classify a composite delta into a verdict bucket. Pure function;
 * the tests pin every threshold so future tuning is loud. */
export function classifyVerdict(compositeDelta: number): Verdict {
  if (compositeDelta > 0.15) return 'clear-win'
  if (compositeDelta > 0.05) return 'small-win'
  if (compositeDelta < -0.15) return 'clear-regression'
  if (compositeDelta < -0.05) return 'small-regression'
  return 'tie'
}

/** Walk a list of result rows and emit one `PairwiseDelta` for each
 * successive (previous successful row → current successful row) pair.
 * Failed / timeout rows are SKIPPED — comparison only makes sense
 * between completed runs. */
export function buildPairwiseComparisons(rows: EvalResultRow[]): PairwiseDelta[] {
  const out: PairwiseDelta[] = []
  let prev: EvalResultRow | null = null
  for (const row of rows) {
    if (row.status !== 'completed' || row.composite === undefined) continue
    if (prev) {
      out.push(computeDelta(prev, row))
    }
    prev = row
  }
  return out
}

function computeDelta(baseline: EvalResultRow, candidate: EvalResultRow): PairwiseDelta {
  const compositeDelta = (candidate.composite ?? 0) - (baseline.composite ?? 0)
  const dim = (k: keyof NonNullable<EvalResultRow['perDimension']>): number | undefined => {
    const a = baseline.perDimension?.[k]
    const b = candidate.perDimension?.[k]
    if (a === undefined || b === undefined) return undefined
    return b - a
  }
  const perDimensionDelta = {
    robustness: dim('robustness'),
    assertionMateriality: dim('assertionMateriality'),
    oracleAlignment: dim('oracleAlignment'),
    flakinessRisk: dim('flakinessRisk'),
  }
  let latencyPctDelta: number | null = null
  if (
    typeof baseline.wallClockSeconds === 'number' &&
    typeof candidate.wallClockSeconds === 'number' &&
    baseline.wallClockSeconds > 0
  ) {
    latencyPctDelta =
      ((candidate.wallClockSeconds - baseline.wallClockSeconds) /
        baseline.wallClockSeconds) *
      100
  }
  const verdict = classifyVerdict(compositeDelta)
  return {
    baseline: baseline.knobId,
    candidate: candidate.knobId,
    compositeDelta,
    perDimensionDelta,
    latencyPctDelta,
    verdict,
    verdictText: composeVerdictText(verdict, compositeDelta, latencyPctDelta, candidate.knobId, baseline.knobId),
  }
}

function composeVerdictText(
  verdict: Verdict,
  compositeDelta: number,
  latencyPctDelta: number | null,
  candidate: string,
  baseline: string,
): string {
  const compositeSign = compositeDelta >= 0 ? '+' : ''
  const compositeStr = `${compositeSign}${compositeDelta.toFixed(2)} composite`
  const latencyStr =
    latencyPctDelta === null
      ? ''
      : `, with ${latencyPctDelta >= 0 ? '+' : ''}${latencyPctDelta.toFixed(0)}% latency`
  switch (verdict) {
    case 'clear-win':
      return `${candidate} CLEARLY beats ${baseline} (${compositeStr}${latencyStr}). RECOMMEND adopting.`
    case 'small-win':
      return `${candidate} edges ${baseline} (${compositeStr}${latencyStr}). CONSIDER for quality-sensitive runs.`
    case 'tie':
      return `${candidate} ≈ ${baseline} (${compositeStr}${latencyStr}). No clear winner — keep cheaper option.`
    case 'small-regression':
      return `${candidate} slightly worse than ${baseline} (${compositeStr}${latencyStr}). NOT justified.`
    case 'clear-regression':
      return `${candidate} clearly worse than ${baseline} (${compositeStr}${latencyStr}). REJECT.`
  }
}

/** Format the pairwise deltas as a human-readable report block. The
 * harness prints this to stdout AND appends it (as comment-prefixed
 * lines) to the output CSV so reviewers see the verdict without
 * leaving the CSV. */
export function formatComparisonReport(deltas: PairwiseDelta[]): string {
  if (deltas.length === 0) {
    return '=== Pairwise comparison ===\n(no successful pairs to compare)\n'
  }
  const lines: string[] = []
  lines.push('=== Pairwise comparison (each row vs the previous successful row) ===')
  lines.push('')
  for (const d of deltas) {
    lines.push(`${d.candidate} vs ${d.baseline}:`)
    lines.push(`  composite:           ${fmtDelta(d.compositeDelta)}  ${verdictMarker(d.verdict)}`)
    lines.push(`  robustness:          ${fmtDelta(d.perDimensionDelta.robustness)}`)
    lines.push(`  assertionMateriality: ${fmtDelta(d.perDimensionDelta.assertionMateriality)}`)
    lines.push(`  oracleAlignment:     ${fmtDelta(d.perDimensionDelta.oracleAlignment)}`)
    lines.push(`  flakinessRisk:       ${fmtDelta(d.perDimensionDelta.flakinessRisk)}`)
    lines.push(`  latency:             ${d.latencyPctDelta === null ? 'n/a' : `${d.latencyPctDelta >= 0 ? '+' : ''}${d.latencyPctDelta.toFixed(0)}%`}`)
    lines.push(`  Verdict: ${d.verdictText}`)
    lines.push('')
  }
  return lines.join('\n')
}

function fmtDelta(n: number | undefined): string {
  if (n === undefined) return 'n/a'
  const sign = n >= 0 ? '+' : ''
  return `${sign}${n.toFixed(2)}`
}

function verdictMarker(v: Verdict): string {
  switch (v) {
    case 'clear-win':
      return '++ clear win'
    case 'small-win':
      return '+ better'
    case 'tie':
      return '~ tie'
    case 'small-regression':
      return '- slightly worse'
    case 'clear-regression':
      return '-- clear regression'
  }
}
