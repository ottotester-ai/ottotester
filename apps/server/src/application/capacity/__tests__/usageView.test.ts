/**
 * Tests for `composeOrgUsageView`.
 *
 * The composer stitches: the org-settings doc (for the `tier` label
 * still on the wire shape), the entitlements resolver (limits — and
 * features, which the view currently ignores), the `OrgUsage`
 * counter doc, and four live counters (scripts, applications,
 * workspaces, user accounts). All are mocked here — the test pins
 * COMPOSITION (per-dimension limit pass-through, the period reset
 * date, zero-on-missing-usage-doc), not the underlying reads.
 *
 * Pins:
 *   - All six dimensions present on the view's shape
 *   - Limits flow through from the entitlements resolver verbatim
 *   - `tier` label still on the wire (back-compat with PR-A.1)
 *   - Unbounded dimensions render as `null` (consumer maps to
 *     "unlimited")
 *   - Missing usage doc → zero cost + zero runs
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const settingsState = vi.hoisted(() => ({
  findByOrgId: vi.fn(),
}))
vi.mock('@server/domain/orgs/settings/orgSettingsRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/orgs/settings/orgSettingsRepository.js')
  >('@server/domain/orgs/settings/orgSettingsRepository.js')
  return {
    ...actual,
    findByOrgId: settingsState.findByOrgId,
  }
})

const usageState = vi.hoisted(() => ({
  findByOrgPeriod: vi.fn(),
}))
vi.mock('@server/domain/spend/orgUsageRepository.js', async () => {
  // Preserve `SYSTEM_USER_KEY` (the shared per-user resolver imports it) —
  // override only the read.
  const actual = await vi.importActual<
    typeof import('@server/domain/spend/orgUsageRepository.js')
  >('@server/domain/spend/orgUsageRepository.js')
  return { ...actual, findByOrgPeriod: usageState.findByOrgPeriod }
})

// Caps are injected (the port resolves them), the plan name comes
// only from an injected `resolvePlanName`, and the credits-unit flag is an
// inlined env read — so `../entitlements.js`, `planRepo`, and
// `../aiCreditsGate.js` are no longer mocked here.

// The per-user breakdown resolves ids → labels via this helper.
const usersState = vi.hoisted(() => ({ resolveUsersByIds: vi.fn() }))
vi.mock('@server/infrastructure/users/userLookups.js', () => ({
  resolveUsersByIds: usersState.resolveUsersByIds,
}))

const scriptState = vi.hoisted(() => ({
  countTestScriptsForOrg: vi.fn(),
}))
vi.mock('../scriptCount.js', () => ({
  countTestScriptsForOrg: scriptState.countTestScriptsForOrg,
}))

const appState = vi.hoisted(() => ({
  countApplicationsForOrg: vi.fn(),
}))
vi.mock('../applicationCount.js', () => ({
  countApplicationsForOrg: appState.countApplicationsForOrg,
}))

const workspaceState = vi.hoisted(() => ({
  countWorkspacesForOrg: vi.fn(),
}))
vi.mock('../workspaceCount.js', () => ({
  countWorkspacesForOrg: workspaceState.countWorkspacesForOrg,
}))

const userAccountState = vi.hoisted(() => ({
  countUserAccountsForOrg: vi.fn(),
}))
vi.mock('../userAccountCount.js', () => ({
  countUserAccountsForOrg: userAccountState.countUserAccountsForOrg,
}))

import { composeOrgUsageView } from '../usageView.js'
import type { IPlanLimits } from '@server/application/entitlement/types.js'

// The caps the port would inject. `setEntStub` stands in for the mocked
// resolver of old (takes the same `{ limits, features }` shape); `view`
// passes the caps into the composer.
let lastLimits: IPlanLimits
function setEntStub(e: { limits?: Partial<IPlanLimits>; features?: unknown }): void {
  lastLimits = {
    maxTestScripts: null,
    maxMonthlyAgentCostCents: null,
    maxMonthlyRuns: null,
    maxApplications: null,
    maxWorkspaces: null,
    maxUserAccounts: null,
    aiCreditAllowanceCents: null,
    ...(e.limits ?? {}),
  }
}
function composeView(
  orgId: string,
  opts: Omit<Parameters<typeof composeOrgUsageView>[1], 'limits'> = {},
): ReturnType<typeof composeOrgUsageView> {
  return composeOrgUsageView(orgId, { ...opts, limits: lastLimits })
}

beforeEach(() => {
  settingsState.findByOrgId.mockReset()
  usageState.findByOrgPeriod.mockReset()
  scriptState.countTestScriptsForOrg.mockReset().mockResolvedValue(0)
  appState.countApplicationsForOrg.mockReset().mockResolvedValue(0)
  workspaceState.countWorkspacesForOrg.mockReset().mockResolvedValue(0)
  userAccountState.countUserAccountsForOrg.mockReset().mockResolvedValue(0)
  usersState.resolveUsersByIds.mockReset().mockResolvedValue({})
  setEntStub({}) // all-unbounded default
  delete process.env.CREDITS_ENABLED
})

describe('composeOrgUsageView', () => {
  it('composes limits + usage + counters for a bounded tier', async () => {
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-1', tier: 'pro' })
    setEntStub({
      limits: {
        maxTestScripts: 100,
        maxMonthlyAgentCostCents: 10_000,
        maxMonthlyRuns: 2_000,
        maxApplications: 3,
        maxWorkspaces: 3,
        maxUserAccounts: 10,
      },
      features: new Set(),
    })
    usageState.findByOrgPeriod.mockResolvedValue({
      agentCostCents: 4_200,
      runCount: 130,
    })
    scriptState.countTestScriptsForOrg.mockResolvedValue(87)
    appState.countApplicationsForOrg.mockResolvedValue(2)
    workspaceState.countWorkspacesForOrg.mockResolvedValue(2)
    userAccountState.countUserAccountsForOrg.mockResolvedValue(7)

    const view = await composeView('org-1')

    expect(view.orgId).toBe('org-1')
    expect(view.tier).toBe('pro')
    expect(view.scripts).toEqual({ used: 87, limit: 100 })
    expect(view.cost).toEqual({ used: 4_200, limit: 10_000 })
    expect(view.runs).toEqual({ used: 130, limit: 2_000 })
    expect(view.applications).toEqual({ used: 2, limit: 3 })
    expect(view.workspaces).toEqual({ used: 2, limit: 3 })
    expect(view.userAccounts).toEqual({ used: 7, limit: 10 })
    expect(view.period).toMatch(/^\d{4}-\d{2}$/)
    expect(view.periodResetAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('plan name comes only from the injected resolvePlanName', async () => {
    settingsState.findByOrgId.mockResolvedValue({
      orgId: 'org-1',
      tier: 'pro',
      planId: 'plan-pro-id',
      internal: true,
    })
    setEntStub({
      limits: { maxTestScripts: 100, maxMonthlyAgentCostCents: 1, maxMonthlyRuns: 1, maxApplications: 1, maxWorkspaces: 1, maxUserAccounts: 1 },
      features: new Set(),
    })
    usageState.findByOrgPeriod.mockResolvedValue(null)

    const view = await composeView('org-1', { resolvePlanName: (id) => (id === 'plan-pro-id' ? 'Pro' : null) })

    expect(view.planId).toBe('plan-pro-id')
    expect(view.planName).toBe('Pro')
    expect(view.internal).toBe(true)
  })

  it('the org-facing view (no resolvePlanName) shows no plan name', async () => {
    settingsState.findByOrgId.mockResolvedValue({
      orgId: 'org-1',
      tier: 'pro',
      planId: 'plan-pro-id',
    })
    usageState.findByOrgPeriod.mockResolvedValue(null)

    const view = await composeView('org-1')

    expect(view.planId).toBe('plan-pro-id')
    // No lookup injected → no name shown (there is no source once billing leaves).
    expect(view.planName).toBeNull()
  })

  it('an org with no plan has null planId/planName and is not internal', async () => {
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-2', tier: 'unlimited' })
    setEntStub({
      limits: { maxTestScripts: null, maxMonthlyAgentCostCents: null, maxMonthlyRuns: null, maxApplications: null, maxWorkspaces: null, maxUserAccounts: null },
      features: new Set(),
    })
    usageState.findByOrgPeriod.mockResolvedValue(null)

    const view = await composeView('org-2')

    expect(view.planId).toBeNull()
    expect(view.planName).toBeNull()
    expect(view.internal).toBe(false)
  })

  it('renders unbounded dimensions as null', async () => {
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-2', tier: 'unlimited' })
    setEntStub({
      limits: {
        maxTestScripts: null,
        maxMonthlyAgentCostCents: null,
        maxMonthlyRuns: null,
        maxApplications: null,
        maxWorkspaces: null,
        maxUserAccounts: null,
      },
      features: new Set(),
    })
    usageState.findByOrgPeriod.mockResolvedValue({ agentCostCents: 999, runCount: 5 })
    scriptState.countTestScriptsForOrg.mockResolvedValue(12)

    const view = await composeView('org-2')

    expect(view.scripts).toEqual({ used: 12, limit: null })
    expect(view.cost).toEqual({ used: 999, limit: null })
    expect(view.runs).toEqual({ used: 5, limit: null })
    expect(view.applications.limit).toBeNull()
    expect(view.workspaces.limit).toBeNull()
    expect(view.userAccounts.limit).toBeNull()
    expect(view.tier).toBe('unlimited')
  })

  it('treats a missing settings doc as the default (unlimited) tier label', async () => {
    settingsState.findByOrgId.mockResolvedValue(null)
    setEntStub({
      limits: {
        maxTestScripts: null,
        maxMonthlyAgentCostCents: null,
        maxMonthlyRuns: null,
        maxApplications: null,
        maxWorkspaces: null,
        maxUserAccounts: null,
      },
      features: new Set(),
    })
    usageState.findByOrgPeriod.mockResolvedValue(null)

    const view = await composeView('org-fresh')

    expect(view.tier).toBe('unlimited')
    expect(view.scripts.limit).toBeNull()
    expect(view.cost.limit).toBeNull()
    expect(view.runs.limit).toBeNull()
    expect(view.applications.limit).toBeNull()
    expect(view.workspaces.limit).toBeNull()
    expect(view.userAccounts.limit).toBeNull()
  })

  it('treats a missing usage doc as zero cost + zero runs', async () => {
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-3', tier: 'free' })
    setEntStub({
      limits: {
        maxTestScripts: 10,
        maxMonthlyAgentCostCents: 500,
        maxMonthlyRuns: 100,
        maxApplications: 2,
        maxWorkspaces: 1,
        maxUserAccounts: 3,
      },
      features: new Set(),
    })
    usageState.findByOrgPeriod.mockResolvedValue(null)
    scriptState.countTestScriptsForOrg.mockResolvedValue(3)

    const view = await composeView('org-3')

    expect(view.cost).toEqual({ used: 0, limit: 500 })
    expect(view.runs).toEqual({ used: 0, limit: 100 })
    expect(view.scripts).toEqual({ used: 3, limit: 10 })
  })

  it('passes through a per-dimension limit override from the resolver verbatim', async () => {
    // Override semantics live in the resolver (entitlements.test.ts);
    // this test just verifies the composer doesn't mangle them.
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-4', tier: 'free' })
    setEntStub({
      limits: {
        maxTestScripts: null,         // override lifted it
        maxMonthlyAgentCostCents: 50_000, // override raised it
        maxMonthlyRuns: 100,           // tier default
        maxApplications: 2,
        maxWorkspaces: 1,
        maxUserAccounts: 3,
      },
      features: new Set(),
    })
    usageState.findByOrgPeriod.mockResolvedValue({ agentCostCents: 100, runCount: 2 })

    const view = await composeView('org-4')

    expect(view.scripts.limit).toBeNull()
    expect(view.cost.limit).toBe(50_000)
    expect(view.runs.limit).toBe(100)
  })

  // Per-user AI-spend breakdown + unit selector.
  const boundedLimits = {
    limits: {
      maxTestScripts: 100,
      maxMonthlyAgentCostCents: 10_000,
      maxMonthlyRuns: 2_000,
      maxApplications: 3,
      maxWorkspaces: 3,
      maxUserAccounts: 10,
    },
    features: new Set<string>(),
  }

  it('includePerUser → resolves rows (former + system), reconciling to cost.used', async () => {
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-u', tier: 'pro' })
    setEntStub(boundedLimits)
    usageState.findByOrgPeriod.mockResolvedValue({
      agentCostCents: 3_455,
      runCount: 10,
      byUser: {
        u1: { costCents: 2_140 },
        system: { costCents: 1_015 },
        deleted: { costCents: 300 },
      },
    })
    usersState.resolveUsersByIds.mockResolvedValue({ u1: { email: 'jordan@acme.co' } })

    const view = await composeView('org-u', { includePerUser: true })

    // System key is excluded from the user lookup; real ids resolved.
    expect(usersState.resolveUsersByIds).toHaveBeenCalledWith(['u1', 'deleted'])
    expect(view.perUser.rows.map((r) => r.label)).toEqual([
      'jordan@acme.co',
      'Former user',
      'System / automated',
    ])
    // The breakdown reconciles to the org-total cost dimension.
    expect(view.perUser.totalCents).toBe(3_455)
    expect(view.perUser.totalCents).toBe(view.cost.used)
  })

  it('includePerUser → metered spend with no byUser folds into System and reconciles', async () => {
    // A legacy period: cost was metered (`agentCostCents`) but never
    // attributed per-user. The breakdown must still reconcile to the total.
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-legacy', tier: 'pro' })
    setEntStub(boundedLimits)
    usageState.findByOrgPeriod.mockResolvedValue({ agentCostCents: 500, runCount: 3 })

    const view = await composeView('org-legacy', { includePerUser: true })

    expect(view.perUser.rows).toEqual([
      { kind: 'system', label: 'System / automated', costCents: 500 },
    ])
    expect(view.perUser.totalCents).toBe(view.cost.used)
    expect(view.perUser.totalCents).toBe(500)
  })

  it('default (cross-org fan-out) skips the per-user resolution entirely', async () => {
    settingsState.findByOrgId.mockResolvedValue({ orgId: 'org-x', tier: 'pro' })
    setEntStub(boundedLimits)
    usageState.findByOrgPeriod.mockResolvedValue({
      agentCostCents: 500,
      runCount: 3,
      byUser: { u1: { costCents: 500 } },
    })

    const view = await composeView('org-x') // no opts → includePerUser false

    expect(view.perUser).toEqual({ rows: [], totalCents: 0 })
    // No per-org user-name lookup for a table that doesn't render rows.
    expect(usersState.resolveUsersByIds).not.toHaveBeenCalled()
  })
})
