/**
 * Tests for the variant-quality orchestrator's pure helpers.
 *
 * `buildVariantQualityReport` itself is exercised by the live render
 * (and would require mocking testReporting + variant/app/suite repos to
 * unit-test). These tests cover the helpers with real branching that
 * could regress silently:
 *   - `parseWindow` — vocabulary + defaults
 *   - `computeHealth` — three-way verdict logic + cold-start null
 *   - `runTypeLabel` — the header line names run kinds as the screens do
 */
import { describe, it, expect } from 'vitest'
import {
  parseWindow,
  computeHealth,
  runTypeLabel,
} from '../variantQuality'
import type {
  TrendsResponse,
  TrendsRunEntry,
} from '@server/application/testReporting/index.js'

// ── Fixtures ────────────────────────────────────────────────────────

function trends(runs: Array<{ passed: number; failed: number }>): TrendsResponse {
  return {
    variantId: 'var-1',
    windowStart: '2026-01-01T00:00:00.000Z',
    windowEnd: '2026-02-01T00:00:00.000Z',
    runType: 'replay',
    runs: runs.map((r, i): TrendsRunEntry => ({
      runId: `run-${i}`,
      createdAt: new Date(2026, 0, 31 - i).toISOString(),
      tags: {},
      runType: 'replay',
      totalTests: r.passed + r.failed,
      passed: r.passed,
      failed: r.failed,
      skipped: 0,
      flaky: 0,
      durationMs: 60_000,
      passRate: r.passed + r.failed > 0 ? r.passed / (r.passed + r.failed) : 0,
    })),
  }
}

// ── parseWindow ─────────────────────────────────────────────────────

describe('parseWindow', () => {
  it('defaults to 30 days when undefined or empty', () => {
    expect(parseWindow(undefined)).toEqual({
      ms: 30 * 86_400_000,
      label: 'Last 30 days',
    })
    expect(parseWindow('')).toEqual({
      ms: 30 * 86_400_000,
      label: 'Last 30 days',
    })
  })

  it('parses day / week / hour suffixes', () => {
    expect(parseWindow('7d')).toEqual({
      ms: 7 * 86_400_000,
      label: 'Last 7 days',
    })
    expect(parseWindow('1d')).toEqual({
      ms: 86_400_000,
      label: 'Last 1 day',
    })
    expect(parseWindow('2w')).toEqual({
      ms: 14 * 86_400_000,
      label: 'Last 2 weeks',
    })
    expect(parseWindow('24h')).toEqual({
      ms: 24 * 3_600_000,
      label: 'Last 24 hours',
    })
  })

  it('falls back to the default on malformed input', () => {
    expect(parseWindow('not-a-window').label).toBe('Last 30 days')
    expect(parseWindow('30').ms).toBe(30) // bare integer → ms (per the dashboard's accepted shape)
  })
})

// ── computeHealth ───────────────────────────────────────────────────

describe('computeHealth', () => {
  it('returns null when there are no runs in window', () => {
    expect(computeHealth(trends([]))).toBeNull()
  })

  it('verdicts Healthy when every recent run has 0 failures', () => {
    const v = computeHealth(trends([{ passed: 10, failed: 0 }, { passed: 12, failed: 0 }]))
    expect(v).toEqual({ label: 'Healthy', tone: 'success' })
  })

  it('verdicts Critical when the recent average pass rate is below 50%', () => {
    const v = computeHealth(
      trends([
        { passed: 1, failed: 9 },
        { passed: 2, failed: 8 },
        { passed: 1, failed: 9 },
      ]),
    )
    expect(v).toEqual({ label: 'Critical', tone: 'destructive' })
  })

  it('verdicts Attention needed for an intermediate pass rate with failures', () => {
    const v = computeHealth(
      trends([
        { passed: 8, failed: 2 },
        { passed: 7, failed: 3 },
      ]),
    )
    expect(v).toEqual({ label: 'Attention needed', tone: 'warning' })
  })

  it('considers only the most-recent five runs for the verdict', () => {
    // Five recent passing runs followed by ancient failures → still Healthy
    // (only the recent-5 are inspected).
    const v = computeHealth(
      trends([
        { passed: 10, failed: 0 },
        { passed: 10, failed: 0 },
        { passed: 10, failed: 0 },
        { passed: 10, failed: 0 },
        { passed: 10, failed: 0 },
        { passed: 0, failed: 10 },
        { passed: 0, failed: 10 },
      ]),
    )
    expect(v?.label).toBe('Healthy')
  })
})

describe('runTypeLabel', () => {
  it('names the run kinds the way the screens do', () => {
    expect(runTypeLabel('discovery')).toBe('Generation runs')
    expect(runTypeLabel('replay')).toBe('Replay runs')
    expect(runTypeLabel('all')).toBe('All runs')
  })
})
