/**
 * The CI integration card's Any CI option + CI step drawer on the Apps page (the card moved into the Integrations side panel and its
 * per-variant list onto the variant rows).
 *
 * Pins:
 *   - Card slot ordering in the panel (GitHub → Pipeline → Slack)
 *   - The CI step link on each variant row opens the drawer
 *   - URL-state round-trip via the new `variantConfigKind=pipeline`
 *     discriminator
 *   - Drawer body: suite picker populates from the variant's
 *     RunTemplates; URL-strategy radio updates the snippet live; mode
 *     tab switching produces correct per-mode output; hardcode-URL
 *     mode renders the text input; Copy button fires clipboard write
 *     + telemetry track call.
 *
 * The snippet builder's internal mechanics live in
 * `pipelineSnippets.test.ts`; this file is the host-side contract.
 */
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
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

const telemetryMock = vi.hoisted(() => ({
  track: vi.fn(),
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

vi.mock('@/lib/telemetry', () => ({
  track: telemetryMock.track,
}))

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

// Stub clipboard.writeText — jsdom doesn't ship one by default and
// the drawer's Copy button is the surface under test.
const clipboardMock = vi.hoisted(() => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}))
Object.defineProperty(navigator, 'clipboard', {
  value: clipboardMock,
  writable: true,
})

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location-probe" data-search={location.search} />
}

function renderInRouter(ui: ReactElement, { initialEntries }: { initialEntries: string[] }) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      {ui}
      <LocationProbe />
    </MemoryRouter>,
    { wrapper: queryClientWrapper() },
  )
}

const { AppIntegrationsPanel } = await import('../AppIntegrationsPanel.js')
const { AppIntegrationsProvider } = await import('../AppIntegrationsPanel/useAppIntegrations.js')
const { VariantIntegrationLinks } = await import('../AppIntegrationsPanel/VariantIntegrationLinks.js')

/** The app card's provider, its Integrations panel and both variant
 * rows' links, as the Apps page renders them. */
function AppCard() {
  return (
    <AppIntegrationsProvider appId="app-1">
      <VariantIntegrationLinks variantId="v-prod" variantName="Production" />
      <VariantIntegrationLinks variantId="v-dev" variantName="Development" />
      <AppIntegrationsPanel />
    </AppIntegrationsProvider>
  )
}

const BASE_RESPONSE: AppIntegrationsResponse = {
  bindings: { github: null, slack: null, issueSource: null },
  github: { connected: false },
  slack: { connected: false },
  issueTracker: { connections: [] },
  oversight: { github: [], slack: [] },
}

beforeEach(() => {
  apiMock.getIntegrations.mockReset()
  apiMock.updateIntegrations.mockReset()
  apiMock.listForVariant.mockReset()
  apiMock.listForTemplates.mockReset()
  apiMock.ciIntegrationsList.mockReset()
  apiMock.getNotificationOverridesResolved.mockReset()
  telemetryMock.track.mockReset()
  clipboardMock.writeText.mockReset().mockResolvedValue(undefined)

  apiMock.getIntegrations.mockResolvedValue(BASE_RESPONSE)
  apiMock.listForVariant.mockResolvedValue([
    { id: 'tpl-smoke', name: 'Smoke Suite', variantId: 'v-prod' },
    { id: 'tpl-critical', name: 'Critical Path', variantId: 'v-prod' },
  ])
  apiMock.listForTemplates.mockResolvedValue([])
  apiMock.ciIntegrationsList.mockResolvedValue([])
})

describe('Any CI option placement', () => {
  it('renders the Any CI option inside the CI integration card', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: ['/workspaces/ws-test/applications?tab=integrations'],
    })
    await waitFor(() => {
      expect(screen.getByTestId('pipeline-integration-card')).toBeInTheDocument()
    })
    const ci = screen.getByRole('region', { name: 'CI integration' })
    expect(within(ci).getByTestId('pipeline-integration-card')).toHaveTextContent('Any CI · copy a step')
    // The per-variant list moved onto the variant rows: the option points
    // there, and each row of app-1 has its own CI step link.
    expect(screen.getByText(/The pipeline step is set up for each variant/i)).toBeInTheDocument()
    expect(screen.queryByTestId('pipeline-variant-row')).not.toBeInTheDocument()
    // The rows sit on the page behind the open panel, which an open drawer
    // hides from screen readers.
    expect(screen.getByRole('button', { name: 'CI step for Production', hidden: true })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'CI step for Development', hidden: true })).toBeInTheDocument()
  })

  it('sits after GitHub (native) in the CI integration card, between Issues and Notifications (DOM order)', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: ['/workspaces/ws-test/applications?tab=integrations'],
    })
    await waitFor(() => {
      expect(screen.getByTestId('pipeline-integration-card')).toBeInTheDocument()
    })
    const labels = screen.getAllByRole('heading').map((c) => c.textContent ?? '')
    // The order from the mockup: Issues, then CI integration with its
    // GitHub (native) and Any CI options, then Notifications.
    const issuesIdx = labels.indexOf('Issues')
    const ciIdx = labels.indexOf('CI integration')
    const githubIdx = labels.findIndex((l) => /^GitHub \(native\)/.test(l))
    const anyCiIdx = labels.findIndex((l) => /^Any CI/.test(l))
    const notificationsIdx = labels.indexOf('Notifications')
    expect(issuesIdx).toBeGreaterThanOrEqual(0)
    expect(ciIdx).toBeGreaterThan(issuesIdx)
    expect(githubIdx).toBeGreaterThan(ciIdx)
    expect(anyCiIdx).toBeGreaterThan(githubIdx)
    expect(notificationsIdx).toBeGreaterThan(anyCiIdx)
  })
})

describe('Pipeline drawer URL state', () => {
  it('opens the drawer when ?variantConfig=v-prod&variantConfigKind=pipeline is in the URL', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(
        screen.getByTestId('variant-pipeline-integration-drawer'),
      ).toBeInTheDocument()
    })
    const drawerPanel = screen.getByRole('dialog', {
      name: /CI step for Production/i,
    })
    expect(drawerPanel).toBeInTheDocument()
  })

  it('strips both variantConfig + variantConfigKind when the drawer closes', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(
        screen.getByTestId('variant-pipeline-integration-drawer'),
      ).toBeInTheDocument()
    })
    // The link also names the Integrations panel (tab=integrations). The
    // panel steps aside while the variant drawer is open, so only one
    // drawer holds Escape and keyboard focus, and comes back after it.
    expect(screen.queryByTestId('app-integrations-panel')).not.toBeInTheDocument()
    fireEvent.click(within(screen.getByTestId('variant-pipeline-integration-drawer')).getByRole('button', { name: /Close/i }))
    await waitFor(() => {
      expect(
        screen.queryByTestId('variant-pipeline-integration-drawer'),
      ).not.toBeInTheDocument()
    })
    expect(await screen.findByTestId('app-integrations-panel')).toBeInTheDocument()
    const probe = screen.getByTestId('location-probe')
    const search = probe.dataset.search ?? ''
    expect(search).toContain('tab=integrations')
    expect(search).not.toContain('variantConfig')
  })

  it('opens one drawer at a time from a link naming both, and Escape closes only the top one', async () => {
    // Links from the workspace Integrations settings page carry both
    // tab=integrations and variantConfig. Two open drawers would each
    // catch Escape and trap focus; the panel waits for the variant drawer.
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('variant-pipeline-integration-drawer')).toBeInTheDocument()
    })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    // Escape is pressed where focus is. Opening the drawer moves focus into
    // it by itself; wait for that before pressing.
    const drawer = screen.getByTestId('variant-pipeline-integration-drawer')
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true))
    await userEvent.keyboard('{Escape}')
    expect(await screen.findByTestId('app-integrations-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('variant-pipeline-integration-drawer')).not.toBeInTheDocument()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    const search = screen.getByTestId('location-probe').dataset.search ?? ''
    expect(search).toContain('tab=integrations')
    expect(search).not.toContain('variantConfig')
  })

  it("clicking a variant row's CI step link opens the drawer", async () => {
    renderInRouter(<AppCard />, {
      initialEntries: ['/workspaces/ws-test/applications'],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'CI step for Production' }))
    await waitFor(() => {
      expect(
        screen.getByTestId('variant-pipeline-integration-drawer'),
      ).toBeInTheDocument()
    })
    const probe = screen.getByTestId('location-probe')
    expect(probe.dataset.search ?? '').toContain('variantConfig=v-prod')
    expect(probe.dataset.search ?? '').toContain('variantConfigKind=pipeline')
  })
})

describe('Pipeline drawer — token deep-link', () => {
  it('renders a link to Account Settings → API tokens', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-token-link')).toBeInTheDocument()
    })
    const link = screen.getByTestId('drawer-pipeline-token-link') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/settings/account/tokens')
  })
})

describe('Pipeline drawer — suite picker', () => {
  it('populates options from the CI pool, not every setting the variant has', async () => {
    // The snippet becomes a CI run, so it picks from CI's own settings.
    // Before that argument, this drawer offered the settings
    // someone edits before a manual run — and an edit there would have
    // changed what the operator's pipeline did.
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(apiMock.listForVariant).toHaveBeenCalledWith('v-prod', 'ci')
    })
    // SearchableSelect surfaces the picked option label as button text
    // once the auto-pick effect runs. First template is auto-selected.
    await waitFor(() => {
      expect(screen.getByLabelText('Suite selection')).toHaveTextContent(/Smoke Suite/)
    })
  })
})

describe('Pipeline drawer — URL strategy radio updates snippet live', () => {
  it('snippet contains $DEPLOY_URL when envVar is selected', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-snippet-body')).toBeInTheDocument()
    })
    expect(screen.getByTestId('drawer-pipeline-snippet-body')).toHaveTextContent(
      '$DEPLOY_URL',
    )
  })

  it('switching to variantDefault removes target_url from the snippet', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-snippet-body')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId('drawer-pipeline-url-strategy-variantDefault'))
    await waitFor(() => {
      expect(
        screen.getByTestId('drawer-pipeline-snippet-body'),
      ).not.toHaveTextContent('target_url')
    })
  })

  it('switching to hardcoded reveals the URL input and folds the value into the snippet', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-snippet-body')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId('drawer-pipeline-url-strategy-hardcoded'))
    await waitFor(() => {
      expect(
        screen.getByTestId('drawer-pipeline-hardcoded-url-input'),
      ).toBeInTheDocument()
    })
    const input = screen.getByTestId('drawer-pipeline-hardcoded-url-input')
    fireEvent.change(input, { target: { value: 'https://my-staging.acme.com' } })
    await waitFor(() => {
      expect(
        screen.getByTestId('drawer-pipeline-snippet-body'),
      ).toHaveTextContent('https://my-staging.acme.com')
    })
  })
})

describe('Pipeline drawer — mode tab switching', () => {
  it('GitHub Actions tab renders a .github/workflows/ottotester.yml header', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-snippet-filename')).toBeInTheDocument()
    })
    // Default tab is GitHub Actions.
    expect(screen.getByTestId('drawer-pipeline-snippet-filename')).toHaveTextContent(
      '.github/workflows/ottotester.yml',
    )
  })

  it('switching to curl renders a run-ottotester.sh header and a curl body', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-mode-tab-curl')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId('drawer-pipeline-mode-tab-curl'))
    await waitFor(() => {
      expect(
        screen.getByTestId('drawer-pipeline-snippet-filename'),
      ).toHaveTextContent('run-ottotester.sh')
    })
    expect(screen.getByTestId('drawer-pipeline-snippet-body')).toHaveTextContent(
      'curl --fail-with-body -X POST',
    )
  })

  it('switching to GitLab CI renders .gitlab-ci.yml + ottotester: job header', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-mode-tab-gitlabCi')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId('drawer-pipeline-mode-tab-gitlabCi'))
    await waitFor(() => {
      expect(
        screen.getByTestId('drawer-pipeline-snippet-filename'),
      ).toHaveTextContent('.gitlab-ci.yml')
    })
    expect(screen.getByTestId('drawer-pipeline-snippet-body')).toHaveTextContent(
      'ottotester:',
    )
  })
})

describe('Pipeline drawer — Copy button', () => {
  it('writes the snippet to the clipboard and fires telemetry with the mode + url strategy', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-prod&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      expect(screen.getByTestId('drawer-pipeline-copy-button')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId('drawer-pipeline-copy-button'))
    await waitFor(() => {
      expect(clipboardMock.writeText).toHaveBeenCalledTimes(1)
    })
    const writtenValue = clipboardMock.writeText.mock.calls[0]![0] as string
    expect(writtenValue).toContain('/api/v1/pipelines/runs')
    expect(writtenValue).toContain('$DEPLOY_URL')
    // Telemetry fires with the discriminators that matter for
    // analysis — mode + urlStrategy.
    expect(telemetryMock.track).toHaveBeenCalledWith(
      'pipeline.snippet.copied',
      expect.objectContaining({ mode: 'githubActions', urlStrategy: 'envVar' }),
    )
  })
})

describe('Pipeline drawer — cross-app variant guard', () => {
  it('closes the drawer when the URL points at a variant in a different app', async () => {
    renderInRouter(<AppCard />, {
      initialEntries: [
        '/workspaces/ws-test/applications?tab=integrations&variantConfig=v-other-app&variantConfigKind=pipeline',
      ],
    })
    await waitFor(() => {
      const probe = screen.getByTestId('location-probe')
      expect(probe.dataset.search ?? '').not.toContain('variantConfig')
    })
    expect(
      screen.queryByTestId('variant-pipeline-integration-drawer'),
    ).not.toBeInTheDocument()
  })
})
