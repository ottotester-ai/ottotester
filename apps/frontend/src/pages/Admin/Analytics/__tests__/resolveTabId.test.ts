/**
 * Analytics tab URL contract (the default is CQI).
 *
 * The default tab is CQI (candidate proposal is the first pipeline stage),
 * which touches three places that have to agree: the fallback when `?tab=` is
 * absent, the fallback when it is present but unrecognized, and the rule that
 * drops the default from the URL. Get one wrong and the dashboard either opens
 * on the wrong tab or renders an empty panel — neither of which any existing
 * test would catch, because the tab logic had none.
 */
import { describe, it, expect } from 'vitest'
import { resolveTabId, DEFAULT_TAB } from '@/pages/Admin/Analytics/Analytics'

describe('resolveTabId', () => {
  it('opens CQI when no tab is in the URL', () => {
    expect(resolveTabId(null)).toBe('candidate-quality')
    expect(DEFAULT_TAB).toBe('candidate-quality')
  })

  it('still honors a link someone bookmarked to another tab', () => {
    // The default changed; existing links must not silently redirect. Saved
    // `?tab=plan-quality` and `?tab=quality` links (both prior defaults) must
    // still open their own tab.
    expect(resolveTabId('plan-quality')).toBe('plan-quality')
    expect(resolveTabId('quality')).toBe('quality')
    expect(resolveTabId('models')).toBe('models')
    expect(resolveTabId('heal-quality')).toBe('heal-quality')
    expect(resolveTabId('hint-efficacy')).toBe('hint-efficacy')
    expect(resolveTabId('cost')).toBe('cost')
    expect(resolveTabId('activity')).toBe('activity')
    expect(resolveTabId('memory')).toBe('memory')
  })

  it('falls back rather than rendering an empty panel on an unknown tab', () => {
    // A stale link to a retired tab, or a typo, lands somewhere real.
    expect(resolveTabId('does-not-exist')).toBe('candidate-quality')
    expect(resolveTabId('')).toBe('candidate-quality')
    expect(resolveTabId('CANDIDATE-QUALITY')).toBe('candidate-quality')
  })

  it('resolves every id it accepts back to itself', () => {
    // Guards the list against a typo'd entry that would be accepted and then
    // fall through to a panel that does not exist.
    for (const id of ['candidate-quality', 'quality', 'plan-quality', 'heal-quality', 'hint-efficacy', 'cost', 'activity', 'memory', 'models']) {
      expect(resolveTabId(id)).toBe(id)
    }
  })
})
