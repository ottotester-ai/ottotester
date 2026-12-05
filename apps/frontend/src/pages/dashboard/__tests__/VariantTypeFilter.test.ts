/**
 * The variant page's Type filter names the run kinds as the rest of
 * the app does, while its values stay what the URL and the
 * server read, so saved links keep working.
 */
import { describe, it, expect } from 'vitest'
import { TYPE_FILTER_OPTIONS } from '../VariantDashboard'

describe('the variant page Type filter', () => {
  it('reads Replay, Generation, All', () => {
    expect(TYPE_FILTER_OPTIONS.map(o => o.label)).toEqual(['Replay', 'Generation', 'All'])
  })

  it('keeps the values the URL and the server read', () => {
    expect(TYPE_FILTER_OPTIONS.map(o => o.value)).toEqual(['replay', 'discovery', 'all'])
  })
})
