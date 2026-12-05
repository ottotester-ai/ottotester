/**
 * workspaceVisual — initial extraction + deterministic color hash.
 *
 * Two contracts to pin:
 *   1. `extractInitial` strips leading non-alphanumerics, uppercases,
 *      and falls back to `'?'` for empty / pure-symbol names.
 *   2. `getWorkspaceTile` is deterministic — same id → same tile —
 *      and uniformly distributes across the 12-tile palette (sanity
 *      check, not a strict statistical test).
 */
import { describe, it, expect } from 'vitest'
import {
  WORKSPACE_TILE_PALETTE,
  extractInitial,
  getWorkspaceTile,
} from '../workspaceVisual'

describe('extractInitial', () => {
  it('returns the uppercased first letter for plain ASCII names', () => {
    expect(extractInitial('Marketing')).toBe('M')
    expect(extractInitial('sales')).toBe('S')
    expect(extractInitial('engineering')).toBe('E')
  })

  it('skips leading non-alphanumerics (emoji, punctuation, whitespace)', () => {
    expect(extractInitial('🚀 Marketing')).toBe('M')
    expect(extractInitial('  Sales')).toBe('S')
    expect(extractInitial('— Patents')).toBe('P')
    expect(extractInitial('-prefixed')).toBe('P')
  })

  it('uses the first digit when names start with a number', () => {
    expect(extractInitial('123-Lab')).toBe('1')
    expect(extractInitial('2024 Pipeline')).toBe('2')
  })

  it('falls back to "?" for empty / null / pure-symbol names', () => {
    expect(extractInitial('')).toBe('?')
    expect(extractInitial(null)).toBe('?')
    expect(extractInitial(undefined)).toBe('?')
    expect(extractInitial('—')).toBe('?')
    expect(extractInitial('🚀')).toBe('?')
    expect(extractInitial('!!!')).toBe('?')
  })

  it('returns exactly one character (never a multi-char glyph)', () => {
    expect(extractInitial('Marketing')).toHaveLength(1)
    expect(extractInitial('123-Lab')).toHaveLength(1)
    expect(extractInitial('🚀 Marketing')).toHaveLength(1)
  })
})

describe('getWorkspaceTile', () => {
  it('is deterministic — same id always returns the same tile', () => {
    const ws = 'ws-abc-123'
    const a = getWorkspaceTile(ws)
    const b = getWorkspaceTile(ws)
    expect(a).toBe(b)
  })

  it('returns a tile from the published palette (never invents one)', () => {
    const tile = getWorkspaceTile('arbitrary-id')
    expect(WORKSPACE_TILE_PALETTE).toContain(tile)
  })

  it('distributes uniformly enough across the palette (sanity, not strict stat test)', () => {
    // 1200 synthetic ids → every palette entry should get at least
    // a handful of hits. This catches a hash bug that always lands
    // on the same tile.
    const counts = new Map<number, number>()
    for (let i = 0; i < 1200; i++) {
      const tile = getWorkspaceTile(`ws-${i}-${i * 7}`)
      const idx = WORKSPACE_TILE_PALETTE.indexOf(tile)
      counts.set(idx, (counts.get(idx) ?? 0) + 1)
    }
    // Every tile got picked at least once across 1200 samples — if
    // the hash collapses to a constant or a tiny range this fails.
    expect(counts.size).toBe(WORKSPACE_TILE_PALETTE.length)
    // Loose uniformity: no tile got more than 3× its fair share.
    const fairShare = 1200 / WORKSPACE_TILE_PALETTE.length
    for (const [, c] of counts) {
      expect(c).toBeLessThan(fairShare * 3)
    }
  })

  it('two same-initial workspaces (M/M) typically get different tiles', () => {
    // Not a guaranteed property of the hash — collisions exist by
    // pigeonhole (12 tiles, infinite ids) — but two arbitrary ids
    // for "M" workspaces should rarely collide. This test pins the
    // typical case the design relies on.
    const marketing = getWorkspaceTile('ws-marketing-id')
    const manufacturing = getWorkspaceTile('ws-manufacturing-id')
    expect(marketing).not.toBe(manufacturing)
  })
})
