/**
 * paths.ts unit tests.
 *
 * Pin the timestamp slug format including the ms + random suffix
 * (added to avoid collisions when two studies start in the same
 * second), and the per-trial directory path layout.
 */
import { describe, expect, it } from 'vitest'

import { studyTimestampSlug, trialDir } from '../../src/study/paths.js'

describe('studyTimestampSlug', () => {
  it('produces YYYY-MM-DD_HH-MM-SS-mmm-<suffix> in UTC', () => {
    // 2026-05-13T03:34:56.789Z (UTC)
    const fixed = new Date(Date.UTC(2026, 4, 13, 3, 34, 56, 789))
    const slug = studyTimestampSlug(fixed, 'abcdef')
    expect(slug).toBe('2026-05-13_03-34-56-789-abcdef')
  })

  it('pads single-digit components (month / day / hour / minute / second)', () => {
    const fixed = new Date(Date.UTC(2026, 0, 1, 1, 2, 3, 4))
    const slug = studyTimestampSlug(fixed, 'aaaaaa')
    expect(slug).toBe('2026-01-01_01-02-03-004-aaaaaa')
  })

  it('two same-instant invocations with different suffixes do not collide', () => {
    const t = new Date(Date.UTC(2026, 4, 13, 0, 0, 0, 0))
    expect(studyTimestampSlug(t, 'aaaaaa')).not.toBe(studyTimestampSlug(t, 'bbbbbb'))
  })

  it('default suffix is 6 hex chars (best-effort uniqueness)', () => {
    const fixed = new Date(Date.UTC(2026, 4, 13))
    const slug = studyTimestampSlug(fixed)
    // Trailing piece after the last `-` should be 6 chars, hex.
    expect(slug).toMatch(/-[0-9a-f]{6}$/)
  })
})

describe('trialDir', () => {
  it('layers <studyDir>/<scenarioId>/<configId>/sample-N', () => {
    const dir = trialDir('/tmp/studies/run-1', 'search', 'sonnet-haiku', 2)
    // Path separator is platform-dependent — check via segments.
    expect(dir).toMatch(/run-1[\\/]search[\\/]sonnet-haiku[\\/]sample-2$/)
  })
})
