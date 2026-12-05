/**
 * Service-level tests for the `testCaseId` → `runIds`
 * resolution in `fetchRuns` (via the unexported
 * `resolveRunIdsForTestCase` helper). Probed end-to-end through
 * `getKpiSummary` so the test exercises the full filter-threading
 * path the dashboard uses.
 *
 * Pin three behaviors:
 *
 *   1. Without an `applicationId` or `variantId` upstream narrow,
 *      `testCaseId` is silently ignored — the run set falls back to
 *      the unnarrowed universe rather than risk a `testName`
 *      collision across apps (per the route's name-keyed join).
 *   2. With `applicationId` set, `testCaseId` resolves to the case's
 *      `testName` and narrows `findRunMetrics` to only the runIds
 *      whose `RunScore.testName` matches.
 *   3. When the testCaseId narrow resolves to zero scores (no run
 *      exercised this case in window), the chart returns the
 *      zero-runs payload — NOT the unnarrowed run set.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { metricsRepoMock, testCaseFindByIdMock } = vi.hoisted(() => ({
  metricsRepoMock: {
    findRunMetrics: vi.fn(),
    findRunScores: vi.fn(),
    findRunMetricsByRunId: vi.fn(),
    writeRunMetrics: vi.fn(),
    upsertModelPricing: vi.fn(),
    getModelPricing: vi.fn(),
    listModelPricing: vi.fn(),
    countModelPricing: vi.fn(),
    writeRunScore: vi.fn(),
    writeRunScores: vi.fn(),
    findRunScoresByRunId: vi.fn(),
  },
  testCaseFindByIdMock: vi.fn(),
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => metricsRepoMock,
  }
})

vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    findById: (id: string) => {
      const chain = {
        select() { return chain },
        lean() { return testCaseFindByIdMock(id) },
      }
      return chain
    },
  },
}))

import { getKpiSummary } from '../dashboardService.js'

beforeEach(() => {
  metricsRepoMock.findRunMetrics.mockReset()
  metricsRepoMock.findRunScores.mockReset()
  testCaseFindByIdMock.mockReset()
})

describe('testCaseId → runIds resolution in fetchRuns', () => {
  it('ignores testCaseId when neither applicationId nor variantId is set (name-collision guard)', async () => {
    metricsRepoMock.findRunMetrics.mockResolvedValueOnce([])
    // No call to findRunScores expected — the precondition isn't met.
    await getKpiSummary({ workspaceId: 'ws', testCaseId: 'tc-1' })
    expect(metricsRepoMock.findRunScores).not.toHaveBeenCalled()
    expect(testCaseFindByIdMock).not.toHaveBeenCalled()
    // findRunMetrics is called without a runIds narrow — unnarrowed
    // universe is the right fallback for an ambiguous filter.
    expect(metricsRepoMock.findRunMetrics).toHaveBeenCalledWith(
      expect.not.objectContaining({ runIds: expect.anything() }),
    )
  })

  it('resolves testCaseId to runIds via RunScore.testName when applicationId is also set', async () => {
    testCaseFindByIdMock.mockResolvedValueOnce({ name: 'Smoke test' })
    metricsRepoMock.findRunScores.mockResolvedValueOnce([
      { runId: 'run-A' }, { runId: 'run-B' }, { runId: 'run-A' }, // duplicate runId — deduped
    ])
    metricsRepoMock.findRunMetrics.mockResolvedValueOnce([])
    await getKpiSummary({
      workspaceId: 'ws',
      applicationId: 'app-1',
      testCaseId: 'tc-42',
    })
    expect(testCaseFindByIdMock).toHaveBeenCalledWith('tc-42')
    expect(metricsRepoMock.findRunScores).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId: 'app-1',
        testName: 'Smoke test',
      }),
    )
    // runIds passed to findRunMetrics is the deduped set.
    expect(metricsRepoMock.findRunMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ runIds: ['run-A', 'run-B'] }),
    )
  })

  it('returns the zero-runs payload (NOT the unnarrowed run set) when testCaseId narrow matches nothing', async () => {
    testCaseFindByIdMock.mockResolvedValueOnce({ name: 'Never-ran test' })
    metricsRepoMock.findRunScores.mockResolvedValueOnce([])
    // findRunMetrics MUST NOT be called — the precondition path
    // short-circuits the fetch when the resolved runIds set is empty.
    const out = await getKpiSummary({
      workspaceId: 'ws',
      applicationId: 'app-1',
      testCaseId: 'tc-orphan',
    })
    expect(metricsRepoMock.findRunMetrics).not.toHaveBeenCalled()
    expect(out.runCount).toBe(0)
    expect(out.totalCostCents).toBe(0)
    expect(out.windowStart).toBeNull()
  })

  it('also honors testCaseId when variantId (instead of applicationId) is the upstream narrow', async () => {
    testCaseFindByIdMock.mockResolvedValueOnce({ name: 'Checkout' })
    metricsRepoMock.findRunScores.mockResolvedValueOnce([{ runId: 'run-X' }])
    metricsRepoMock.findRunMetrics.mockResolvedValueOnce([])
    await getKpiSummary({
      workspaceId: 'ws',
      variantId: 'v-1',
      testCaseId: 'tc-7',
    })
    expect(metricsRepoMock.findRunScores).toHaveBeenCalledWith(
      expect.objectContaining({ variantId: 'v-1', testName: 'Checkout' }),
    )
  })
})
