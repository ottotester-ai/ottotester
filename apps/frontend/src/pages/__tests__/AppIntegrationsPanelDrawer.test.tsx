/**
 * Variant drawer flow on the Apps page: URL-state round-trip, the links on
 * a variant row, and the add-rule inline form (the links moved from
 * the Integrations tab's per-variant lists onto the variant rows).
 *
 * Behaviors pinned:
 *   1. Opening the page with `?variantConfig=<vid>` already in the URL
 *      renders the drawer open against that variant.
 *   2. Closing the drawer strips the `variantConfig` (and the kind
 *      discriminator) from the URL — the bookmark-then-close cycle
 *      is symmetric.
 *   3. Clicking a variant row's GitHub deployment rules link sets the URL state and
 *      opens the drawer; the drawer-side Add button surfaces the inline
 *      trigger-rule editor with the Suite-selection picker flagged
 *      required.
 *   4. Closing the drawer loads the integrations again, so the count on
 *      the row is fresh.
 *
 * The drawer's deeper internals (rule add / edit / delete persistence)
 * are exercised by their own tests on `TriggerRuleEditorForm` and the
 * shared `triggerRulesAPI` surface; this test stays at the
 * URL-state-and-host-shape layer to keep the mock surface manageable.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import type { ReactElement } from 'react'
import type { AppIntegrationsResponse } from '@/lib/api'

const apiMock = vi.hoisted(() => ({
  getIntegrations: vi.fn(),
  updateIntegrations: vi.fn(),
  listForVariant: vi.fn(),
  listForTemplates: vi.fn(),
  ciIntegrationsList: vi.fn(),
  getNotificationOverridesResolved: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    applicationsAPI: {
      ...actual.applicationsAPI,
      getIntegrations: apiMock.getIntegrations,
      updateIntegrations: apiMock.updateIntegrations,
    },
    runTemplatesAPI: {
      ...actual.runTemplatesAPI,
      listForVariant: apiMock.listForVariant,
    },
    triggerRulesAPI: {
      ...actual.triggerRulesAPI,
      listForTemplates: apiMock.listForTemplates,
    },
    ciIntegrationsAPI: {
      ...actual.ciIntegrationsAPI,
      list: apiMock.ciIntegrationsList,
    },
    variantsAPI: {
      ...actual.variantsAPI,
      getNotificationOverridesResolved: apiMock.getNotificationOverridesResolved,
    },
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    workspaceId: 'ws-test',
    workspace: null,
    apps: [],
    selectedAppId: 'app-1',
    refreshApps: vi.fn(),
    refreshApp: vi.fn(),
    refreshVariants: vi.fn(),
    allVariants: [
      { id: 'v-prod', applicationId: 'app-1', name: 'Production' },
      { id: 'v-dev', applicationId: 'app-1', name: 'Development' },
      // Belongs to a different app — exercises the cross-app guard.
      { id: 'v-other-app', applicationId: 'app-2', name: 'Other Production' },
    ],
  }),
}))

vi.mock('@/hooks/useConfirm', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(false),
}))
vi.mock('@/hooks/useToast', () => ({
  useToast: () => vi.fn(),
}))
vi.mock('@/hooks/useWorkspacePath', () => ({
  useWorkspacePath: () => (p: string) => `/workspaces/ws-test${p}`,
}))

/** Probe component beside the provider — surfaces the
 * current URL search string so tests can assert on the
 * URL-state-mutation contract without coupling to internal state. */
function LocationProbe() {
  const location = useLocation()
  return (
    <div
      data-testid="location-probe"
      data-search={location.search}
    />
  )
}

/** The browser's Back button, for tests that close a drawer that way. */
function BackButton() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate(-1)}>Browser back</button>
}

function renderInRouter(
  ui: ReactElement,
  { initialEntries, initialIndex }: { initialEntries: string[]; initialIndex?: number },
) {
  return render(
    <MemoryRouter initialEntries={initialEntries} initialIndex={initialIndex}>
      {ui}
      <LocationProbe />
      <BackButton />
    </MemoryRouter>,
    { wrapper: queryClientWrapper() },
  )
}

const { AppIntegrationsProvider } = await import('../AppIntegrationsPanel/useAppIntegrations.js')
const { VariantIntegrationLinks } = await import('../AppIntegrationsPanel/VariantIntegrationLinks.js')

/** The app card's provider with both variant rows' links, as the Apps
 * page renders them. */
function AppRows() {
  return (
    <AppIntegrationsProvider appId="app-1">
      <VariantIntegrationLinks variantId="v-prod" variantName="Production" />
      <VariantIntegrationLinks variantId="v-dev" variantName="Development" />
    </AppIntegrationsProvider>
  )
}

const FULL_BOUND_RESPONSE: AppIntegrationsResponse = {
  bindings: {
        issueSource: null,
    github: { repoIdentifier: 'acme/webapp' },
    slack: null,
  },
  github: {
    connected: true,
    repos: [
      {
        repoIdentifier: 'acme/webapp',
        owner: 'acme',
        name: 'webapp',
        htmlUrl: 'https://github.com/acme/webapp',
      },
    ],
  },
  slack: { connected: false },
  issueTracker: { connections: [] },
  oversight: {
    github: [
      { variantId: 'v-prod', variantName: 'Production', count: 2 },
      { variantId: 'v-dev', variantName: 'Development', count: 0 },
    ],
    slack: [],
  },
}

beforeEach(() => {
  apiMock.getIntegrations.mockReset()
  apiMock.updateIntegrations.mockReset()
  apiMock.listForVariant.mockReset()
  apiMock.listForTemplates.mockReset()
  apiMock.ciIntegrationsList.mockReset()
  apiMock.getNotificationOverridesResolved.mockReset()
  apiMock.getIntegrations.mockResolvedValue(FULL_BOUND_RESPONSE)
  apiMock.listForVariant.mockResolvedValue([
    { id: 'tpl-smoke', name: 'Smoke Suite', variantId: 'v-prod' },
    { id: 'tpl-critical', name: 'Critical Path', variantId: 'v-prod' },
  ])
  apiMock.listForTemplates.mockResolvedValue([])
  apiMock.ciIntegrationsList.mockResolvedValue([
    { id: 'ci-1', provider: 'github', name: 'acme', createdAt: '', updatedAt: '' },
  ])
})

describe('Variant drawers — URL state', () => {
  it('opens the drawer when ?variantConfig= is present in the initial URL', async () => {
    renderInRouter(<AppRows />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=trigger',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('variant-trigger-rules-drawer')).toBeInTheDocument()
    })
    // The drawer's accessible label includes the variant name, so the
    // a11y assertion pins both the panel's identity and the variant
    // resolution via useAppContext.allVariants.
    const drawerPanel = screen.getByRole('dialog', {
      name: /GitHub deployment rules for Production/i,
    })
    expect(drawerPanel).toBeInTheDocument()
    // Modal: the rest of the page is hidden from screen readers while it is open.
    const outside = [...document.body.children].filter((el) => !el.contains(drawerPanel))
    expect(outside.every((el) => el.getAttribute('aria-hidden') === 'true')).toBe(true)
  })

  it('strips the variantConfig + variantConfigKind params when the drawer closes', async () => {
    renderInRouter(<AppRows />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=trigger',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('variant-trigger-rules-drawer')).toBeInTheDocument()
    })
    // Click the drawer's close button (label "Close" from the header).
    fireEvent.click(screen.getByRole('button', { name: /Close/i }))
    await waitFor(() => {
      expect(screen.queryByTestId('variant-trigger-rules-drawer')).not.toBeInTheDocument()
    })
    const probe = screen.getByTestId('location-probe')
    // `tab=integrations` survives; the two drawer keys are gone.
    const search = probe.dataset.search ?? ''
    expect(search).toContain('tab=integrations')
    expect(search).not.toContain('variantConfig')
  })

  it("clicking a variant row's GitHub deployment rules link sets the URL state and opens the drawer", async () => {
    renderInRouter(<AppRows />, {
      initialEntries: ['/workspaces/ws-test/applications'],
    })
    // Each row shows its own count, with the plain wording for zero.
    const productionLink = await screen.findByRole('button', { name: 'GitHub deployment rules for Production' })
    expect(productionLink).toHaveTextContent('2 rules')
    expect(screen.getByRole('button', { name: 'GitHub deployment rules for Development' })).toHaveTextContent('none yet')
    fireEvent.click(productionLink)
    await waitFor(() => {
      expect(screen.getByTestId('variant-trigger-rules-drawer')).toBeInTheDocument()
    })
    const probe = screen.getByTestId('location-probe')
    const search = probe.dataset.search ?? ''
    expect(search).toContain('variantConfig=v-prod')
    expect(search).toContain('variantConfigKind=trigger')
  })

  it("loads the integrations again when the drawer closes, so the row's count is fresh", async () => {
    renderInRouter(<AppRows />, {
      initialEntries: [
        '/workspaces/ws-test/applications?variantConfig=v-prod&variantConfigKind=trigger',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('variant-trigger-rules-drawer')).toBeInTheDocument()
    })
    expect(apiMock.getIntegrations).toHaveBeenCalledTimes(1)
    // A rule was added while the drawer was open.
    apiMock.getIntegrations.mockResolvedValue({
      ...FULL_BOUND_RESPONSE,
      oversight: {
        ...FULL_BOUND_RESPONSE.oversight,
        github: [
          { variantId: 'v-prod', variantName: 'Production', count: 3 },
          { variantId: 'v-dev', variantName: 'Development', count: 0 },
        ],
      },
    })
    fireEvent.click(screen.getByRole('button', { name: /Close/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'GitHub deployment rules for Production' })).toHaveTextContent('3 rules')
    })
    expect(apiMock.getIntegrations).toHaveBeenCalledTimes(2)
  })

  it("refreshes the row's count when the browser's Back button closes the drawer", async () => {
    renderInRouter(<AppRows />, {
      initialEntries: [
        '/workspaces/ws-test/applications',
        '/workspaces/ws-test/applications?variantConfig=v-prod&variantConfigKind=trigger',
      ],
      initialIndex: 1,
    })
    await waitFor(() => {
      expect(screen.getByTestId('variant-trigger-rules-drawer')).toBeInTheDocument()
    })
    apiMock.getIntegrations.mockResolvedValue({
      ...FULL_BOUND_RESPONSE,
      oversight: {
        ...FULL_BOUND_RESPONSE.oversight,
        github: [
          { variantId: 'v-prod', variantName: 'Production', count: 3 },
          { variantId: 'v-dev', variantName: 'Development', count: 0 },
        ],
      },
    })
    // An open dialog hides the page behind it from screen readers (React
    // Aria sets aria-hidden on everything outside it), so this looks there.
    fireEvent.click(screen.getByRole('button', { name: 'Browser back', hidden: true }))
    await waitFor(() => {
      expect(screen.queryByTestId('variant-trigger-rules-drawer')).not.toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'GitHub deployment rules for Production' })).toHaveTextContent('3 rules')
    })
    expect(apiMock.getIntegrations).toHaveBeenCalledTimes(2)
  })

  it('shows no Notification overrides link while Slack is not connected, and a CI step link on every row', async () => {
    renderInRouter(<AppRows />, { initialEntries: ['/workspaces/ws-test/applications'] })
    await screen.findByRole('button', { name: 'GitHub deployment rules for Production' })
    expect(screen.queryByRole('button', { name: /Notification overrides for/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'CI step for Production' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'CI step for Development' })).toBeInTheDocument()
  })
})

describe('Variant drawers — cross-app variant guard', () => {
  it('closes the drawer when ?variantConfig= points at a variant in a different app', async () => {
    // Open the drawer for `v-other-app`, which the mocked context
    // resolves to applicationId=app-2. The selected app's card never
    // opens another app's drawer, and strips the stale URL state.
    renderInRouter(<AppRows />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-other-app&variantConfigKind=trigger',
      ],
    })
    // End-state assertion: the variantConfig param is gone and no
    // drawer is rendered.
    await waitFor(() => {
      const probe = screen.getByTestId('location-probe')
      const search = probe.dataset.search ?? ''
      expect(search).not.toContain('variantConfig')
    })
    expect(screen.queryByTestId('variant-trigger-rules-drawer')).not.toBeInTheDocument()
  })
})

describe('Variant drawers — kind sanitization', () => {
  it('falls back to the trigger drawer when variantConfigKind is an unknown value', async () => {
    renderInRouter(<AppRows />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=foo',
      ],
    })
    // The sanitizer maps `foo` → `'trigger'`, so the trigger-rules
    // drawer mounts. Without sanitization the URL would strand with
    // no drawer rendered.
    await waitFor(() => {
      expect(screen.getByTestId('variant-trigger-rules-drawer')).toBeInTheDocument()
    })
  })
})

describe('Variant drawers — add-rule inline form', () => {
  it('renders the inline editor with the required Suite selection picker on Add click', async () => {
    renderInRouter(<AppRows />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=trigger',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-add-rule')).toBeInTheDocument()
    })
    // Add button is enabled because the app has a repo bound + a
    // workspace GitHub integration is available in the mocks.
    const addButton = screen.getByTestId('drawer-add-rule')
    expect(addButton).not.toBeDisabled()
    fireEvent.click(addButton)
    await waitFor(() => {
      expect(screen.getByTestId('drawer-rule-editor')).toBeInTheDocument()
    })
    // The Suite-selection label appears with the * marker; the modal
    // shape uses "Run with template" — the drawer's relabel is part
    // of the vocabulary switch.
    expect(screen.getByText(/Suite selection/i)).toBeInTheDocument()
    // Cancel restores the list-only view.
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }))
    await waitFor(() => {
      expect(screen.queryByTestId('drawer-rule-editor')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('drawer-add-rule')).toBeInTheDocument()
  })
})
