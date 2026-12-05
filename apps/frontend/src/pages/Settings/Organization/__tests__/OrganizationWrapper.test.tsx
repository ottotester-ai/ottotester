/**
 * OrganizationWrapper — the Billing entry, end to end from the boot identity.
 *
 * The pure `getVisibleOrganizationTabs` test covers the filter with synthetic
 * signals; this proves the wiring the wrapper owns: a ready `/me` identity
 * with `billingEnabled`, exactly one organization, and a `billingHandoffUrl`
 * renders a Billing pill that is an anchor to that URL, and the multi-org and
 * billing-off states render no Billing pill at all.
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockAppContext = vi.fn<() => unknown>()
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => mockAppContext(),
}))

const mockUseIdentity = vi.fn()
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

// Not-entitled default: the Billing gate does not depend on plan features, and
// owner keeps its role-only tabs regardless. The redirect tests below change
// which features are on and whether they are still loading.
const entitlements = vi.hoisted(() => ({ features: [] as string[], loading: false }))
vi.mock('@/hooks/useOrgEntitlements', () => ({
  useOrgEntitlements: () => ({
    entitlements: null,
    hasFeature: (key: string) => !entitlements.loading && entitlements.features.includes(key),
    loading: entitlements.loading,
    error: null,
  }),
}))

const { OrganizationWrapper } = await import('../index')

const HANDOFF = 'https://cloud.ottotester.ai/handoff/start'
const WS = { _id: 'ws-1', name: 'QA', orgId: 'org-1', createdAt: '', updatedAt: '' }
const org = (id: string, role: 'owner' | 'admin' | 'billing' | 'member' = 'owner') => ({
  _id: id, name: id, slug: id, role, createdAt: '',
})

function setup(identityExtra: Record<string, unknown>, orgs = [org('org-1')]) {
  mockAppContext.mockReturnValue({ workspace: WS, workspaceId: 'ws-1' })
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs,
        workspaceRoles: {},
        needsOnboarding: false,
        ...identityExtra,
      },
    },
    refreshIdentity: vi.fn(),
  })
  return render(
    <MemoryRouter initialEntries={['/settings/organization']}>
      <Routes>
        <Route path="/settings/organization" element={<OrganizationWrapper />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  mockAppContext.mockReset()
  mockUseIdentity.mockReset()
  entitlements.features = []
  entitlements.loading = false
})

/** Open one org tab by its address, with stand-in pages for the tabs the
 * redirect can land on. */
function openTab(tab: string) {
  mockAppContext.mockReturnValue({ workspace: WS, workspaceId: 'ws-1' })
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: { user: { id: 'u1', email: 'a@b.c' }, orgs: [org('org-1')], workspaceRoles: {}, needsOnboarding: false },
    },
    refreshIdentity: vi.fn(),
  })
  return render(
    <MemoryRouter initialEntries={[`/settings/organization/${tab}`]}>
      <Routes>
        <Route path="/settings/organization" element={<OrganizationWrapper />}>
          <Route path="general" element={<p>General page</p>} />
          <Route path="run-budgets" element={<p>Run budgets page</p>} />
          <Route path="single-sign-on" element={<p>Single sign-on page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

describe('OrganizationWrapper — a tab the plan does not include, opened by its address', () => {
  it('lands on General when the plan does not include Run budgets', () => {
    openTab('run-budgets')
    expect(screen.getByText('General page')).toBeInTheDocument()
    expect(screen.queryByText('Run budgets page')).not.toBeInTheDocument()
  })

  it('shows Run budgets when the plan includes it', () => {
    entitlements.features = ['runBudgets.configure']
    openTab('run-budgets')
    expect(screen.getByText('Run budgets page')).toBeInTheDocument()
  })

  it('does not redirect while the org\x27s entitlements are still loading', () => {
    entitlements.loading = true
    openTab('run-budgets')
    expect(screen.getByText('Run budgets page')).toBeInTheDocument()
    expect(screen.queryByText('General page')).not.toBeInTheDocument()
  })

  it('lands on General for the address with a trailing slash or in other letter case, as the router opens both', () => {
    for (const address of ['run-budgets/', 'RUN-BUDGETS']) {
      const { unmount } = openTab(address)
      expect(screen.getByText('General page')).toBeInTheDocument()
      expect(screen.queryByText('Run budgets page')).not.toBeInTheDocument()
      unmount()
    }
  })

  it('lands on General for single sign-on too, when the plan does not include it', () => {
    openTab('single-sign-on')
    expect(screen.getByText('General page')).toBeInTheDocument()
  })

  it('leaves a tab with no plan gate alone', () => {
    openTab('general')
    expect(screen.getByText('General page')).toBeInTheDocument()
  })
})

describe('OrganizationWrapper — Billing entry', () => {
  it('renders Billing as an anchor to the handoff URL when billing is on, single-org, with a URL', () => {
    setup({ billingEnabled: true, billingHandoffUrl: HANDOFF })
    const billing = screen.getByRole('link', { name: 'Billing' })
    expect(billing.getAttribute('href')).toBe(HANDOFF)
  })

  it('renders no Billing entry for a user in more than one organization', () => {
    setup({ billingEnabled: true, billingHandoffUrl: HANDOFF }, [org('org-1'), org('org-2')])
    expect(screen.queryByRole('link', { name: 'Billing' })).not.toBeInTheDocument()
    // The rest of the sub-nav still renders.
    expect(screen.getByRole('link', { name: 'Usage' })).toBeInTheDocument()
  })

  it('renders no Billing entry when this deployment does not bill its customers', () => {
    setup({ billingEnabled: false, billingHandoffUrl: null })
    expect(screen.queryByRole('link', { name: 'Billing' })).not.toBeInTheDocument()
  })

  it('renders no Billing entry when billing is on but no handoff URL is configured', () => {
    setup({ billingEnabled: true, billingHandoffUrl: null })
    expect(screen.queryByRole('link', { name: 'Billing' })).not.toBeInTheDocument()
  })
})
