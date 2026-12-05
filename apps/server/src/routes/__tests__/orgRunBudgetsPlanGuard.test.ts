/**
 * /api/orgs/:orgId/settings + /settings/run-budgets — run-budgets
 * entitlement guard.
 *
 * Pins the defense-in-depth contract: the Run Budgets configuration
 * surface is gated behind the `runBudgets.configure` plan-feature
 * (off for every plan at launch). The frontend hides the tab, but the
 * routes must ALSO reject a directly-crafted request — the UI hide is
 * not the security boundary.
 *
 *   - An org WITHOUT the feature gets a 403 + `plan-feature-not-
 *     entitled` on BOTH the read (`GET /settings`) and the write
 *     (`PATCH /settings/run-budgets`), and neither handler touches the
 *     settings store (no get-or-create, no upsert).
 *   - An org WITH the feature proceeds: the read returns the budgets,
 *     the write upserts and echoes them.
 *
 * Mocks at module boundaries — `requirePlanFeature` itself is
 * exercised in `application/billing/__tests__/planCapacity.test.ts`.
 * This test pins only the *wiring*: the route runs the gate before the
 * settings access, maps the `PlanError` to 403, and refuses the
 * settings access when the gate rejects. Mirrors the shape of
 * `applicationsPlanGuard.test.ts`.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────
// `requireOrgPermission(perm)` is a factory returning middleware that,
// in production, resolves the org from the URL param + the caller's
// membership and injects `req.org` / `req.user` / `req.role`. The
// route handlers read `req.org!._id`. We stub the factory to inject an
// ID-only org keyed off the URL param, plus a passthrough
// `requireSession` for the router's list route.

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false } as never
    next()
  },
  requireOrgPermission:
    () => (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false } as never
      // The route reads `req.org!._id` directly; an ID-only stub keyed
      // off the URL param is enough at runtime. Double-cast keeps the
      // stub minimal without dragging in every OrgDoc field.
      ;(req as unknown as { org: { _id: string } }).org = {
        _id: typeof req.params.orgId === 'string' ? req.params.orgId : 'org-default',
      }
      ;(req as unknown as { role: string }).role = 'owner'
      next()
    },
}))

// ── Plan-feature guard stub (real PlanError, mocked requirePlanFeature) ──

const { PlanError: RealPlanError } = await import(
  '@server/application/capacity/planCapacity.js'
)
const featureState = vi.hoisted(() => ({
  requirePlanFeature: vi.fn(),
}))
vi.mock('@server/application/capacity/planCapacity.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/application/capacity/planCapacity.js')
  >('@server/application/capacity/planCapacity.js')
  return {
    ...actual,
    requirePlanFeature: featureState.requirePlanFeature,
  }
})

// ── Settings store stubs — the seams the gate must short-circuit ────────

const budgetsState = vi.hoisted(() => ({
  getOrCreateOrgSettings: vi.fn(),
}))
// The real `resolveOrgDefaultRunBudgets`, so the route is tested against the
// same unset-org values runs use, not a stand-in that could agree with it.
vi.mock('@server/application/budgets/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/application/budgets/index.js')
  return { ...actual, getOrCreateOrgSettings: budgetsState.getOrCreateOrgSettings }
})

const orgSettingsState = vi.hoisted(() => ({
  upsertRunBudgetsByOrgId: vi.fn(),
}))
vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/db/models/OrganizationSettings.js')
  return {
    upsertRunBudgetsByOrgId: orgSettingsState.upsertRunBudgetsByOrgId,
    // The real built-ins, so the defaults these tests see are the shipped ones.
    DEFAULT_RUN_BUDGETS: actual.DEFAULT_RUN_BUDGETS,
  }
})

// ── Remaining router deps stubbed so the import succeeds ────────────────
// The orgs router pulls in workspace/team/audit/auth modules for its
// other routes. None are exercised here; stub to no-ops so importing
// the router doesn't drag the whole graph in.

vi.mock('@server/domain/workspaces/index.js', () => ({
  DEFAULT_WORKSPACE_NAME: 'Default',
  createWorkspace: vi.fn(),
}))
vi.mock('@server/domain/orgs/index.js', () => ({
  ORG_ROLES: ['owner', 'admin', 'billing', 'member'],
}))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: vi.fn(),
  softDeleteOrg: vi.fn(),
  findMemberUserId: vi.fn(),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspaceIdsInOrgs: vi.fn(),
}))
vi.mock('@server/domain/workspaces/memberships/index.js', () => ({
  cascadeOnOrgMemberRemoval: vi.fn(),
}))
vi.mock('@server/domain/teams/index.js', () => ({
  cascadeOnOrgMemberRemoval: vi.fn(),
}))
vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditedAction: async <T>(_ctx: unknown, fn: () => Promise<T>) => fn(),
  auditRepo: {},
  AUDIT_ACTIONS: { org: {} },
  AUDIT_TARGET_TYPES: { org: 'org' },
}))
vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: vi.fn(),
}))
// The entitlement port's local impl builds the feature set itself and calls
// the mocked `requirePlanFeature` (above); the mocked guard controls the
// outcome regardless of the set.

const orgsRouter = (await import('@server/routes/orgs.js')).default
const { _setCachedAppSettingsForTests } = await import('@server/db/models/AppSettings.js')

// ── Harness ────────────────────────────────────────────────────────────

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  delete process.env.MAX_PLANNER_PER_TEST_ITERATIONS
  delete process.env.MAX_GENERATOR_PER_TEST_ITERATIONS
  delete process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS
  featureState.requirePlanFeature.mockReset().mockResolvedValue(undefined)
  budgetsState.getOrCreateOrgSettings.mockReset().mockResolvedValue({
    orgId: 'org-ok',
    runBudgets: { iterationsPerTestCase: 7 },
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
  })
  orgSettingsState.upsertRunBudgetsByOrgId.mockReset().mockResolvedValue({
    orgId: 'org-ok',
    runBudgets: { iterationsPerTestCase: 3, iterationsPerScript: 4, iterationsPerHeal: 5 },
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-03'),
  })

  const app: Express = express()
  app.use(express.json())
  app.use('/api/orgs', orgsRouter)

  await new Promise<void>((resolve) => {
    server = createServer(app)
    server.listen(0, () => resolve())
  })
  const { port } = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  _setCachedAppSettingsForTests(null)
  delete process.env.MAX_PLANNER_PER_TEST_ITERATIONS
  delete process.env.MAX_GENERATOR_PER_TEST_ITERATIONS
  delete process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS
})

const NOT_ENTITLED = () =>
  new RealPlanError({
    status: 403,
    code: 'plan-feature-not-entitled',
    message: "the 'runBudgets.configure' feature is not included in this org's plan",
    upgradeHint: 'Upgrade the plan to unlock this feature.',
    detail: { feature: 'runBudgets.configure' },
  })

describe('GET /api/orgs/:orgId/settings — run-budgets entitlement guard', () => {
  it('403s when the org plan does not entitle runBudgets.configure, and never reads settings', async () => {
    featureState.requirePlanFeature.mockRejectedValueOnce(NOT_ENTITLED())

    const res = await fetch(`${baseUrl}/api/orgs/org-x/settings`)
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('plan-feature-not-entitled')
    // The settings read is short-circuited by the gate.
    expect(budgetsState.getOrCreateOrgSettings).not.toHaveBeenCalled()
    // The port resolves the feature set and injects it as the 1st arg.
    expect(featureState.requirePlanFeature).toHaveBeenCalledWith(
      expect.any(Set),
      'runBudgets.configure',
    )
  })

  it('returns the run budgets when the org IS entitled', async () => {
    const res = await fetch(`${baseUrl}/api/orgs/org-ok/settings`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { runBudgets: Record<string, number> }
    // Defaults fill unset fields; the explicit value survives.
    expect(body.runBudgets).toMatchObject({
      iterationsPerTestCase: 7,
      iterationsPerScript: 50,
      iterationsPerHeal: 10,
    })
    expect(budgetsState.getOrCreateOrgSettings).toHaveBeenCalledTimes(1)
  })

  it('fills unset fields with what runs use, and returns those as the defaults', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    process.env.MAX_GENERATOR_PER_TEST_ITERATIONS = '25'
    process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS = '25'
    budgetsState.getOrCreateOrgSettings.mockResolvedValueOnce({
      orgId: 'org-ok',
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-02'),
    })

    const res = await fetch(`${baseUrl}/api/orgs/org-ok/settings`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { runBudgets: Record<string, number>; defaults: Record<string, number> }
    const runsUse = { iterationsPerTestCase: 10, iterationsPerScript: 25, iterationsPerHeal: 25 }
    expect(body.runBudgets).toEqual(runsUse)
    expect(body.defaults).toEqual(runsUse)
  })

  it('keeps an org value in the form but still reports the default beside it', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    const res = await fetch(`${baseUrl}/api/orgs/org-ok/settings`)
    const body = (await res.json()) as { runBudgets: Record<string, number>; defaults: Record<string, number> }
    expect(body.runBudgets.iterationsPerTestCase).toBe(7)
    expect(body.defaults.iterationsPerTestCase).toBe(10)
  })
})

describe('PATCH /api/orgs/:orgId/settings/run-budgets — run-budgets entitlement guard', () => {
  it('403s when not entitled, and never upserts', async () => {
    featureState.requirePlanFeature.mockRejectedValueOnce(NOT_ENTITLED())

    const res = await fetch(`${baseUrl}/api/orgs/org-x/settings/run-budgets`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        iterationsPerTestCase: 3,
        iterationsPerScript: 4,
        iterationsPerHeal: 5,
      }),
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('plan-feature-not-entitled')
    expect(orgSettingsState.upsertRunBudgetsByOrgId).not.toHaveBeenCalled()
  })

  it('upserts and echoes the budgets when entitled', async () => {
    const res = await fetch(`${baseUrl}/api/orgs/org-ok/settings/run-budgets`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        iterationsPerTestCase: 3,
        iterationsPerScript: 4,
        iterationsPerHeal: 5,
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { runBudgets: Record<string, number> }
    expect(body.runBudgets).toMatchObject({
      iterationsPerTestCase: 3,
      iterationsPerScript: 4,
      iterationsPerHeal: 5,
    })
    expect((body as { defaults?: unknown }).defaults).toEqual({
      iterationsPerTestCase: 50,
      iterationsPerScript: 50,
      iterationsPerHeal: 10,
    })
    expect(orgSettingsState.upsertRunBudgetsByOrgId).toHaveBeenCalledTimes(1)
  })

  it('stores nothing for an untouched form, so an inherited Global Admin value is not pinned', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '10'
    _setCachedAppSettingsForTests({ defaultRunBudgets: { iterationsPerTestCase: 12 } })
    budgetsState.getOrCreateOrgSettings.mockResolvedValue({ orgId: 'org-ok' })
    orgSettingsState.upsertRunBudgetsByOrgId.mockImplementation(async (orgId: string, runBudgets: unknown) => ({
      orgId,
      runBudgets,
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-03'),
    }))

    const read = (await (await fetch(`${baseUrl}/api/orgs/org-ok/settings`)).json()) as {
      runBudgets: Record<string, number>
    }
    expect(read.runBudgets).toEqual({ iterationsPerTestCase: 12, iterationsPerScript: 50, iterationsPerHeal: 10 })

    const saved = await fetch(`${baseUrl}/api/orgs/org-ok/settings/run-budgets`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...read.runBudgets, iterationsPerScript: 30 }),
    })
    expect(saved.status).toBe(200)
    // Only the field the admin changed becomes the org's own.
    expect(orgSettingsState.upsertRunBudgetsByOrgId).toHaveBeenCalledWith('org-ok', { iterationsPerScript: 30 })
    // The reply is filled like the read, so the form keeps showing 12.
    const body = (await saved.json()) as { runBudgets: Record<string, number> }
    expect(body.runBudgets).toEqual({ iterationsPerTestCase: 12, iterationsPerScript: 30, iterationsPerHeal: 10 })
  })
})
