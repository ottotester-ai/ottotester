/**
 * Per-artifact duration capture.
 *
 * `elapsedMs` is trivial arithmetic; what these tests pin is the contract
 * around it — non-negative on out-of-order marks, and the aggregation rule
 * the heal path depends on, where a value must stay ABSENT rather than
 * collapsing to zero. A row that reads `0ms` claims the work was
 * instantaneous; a row with no value says it was never measured. Those are
 * different statements and the reports render them differently.
 */
import { describe, it, expect } from 'vitest'
import { elapsedMs } from '@server/application/bi/artifactTokens.js'
import { mergeHealingDurationMs } from '@server/application/pipeline/healRunner.js'

describe('elapsedMs', () => {
  it('returns the wall time between two marks', () => {
    expect(elapsedMs(1_000, 5_200)).toBe(4_200)
  })

  it('counts a sub-millisecond span as zero rather than rounding up', () => {
    expect(elapsedMs(1_000, 1_000)).toBe(0)
  })

  it('never returns a negative duration if the marks arrive out of order', () => {
    // Mirrors `deltaTokens`' guard: a bracketing mistake should not surface
    // as a nonsensical negative on an operator's report.
    expect(elapsedMs(5_000, 1_000)).toBe(0)
  })
})

/**
 * The heal path sums durations across attempts, because its persisted row
 * is one healed test end-to-end rather than one attempt. Tested against
 * the REAL `mergeHealingDurationMs` — reproducing the rule here would pass
 * while the shipped one drifted, and this is precisely the seam where a
 * captured value silently fails to reach a persisted row.
 */
describe('mergeHealingDurationMs', () => {
  it('sums across attempts rather than keeping the last one', () => {
    // A test healed in three attempts really did take all three.
    let total: number | undefined
    for (const attempt of [4_000, 6_000, 2_500]) total = mergeHealingDurationMs(total, attempt)
    expect(total).toBe(12_500)
  })

  it('stays undefined when nothing was ever measured', () => {
    // Not 0 — that would read as an instantaneous heal on the report.
    expect(mergeHealingDurationMs(undefined, undefined)).toBeUndefined()
  })

  it('treats one unmeasured attempt among measured ones as zero, not a reset', () => {
    let total = mergeHealingDurationMs(undefined, 4_000)
    total = mergeHealingDurationMs(total, undefined)
    expect(total).toBe(4_000)
  })

  it('carries the first measurement through when the prior total was absent', () => {
    expect(mergeHealingDurationMs(undefined, 900)).toBe(900)
  })
})
