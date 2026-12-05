/**
 * DELETE + restore flow for `/api/variants`. Mirror-image of
 * testSuites.archive.test.ts — same contract, different entity, and
 * the variants route has more pre-existing handlers (scan, rescan,
 * auth-binding) that we don't need to mock since DELETE doesn't touch them.
 *
 * Also here, because it needs the same router and mocks: what the scan
 * and rescan routes answer when the scan refuses an address, the routes
 * that start a rescan in the background and read it, and the refusal of a
 * create or update that sends the server's own scan state. The scan's
 * one-at-a-time rule is shown against real Mongo in
 * `variantScan.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  archiveOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  restoreOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  create: vi.fn<(...a: unknown[]) => unknown>(),
  updateOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  existsByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  startScanJob: vi.fn<(...a: unknown[]) => unknown>(),
  findScanState: vi.fn<(...a: unknown[]) => unknown>(),
  getOrgIdForWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  requireCredits: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/variants/variantRepository.js', async () => {
  // The real check for the fields only the server writes; everything that
  // reaches the database is faked.
  const actual = await vi.importActual<typeof import('@server/domain/variants/variantRepository.js')>(
    '@server/domain/variants/variantRepository.js',
  )
  return {
    findOneByIdInWorkspace: (...args: unknown[]) => hoisted.findOneByIdInWorkspace(...args),
    archiveOneByIdInWorkspace: (...args: unknown[]) => hoisted.archiveOneByIdInWorkspace(...args),
    restoreOneByIdInWorkspace: (...args: unknown[]) => hoisted.restoreOneByIdInWorkspace(...args),
    listByWorkspace: vi.fn(),
    listArchivedByWorkspace: vi.fn(),
    create: (...args: unknown[]) => hoisted.create(...args),
    updateOneByIdInWorkspace: (...args: unknown[]) => hoisted.updateOneByIdInWorkspace(...args),
    serverOwnedFieldIn: actual.serverOwnedFieldIn,
    existsByIdInWorkspace: (...args: unknown[]) => hoisted.existsByIdInWorkspace(...args),
    startScanJob: (...args: unknown[]) => hoisted.startScanJob(...args),
    findScanState: (...args: unknown[]) => hoisted.findScanState(...args),
    finishScanJob: vi.fn(async () => undefined),
    saveScanResult: vi.fn(async () => true),
  }
})

vi.mock('@server/application/agents/scanner.js', () => ({
  scanVariantUrl: vi.fn(),
}))

// The variants route asks the entitlement port for scanner models, credits,
// and scan-spend recording. The port's local impl transitively imports the
// capacity guard and spend repositories, which compile the `OrgUsage`
// Mongoose model. Mock the port at the boundary so importing the router
// doesn't compile that model a second time across test files. DELETE/restore
// never scan, so this stub is never consulted.
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({
    recordOutOfRunSpend: vi.fn().mockResolvedValue({ accounted: false }),
    requireCredits: (...args: unknown[]) => hoisted.requireCredits(...args),
    allowedModelsForWorkspace: vi.fn().mockResolvedValue({}),
  }),
}))

// The scan/rescan handlers resolve the workspace's org and
// roll the scan's LLM spend into `OrgUsage` via the out-of-run
// accounting helper. Mock all three new boundary imports so importing
// the router doesn't compile the Workspace / OrgUsage / BI Mongoose
// models a second time across test files. DELETE/restore never
// scan, so these stubs are never consulted.
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: (...args: unknown[]) => hoisted.getOrgIdForWorkspace(...args),
}))
vi.mock('@server/application/agents/tokenTracker.js', () => ({
  TokenTracker: class {
    asUsageSink() {
      return { record: vi.fn() }
    }
  },
}))
vi.mock('@server/application/spend/recordOutOfRunSpend.js', () => ({
  recordOutOfRunSpend: vi.fn().mockResolvedValue({
    accounted: false,
    period: '2026-06',
    agentCostCents: 0,
  }),
}))

// The variant create route reads the per-run test ceiling for the default
// Resume template. The real resolver loads the organization settings model,
// which would be compiled a second time here. Archive and restore never
// create a variant, so the stub is never consulted.
vi.mock('@server/application/budgets/resolver.js', () => ({
  resolveMaxTestCasesHardCap: () => 5,
}))

vi.mock('@server/infrastructure/web/favicon.js', () => ({
  resolveFavicon: vi.fn(),
}))

vi.mock('@server/domain/applications/applicationContextPromote.js', () => ({
  autoPromoteAppContextToApplication: vi.fn(),
}))

// Slice 2.5 cascade hook fires on variant archive; mock so the route
// handler's best-effort call doesn't reach for a live Mongo connection
// during these unit tests. Tests that don't care about the cascade
// shape just need the call not to throw.
vi.mock('@server/domain/slack/routingRules/index.js', () => ({
  cascadeVariantArchive: vi.fn().mockResolvedValue({ deleted: 0 }),
}))

// The variants route imports `APP_SLACK_EVENT_SUBSCRIPTIONS`
// + `AppSlackEventSubscription` from the application repo (for the
// notification-overrides validator) and `resolveVariantSlackChannels`
// from the resolver. Mock both at the module boundary so we don't
// pull in the real Application Mongoose model + cause a model
// "compile twice" collision across test files.
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  APP_SLACK_EVENT_SUBSCRIPTIONS: [
    'run.completed',
    'run.failed',
    'run.errored',
    'run.cancelled',
  ] as const,
}))
vi.mock('@server/application/notifications/resolveSlackChannel.js', () => ({
  resolveVariantSlackChannels: vi.fn(),
}))
vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))
// The variants route's notification-overrides
// PATCH validator cross-checks the chosen channelId against the
// workspace's bot-visible Slack channels via this helper. Mock so
// the test doesn't pull in the real SlackInstall model.
vi.mock(
  '@server/application/notifications/workspaceSlackChannels.js',
  () => ({
    listWorkspaceSlackChannels: vi
      .fn()
      .mockResolvedValue({ connected: false }),
  }),
)

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { requireWorkspacePermission: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/variants.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/variants', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/variants`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  for (const fn of Object.values(hoisted)) fn.mockReset()
  // No org (dev / self-host): credits are not checked unless a test says so.
  hoisted.getOrgIdForWorkspace.mockResolvedValue(null)
  hoisted.requireCredits.mockResolvedValue(undefined)
  // A rescan claims the variant's scan first; nothing else is running.
  hoisted.startScanJob.mockResolvedValue({ started: true, job: { id: 'scan-1', state: 'running', startedAt: new Date() } })
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('DELETE /api/variants/:id', () => {
  it('archives a non-protected variant and returns archived:true', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'v-1', name: 'Prod', ciProtected: false,
    })
    hoisted.archiveOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'v-1', archivedAt: new Date(),
    })
    const res = await fetch(`${url}/v-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ success: true, archived: true })
  })

  it('409s on a ciProtected variant without gates', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'v-1', name: 'Prod', ciProtected: true,
    })
    const res = await fetch(`${url}/v-1`, { method: 'DELETE' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body).toMatchObject({ error: 'ci_protected', entityName: 'Prod' })
  })

  it('archives a ciProtected variant when both gates satisfied', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'v-1', name: 'Prod', ciProtected: true,
    })
    hoisted.archiveOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'v-1', archivedAt: new Date(),
    })
    const res = await fetch(`${url}/v-1?force=true`, {
      method: 'DELETE',
      headers: { 'X-OttoTester-Confirm-Delete': 'Prod' },
    })
    expect(res.status).toBe(200)
    expect(hoisted.archiveOneByIdInWorkspace).toHaveBeenCalled()
  })
})

describe('POST /api/variants/:id/restore', () => {
  it('clears archivedAt and returns the restored variant', async () => {
    hoisted.restoreOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'v-1', name: 'Prod',
    })
    const res = await fetch(`${url}/v-1/restore`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ _id: 'v-1', name: 'Prod' })
  })

  it('404s when the variant does not exist', async () => {
    hoisted.restoreOneByIdInWorkspace.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing/restore`, { method: 'POST' })
    expect(res.status).toBe(404)
  })
})

describe('a scan of a refused address', () => {
  // The scanner throws this for a cloud metadata address. The scan
  // itself is mocked here; the scanner's own tests cover the refusal.
  async function refuseNextScan(): Promise<void> {
    const { SsrfBlockedError } = await import('@server/infrastructure/urlFetch/index.js')
    const scanner = await import('@server/application/agents/scanner.js')
    vi.mocked(scanner.scanVariantUrl).mockRejectedValueOnce(new SsrfBlockedError('169.254.169.254'))
  }

  it('answers the preview scan with 400 and a plain message, not the address', async () => {
    await refuseNextScan()
    const res = await fetch(`${url}/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body).toEqual({ error: "OttoTester can't scan that address." })
  })

  it('answers a rescan the same way', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'v-1', name: 'Prod', baseUrl: 'http://169.254.169.254/',
    })
    await refuseNextScan()
    const res = await fetch(`${url}/v-1/rescan`, { method: 'POST' })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body).toEqual({ error: "OttoTester can't scan that address." })
  })
})

describe('POST /api/variants/:id/scans (start a rescan in the background)', () => {
  it('answers 202 at once with the new scan id', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    const res = await fetch(`${url}/v-1/scans`, { method: 'POST' })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ scanId: 'scan-1', state: 'running' })
  })

  it('answers with the running scan, and starts nothing, when one is already running', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    hoisted.startScanJob.mockResolvedValue({ started: false, job: { id: 'scan-0', state: 'running', startedAt: new Date() } })
    const scanner = await import('@server/application/agents/scanner.js')
    const res = await fetch(`${url}/v-1/scans`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ scanId: 'scan-0', state: 'running', alreadyRunning: true })
    expect(scanner.scanVariantUrl).not.toHaveBeenCalled()
  })

  it('answers 402 at once when the organization is out of AI credits, and claims nothing', async () => {
    const { PlanError } = await import('@server/application/entitlement/refusal.js')
    hoisted.existsByIdInWorkspace.mockResolvedValue(true)
    hoisted.getOrgIdForWorkspace.mockResolvedValue('org-1')
    hoisted.requireCredits.mockRejectedValue(new PlanError({ status: 402, code: 'credits-exhausted', message: 'Out of AI credits.' }))
    const res = await fetch(`${url}/v-1/scans`, { method: 'POST' })
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ error: 'Out of AI credits.', code: 'credits-exhausted' })
    expect(hoisted.startScanJob).not.toHaveBeenCalled()
  })

  it('answers 404 for a variant the workspace does not have', async () => {
    hoisted.existsByIdInWorkspace.mockResolvedValue(false)
    const res = await fetch(`${url}/v-x/scans`, { method: 'POST' })
    expect(res.status).toBe(404)
    expect(hoisted.startScanJob).not.toHaveBeenCalled()
  })
})

describe('GET /api/variants/:id/scans/:scanId', () => {
  const startedAt = new Date('2026-11-15T10:00:00.000Z')

  it('reads a running scan', async () => {
    hoisted.findScanState.mockResolvedValue({ scanJob: { id: 'scan-1', state: 'running', startedAt } })
    const res = await fetch(`${url}/v-1/scans/scan-1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ scanId: 'scan-1', state: 'running', startedAt: startedAt.toISOString() })
  })

  it('reads a finished scan with what it found, from the same read', async () => {
    const finishedAt = new Date('2026-11-15T10:01:00.000Z')
    hoisted.findScanState.mockResolvedValue({
      scanJob: { id: 'scan-1', state: 'done', startedAt, finishedAt },
      scan: {
        applicationSummary: 'A shop',
        applicationDomain: 'retail',
        applicationUsageContext: 'shoppers buy things',
        authRequired: false,
        scanLimited: false,
        authCandidates: [{ url: 'https://idp.example.com/login', source: 'redirect' }],
        scannedAt: finishedAt,
      },
    })
    const res = await fetch(`${url}/v-1/scans/scan-1`)
    expect(await res.json()).toEqual({
      scanId: 'scan-1',
      state: 'done',
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      found: {
        applicationSummary: 'A shop',
        applicationDomain: 'retail',
        applicationUsageContext: 'shoppers buy things',
        authRequired: false,
        scanLimited: false,
        scannedAt: finishedAt.toISOString(),
      },
    })
  })

  it("reads a failed scan's fixed message", async () => {
    const finishedAt = new Date('2026-11-15T10:01:00.000Z')
    hoisted.findScanState.mockResolvedValue({
      scanJob: { id: 'scan-1', state: 'failed', startedAt, finishedAt, error: "OttoTester can't scan that address." },
    })
    const res = await fetch(`${url}/v-1/scans/scan-1`)
    expect(await res.json()).toEqual({
      scanId: 'scan-1',
      state: 'failed',
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      error: "OttoTester can't scan that address.",
    })
  })

  it("answers 404 for an id that isn't the variant's latest scan", async () => {
    hoisted.findScanState.mockResolvedValue({ scanJob: { id: 'scan-2', state: 'running', startedAt }, previousScanJob: { id: 'scan-1', state: 'done', startedAt } })
    const res = await fetch(`${url}/v-1/scans/scan-1`)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "OttoTester can't find that scan. Only a variant's latest scan can be read." })
  })
})

describe("the scan state is the server's", () => {
  it('refuses a create that sends scanJob, and saves nothing', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ applicationId: 'app-1', name: 'X', baseUrl: 'https://x.example.com', icon: 'x', scanJob: { state: 'done' } }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "'scanJob' is set by OttoTester and can't be sent." })
    expect(hoisted.create).not.toHaveBeenCalled()
  })

  it('refuses an update that sends scanJob, and saves nothing', async () => {
    const res = await fetch(`${url}/v-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed', scanJob: null }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })
})
