/**
 * Tests for `normalizeTags` — the run-tag normalization helper.
 *
 * `normalizeTags` is the one piece of `runRepository` with non-trivial
 * branching; `setRunTags` itself is a thin Mongoose `findOneAndUpdate`
 * wrapper around it.
 */
import { describe, it, expect } from 'vitest'
import { normalizeTags, isValidTagKey } from '@server/domain/testRuns/runRepository.js'

describe('normalizeTags', () => {
  it('trims keys and values', () => {
    expect(normalizeTags({ '  release  ': '  v2.3.0  ' })).toEqual({ release: 'v2.3.0' })
  })

  it('lowercases keys but preserves value case', () => {
    expect(normalizeTags({ Release: 'V2.3-RC1' })).toEqual({ release: 'V2.3-RC1' })
  })

  it('drops entries with an empty or whitespace-only key', () => {
    expect(normalizeTags({ '': 'x', '   ': 'y', release: 'v1' })).toEqual({ release: 'v1' })
  })

  it('drops entries with an empty or whitespace-only value', () => {
    expect(normalizeTags({ release: '', environment: '   ', suite: 'smoke' }))
      .toEqual({ suite: 'smoke' })
  })

  it('drops entries whose value is not a string', () => {
    expect(normalizeTags({ release: 123 as unknown as string, environment: 'staging' }))
      .toEqual({ environment: 'staging' })
  })

  it('last-write-wins when two keys collide after lowercasing', () => {
    // Object-literal key order: `Release` then `release` → `release` wins.
    expect(normalizeTags({ Release: 'first', release: 'second' }))
      .toEqual({ release: 'second' })
  })

  it('drops keys with characters outside the whitelist (dots, $, spaces)', () => {
    expect(normalizeTags({
      'foo.bar': 'x',
      $set: 'y',
      'has space': 'z',
      release: 'v1',
    })).toEqual({ release: 'v1' })
  })

  it('drops keys that do not start with a letter or digit', () => {
    expect(normalizeTags({ '-lead': 'x', _lead: 'y', ok2: 'z' })).toEqual({ ok2: 'z' })
  })

  it('accepts internal hyphens and underscores', () => {
    expect(normalizeTags({ 'build-train': 'x', feature_flag: 'y' }))
      .toEqual({ 'build-train': 'x', feature_flag: 'y' })
  })

  it('returns an empty map for an empty input', () => {
    expect(normalizeTags({})).toEqual({})
  })
})

describe('isValidTagKey', () => {
  it('accepts lowercase alphanumeric keys with - and _', () => {
    for (const k of ['release', 'build-train', 'feature_flag', 'v2', 'env']) {
      expect(isValidTagKey(k)).toBe(true)
    }
  })

  it('rejects dots, $, spaces, a non-alphanumeric start, and empty', () => {
    for (const k of ['foo.bar', '$set', 'has space', '-lead', '_lead', '']) {
      expect(isValidTagKey(k)).toBe(false)
    }
  })
})
