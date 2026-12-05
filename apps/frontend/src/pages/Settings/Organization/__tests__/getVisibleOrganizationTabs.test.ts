/**
 * `getVisibleOrganizationTabs` — two-layer (role + plan-feature) tab
 * visibility.
 *
 * The Run Budgets tab is gated behind BOTH the owner/admin role gate
 * AND the `runBudgets.configure` plan-feature. Pins:
 *
 *   - Not entitled (no `hasFeature`, or `hasFeature` returns false)
 *     → Run Budgets is hidden even for an owner. This is the launch
 *     state (feature off for every plan) — the tab is invisible to
 *     all customers, and the safe-default also covers the
 *     entitlements-still-loading window.
 *   - Entitled → Run Budgets appears for owner/admin (the resolver's
 *     `forceOn` override, or a future Enterprise default).
 *   - Role-only tabs (General, Members, …) are unaffected by the
 *     entitlement predicate's presence or absence — only the
 *     feature-gated tab keys on it.
 *   - A non-owner/admin role (e.g. billing) never sees Run Budgets
 *     regardless of entitlement: the role gate fails first.
 */
import { describe, it, expect } from 'vitest'
import { getVisibleOrganizationTabs } from '../index'

const labels = (tabs: readonly { label: string }[]) => tabs.map((t) => t.label)

describe('getVisibleOrganizationTabs — feature-gated Run Budgets', () => {
  it('hides Run Budgets for an owner when no entitlement predicate is supplied (loading / safe-default)', () => {
    const tabs = getVisibleOrganizationTabs('owner')
    expect(labels(tabs)).not.toContain('Run budgets')
    // Role-only tabs still present.
    expect(labels(tabs)).toContain('General')
    expect(labels(tabs)).toContain('Members')
  })

  it('hides Run Budgets for an owner when the feature is NOT entitled', () => {
    const tabs = getVisibleOrganizationTabs('owner', () => false)
    expect(labels(tabs)).not.toContain('Run budgets')
    expect(labels(tabs)).toContain('General')
  })

  it('shows Run Budgets for an owner when the feature IS entitled', () => {
    const tabs = getVisibleOrganizationTabs(
      'owner',
      (key) => key === 'runBudgets.configure',
    )
    expect(labels(tabs)).toContain('Run budgets')
  })

  it('shows Run Budgets for an admin when the feature IS entitled', () => {
    const tabs = getVisibleOrganizationTabs(
      'admin',
      (key) => key === 'runBudgets.configure',
    )
    expect(labels(tabs)).toContain('Run budgets')
  })

  it('never shows Run Budgets for a billing role even when entitled — role gate fails first', () => {
    const tabs = getVisibleOrganizationTabs('billing', () => true)
    expect(labels(tabs)).not.toContain('Run budgets')
    // The billing role still sees its own role-gated Usage tab.
    expect(labels(tabs)).toContain('Usage')
  })

  it('returns zero tabs for an undefined role regardless of entitlement', () => {
    expect(getVisibleOrganizationTabs(undefined, () => true)).toHaveLength(0)
  })

  it('does not affect role-only tabs when the predicate is supplied', () => {
    // An entitled-everything predicate must not add tabs that have no
    // `requiresFeature` beyond what the role already grants.
    const withPredicate = labels(getVisibleOrganizationTabs('admin', () => true))
    const roleOnly = labels(getVisibleOrganizationTabs('admin')).filter(
      (l) => l !== 'Run budgets',
    )
    // Every role-only tab visible without the predicate is still visible
    // with an entitle-all predicate (plus Run Budgets, asserted above).
    for (const l of roleOnly) expect(withPredicate).toContain(l)
  })
})

describe('getVisibleOrganizationTabs — billing gate', () => {
  const HANDOFF = 'https://cloud.ottotester.ai/handoff/start'
  const ON = { enabled: true, handoffUrl: HANDOFF, singleOrg: true } as const

  it('shows Billing for owner / admin / billing when on, with a handoff URL, single-org', () => {
    for (const role of ['owner', 'admin', 'billing'] as const) {
      const tabs = getVisibleOrganizationTabs(role, () => false, ON)
      expect(labels(tabs)).toContain('Billing')
      // Links out of the SPA via the handoff URL, not an in-app route.
      const billing = tabs.find((t) => t.label === 'Billing')
      expect(billing?.href).toBe(HANDOFF)
    }
  })

  it('hides Billing when no billing signal is supplied (older server / self-host default)', () => {
    expect(labels(getVisibleOrganizationTabs('owner', () => false))).not.toContain('Billing')
  })

  it('hides Billing when this deployment does not bill its customers', () => {
    const tabs = getVisibleOrganizationTabs('owner', () => false, { ...ON, enabled: false })
    expect(labels(tabs)).not.toContain('Billing')
  })

  it('hides Billing when no handoff URL is configured', () => {
    const tabs = getVisibleOrganizationTabs('owner', () => false, { ...ON, handoffUrl: null })
    expect(labels(tabs)).not.toContain('Billing')
  })

  it('hides Billing for a user in more than one organization', () => {
    // The handoff names a billing org only for a single-org user, so the
    // entry hides for multi-org until that later slice lands.
    const tabs = getVisibleOrganizationTabs('owner', () => false, { ...ON, singleOrg: false })
    expect(labels(tabs)).not.toContain('Billing')
  })

  it('never shows Billing for a member role — the role gate fails first', () => {
    const tabs = getVisibleOrganizationTabs('member', () => false, ON)
    expect(labels(tabs)).not.toContain('Billing')
  })
})
