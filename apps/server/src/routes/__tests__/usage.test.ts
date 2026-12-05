/**
 * /api/orgs/:orgId/usage — the org-facing plan-usage view route.
 *
 * Covers: the route composes the usage view for the org the gate
 * authorized; the route is membership-gated (a non-member is 403'd
 * before the composer runs); and the usage read is scoped to the
 * `req.org` the gate resolved — a caller cannot read another org's
 * usage by editing the URL.
 *
 * `requireOrgPermission` is mocked with a real membership check so
 * the scoping assertion is meaningful — the passthrough variant other
 * route tests use would let every request through and the 403 case
 * couldn't be exercised. The usage composer itself is mocked; its
 * composition is covered by `usageView.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { EntitlementsUnreachable } from '@server/application/entitlement/types.js'

// ── Composer seam ──────────────────────────────────────────────────────

const usageState = vi.hoisted(() => ({
  composeOrgUsageView: vi.fn(),
}))
vi.mock('@server/application/capacity/usageView.js', () => ({
  composeOrgUsageView: usageState.composeOrgUsageView,
}))

// The route resolves caps through the entitlement port and injects them into
// the composer. Mock the port so `effectiveFor` returns without a DB.
const entState = vi.hoisted(() => ({ effectiveFor: vi.fn() }))
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({ effectiveFor: entState.effectiveFor }),
}))

// ── Auth middleware — a real org-membership gate ────────────────────────
// `requireOrgPermission('billing.read')` is modeled with a fixed
// membership table: user `u-member` belongs to `org-1`, nobody else.
// The gate resolves `:orgId`, 403s a non-member, and on success
// populates `req.org` with the resolved org — exactly the contract the
// route depends on (it reads `req.org._id`, not the raw param).

const MEMBER_ORGS = new Set(['org-1'])

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const requireOrgPermission =
    () =>
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const raw = req.params.orgId
      const orgId = Array.isArray(raw) ? raw[0] : (raw ?? '')
      ;(req as unknown as { user: { id: string } }).user = { id: 'u-member' }
      if (!MEMBER_ORGS.has(orgId)) {
        return res
          .status(403)
          .json({ error: 'Forbidden — not a member of this org' })
      }
      ;(req as unknown as { org: { _id: string } }).org = { _id: orgId }
      next()
    }
  return { requireOrgPermission }
})

const usageRouter = (await import('@server/routes/usage.js')).default

// ── Test server harness ────────────────────────────────────────────────

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  usageState.composeOrgUsageView.mockReset()
  entState.effectiveFor.mockReset().mockResolvedValue({
    limits: {
      maxTestScripts: null,
      maxMonthlyAgentCostCents: null,
      maxMonthlyRuns: null,
      maxApplications: null,
      maxWorkspaces: null,
      maxUserAccounts: null,
      aiCreditAllowanceCents: null,
    },
    features: new Set(),
    agentModels: {},
  })

  const app: Express = express()
  app.use(express.json())
  app.use('/api/orgs', usageRouter)

  await new Promise<void>((resolve) => {
    server = createServer(app)
    server.listen(0, () => resolve())
  })
  const { port } = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('GET /api/orgs/:orgId/usage', () => {
  it('returns the composed usage view for the calling org', async () => {
    usageState.composeOrgUsageView.mockResolvedValue({
      orgId: 'org-1',
      tier: 'pro',
      scripts: { used: 87, limit: 100 },
      cost: { used: 4_200, limit: 10_000 },
      runs: { used: 130, limit: 2_000 },
      // The Applications + Users dimensions are carried on the
      // payload the route relays. The route is a thin pass-through —
      // it does not reshape the composer's output — so the assertion is
      // that whatever the composer emits reaches the client verbatim.
      applications: { used: 12, limit: 25 },
      workspaces: { used: 1, limit: 3 },
      userAccounts: { used: 5, limit: 10 },
      period: '2026-05',
      periodResetAt: '2026-06-01T00:00:00.000Z',
    })

    const res = await fetch(`${baseUrl}/api/orgs/org-1/usage`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      tier: string
      scripts: unknown
      applications: unknown
      userAccounts: unknown
    }
    expect(body.tier).toBe('pro')
    expect(body.scripts).toEqual({ used: 87, limit: 100 })
    // The two newer bounded dimensions relay verbatim.
    expect(body.applications).toEqual({ used: 12, limit: 25 })
    expect(body.userAccounts).toEqual({ used: 5, limit: 10 })
    // The composer is called with the org the gate authorized, opting into
    // the per-user AI-spend breakdown — this org-facing tab renders
    // it (the superadmin cross-org table does not).
    expect(usageState.composeOrgUsageView).toHaveBeenCalledWith('org-1', {
      limits: expect.objectContaining({ maxTestScripts: null }),
      includePerUser: true,
    })
  })

  it('relays an over-limit dimension verbatim (used ≥ limit)', async () => {
    // The over-limit state is computed client-side (red value,
    // clamped bar) from `used` / `limit`. The route does no clamping —
    // it relays `used: 50, limit: 50` exactly, and the client decides
    // the treatment. Guards against a future route-layer "fix" that
    // caps `used` at `limit`.
    usageState.composeOrgUsageView.mockResolvedValue({
      orgId: 'org-1',
      tier: 'pro',
      scripts: { used: 87, limit: 100 },
      cost: { used: 4_200, limit: 10_000 },
      runs: { used: 130, limit: 2_000 },
      applications: { used: 25, limit: 25 },
      workspaces: { used: 1, limit: 3 },
      userAccounts: { used: 50, limit: 50 },
      period: '2026-05',
      periodResetAt: '2026-06-01T00:00:00.000Z',
    })

    const res = await fetch(`${baseUrl}/api/orgs/org-1/usage`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      applications: { used: number; limit: number | null }
      userAccounts: { used: number; limit: number | null }
    }
    expect(body.applications).toEqual({ used: 25, limit: 25 })
    expect(body.userAccounts).toEqual({ used: 50, limit: 50 })
  })

  it('passes unbounded (null) limits through verbatim', async () => {
    usageState.composeOrgUsageView.mockResolvedValue({
      orgId: 'org-1',
      tier: 'unlimited',
      scripts: { used: 12, limit: null },
      cost: { used: 999, limit: null },
      runs: { used: 5, limit: null },
      // The newer dimensions are unbounded on the unlimited tier
      // too — `null` must survive serialization for them as well.
      applications: { used: 7, limit: null },
      workspaces: { used: 2, limit: null },
      userAccounts: { used: 3, limit: null },
      period: '2026-05',
      periodResetAt: '2026-06-01T00:00:00.000Z',
    })

    const res = await fetch(`${baseUrl}/api/orgs/org-1/usage`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      scripts: { limit: number | null }
      cost: { limit: number | null }
      runs: { limit: number | null }
      applications: { limit: number | null }
      userAccounts: { limit: number | null }
    }
    // `null` survives JSON serialization — the frontend renders it as
    // "unlimited", never a number.
    expect(body.scripts.limit).toBeNull()
    expect(body.cost.limit).toBeNull()
    expect(body.runs.limit).toBeNull()
    expect(body.applications.limit).toBeNull()
    expect(body.userAccounts.limit).toBeNull()
  })

  it('403s a caller who is not a member of the org', async () => {
    const res = await fetch(`${baseUrl}/api/orgs/org-other/usage`)
    expect(res.status).toBe(403)
    // The composer must not run for a rejected request.
    expect(usageState.composeOrgUsageView).not.toHaveBeenCalled()
  })

  it('stays visible with unbounded gauges when /entitlements is unreachable', async () => {
    entState.effectiveFor.mockRejectedValue(new EntitlementsUnreachable('down'))
    usageState.composeOrgUsageView.mockResolvedValue({
      orgId: 'org-1',
      tier: 'pro',
      scripts: { used: 12, limit: null },
      cost: { used: 999, limit: null },
      runs: { used: 5, limit: null },
      applications: { used: 7, limit: null },
      workspaces: { used: 2, limit: null },
      userAccounts: { used: 3, limit: null },
      period: '2026-05',
      periodResetAt: '2026-06-01T00:00:00.000Z',
    })

    const res = await fetch(`${baseUrl}/api/orgs/org-1/usage`)
    // Display fail-open: 200 with the composer fed unbounded limits, not a 500.
    expect(res.status).toBe(200)
    expect(usageState.composeOrgUsageView).toHaveBeenCalledWith('org-1', {
      limits: expect.objectContaining({ maxApplications: null, maxTestScripts: null }),
      includePerUser: true,
    })
  })

  it('is scoped to the gated org — cannot read another org by URL', async () => {
    // `u-member` belongs only to `org-1`; a request for `org-2` is
    // 403'd by the gate before the composer is reached.
    const res = await fetch(`${baseUrl}/api/orgs/org-2/usage`)
    expect(res.status).toBe(403)
    expect(usageState.composeOrgUsageView).not.toHaveBeenCalled()
  })

  it('returns 500 when the composer throws', async () => {
    usageState.composeOrgUsageView.mockRejectedValue(new Error('mongo down'))
    const res = await fetch(`${baseUrl}/api/orgs/org-1/usage`)
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/Failed to read usage/)
  })
})
