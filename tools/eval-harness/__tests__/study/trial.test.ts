/**
 * Trial-executor unit tests.
 *
 * Mocks `StudyApiClient` rather than mocking fetch itself — pins the
 * runner's decision logic (preflight gate, scan cache hit/miss,
 * timeout cancellation, soft-delete-before-or-after) without
 * exercising HTTP plumbing. The apiClient's HTTP layer is exercised
 * indirectly via the cli's e2e smoke (when we add one).
 */
import { describe, expect, it, vi } from 'vitest'

import { executeTrial } from '../../src/study/trial.js'
import { ScanCache } from '../../src/study/scanCache.js'
import type { Trial } from '../../src/study/types.js'

function makeTrial(): Trial {
  return {
    cell: {
      scenarioId: 'search',
      configId: 'sonnet-haiku',
      expectedTestCases: 3,
      models: {
        planner: 'anthropic:claude-3-5-sonnet-20241022',
        generator: 'anthropic:claude-3-5-haiku-20241022',
        healer: 'anthropic:claude-3-5-sonnet-20241022',
        auditor: 'anthropic:claude-3-5-haiku-20241022',
      },
      scenarioRef: {
        id: 'search',
        intent: 'Test search behavior',
        variantName: 'eval-search-v1',
        siteUrl: 'https://demo.example.com',
        maxTestCases: 3,
      },
      configRef: {
        id: 'sonnet-haiku',
        models: {
          planner: 'anthropic:claude-3-5-sonnet-20241022',
          generator: 'anthropic:claude-3-5-haiku-20241022',
          healer: 'anthropic:claude-3-5-sonnet-20241022',
          auditor: 'anthropic:claude-3-5-haiku-20241022',
        },
      },
    },
    sample: 1,
    slug: 'search__sonnet-haiku__sample-1',
  }
}

function makeMockClient(overrides: Partial<MockClient> = {}): MockClient {
  return {
    preflight: vi.fn().mockResolvedValue({ ok: true, perAgent: [], failures: [] }),
    createWorkspace: vi.fn().mockResolvedValue({ _id: 'ws-1', orgId: 'org-r', name: 'ws-1' }),
    createApplication: vi.fn().mockResolvedValue({
      _id: 'app-1', workspaceId: 'ws-1', name: 'eval-search', templates: [],
    }),
    createVariant: vi.fn().mockResolvedValue({
      _id: 'var-1', workspaceId: 'ws-1', applicationId: 'app-1', name: 'eval-search-v1', baseUrl: 'https://demo.example.com',
    }),
    rescanVariant: vi.fn().mockResolvedValue({}),
    putVariantScan: vi.fn().mockResolvedValue(undefined),
    getVariant: vi.fn().mockResolvedValue({
      _id: 'var-1', workspaceId: 'ws-1', applicationId: 'app-1', name: 'v', baseUrl: 'https://x', scan: { foo: 'bar' },
    }),
    getApplication: vi.fn().mockResolvedValue({
      _id: 'app-1', workspaceId: 'ws-1', name: 'eval-search', templates: [],
      applicationSummary: 'A search-driven AUT',
      applicationDomain: 'demo',
      applicationUsageContext: 'attorneys filing',
    }),
    startRun: vi.fn().mockResolvedValue({ runId: 'run-1', status: 'pending' }),
    getRunProgress: vi.fn().mockResolvedValueOnce({ status: 'running', phase: 'planning', progress: 10 })
      .mockResolvedValueOnce(null) // 404 → terminal
      // The finished run's view, read for its cost. The first read lands
      // before the server has saved the run's RunMetrics, so it has no cost;
      // the next one has the final figure. The trial must wait for it.
      .mockResolvedValueOnce({ status: 'completed' })
      .mockResolvedValueOnce({ status: 'completed', costCents: 80 }),
    cancelRun: vi.fn().mockResolvedValue(undefined),
    getPersistedRun: vi.fn().mockResolvedValue({
      _id: 'run-1', status: 'completed',
      summary: { total: 3, passed: 3, failed: 0, skipped: 0 },
    }),
    getScores: vi.fn().mockResolvedValue({
      runId: 'run-1',
      scores: [],
      summary: {
        composite: 0.92,
        perDimension: { robustness: 0.9, assertionMateriality: 0.95 },
        testCount: 3,
      },
    }),
    listScripts: vi.fn().mockResolvedValue([
      { _id: 's1', applicationId: 'app-1', variantId: 'var-1', workspaceId: 'ws-1', fileName: 'a.spec.ts', code: '// a' },
    ]),
    deleteWorkspace: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

type MockClient = {
  preflight: ReturnType<typeof vi.fn>
  createWorkspace: ReturnType<typeof vi.fn>
  createApplication: ReturnType<typeof vi.fn>
  createVariant: ReturnType<typeof vi.fn>
  rescanVariant: ReturnType<typeof vi.fn>
  putVariantScan: ReturnType<typeof vi.fn>
  getVariant: ReturnType<typeof vi.fn>
  getApplication: ReturnType<typeof vi.fn>
  startRun: ReturnType<typeof vi.fn>
  getRunProgress: ReturnType<typeof vi.fn>
  cancelRun: ReturnType<typeof vi.fn>
  getPersistedRun: ReturnType<typeof vi.fn>
  getScores: ReturnType<typeof vi.fn>
  listScripts: ReturnType<typeof vi.fn>
  deleteWorkspace: ReturnType<typeof vi.fn>
}

const logSink = (lines: string[]) => (line: string) => lines.push(line)

describe('executeTrial', () => {
  it('happy path: preflight passes → scan → run → metrics → soft-delete', async () => {
    const client = makeMockClient()
    const scanCache = new ScanCache()
    const lines: string[] = []

    const { result, scripts } = await executeTrial(makeTrial(), {
      client: client as never,
      scanCache,
      researchOrgId: 'org-r',
      timeoutSeconds: 30,
      pollIntervalMs: 1,
      log: logSink(lines),
    })

    expect(result.status).toBe('completed')
    expect(result.testCount).toBe(3)
    expect(result.passed).toBe(3)
    expect(result.passRate).toBe(1)
    expect(result.costCents).toBe(80)
    expect(result.auditScore).toBe(0.92)
    expect(result.composite).toBeCloseTo((0.92 * 1 * 3) / 80, 6)
    expect(scripts).toHaveLength(1)
    // Sequencing: scripts pulled BEFORE soft-delete.
    expect(client.listScripts).toHaveBeenCalledBefore(client.deleteWorkspace)
    // Scan cache populated.
    expect(scanCache.has('https://demo.example.com')).toBe(true)
    expect(client.rescanVariant).toHaveBeenCalledOnce()
    expect(client.putVariantScan).not.toHaveBeenCalled()
  })

  it('uses cached scan when same siteUrl was seen before — no rescan, putVariantScan instead', async () => {
    const client = makeMockClient()
    const scanCache = new ScanCache()
    scanCache.set('https://demo.example.com', {
      scan: { cached: true },
      appContext: { applicationSummary: 'Cached', applicationDomain: 'd', applicationUsageContext: 'u' },
    })

    await executeTrial(makeTrial(), {
      client: client as never,
      scanCache,
      researchOrgId: 'org-r',
      timeoutSeconds: 30,
      pollIntervalMs: 1,
      log: logSink([]),
    })

    expect(client.rescanVariant).not.toHaveBeenCalled()
    expect(client.putVariantScan).toHaveBeenCalledOnce()
    expect(client.putVariantScan.mock.calls[0]?.[2]).toEqual({ cached: true })
    // Application creation got the cached context.
    expect(client.createApplication.mock.calls[0]?.[1]).toMatchObject({
      applicationSummary: 'Cached',
      applicationDomain: 'd',
    })
  })

  it('preflight failure short-circuits — no workspace, no run, no soft-delete', async () => {
    const client = makeMockClient({
      preflight: vi.fn().mockResolvedValue({
        ok: false,
        perAgent: [],
        failures: [{ agent: 'scanner', source: 'hardcoded', reason: 'set SCANNER_MODEL' }],
      }),
    })

    const { result, scripts } = await executeTrial(makeTrial(), {
      client: client as never,
      scanCache: new ScanCache(),
      researchOrgId: 'org-r',
      timeoutSeconds: 30,
      pollIntervalMs: 1,
      log: logSink([]),
    })

    expect(result.status).toBe('preflight-blocked')
    expect(result.errorMessage).toContain('SCANNER_MODEL')
    expect(client.createWorkspace).not.toHaveBeenCalled()
    expect(client.startRun).not.toHaveBeenCalled()
    expect(client.deleteWorkspace).not.toHaveBeenCalled()
    expect(scripts).toEqual([])
  })

  it('timeout: cancel issued, partial metrics fetched, workspace torn down', async () => {
    const client = makeMockClient({
      // Poll always returns running → loop hits deadline.
      getRunProgress: vi.fn().mockResolvedValue({ status: 'running', phase: 'generating', progress: 30 }),
    })

    const { result } = await executeTrial(makeTrial(), {
      client: client as never,
      scanCache: new ScanCache(),
      researchOrgId: 'org-r',
      // Aggressive deadlines so the test runs fast.
      timeoutSeconds: 0.05,
      pollIntervalMs: 5,
      log: logSink([]),
    })

    expect(result.status).toBe('timeout')
    expect(client.cancelRun).toHaveBeenCalledOnce()
    expect(client.deleteWorkspace).toHaveBeenCalledOnce()
  })

  it('mid-trial throw still attempts soft-delete on the workspace if it got created', async () => {
    const client = makeMockClient({
      startRun: vi.fn().mockRejectedValue(new Error('LLM provider down')),
    })

    const { result } = await executeTrial(makeTrial(), {
      client: client as never,
      scanCache: new ScanCache(),
      researchOrgId: 'org-r',
      timeoutSeconds: 30,
      pollIntervalMs: 1,
      log: logSink([]),
    })

    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('LLM provider down')
    expect(client.deleteWorkspace).toHaveBeenCalledOnce()
  })

  it('failure to soft-delete still surfaces the trial result', async () => {
    const client = makeMockClient({
      deleteWorkspace: vi.fn().mockRejectedValue(new Error('410 Gone')),
    })

    const lines: string[] = []
    const { result } = await executeTrial(makeTrial(), {
      client: client as never,
      scanCache: new ScanCache(),
      researchOrgId: 'org-r',
      timeoutSeconds: 30,
      pollIntervalMs: 1,
      log: logSink(lines),
    })

    expect(result.status).toBe('completed')
    // Soft-delete failure logged but didn't tank the trial.
    expect(lines.some((l) => l.includes('soft-delete failed'))).toBe(true)
  })
})
