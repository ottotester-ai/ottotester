/**
 * Pairwise comparison unit tests (eval harness).
 *
 * Covers verdict classification thresholds and the full
 * buildPairwiseComparisons walk, including the rule that failed /
 * timeout rows are skipped (so a successful pair is computed even
 * when there's a failure between them).
 */
import { describe, it, expect } from 'vitest'
import {
  classifyVerdict,
  buildPairwiseComparisons,
  formatComparisonReport,
  type EvalResultRow,
} from '../src/compare.js'

describe('classifyVerdict', () => {
  it('classifies a clear win', () => {
    expect(classifyVerdict(0.2)).toBe('clear-win')
    expect(classifyVerdict(0.16)).toBe('clear-win')
  })

  it('classifies a small win', () => {
    expect(classifyVerdict(0.06)).toBe('small-win')
    expect(classifyVerdict(0.15)).toBe('small-win')
  })

  it('classifies a tie band', () => {
    expect(classifyVerdict(0)).toBe('tie')
    expect(classifyVerdict(0.04)).toBe('tie')
    expect(classifyVerdict(-0.05)).toBe('tie')
    expect(classifyVerdict(0.05)).toBe('tie')
  })

  it('classifies a small regression', () => {
    expect(classifyVerdict(-0.06)).toBe('small-regression')
    expect(classifyVerdict(-0.15)).toBe('small-regression')
  })

  it('classifies a clear regression', () => {
    expect(classifyVerdict(-0.2)).toBe('clear-regression')
    expect(classifyVerdict(-0.16)).toBe('clear-regression')
  })
})

describe('buildPairwiseComparisons', () => {
  it('returns no deltas for a single successful row', () => {
    const rows: EvalResultRow[] = [
      { knobId: 'baseline', status: 'completed', composite: 0.5 },
    ]
    expect(buildPairwiseComparisons(rows)).toEqual([])
  })

  it('compares each successful row against the previous one', () => {
    const rows: EvalResultRow[] = [
      {
        knobId: 'baseline',
        status: 'completed',
        composite: 0.5,
        perDimension: { robustness: 2, flakinessRisk: 1 },
        wallClockSeconds: 100,
      },
      {
        knobId: 'v1',
        status: 'completed',
        composite: 0.7,
        perDimension: { robustness: 3, flakinessRisk: 0.5 },
        wallClockSeconds: 163,
      },
      {
        knobId: 'v2',
        status: 'completed',
        composite: 0.65,
        perDimension: { robustness: 2.5, flakinessRisk: 0.5 },
        wallClockSeconds: 160,
      },
    ]
    const deltas = buildPairwiseComparisons(rows)
    expect(deltas.length).toBe(2)
    expect(deltas[0]).toMatchObject({
      baseline: 'baseline',
      candidate: 'v1',
      verdict: 'clear-win',
    })
    expect(deltas[0]?.compositeDelta).toBeCloseTo(0.2, 5)
    expect(deltas[0]?.perDimensionDelta.robustness).toBe(1)
    expect(deltas[0]?.latencyPctDelta).toBeCloseTo(63, 0)
    // v2 vs v1, not vs baseline.
    expect(deltas[1]).toMatchObject({ baseline: 'v1', candidate: 'v2' })
    expect(deltas[1]?.compositeDelta).toBeCloseTo(-0.05, 5)
    expect(deltas[1]?.verdict).toBe('tie')
  })

  it('skips failed rows and pairs the next successful row against the previous successful one', () => {
    const rows: EvalResultRow[] = [
      { knobId: 'baseline', status: 'completed', composite: 0.5 },
      { knobId: 'busted', status: 'failed' },
      { knobId: 'v1', status: 'completed', composite: 0.6 },
    ]
    const deltas = buildPairwiseComparisons(rows)
    expect(deltas.length).toBe(1)
    expect(deltas[0]).toMatchObject({ baseline: 'baseline', candidate: 'v1' })
  })

  it('returns latencyPctDelta=null when wall-clock isn’t recorded for both rows', () => {
    const rows: EvalResultRow[] = [
      { knobId: 'baseline', status: 'completed', composite: 0.5 },
      { knobId: 'v1', status: 'completed', composite: 0.6, wallClockSeconds: 100 },
    ]
    const deltas = buildPairwiseComparisons(rows)
    expect(deltas[0]?.latencyPctDelta).toBeNull()
  })
})

describe('formatComparisonReport', () => {
  it('produces a no-pairs message for an empty input', () => {
    expect(formatComparisonReport([])).toContain('no successful pairs')
  })

  it('includes a verdict block for each pair', () => {
    const rows: EvalResultRow[] = [
      {
        knobId: 'baseline',
        status: 'completed',
        composite: 0.5,
        perDimension: { robustness: 2 },
        wallClockSeconds: 100,
      },
      {
        knobId: 'v1',
        status: 'completed',
        composite: 0.7,
        perDimension: { robustness: 3 },
        wallClockSeconds: 163,
      },
    ]
    const deltas = buildPairwiseComparisons(rows)
    const report = formatComparisonReport(deltas)
    expect(report).toContain('v1 vs baseline')
    expect(report).toContain('composite:')
    expect(report).toContain('clear win')
  })
})
