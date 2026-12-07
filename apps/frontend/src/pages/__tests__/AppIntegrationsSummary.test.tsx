/**
 * The Integrations section of an app card and the one owner behind it.
 *
 * Pins:
 *   - One line per card, named for its job, in the panel's card order, with
 *     each card's badge as a soft status, never a button look.
 *   - The CI integration line names the GitHub (native) repository once one
 *     is saved, and otherwise reads "Any CI" with Available.
 *   - When the tracker list fails to load and nothing is saved, the Issues
 *     line shows that error, never "Not linked".
 *   - Manage is an outlined button.
 *   - Manage opens the side panel, and a `?app=` link still being applied
 *     does not open it early.
 *   - The summary updates while the panel is open: a GitHub save writes
 *     its reply back, and the issue tracker card reports its remove.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import type { AppIntegrationsResponse } from '@/lib/api'

const apiMock = vi.hoisted(() => ({
  getIntegrations: vi.fn(),
  updateIntegrations: vi.fn(),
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
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    workspaceId: 'ws-test',
    selectedAppId: 'app-1',
    allVariants: [],
  }),
}))

const { AppIntegrationsSummary } = await import('../AppIntegrationsPanel/AppIntegrationsSummary.js')
const { AppIntegrationsProvider, parseDrawerKind } = await import('../AppIntegrationsPanel/useAppIntegrations.js')
const { AppIntegrationsPanel } = await import('../AppIntegrationsPanel.js')

function LocationProbe() {
  const { search } = useLocation()
  return <output data-testid="search">{search}</output>
}

function renderCard(url = '/applications') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <AppIntegrationsProvider appId="app-1">
        <AppIntegrationsSummary />
        <AppIntegrationsPanel />
      </AppIntegrationsProvider>
      <LocationProbe />
    </MemoryRouter>,
    { wrapper: queryClientWrapper() },
  )
}

/** The summary line for one connection, found by its name. */
function line(name: string): HTMLElement {
  // The summary stays on the page behind the open panel, which an open
  // drawer hides from screen readers, so this looks there too.
  const summary = screen.getByRole('region', { name: 'Integrations', hidden: true })
  return within(summary).getByText(name).closest('li') as HTMLElement
}

const CONNECTED: AppIntegrationsResponse = {
  bindings: {
    github: { repoIdentifier: 'acme/webapp' },
    slack: { defaultChannelId: 'C1', defaultEventSubscriptions: ['run.failed'] },
    issueSource: null,
  },
  github: {
    connected: true,
    repos: [{ repoIdentifier: 'acme/webapp', owner: 'acme', name: 'webapp', htmlUrl: '' }],
  },
  slack: {
    connected: true,
    installId: 'si-1',
    teamName: 'acme',
    channels: [{ id: 'C1', name: 'qa-alerts', isPrivate: false }],
  },
  issueTracker: { connections: [] },
  oversight: { github: [], slack: [] },
}

beforeEach(() => {
  apiMock.getIntegrations.mockReset()
  apiMock.updateIntegrations.mockReset()
})

describe('AppIntegrationsSummary — one line per connection', () => {
  it("shows the three cards in the panel's order, with each card's badge", async () => {
    apiMock.getIntegrations.mockResolvedValue(CONNECTED)
    renderCard()
    await screen.findByText('GitHub (native) · acme/webapp')

    const names = within(screen.getByRole('region', { name: 'Integrations' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent ?? '')
    expect(names).toHaveLength(3)
    expect(names[0]).toMatch(/^Issues/)
    expect(names[1]).toMatch(/^CI integration/)
    expect(names[2]).toMatch(/^Notifications/)

    expect(line('CI integration')).toHaveTextContent('● Linked')
    expect(line('Notifications')).toHaveTextContent('Slack · # qa-alerts')
    expect(line('Notifications')).toHaveTextContent('● Linked')
    expect(line('Issues')).toHaveTextContent('No issue tracker is connected on this workspace')
    expect(line('Issues')).toHaveTextContent('Not connected')
  })

  it('shows every status as a soft badge: green linked, gray not linked or available, amber not connected', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      ...CONNECTED,
      bindings: { ...CONNECTED.bindings, slack: null },
    })
    renderCard()
    const linked = await within(screen.getByRole('region', { name: 'Integrations', hidden: true })).findByText('● Linked')
    const notLinked = within(line('Notifications')).getByText('Not linked')
    const notConnected = within(line('Issues')).getByText('Not connected')
    for (const badge of [linked, notLinked, notConnected]) {
      // Not the filled look a button has, nor the boxed outline.
      expect(badge).toHaveClass('rounded-full')
      expect(badge).not.toHaveClass('bg-primary')
    }
    expect(linked).toHaveClass('bg-green-100')
    expect(notLinked).toHaveClass('bg-muted')
    expect(notConnected).toHaveClass('bg-amber-100')
  })

  it('reads "Any CI" with Available while no GitHub (native) repository is saved', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      ...CONNECTED,
      bindings: { ...CONNECTED.bindings, github: null },
    })
    renderCard()
    await screen.findByText('Any CI')
    expect(line('CI integration')).toHaveTextContent('Available')
    expect(line('CI integration')).not.toHaveTextContent('Linked')
  })

  it('says which system is not connected, as the cards do', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      ...CONNECTED,
      bindings: { github: null, slack: null, issueSource: null },
      github: { connected: false },
      slack: { connected: false },
    })
    renderCard()
    await screen.findByText('Slack isn’t connected on this workspace')
    expect(line('Notifications')).toHaveTextContent('Not connected')
    // CI integration still has an option that needs no connection.
    expect(line('CI integration')).toHaveTextContent('Any CI')
    expect(line('CI integration')).toHaveTextContent('Available')
  })

  it('shows the tracker-list error, not "Not linked", when the list failed to load and nothing is saved', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      ...CONNECTED,
      issueTracker: { connections: [], error: 'Could not read the issue trackers. Try again.' },
    })
    renderCard()
    await screen.findByText('Could not read the issue trackers. Try again.')
    expect(line('Issues')).not.toHaveTextContent('Not linked')
    expect(line('Issues')).not.toHaveTextContent(/not connected/i)
  })

  it('keeps a saved tracker link and its Linked badge, and shows the tracker-list error beside it', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      ...CONNECTED,
      bindings: {
        ...CONNECTED.bindings,
        issueSource: { connectionId: 'conn-1', projectKeys: ['PAT'], projectNames: { PAT: 'Patents' }, classificationScheme: 'issueType' },
      },
      issueTracker: { connections: [], error: 'Could not read the issue trackers. Try again.' },
    })
    renderCard()
    await waitFor(() => expect(line('Issues')).toHaveTextContent('Could not read the issue trackers. Try again.'))
    expect(line('Issues')).toHaveTextContent('Patents')
    expect(line('Issues')).toHaveTextContent('Linked')
  })

  it('gives each card its own Integrations heading', async () => {
    apiMock.getIntegrations.mockResolvedValue(CONNECTED)
    renderCard()
    await screen.findByText('GitHub (native) · acme/webapp')
    expect(document.getElementById('app-integrations-heading-app-1')).toHaveTextContent('Integrations')
  })

  it('shows the error when the integrations fail to load', async () => {
    apiMock.getIntegrations.mockRejectedValue(new Error('Server unavailable'))
    renderCard()
    await screen.findByText(/Couldn't load integrations: Server unavailable/)
    expect(screen.getByRole('button', { name: 'Manage' })).toBeDisabled()
  })
})

describe('AppIntegrationsSummary — Manage panel', () => {
  it('opens the side panel with Manage and puts tab=integrations in the address', async () => {
    apiMock.getIntegrations.mockResolvedValue(CONNECTED)
    renderCard()
    await screen.findByText('GitHub (native) · acme/webapp')
    expect(screen.queryByTestId('app-integrations-panel')).not.toBeInTheDocument()
    // An outlined button, not plain text.
    expect(screen.getByRole('button', { name: 'Manage' })).toHaveClass('border')
    fireEvent.click(screen.getByRole('button', { name: 'Manage' }))
    expect(await screen.findByTestId('app-integrations-panel')).toBeInTheDocument()
    expect(screen.getByTestId('search').textContent).toBe('?tab=integrations')
  })

  it('opens from an old link to the Integrations tab', async () => {
    apiMock.getIntegrations.mockResolvedValue(CONNECTED)
    renderCard('/applications?tab=integrations')
    expect(await screen.findByTestId('app-integrations-panel')).toBeInTheDocument()
  })

  it('waits while a ?app= link is still being applied', async () => {
    apiMock.getIntegrations.mockResolvedValue(CONNECTED)
    renderCard('/applications?app=app-1&tab=integrations')
    await screen.findByText('GitHub (native) · acme/webapp')
    expect(screen.queryByTestId('app-integrations-panel')).not.toBeInTheDocument()
  })
})

describe('AppIntegrationsSummary — stays current while the panel is open', () => {
  it("shows a GitHub save's reply at once", async () => {
    apiMock.getIntegrations.mockResolvedValue(CONNECTED)
    apiMock.updateIntegrations.mockResolvedValue({
      bindings: { ...CONNECTED.bindings, github: { repoIdentifier: 'acme/admin' } },
    })
    renderCard('/applications?tab=integrations')
    const panel = await screen.findByTestId('app-integrations-panel')
    const githubOption = within(panel).getByRole('region', { name: /GitHub \(native\)/ })
    fireEvent.click(within(githubOption).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(line('CI integration')).toHaveTextContent('GitHub (native) · acme/admin'))
    expect(apiMock.getIntegrations).toHaveBeenCalledTimes(1)
  })

  it('shows "Not linked" at once when the Issues link is removed', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      ...CONNECTED,
      bindings: {
        ...CONNECTED.bindings,
        issueSource: { connectionId: 'conn-1', projectKeys: ['PAT'], projectNames: { PAT: 'Patents' }, classificationScheme: 'issueType' },
      },
      issueTracker: { connections: [{ id: 'conn-1', provider: 'jira', hasSecret: true }] },
    } as AppIntegrationsResponse)
    apiMock.updateIntegrations.mockResolvedValue({ bindings: { ...CONNECTED.bindings, issueSource: null } })
    renderCard('/applications?tab=integrations')
    await waitFor(() => expect(line('Issues')).toHaveTextContent('Patents'))
    expect(line('Issues')).toHaveTextContent('Linked')

    const panel = await screen.findByTestId('app-integrations-panel')
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(line('Issues')).toHaveTextContent('Not linked'))
    expect(apiMock.updateIntegrations).toHaveBeenCalledWith('app-1', { issueSource: null })
  })
})

describe('AppIntegrationsProvider — loading', () => {
  it("loads once when the variant list first arrives, and again only when it changes", async () => {
    apiMock.getIntegrations.mockResolvedValue(CONNECTED)
    const card = (refreshKey?: string) => (
      <MemoryRouter initialEntries={['/applications']}>
        <AppIntegrationsProvider appId="app-1" refreshKey={refreshKey}>
          <AppIntegrationsSummary />
        </AppIntegrationsProvider>
      </MemoryRouter>
    )
    const { rerender } = render(card(undefined), { wrapper: queryClientWrapper() })
    await screen.findByText('GitHub (native) · acme/webapp')
    rerender(card('v1:Production'))
    await screen.findByText('GitHub (native) · acme/webapp')
    expect(apiMock.getIntegrations).toHaveBeenCalledTimes(1)
    rerender(card('v1:Production,v2:Staging'))
    await waitFor(() => expect(apiMock.getIntegrations).toHaveBeenCalledTimes(2))
    // A reload keeps the lines on screen rather than flashing "Loading".
    expect(screen.queryByText(/Loading integrations/)).not.toBeInTheDocument()
  })
})

describe('parseDrawerKind', () => {
  it('keeps the known kinds and falls back to trigger for anything else', () => {
    expect(parseDrawerKind('slack')).toBe('slack')
    expect(parseDrawerKind('pipeline')).toBe('pipeline')
    expect(parseDrawerKind('trigger')).toBe('trigger')
    expect(parseDrawerKind('foo')).toBe('trigger')
    expect(parseDrawerKind(null)).toBe('trigger')
  })
})
