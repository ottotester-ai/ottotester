/**
 * pickAttentionFocus — decides where the user's attention should
 * go when the health badge is clicked. Priority:
 *   newFailures → persistentFailures → flaky → null.
 *
 * The health badge in the variant dashboard's page header uses
 * the returned (tab, count, label) tuple to render a count-prefixed
 * label like "Attention needed · 3 new failures" and to pre-select
 * the right triage tab on click.
 */
import { describe, expect, it } from 'vitest'

const { pickAttentionFocus } = await import('../VariantDashboard.js')

function meta(overrides: Partial<Record<string, number>> = {}): Record<string, { total: number; returned: number }> {
  return {
    newFailures: { total: overrides.newFailures ?? 0, returned: 0 },
    persistentFailures: { total: overrides.persistentFailures ?? 0, returned: 0 },
    flaky: { total: overrides.flaky ?? 0, returned: 0 },
    skipped: { total: overrides.skipped ?? 0, returned: 0 },
    resolved: { total: overrides.resolved ?? 0, returned: 0 },
    all: { total: overrides.all ?? 0, returned: 0 },
  }
}

describe('pickAttentionFocus', () => {
  it('returns null when every actionable bucket is empty', () => {
    // Resolved + skipped + all having entries is normal on healthy
    // variants; the helper only nominates buckets that need eyes on.
    expect(pickAttentionFocus(meta({ resolved: 5, skipped: 2, all: 50 }))).toBeNull()
  })

  it('prioritizes new failures over persistent and flaky', () => {
    const focus = pickAttentionFocus(meta({ newFailures: 3, persistentFailures: 7, flaky: 11 }))
    expect(focus?.tab).toBe('newFailures')
    expect(focus?.count).toBe(3)
    expect(focus?.label).toBe('3 new failures')
  })

  it('falls through to persistent when no new failures', () => {
    const focus = pickAttentionFocus(meta({ persistentFailures: 4, flaky: 9 }))
    expect(focus?.tab).toBe('persistentFailures')
    expect(focus?.count).toBe(4)
    expect(focus?.label).toBe('4 persistent failures')
  })

  it('falls through to flaky when neither new nor persistent', () => {
    const focus = pickAttentionFocus(meta({ flaky: 2 }))
    expect(focus?.tab).toBe('flaky')
    expect(focus?.count).toBe(2)
    expect(focus?.label).toBe('2 flaky')
  })

  it('uses singular phrasing when count is exactly 1', () => {
    expect(pickAttentionFocus(meta({ newFailures: 1 }))?.label).toBe('1 new failure')
    expect(pickAttentionFocus(meta({ persistentFailures: 1 }))?.label).toBe('1 persistent failure')
    // "flaky" is the same in both numbers — no special-casing needed.
    expect(pickAttentionFocus(meta({ flaky: 1 }))?.label).toBe('1 flaky')
  })
})
