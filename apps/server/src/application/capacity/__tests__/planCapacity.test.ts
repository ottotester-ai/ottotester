/**
 * Tests for `requirePlanCapacity` + `requirePlanFeature`.
 *
 * Mocks `resolveEffectiveEntitlements` directly so tests control
 * `{ limits, features }` per scenario without re-creating the
 * settings + planId + planRepo chain — the resolver's cascade has
 * its own test file (`entitlements.test.ts`).
 *
 * Pins:
 *
 *   - Fast no-op for fully-unbounded entitlements (every dimension `null`).
 *   - Per-dimension trip points across all six dimensions
 *     (maxTestScripts, maxMonthlyAgentCostCents, maxMonthlyRuns,
 *     maxApplications, maxWorkspaces, maxUserAccounts).
 *   - Per-seam dimension coverage:
 *     - `{ kind: 'run', runKind: 'authoring' }` → scripts + cost + runs
 *     - `{ kind: 'run', runKind: 'replay' }`    → cost + runs (NOT scripts)
 *     - `{ kind: 'application-create' }`        → apps only
 *     - `{ kind: 'workspace-create' }`          → workspaces only (NEW)
 *     - `{ kind: 'member-invite' }`             → user accounts only (NEW)
 *   - `requirePlanFeature` reads the same entitlements object and
 *     throws 403 when the feature is absent.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// The guard no longer resolves entitlements — the port injects
// `limits` (and, for the feature gate, `features`). Tests set the effective
// entitlements with `setEnt` and call through `runCap` / `feat`, which pass
// the injected halves in. The AI-credit gate moved to the port adapter and is
// tested there, not here.

const usageState = vi.hoisted(() => ({
  findByOrgPeriod: vi.fn(),
}))
vi.mock('@server/domain/spend/orgUsageRepository.js', () => ({
  findByOrgPeriod: usageState.findByOrgPeriod,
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

// The AI-credit gate is the port adapter's job now — no mock here.

import {
  requirePlanCapacity,
  requirePlanFeature,
  PlanError,
} from '../planCapacity.js'

/** Build a resolved-entitlements stub with sensible defaults. Tests
 * override the bits they care about. Mirrors the shape
 * `resolveEffectiveEntitlements` returns. */
function entitlements(overrides: {
  limits?: Partial<{
    maxTestScripts: number | null
    maxMonthlyAgentCostCents: number | null
    maxMonthlyRuns: number | null
    maxApplications: number | null
    maxWorkspaces: number | null
    maxUserAccounts: number | null
  }>
  features?: string[]
} = {}) {
  return {
    limits: {
      maxTestScripts: 10,
      maxMonthlyAgentCostCents: 500,
      maxMonthlyRuns: 100,
      maxApplications: 2,
      maxWorkspaces: 1,
      maxUserAccounts: 3,
      ...(overrides.limits ?? {}),
    },
    features: new Set(overrides.features ?? []),
  }
}

const UNLIMITED = entitlements({
  limits: {
    maxTestScripts: null,
    maxMonthlyAgentCostCents: null,
    maxMonthlyRuns: null,
    maxApplications: null,
    maxWorkspaces: null,
    maxUserAccounts: null,
  },
})

// The effective entitlements the port would inject. `setEnt` stands in for
// the mocked resolver of old; `runCap` / `feat` pass the injected halves.
let lastEnt: ReturnType<typeof entitlements> = UNLIMITED
function setEnt(e: ReturnType<typeof entitlements>): void {
  lastEnt = e
}
function runCap(orgId: string, args: Parameters<typeof requirePlanCapacity>[1]): Promise<void> {
  return requirePlanCapacity(orgId, args, lastEnt.limits)
}
function feat(featureKey: Parameters<typeof requirePlanFeature>[1]): Promise<void> {
  return requirePlanFeature(
    lastEnt.features as Parameters<typeof requirePlanFeature>[0],
    featureKey,
  )
}

beforeEach(() => {
  lastEnt = UNLIMITED
  usageState.findByOrgPeriod.mockReset()
  scriptState.countTestScriptsForOrg.mockReset()
  appState.countApplicationsForOrg.mockReset()
  workspaceState.countWorkspacesForOrg.mockReset()
  userAccountState.countUserAccountsForOrg.mockReset()
  // Sensible defaults: zero usage everywhere.
  usageState.findByOrgPeriod.mockResolvedValue(null)
  scriptState.countTestScriptsForOrg.mockResolvedValue(0)
  appState.countApplicationsForOrg.mockResolvedValue(0)
  workspaceState.countWorkspacesForOrg.mockResolvedValue(0)
  userAccountState.countUserAccountsForOrg.mockResolvedValue(0)
})

describe('requirePlanCapacity — unbounded orgs (fast no-op)', () => {
  it('is a no-op when every dimension is unbounded', async () => {
    setEnt(UNLIMITED)
    await expect(
      runCap('org-1', { kind: 'run', runKind: 'authoring' }),
    ).resolves.toBeUndefined()
    // The fast path skips every usage + count read.
    expect(usageState.findByOrgPeriod).not.toHaveBeenCalled()
    expect(scriptState.countTestScriptsForOrg).not.toHaveBeenCalled()
    expect(appState.countApplicationsForOrg).not.toHaveBeenCalled()
    expect(workspaceState.countWorkspacesForOrg).not.toHaveBeenCalled()
    expect(userAccountState.countUserAccountsForOrg).not.toHaveBeenCalled()
  })

  it('is a no-op across every seam when entitlements are unbounded', async () => {
    setEnt(UNLIMITED)
    await expect(runCap('org-1', { kind: 'application-create' })).resolves.toBeUndefined()
    await expect(runCap('org-1', { kind: 'workspace-create' })).resolves.toBeUndefined()
    await expect(runCap('org-1', { kind: 'member-invite' })).resolves.toBeUndefined()
  })
})

describe('requirePlanCapacity — test-script cap', () => {
  it('rejects an authoring run at the script cap with 402', async () => {
    setEnt(entitlements())
    scriptState.countTestScriptsForOrg.mockResolvedValue(10) // == cap

    const err = await runCap('org-1', { kind: 'run', runKind: 'authoring' })
      .then(() => null)
      .catch((e) => e as PlanError)
    expect(err).toBeInstanceOf(PlanError)
    expect(err!.status).toBe(402)
    expect(err!.code).toBe('plan-script-cap-reached')
    expect(err!.detail).toMatchObject({
      dimension: 'maxTestScripts',
      limit: 10,
      used: 10,
    })
  })

  it('does NOT check the script cap for a replay run', async () => {
    setEnt(entitlements())
    scriptState.countTestScriptsForOrg.mockResolvedValue(9999)
    await expect(
      runCap('org-1', { kind: 'run', runKind: 'replay' }),
    ).resolves.toBeUndefined()
    expect(scriptState.countTestScriptsForOrg).not.toHaveBeenCalled()
  })
})

describe('requirePlanCapacity — period cost ceiling', () => {
  it('rejects when at the cost ceiling (authoring + replay both check)', async () => {
    setEnt(entitlements())
    usageState.findByOrgPeriod.mockResolvedValue({ agentCostCents: 500, runCount: 1 })

    await expect(
      runCap('org-1', { kind: 'run', runKind: 'authoring' }),
    ).rejects.toMatchObject({ code: 'plan-cost-ceiling-reached' })
    await expect(
      runCap('org-1', { kind: 'run', runKind: 'replay' }),
    ).rejects.toMatchObject({ code: 'plan-cost-ceiling-reached' })
  })
})

describe('requirePlanCapacity — run allowance', () => {
  it('rejects at the run allowance with 402 (both authoring + replay check)', async () => {
    setEnt(entitlements())
    usageState.findByOrgPeriod.mockResolvedValue({ agentCostCents: 10, runCount: 100 })

    await expect(
      runCap('org-1', { kind: 'run', runKind: 'authoring' }),
    ).rejects.toMatchObject({ code: 'plan-run-allowance-reached' })
    await expect(
      runCap('org-1', { kind: 'run', runKind: 'replay' }),
    ).rejects.toMatchObject({ code: 'plan-run-allowance-reached' })
  })
})


describe('requirePlanCapacity — application-create seam', () => {
  it('admits when under the app cap', async () => {
    setEnt(entitlements())
    appState.countApplicationsForOrg.mockResolvedValue(1)
    await expect(
      runCap('org-1', { kind: 'application-create' }),
    ).resolves.toBeUndefined()
  })

  it('rejects at the app cap with 402', async () => {
    setEnt(entitlements())
    appState.countApplicationsForOrg.mockResolvedValue(2) // == cap
    await expect(
      runCap('org-1', { kind: 'application-create' }),
    ).rejects.toMatchObject({ code: 'plan-application-cap-reached' })
  })

  it('does NOT read usage / scripts / workspaces / users on the app seam', async () => {
    setEnt(entitlements())
    appState.countApplicationsForOrg.mockResolvedValue(0)
    await runCap('org-1', { kind: 'application-create' })
    expect(usageState.findByOrgPeriod).not.toHaveBeenCalled()
    expect(scriptState.countTestScriptsForOrg).not.toHaveBeenCalled()
    expect(workspaceState.countWorkspacesForOrg).not.toHaveBeenCalled()
    expect(userAccountState.countUserAccountsForOrg).not.toHaveBeenCalled()
  })
})

describe('requirePlanCapacity — workspace-create seam', () => {
  it('admits when under the workspace cap', async () => {
    setEnt(
      entitlements({ limits: { maxWorkspaces: 3 } }),
    )
    workspaceState.countWorkspacesForOrg.mockResolvedValue(2)
    await expect(
      runCap('org-1', { kind: 'workspace-create' }),
    ).resolves.toBeUndefined()
  })

  it('rejects at the workspace cap with 402', async () => {
    setEnt(entitlements())
    workspaceState.countWorkspacesForOrg.mockResolvedValue(1) // == cap (default 1)

    const err = await runCap('org-1', { kind: 'workspace-create' })
      .then(() => null)
      .catch((e) => e as PlanError)
    expect(err).toBeInstanceOf(PlanError)
    expect(err!.status).toBe(402)
    expect(err!.code).toBe('plan-workspace-cap-reached')
    expect(err!.detail).toMatchObject({
      dimension: 'maxWorkspaces',
      limit: 1,
      used: 1,
    })
  })

  it('admits when maxWorkspaces is null (unbounded for this dimension)', async () => {
    setEnt(
      entitlements({ limits: { maxWorkspaces: null } }),
    )
    workspaceState.countWorkspacesForOrg.mockResolvedValue(9999)
    await expect(
      runCap('org-1', { kind: 'workspace-create' }),
    ).resolves.toBeUndefined()
    // Counter is not consulted when the dimension is unbounded.
    expect(workspaceState.countWorkspacesForOrg).not.toHaveBeenCalled()
  })

  it('does NOT read apps / scripts / users on the workspace seam', async () => {
    setEnt(entitlements())
    workspaceState.countWorkspacesForOrg.mockResolvedValue(0)
    await runCap('org-1', { kind: 'workspace-create' })
    expect(appState.countApplicationsForOrg).not.toHaveBeenCalled()
    expect(scriptState.countTestScriptsForOrg).not.toHaveBeenCalled()
    expect(userAccountState.countUserAccountsForOrg).not.toHaveBeenCalled()
  })
})

describe('requirePlanCapacity — member-invite seam', () => {
  it('admits when under the user-account cap', async () => {
    setEnt(
      entitlements({ limits: { maxUserAccounts: 10 } }),
    )
    userAccountState.countUserAccountsForOrg.mockResolvedValue(5)
    await expect(
      runCap('org-1', { kind: 'member-invite' }),
    ).resolves.toBeUndefined()
  })

  it('rejects at the user-account cap with 402', async () => {
    setEnt(entitlements())
    userAccountState.countUserAccountsForOrg.mockResolvedValue(3) // == default cap

    const err = await runCap('org-1', { kind: 'member-invite' })
      .then(() => null)
      .catch((e) => e as PlanError)
    expect(err).toBeInstanceOf(PlanError)
    expect(err!.status).toBe(402)
    expect(err!.code).toBe('plan-user-account-cap-reached')
    expect(err!.detail).toMatchObject({
      dimension: 'maxUserAccounts',
      limit: 3,
      used: 3,
    })
  })

  it('admits when maxUserAccounts is null (unbounded for this dimension)', async () => {
    setEnt(
      entitlements({ limits: { maxUserAccounts: null } }),
    )
    userAccountState.countUserAccountsForOrg.mockResolvedValue(9999)
    await expect(
      runCap('org-1', { kind: 'member-invite' }),
    ).resolves.toBeUndefined()
    expect(userAccountState.countUserAccountsForOrg).not.toHaveBeenCalled()
  })
})

describe('requirePlanFeature', () => {
  it('is a no-op when the feature is in the entitlements set', async () => {
    setEnt(
      entitlements({ features: ['integration.slack'] }),
    )
    await expect(
      feat('integration.slack'),
    ).resolves.toBeUndefined()
  })

  it('throws PlanError(403) with structured detail when the feature is absent', async () => {
    setEnt(entitlements())

    const err = await feat('integration.slack')
      .then(() => null)
      .catch((e) => e as PlanError)
    expect(err).toBeInstanceOf(PlanError)
    expect(err!.status).toBe(403)
    expect(err!.code).toBe('plan-feature-not-entitled')
    expect(err!.upgradeHint).toBeDefined()
    expect(err!.detail).toMatchObject({ feature: 'integration.slack' })
  })

  it('reads the same entitlements object the capacity gate reads (one cascade, two consumers)', async () => {
    setEnt(
      entitlements({ features: ['sso'] }),
    )

    // Both gates read the same injected entitlements — capacity passes
    // (limits in default range), feature fails (slack not in the set).
    await expect(
      runCap('org-1', { kind: 'workspace-create' }),
    ).resolves.toBeUndefined()
    await expect(
      feat('integration.slack'),
    ).rejects.toBeInstanceOf(PlanError)
  })
})
