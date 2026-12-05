/**
 * `/api/admin/bi/*` admin-tier mount gate.
 *
 * Covers the load-bearing relocation contract: the BI router used
 * to live under `/api/workspaces/:wid/bi/*` gated by
 * `requireWorkspaceMember + requirePermission('bi.read')`. After the
 * move to `/admin/analytics`, the data lives under
 * `/api/admin/bi/*` gated by `requireSuperadmin` ONLY. This test
 * pins the gate behavior:
 *
 *   - no session → 401
 *   - non-superadmin signed-in user → 403
 *   - superadmin without `x-superadmin-mode: on` opt-in → 403
 *   - superadmin WITH opt-in → 200 (handler delegates to the
 *     dashboard service; the test stubs the service so the test
 *     stays a routing/gate test, not an integration test of the BI
 *     service itself)
 *
 * The dashboard service + repository layers have their own tests in
 * `apps/server/src/application/bi/__tests__/`. This file is
 * specifically about the route mount + auth gate.
 *
 * The session-resolution path is bypassed by pre-populating the
 * per-request session cache (`_sessionResolved` + `_sessionUser`),
 * matching the pattern used in `infrastructure/auth/__tests__/superadmin.test.ts`.
 * That sidesteps Better Auth entirely so the test is a pure
 * routing/gate check.
 */
import express, { type Express, type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Stub the audit repo before the auth middleware imports it —
// `logSuperadminAccess` (via `requireSuperadmin`) writes to
// `auditRepo.record`. We don't assert on the record here.
vi.mock('@server/infrastructure/audit/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/audit/index.js')>(
    '@server/infrastructure/audit/index.js',
  )
  return {
    ...actual,
    auditRepo: { record: vi.fn().mockResolvedValue({}), query: vi.fn() },
  }
})

// `requireSuperadmin` reads the grant collection on
// every request. Mock the repo lookup so the test's pendingUser
// shape (which carries `isSuperadmin` as a session-flag boolean)
// continues to drive the gate — when the flag is true, we report
// a grant present.
vi.mock('@server/domain/superadminGrants/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/superadminGrants/index.js')
  >('@server/domain/superadminGrants/index.js')
  return {
    ...actual,
    isSuperadminUser: vi.fn(async (userId: string) =>
      pendingUser != null && pendingUser.id === userId && pendingUser.isSuperadmin === true,
    ),
  }
})

// Stub the BI service so the handler returns a predictable payload
// without needing a real Mongo or repository. The gate is what's
// under test; the service shape is covered elsewhere.
vi.mock('@server/application/bi/index.js', () => ({
  getToolCallsByAgent: vi.fn().mockResolvedValue({ runCount: 0, rows: [] }),
  getCostByAgent: vi.fn(),
  getTokensByModel: vi.fn(),
  getRunDrillDown: vi.fn(),
  getKpiSummary: vi.fn().mockResolvedValue({
    runCount: 0,
    totalCostCents: 0,
    totalTokens: 0,
    meanTqi: null,
    totalPlaywrightRuntimeMs: 0,
    totalPipelineWallMs: 0,
    windowStart: null,
    windowEnd: null,
  }),
  getQualityCharts: vi.fn(),
  getPlanQualityCharts: vi.fn(),
  getHealQualityCharts: vi.fn(),
  getEfficiencyCharts: vi.fn(),
  getActivityCharts: vi.fn(),
  getAgentMemoryCharts: vi.fn(),
  getModelComparisonCharts: vi.fn(),
  getTestQualityReport: vi.fn(),
  getPlanQualityReport: vi.fn(),
  getHealQualityReport: vi.fn(),
  getHintEfficacyReport: vi.fn().mockResolvedValue({
    rows: [],
    rollup: {
      corpusSize: 0,
      effectiveCount: 0,
      deadWeightCount: 0,
      unratedCount: 0,
      totalAdoptions: 0,
      thresholds: { ratedMinAdoptions: 15, priorMean: 0.5 },
    },
    truncated: false,
    rowCap: 3000,
    generatedAt: '2026-05-21T00:00:00.000Z',
  }),
  testQualityReportToCsv: vi.fn(),
  planQualityReportToCsv: vi.fn(),
  healQualityReportToCsv: vi.fn(),
  parseCsvMode: vi.fn(),
}))

// Stub the hint-retrieval repo so the drill-down handler doesn't try to
// touch Mongo. There is no feature flag to force on any more — the gate
// is the only thing deciding a status code here.
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getHintRetrievalRepository: () => ({ findForRun: async () => [] }),
}))

const { requireSuperadmin } = await import('@server/infrastructure/auth/middleware.js')
const { createAdminBiRouter } = await import('@server/routes/bi.js')

/** Per-test stand-in for the session resolver. Each test sets
 * `pendingUser` to control what `resolveSession` returns. The
 * `seedSession` middleware below populates the per-request cache
 * (`_sessionResolved` + `_sessionUser`) BEFORE `requireSuperadmin`
 * runs, so the real Better Auth lookup is skipped. */
let pendingUser: { id: string; email: string; isSuperadmin: boolean } | null = null

function seedSession(req: Request, _res: Response, next: NextFunction): void {
  ;(req as Request & { _sessionResolved?: boolean; _sessionUser?: unknown })._sessionResolved = true
  ;(req as Request & { _sessionResolved?: boolean; _sessionUser?: unknown })._sessionUser =
    pendingUser
  next()
}

async function startServer(): Promise<{
  url: string
  close: () => Promise<void>
}> {
  const app: Express = express()
  app.use('/api/admin/bi', seedSession, requireSuperadmin, createAdminBiRouter())
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

beforeEach(() => {
  pendingUser = null
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/admin/bi/* — admin-tier gate', () => {
  it('401s when no session is present', async () => {
    pendingUser = null
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/api/admin/bi/charts/kpi-summary`)
      expect(res.status).toBe(401)
    } finally {
      await close()
    }
  })

  it('403s a signed-in user who is not a superadmin', async () => {
    // A regular member — would have been able to hit the old
    // workspace-scoped mount with `bi.read`. After the relocation,
    // they must NOT be able to hit the admin mount.
    pendingUser = { id: 'u-member', email: 'm@x.io', isSuperadmin: false }
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/api/admin/bi/charts/kpi-summary`)
      expect(res.status).toBe(403)
    } finally {
      await close()
    }
  })

  it('403s a superadmin who has NOT opted in via the x-superadmin-mode header', async () => {
    // Mirrors the NIST AC-6(2) opt-in escalation pattern enforced by
    // `requireSuperadmin`. Flag alone is insufficient — the user
    // must explicitly enter admin mode.
    pendingUser = { id: 'u-sa', email: 'sa@x.io', isSuperadmin: true }
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/api/admin/bi/charts/kpi-summary`)
      expect(res.status).toBe(403)
      const body = (await res.json()) as { error: string }
      // Error names the header so admin tooling can self-correct.
      expect(body.error).toContain('x-superadmin-mode')
    } finally {
      await close()
    }
  })

  it('200s a superadmin who has opted in via x-superadmin-mode: on', async () => {
    pendingUser = { id: 'u-sa', email: 'sa@x.io', isSuperadmin: true }
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/api/admin/bi/charts/kpi-summary`, {
        headers: { 'x-superadmin-mode': 'on' },
      })
      expect(res.status).toBe(200)
      // Handler returned the stubbed payload, confirming the gate
      // passed and the chart-handler chain wired up correctly.
      const body = (await res.json()) as { runCount: number }
      expect(body.runCount).toBe(0)
    } finally {
      await close()
    }
  })

  it('serves the hint-efficacy report through the same gate', async () => {
    pendingUser = { id: 'u-sa', email: 'sa@x.io', isSuperadmin: true }
    const { url, close } = await startServer()
    try {
      // Without the opt-in header the new endpoint is gated like
      // every other report.
      const denied = await fetch(`${url}/api/admin/bi/reports/hint-efficacy`)
      expect(denied.status).toBe(403)

      const res = await fetch(`${url}/api/admin/bi/reports/hint-efficacy`, {
        headers: { 'x-superadmin-mode': 'on' },
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        rollup: { thresholds: { ratedMinAdoptions: number } }
      }
      expect(body.rollup.thresholds.ratedMinAdoptions).toBe(15)
    } finally {
      await close()
    }
  })
})
