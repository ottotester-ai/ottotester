/**
 * Locks the write-boundary backstop for composite quality indices
 * (PQI / TQI / HQI). A judge that omitted a score field once made the
 * upstream composite math produce NaN, which cast-failed the Mongo
 * Number path and — because the auditor write is best-effort — silently
 * dropped the entire audit row. `sanitizeCompositeScore` is the last
 * line before persistence: a non-finite composite is clamped to a finite
 * value (and logged) instead of throwing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  sanitizeCompositeScore,
  isStorableScore,
  buildRunScoreUpdate,
  buildRunHealScoreUpdate,
  UnreadableScoreError,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('sanitizeCompositeScore', () => {
  it('passes a normal in-range composite through, rounded', () => {
    expect(sanitizeCompositeScore(72.4, 'pqi')).toBe(72)
    expect(sanitizeCompositeScore(72.6, 'pqi')).toBe(73)
    expect(sanitizeCompositeScore(0, 'pqi')).toBe(0)
    expect(sanitizeCompositeScore(100, 'pqi')).toBe(100)
  })

  it('clamps out-of-range finite values into [0,100]', () => {
    expect(sanitizeCompositeScore(-5, 'tqi')).toBe(0)
    expect(sanitizeCompositeScore(140, 'tqi')).toBe(100)
  })

  it('clamps a NaN composite to 0 and logs at error level (the omitted-score case)', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(sanitizeCompositeScore(NaN, 'pqi')).toBe(0)
    expect(err).toHaveBeenCalledOnce()
    expect(err.mock.calls[0]?.[0]).toContain('non-finite pqi')
  })

  it('clamps Infinity to 0 and logs', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(sanitizeCompositeScore(Infinity, 'hqi')).toBe(0)
    expect(err).toHaveBeenCalledOnce()
  })
})

describe('isStorableScore (a 0–4 dimension score)', () => {
  it('takes a whole number from 0 to 4, a real 0 included', () => {
    for (const v of [0, 1, 3, 4]) expect(isStorableScore(v)).toBe(true)
  })

  it('refuses anything else instead of saving it as a number', () => {
    for (const v of [undefined, null, NaN, '3', 2.6, -1, 9, {}]) expect(isStorableScore(v)).toBe(false)
  })
})

describe('the review builders refuse an unreadable score instead of saving 0', () => {
  it('refuses a script review row', () => {
    const row = { runId: 'r', workspaceId: 'w', testName: 't', evidence: {}, behaviorCorrectness: 3, assertionQuality: 1, flakeResistance: 4, locatorStrategy: 4, maintainability: 3, tqi: 70, antiPatterns: {}, schemaVersion: 2 }
    expect(() => buildRunScoreUpdate(row as never)).not.toThrow()
    expect(() => buildRunScoreUpdate({ ...row, behaviorCorrectness: undefined } as never)).toThrow(UnreadableScoreError)
  })

  it('refuses a repair review', () => {
    const row = { runId: 'r', workspaceId: 'w', testName: 't', evidence: {}, intentPreservation: 4, repairCorrectness: 4, oraclePreservation: 1, patchMinimality: 4, hqi: 25, deltaFlags: {}, schemaVersion: 4 }
    expect(() => buildRunHealScoreUpdate(row as never)).not.toThrow()
    expect(() => buildRunHealScoreUpdate({ ...row, patchMinimality: 'four' } as never)).toThrow(UnreadableScoreError)
  })
})
