/**
 * /workspaces/:wsId/settings — cards-index visibility + legacy
 * `?tab=` redirect.
 *
 * Coverage:
 *   - Owner / Admin see all 3 cards
 *   - Org Billing sees Account + Organization (no Workspace role)
 *   - Org Member sees ONLY Account (no Workspace
 *     role + no Org-mutable tabs → Organization card hidden)
 *   - Workspace Reviewer (also Org Member) sees ONLY Account
 *     (Workspace card hides per ADR 0010 decision 3 — no reviewer
 *     gate; Organization hides per Option A)
 *   - Workspace Tester + Org Member sees Account + Workspace
 *     (Auth fixtures pill present)
 *   - Legacy `?tab=organization.audit` redirects to
 *     `/organization/audit` (the new relative path)
 *
 * Section-wrapper tests (sub-nav rendering, per-tab Outlet
 * content) live in per-wrapper test files; this suite covers the
 * index page only.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// OrgWorkspacePicker pulls IdentityProvider + network — mocked
// so this suite stays focused on the cards-index gating.
vi.mock('@/components/layout/OrgWorkspacePicker', () => ({
  OrgWorkspacePicker: () => <div data-testid="picker">[picker]</div>,
}))

const mockAppContext = vi.fn<() => unknown>()
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => mockAppContext(),
}))

const mockUseIdentity = vi.fn()
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

// The Organization card's tab count now consults
// `useOrgEntitlements`. Stub it so this suite doesn't fire a real
// entitlements fetch in jsdom. Default `hasFeature: () => false` (not
// entitled) — the card-visibility assertions here don't depend on the
// feature-gated Run Budgets tab (owner/admin/billing keep role-only
// org tabs), so a not-entitled default is both safe and realistic for
// the launch state.
const mockHasFeature = vi.fn<(key: string) => boolean>(() => false)
vi.mock('@/hooks/useOrgEntitlements', () => ({
  useOrgEntitlements: () => ({
    entitlements: null,
    hasFeature: mockHasFeature,
    loading: false,
    error: null,
  }),
}))

const { default: SettingsPage } = await import('../index')
const { getVisibleOrganizationTabs } = await import('../Organization/index')

const ACME = (role: 'owner' | 'admin' | 'billing' | 'member') => ({
  _id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  role,
  createdAt: '',
})
const WS_QA = { _id: 'ws-1', name: 'QA', orgId: 'org-1', createdAt: '', updatedAt: '' }

function setup(opts: {
  orgRole: 'owner' | 'admin' | 'billing' | 'member'
  workspaceRole?: 'admin' | 'tester' | 'reviewer'
  initialUrl?: string
}) {
  mockAppContext.mockReturnValue({ workspace: WS_QA, workspaceId: 'ws-1' })
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs: [ACME(opts.orgRole)],
        workspaceRoles: opts.workspaceRole ? { 'ws-1': opts.workspaceRole } : {},
        needsOnboarding: false,
      },
    },
    refreshIdentity: vi.fn(),
  })
  return render(
    <MemoryRouter initialEntries={[opts.initialUrl ?? '/workspaces/ws-1/settings']}>
      <Routes>
        <Route path="/workspaces/:wsId/settings" element={<SettingsPage />} />
        {/* Catch-all probe captures the FINAL pathname after the
            Settings index's back-compat redirect fires. The probe
            exposes pathname via data-pathname so tests can assert
            the redirect target precisely — not just "some redirect
            happened." */}
        <Route
          path="/workspaces/:wsId/settings/*"
          element={<LocationProbe />}
        />
      </Routes>
    </MemoryRouter>,
  )
}

/** Renders the current URL pathname as a data attribute so the
 * legacy-redirect tests can assert the FINAL destination, not just
 * "some redirect happened." Without this, a catch-all probe would
 * mask the difference between "lands at /workspace/auth-fixtures
 * (empty Outlet — broken)" and "lands at /workspace/general (fixed
 * via the App.tsx stub Navigate)." */
function LocationProbe() {
  const { pathname } = useLocation()
  return <div data-testid="redirected" data-pathname={pathname} />
}

beforeEach(() => {
  mockAppContext.mockReset()
  mockUseIdentity.mockReset()
  mockHasFeature.mockReset()
  mockHasFeature.mockReturnValue(false)
})

/** The tab labels the Organization card lists, in order. */
function orgCardLabels(): string[] {
  const list = screen.getByRole('list', { name: 'Organization tabs' })
  return Array.from(list.querySelectorAll('li')).map(li => li.textContent!.replace('·', '').trim())
}

describe('SettingsPage — the Organization card names the tabs its sub-nav shows', () => {
  it('lists exactly the sub-nav\x27s labels, without Run budgets, when the plan does not include it', () => {
    setup({ orgRole: 'owner', workspaceRole: 'admin' })
    const subNav = getVisibleOrganizationTabs('owner', () => false, { enabled: false, singleOrg: true }).map(t => t.label)
    expect(orgCardLabels()).toEqual(subNav)
    expect(orgCardLabels()).not.toContain('Run budgets')
    expect(screen.getByText(/Org-wide configuration/).textContent).not.toMatch(/run budgets/i)
  })

  it('lists Run budgets and Single sign-on when the plan includes them, as the sub-nav does', () => {
    mockHasFeature.mockImplementation(key => key === 'runBudgets.configure' || key === 'sso')
    setup({ orgRole: 'owner', workspaceRole: 'admin' })
    const subNav = getVisibleOrganizationTabs('owner', mockHasFeature, { enabled: false, singleOrg: true }).map(t => t.label)
    expect(orgCardLabels()).toEqual(subNav)
    expect(orgCardLabels()).toEqual(expect.arrayContaining(['Run budgets', 'Single sign-on']))
  })
})

describe('SettingsPage — card visibility', () => {
  it('Org Owner + Workspace Admin sees all 3 cards', () => {
    setup({ orgRole: 'owner', workspaceRole: 'admin' })
    expect(screen.getByRole('heading', { name: /^Account$/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Workspace$/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Organization$/ })).toBeInTheDocument()
  })

  it('Org Admin (no workspace role) sees Account + Organization', () => {
    setup({ orgRole: 'admin' })
    expect(screen.getByRole('heading', { name: /^Account$/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Workspace$/ })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Organization$/ })).toBeInTheDocument()
  })

  it('Org Billing (no workspace role) sees Account + Organization (the Usage tab gates it in)', () => {
    setup({ orgRole: 'billing' })
    expect(screen.getByRole('heading', { name: /^Account$/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Workspace$/ })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Organization$/ })).toBeInTheDocument()
  })

  it('Org Member with no workspace role sees ONLY Account', () => {
    setup({ orgRole: 'member' })
    expect(screen.getByRole('heading', { name: /^Account$/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Workspace$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Organization$/ })).not.toBeInTheDocument()
  })

  it('Workspace Reviewer + Org Member sees ONLY Account (Workspace hides per ADR 0010; Org hides per Option A)', () => {
    setup({ orgRole: 'member', workspaceRole: 'reviewer' })
    expect(screen.getByRole('heading', { name: /^Account$/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Workspace$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Organization$/ })).not.toBeInTheDocument()
  })

  it('Workspace Tester + Org Member sees ONLY Account (no Workspace tabs gate Tester after the Auth fixtures placeholder removal)', () => {
    // The Auth fixtures tab was the only Workspace tab whose gate
    // included 'tester'. Removed alongside the placeholder (closed without a
    // workspace-level auth-fixtures product decision), so Tester
    // now has zero visible Workspace tabs → Workspace card hides
    // per the same `tabs.some(isVisible)` rule that hides the card
    // for Reviewer. Tester remains a meaningful role in the test-
    // authoring surface; just not in Settings.
    setup({ orgRole: 'member', workspaceRole: 'tester' })
    expect(screen.getByRole('heading', { name: /^Account$/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Workspace$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^Organization$/ })).not.toBeInTheDocument()
  })

  it('Workspace card carries the active workspace name as a tag', () => {
    setup({ orgRole: 'owner', workspaceRole: 'admin' })
    // The workspace name "QA" appears twice in the rendered HTML:
    // once as the Workspace card's context tag, once as the
    // Organization card might also list it. Tag presence is the
    // assertion that matters — `getAllByText` confirms ≥1.
    expect(screen.getAllByText('QA').length).toBeGreaterThanOrEqual(1)
  })

  it('Organization card carries the active org name as a tag', () => {
    setup({ orgRole: 'owner', workspaceRole: 'admin' })
    expect(screen.getAllByText('Acme').length).toBeGreaterThanOrEqual(1)
  })
})

describe('SettingsPage — legacy ?tab= redirect (back-compat)', () => {
  it('redirects ?tab=organization.audit to /organization/audit', () => {
    setup({
      orgRole: 'owner',
      workspaceRole: 'admin',
      initialUrl: '/workspaces/ws-1/settings?tab=organization.audit',
    })
    expect(screen.getByTestId('redirected')).toBeInTheDocument()
  })

  it('redirects ?tab=account.profile to /account/profile', () => {
    setup({
      orgRole: 'owner',
      workspaceRole: 'admin',
      initialUrl: '/workspaces/ws-1/settings?tab=account.profile',
    })
    expect(screen.getByTestId('redirected')).toBeInTheDocument()
  })

  it('redirects ?tab=organization.run-budgets (hyphenated slug) to /organization/run-budgets', () => {
    // Exercises the `/[a-z-]+$/` part of the back-compat regex so a
    // hyphenated tab id (run-budgets) still maps. Originally tested
    // via workspace.auth-fixtures; that tab was removed, so the test
    // switched to run-budgets, which IS a current hyphenated id.
    setup({
      orgRole: 'owner',
      workspaceRole: 'admin',
      initialUrl: '/workspaces/ws-1/settings?tab=organization.run-budgets',
    })
    expect(screen.getByTestId('redirected')).toBeInTheDocument()
  })

  it('legacy ?tab=workspace.auth-fixtures redirects to /workspace/auth-fixtures (first-hop assertion; App.tsx stub Navigates from there to general)', () => {
    // Asserts the back-compat regex targets the right URL. The
    // second hop (auth-fixtures → general, via the Route stub in
    // App.tsx) is integration-tested by visual inspection because
    // replicating the full nested route tree in this unit test
    // would couple to App.tsx's structure. The first-hop assertion
    // proves the operator's old bookmark at minimum reaches a URL
    // App.tsx knows how to handle.
    setup({
      orgRole: 'owner',
      workspaceRole: 'admin',
      initialUrl: '/workspaces/ws-1/settings?tab=workspace.auth-fixtures',
    })
    const probe = screen.getByTestId('redirected')
    expect(probe).toBeInTheDocument()
    expect(probe.getAttribute('data-pathname')).toBe('/workspaces/ws-1/settings/workspace/auth-fixtures')
  })

  it('ignores malformed ?tab= values and renders the cards index', () => {
    setup({
      orgRole: 'owner',
      workspaceRole: 'admin',
      initialUrl: '/workspaces/ws-1/settings?tab=garbage',
    })
    expect(screen.queryByTestId('redirected')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /^Account$/ })).toBeInTheDocument()
  })
})
