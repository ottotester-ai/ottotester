/**
 * The variant-quality report's count tiles come from the triage list, the
 * same counts the Reports page's tiles and tabs show for the window.
 * The Flaky tile once had its own count over the last ten runs,
 * by a looser rule, so the report, the page's tile and its Flaky tab could
 * each say a different number.
 *
 * Drives the real `buildVariantQualityReport` with the report readers and
 * the name lookups mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  getRunTrends: vi.fn(),
  getTriage: vi.fn(),
  getDetailedRunTests: vi.fn(),
}))

vi.mock('@server/application/testReporting/index.js', () => hoisted)
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findOneByIdInWorkspace: vi.fn(async () => ({ name: 'Staging', applicationId: 'app-1' })),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findOneByIdInWorkspace: vi.fn(async () => ({ name: 'HR' })),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findOneByIdInWorkspace: vi.fn(async () => null),
}))

const { buildVariantQualityReport } = await import('../variantQuality')

const runs = Array.from({ length: 6 }, (_, i) => ({
  runId: `run-${i}`, createdAt: new Date(2026, 10, 10 - i).toISOString(), tags: {}, runType: 'replay',
  totalTests: 10, passed: 9, failed: 1, skipped: 0, flaky: 0, durationMs: 60_000, passRate: 0.9,
}))

const triage = (flaky: number, newFailures: number, resolved = 0) => ({
  buckets: { newFailures: [], persistentFailures: [], flaky: [] },
  bucketMeta: {
    newFailures: { total: newFailures, returned: 0 },
    persistentFailures: { total: 0, returned: 0 },
    flaky: { total: flaky, returned: 0 },
    resolved: { total: resolved, returned: 0 },
  },
})

const tile = (headline: Array<{ label: string; value: string }>, label: string) =>
  headline.find(m => m.label === label)?.value

beforeEach(() => {
  Object.values(hoisted).forEach(m => m.mockReset())
  hoisted.getRunTrends.mockResolvedValue({ variantId: 'var-1', windowStart: '', windowEnd: '', runType: 'replay', runs })
})

describe('the variant-quality report\'s Flaky and Newly failing tiles', () => {
  it('are the triage list\'s Flaky and Newly failing totals for the report\'s window, run type and suite', async () => {
    hoisted.getTriage.mockResolvedValue(triage(7, 2))
    hoisted.getDetailedRunTests.mockResolvedValue({ tests: [] })

    const report = await buildVariantQualityReport({
      workspaceId: 'ws-1', variantId: 'var-1', window: '14d', runType: 'discovery', suiteId: 'suite-9',
      liveViewUrl: 'http://localhost/reports', timeZone: 'UTC',
    })

    expect(tile(report.headline, 'Flaky')).toBe('7')
    expect(tile(report.headline, 'Newly failing')).toBe('2')
    // The chosen window, run type and suite reach triage, the same as the
    // rest of the report. Values other than the defaults, so a dropped
    // filter can't pass by falling back to them.
    const pick = (a: { windowMs: number; runType: string; suiteId?: string }) => ({ windowMs: a.windowMs, runType: a.runType, suiteId: a.suiteId })
    const [trendsArgs] = hoisted.getRunTrends.mock.calls[0]!
    const [triageArgs] = hoisted.getTriage.mock.calls[0]!
    expect(pick(triageArgs)).toEqual({ windowMs: 14 * 86_400_000, runType: 'discovery', suiteId: 'suite-9' })
    expect(pick(triageArgs)).toEqual(pick(trendsArgs))
  })

  it('counts 0 Flaky for a test that failed once and has passed since, which triage files as Resolved', async () => {
    hoisted.getTriage.mockResolvedValue(triage(0, 0, 1))

    const report = await buildVariantQualityReport({ workspaceId: 'ws-1', variantId: 'var-1', liveViewUrl: 'http://localhost/reports', timeZone: 'UTC' })

    expect(tile(report.headline, 'Flaky')).toBe('0')
  })
})
