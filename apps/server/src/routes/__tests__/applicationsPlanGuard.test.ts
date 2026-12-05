/**
 * /api/applications — application-create plan-capacity guard.
 *
 * Pins the contract the application-create seam establishes:
 *
 *   - An over-cap org gets a 402 with the structured `PlanError`
 *     detail (dimension / limit / used), and the create is NOT
 *     attempted (the repository's `create` is never called).
 *   - An under-cap org proceeds to `applicationRepo.create` and the
 *     route returns 201.
 *   - An unlimited org admits — the guard is a no-op for unbounded
 *     plans.
 *
 * The route reads `req.org` directly — the upstream
 * `requireWorkspaceMember` middleware resolves and injects it, so the
 * route never re-queries the workspace and never sees a no-org case
 * (the upstream gate 403/410s those before reaching here). The test
 * mirrors that production contract: the middleware stub sets `req.org`
 * for the route to read; there is no workspace-repo mock because the
 * route doesn't call the repository.
 *
 * Mocks at module boundaries — `requirePlanCapacity` itself is
 * exercised in `application/billing/__tests__/planCapacity.test.ts`.
 * This test pins only the *wiring*: the route runs the guard before
 * the create, maps the `PlanError` to the right status, and refuses
 * to create when the guard rejects.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────
// Mirrors the production `requireWorkspaceMember` + per-route
// `requireWorkspacePermission` contract: both populate `req.user`, and
// the upstream `requireWorkspaceMember` guarantees `req.org` is set by
// the time the per-route handler runs. We expose `requestState.orgId`
// as the hoisted dial each test uses to choose which org the simulated
// session resolves to.

const requestState = vi.hoisted(() => ({
  orgId: 'org-default' as string,
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission:
    () => (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
      // Stand in for what `requireWorkspaceMember` injects upstream
      // in production — the route reads `req.org!._id` directly.
      // Cast through `unknown` — the augmented `Request.org` type is
      // the full `OrgDoc & { _id: string }`, but the route only reads
      // `req.org!._id`, so an ID-only stub is fine at runtime; the
      // double cast keeps the stub minimal without dragging in every
      // OrgDoc field the test doesn't care about.
      ;(req as unknown as { org: { _id: string } }).org = { _id: requestState.orgId }
      next()
    },
}))

// ── Plan-capacity guard stub ───────────────────────────────────────────

// Re-import the real PlanError so the route's `instanceof` check
// recognizes the thrown object — a bare `Error` would slip past it.
const { PlanError: RealPlanError } = await import(
  '@server/application/capacity/planCapacity.js'
)
const capacityState = vi.hoisted(() => ({
  requirePlanCapacity: vi.fn(),
}))
vi.mock('@server/application/capacity/planCapacity.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/application/capacity/planCapacity.js')
  >('@server/application/capacity/planCapacity.js')
  return {
    ...actual,
    requirePlanCapacity: capacityState.requirePlanCapacity,
  }
})
// The entitlement port's local impl builds unbounded caps itself and calls
// the mocked `requirePlanCapacity` (above) straight through.

// ── Application repo stub ──────────────────────────────────────────────

const applicationState = vi.hoisted(() => ({
  create: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', async (importOriginal) => ({
  // The real body check: it reads the body and calls nothing.
  firstNonFieldKey: (await importOriginal<typeof import('@server/domain/applications/applicationRepository.js')>()).firstNonFieldKey,
  create: applicationState.create,
  // Other methods on the repo are not used by POST /, but mock them
  // out as no-ops so the router import succeeds.
  listByWorkspace: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
}))

// ── Other route deps stubbed away ──────────────────────────────────────

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  initOnAppCreate: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@server/infrastructure/issueTracking/index.js', () => ({
  getProvider: vi.fn(),
}))

const applicationsRouter = (
  await import('@server/routes/applications.js')
).default

// ── Harness ────────────────────────────────────────────────────────────

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  requestState.orgId = 'org-default'
  capacityState.requirePlanCapacity.mockReset().mockResolvedValue(undefined)
  applicationState.create.mockReset()

  const app: Express = express()
  app.use(express.json())
  // The real router is mounted under a workspace-scoped parent that
  // sets `req.workspaceId`. Re-create that stamp here so the route's
  // `String(req.workspaceId)` resolves to the same value.
  app.use(
    '/api/workspaces/:wid/applications',
    (req, _res, next) => {
      const wid = req.params.wid
      ;(req as Request & { workspaceId?: string }).workspaceId =
        typeof wid === 'string' ? wid : Array.isArray(wid) ? wid[0] : undefined
      next()
    },
    applicationsRouter,
  )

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

describe('POST /api/workspaces/:wid/applications — plan-capacity guard', () => {
  it('rejects with 402 when the org is at the application cap', async () => {
    requestState.orgId = 'org-over'
    capacityState.requirePlanCapacity.mockRejectedValue(
      new RealPlanError({
        status: 402,
        code: 'plan-application-cap-reached',
        message: 'app cap reached',
        detail: { dimension: 'maxApplications', limit: 3, used: 3 },
      }),
    )

    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New App' }),
    })

    expect(res.status).toBe(402)
    const body = (await res.json()) as { code: string; detail: Record<string, unknown> }
    expect(body.code).toBe('plan-application-cap-reached')
    expect(body.detail).toMatchObject({ dimension: 'maxApplications', limit: 3, used: 3 })
    // Critical: the create is NEVER attempted when the guard rejects.
    expect(applicationState.create).not.toHaveBeenCalled()
    // The guard was called with the application-create discriminator
    // and the org resolved by the upstream middleware.
    expect(capacityState.requirePlanCapacity).toHaveBeenCalledWith(
      'org-over',
      { kind: 'application-create' },
      expect.objectContaining({ maxApplications: null }),
    )
  })

  it('admits an under-cap org and creates the application', async () => {
    requestState.orgId = 'org-ok'
    capacityState.requirePlanCapacity.mockResolvedValue(undefined)
    applicationState.create.mockResolvedValue({ _id: 'app-1', name: 'New App' })

    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New App' }),
    })

    expect(res.status).toBe(201)
    const body = (await res.json()) as { _id: string; name: string }
    expect(body).toEqual({ _id: 'app-1', name: 'New App' })
    expect(applicationState.create).toHaveBeenCalledTimes(1)
  })

  it('admits an unlimited org (guard resolves without throwing)', async () => {
    requestState.orgId = 'org-unl'
    capacityState.requirePlanCapacity.mockResolvedValue(undefined)
    applicationState.create.mockResolvedValue({ _id: 'app-3', name: 'Unl App' })

    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Unl App' }),
    })

    expect(res.status).toBe(201)
    expect(applicationState.create).toHaveBeenCalledTimes(1)
  })
})
