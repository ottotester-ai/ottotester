/**
 * AppIntegrationsPanel — the app's Integrations side panel (moved
 * from a tab into a side panel).
 *
 * Pins the customer-visible contract of the panel's cards:
 *
 *   - **Disabled-picker empty state.** When the workspace has no
 *     GitHub (or Slack) install, the picker for THAT provider renders
 *     disabled with copy pointing at Workspace Settings. The OTHER
 *     provider's form still works.
 *   - **Populated forms.** With bindings + workspace install lists,
 *     the forms surface the current selection and the picker option
 *     set matches the workspace's accessible repos / channels.
 *   - **Empty-state forms.** With workspace connections but no
 *     bindings yet, the form renders with empty values and a "Not
 *     bound" badge.
 *   - **Per-variant lists moved.** The cards no longer list variants;
 *     each says the setting is on the variant's row.
 *   - **Cards named by job.** Issues, CI integration and Notifications, in
 *     that order; CI integration holds the GitHub (native) and Any CI
 *     options, each with its own status.
 *   - **The repository is picked once.** The GitHub (native) picker starts
 *     on the Issues card's repository when it has none saved, and a saved
 *     choice is never replaced.
 *
 * The test mocks `applicationsAPI.getIntegrations` at the module
 * boundary so the component renders without standing up the full
 * backend. The deeper test of the route-layer contract lives in the
 * server-side route tests.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ReactElement } from 'react'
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

// Mock useAppContext at the module boundary — the component reads
// `workspaceId` from it to build the Workspace Settings + Automation
// links. A minimal stub is enough; the rest of the context surface is
// untouched by this component.
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    workspaceId: 'ws-test',
    workspace: null,
    apps: [],
    // The panel opens only for the selected app.
    selectedAppId: 'app-1',
    refreshApps: vi.fn(),
    refreshApp: vi.fn(),
    refreshVariants: vi.fn(),
    // Read by the provider to decide which drawer belongs to this app.
    allVariants: [],
  }),
}))

// Lazy-import after mocking so the component's `import` of
// `applicationsAPI` resolves to the mocked surface.
const { AppIntegrationsPanel, suggestedGitHubRepo } = await import('../AppIntegrationsPanel.js')
const { AppIntegrationsProvider, useAppIntegrations } = await import('../AppIntegrationsPanel/useAppIntegrations.js')

/** Render the panel open, the way the old tab's link opens it. Goes
 * through `MemoryRouter` because the panel's state lives in the URL and
 * its cards render `<Link>` elements. `extra` renders beside the panel,
 * inside the same provider. */
function renderPanel(extra?: ReactElement): ReturnType<typeof render> {
  const ui: ReactElement = (
    <MemoryRouter initialEntries={['/applications?tab=integrations']}>
      <AppIntegrationsProvider appId="app-1">
        <AppIntegrationsPanel />
        {extra}
      </AppIntegrationsProvider>
    </MemoryRouter>
  )
  return render(ui, { wrapper: queryClientWrapper() })
}

/** Does what the Issues card does after its save: writes the saved link
 * into the shared data through `update`. Stands in for the card so a test
 * can save Issues while the panel stays open, without the card's whole
 * discovery flow. */
function SaveIssuesProbe() {
  const { update } = useAppIntegrations()
  return (
    <button type="button" onClick={() => update((prev) => ({ ...prev, bindings: { ...prev.bindings, issueSource: ISSUES_ON_GITHUB } }))}>
      probe: save Issues
    </button>
  )
}

beforeEach(() => {
  apiMock.getIntegrations.mockReset()
  apiMock.updateIntegrations.mockReset()
})

describe('AppIntegrationsPanel — disabled-picker empty state', () => {
  it('renders the GitHub "not connected" copy when the workspace has no GitHub install', async () => {
    const res: AppIntegrationsResponse = {
      bindings: { github: null, slack: null, issueSource: null },
      github: { connected: false },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    }
    apiMock.getIntegrations.mockResolvedValue(res)

    renderPanel()

    // GitHub empty-state body appears once the fetch resolves.
    await waitFor(() => {
      expect(screen.getByText(/GitHub isn.t connected/i)).toBeInTheDocument()
    })
    // All three "Open Workspace Settings" links (GitHub, Slack, Issue
    // tracker) resolve to the same workspace-scoped Integrations settings URL.
    // The issue-tracker card used to hardcode a relative path that dropped the
    // workspace; a weaker "at least one link exists" check could not catch it.
    const settingsLinks = screen.getAllByRole('link', { name: /Open Workspace Settings/i })
    expect(settingsLinks).toHaveLength(3)
    for (const link of settingsLinks) {
      expect(link).toHaveAttribute('href', '/workspaces/ws-test/settings?tab=workspace.integrations')
    }
    // Issues, GitHub (native) and Notifications each say their system isn't
    // connected, in amber. Any CI needs no connection.
    expect(screen.getAllByText('Not connected')).toHaveLength(3)
    for (const badge of screen.getAllByText('Not connected')) expect(badge).toHaveClass('bg-amber-100')
    expect(screen.getByText('Available')).toBeInTheDocument()
    // The repo picker isn't rendered at all in the empty state (the
    // form section is hidden behind the empty-state callout).
    expect(screen.queryByRole('combobox', { name: /GitHub repository/i })).not.toBeInTheDocument()
  })

  it('renders the Slack form normally when only Slack is connected (independent provider state)', async () => {
    const res: AppIntegrationsResponse = {
      bindings: { github: null, slack: null, issueSource: null },
      github: { connected: false },
      slack: {
        connected: true,
        installId: 'si-1',
        teamName: 'acme',
        channels: [
          { id: 'C1', name: 'webapp-qa', isPrivate: false },
          { id: 'C2', name: 'release-team', isPrivate: false },
        ],
      },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    }
    apiMock.getIntegrations.mockResolvedValue(res)

    renderPanel()

    await waitFor(() => {
      // Slack form mounts — the channel picker is present and enabled.
      const picker = screen.getByRole('combobox', { name: /Slack default channel/i })
      expect(picker).toBeInTheDocument()
      expect(picker).not.toBeDisabled()
    })
    // GitHub side still shows the "not connected" empty state.
    expect(screen.getByText(/GitHub isn.t connected/i)).toBeInTheDocument()
  })
})

describe('AppIntegrationsPanel — populated forms', () => {
  it('surfaces the current bindings and lists the workspace repos + channels as picker options', async () => {
    const res: AppIntegrationsResponse = {
      bindings: {
        issueSource: null,
        github: {
          repoIdentifier: 'acme/webapp',
        },
        slack: {
          defaultChannelId: 'C1',
          defaultEventSubscriptions: ['run.failed', 'run.errored'],
        },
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
          {
            repoIdentifier: 'acme/admin',
            owner: 'acme',
            name: 'admin',
            htmlUrl: 'https://github.com/acme/admin',
          },
        ],
      },
      slack: {
        connected: true,
        installId: 'si-1',
        teamName: 'acme',
        channels: [
          { id: 'C1', name: 'webapp-qa', isPrivate: false },
          { id: 'C2', name: 'release-team', isPrivate: false },
        ],
      },
      issueTracker: { connections: [] },
      oversight: {
        github: [
          { variantId: 'v-prod', variantName: 'Production', count: 2 },
          { variantId: 'v-dev', variantName: 'Development', count: 0 },
        ],
        slack: [
          { variantId: 'v-prod', variantName: 'Production', count: 1 },
          { variantId: 'v-dev', variantName: 'Development', count: 0 },
        ],
      },
    }
    apiMock.getIntegrations.mockResolvedValue(res)

    renderPanel()

    await waitFor(() => {
      // GitHub picker shows the current repoIdentifier as the
      // selected option's label.
      expect(
        screen.getByRole('combobox', { name: /GitHub repository/i }),
      ).toHaveTextContent('acme/webapp')
    })
    // The redesign retired "Default branch for new rules" and "Post Check Run
    // on failure (app default)" — both inputs are gone from the GitHub
    // card. Pin their absence so a future re-introduction is loud.
    expect(screen.queryByLabelText(/Default branch for new rules/i)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/Post Check Run on failure/i)).not.toBeInTheDocument()
    // Linked badge appears on the GitHub card (and the Slack card too
    // since this fixture binds both). Friendly-label rename.
    expect(screen.getAllByText('● Linked')).toHaveLength(2)

    // Slack picker shows the channel name (with the # prefix the
    // option labels carry).
    expect(
      screen.getByRole('combobox', { name: /Slack default channel/i }),
    ).toHaveTextContent('webapp-qa')
    // Subscribed events checked — use the per-event checkbox id to
    // disambiguate from the help-text paragraph below each label
    // (which the accessible-name resolver also picks up).
    expect(document.getElementById('slack-event-run.failed')).toBeChecked()
    expect(document.getElementById('slack-event-run.errored')).toBeChecked()
    // Unsubscribed events unchecked.
    expect(document.getElementById('slack-event-run.completed')).not.toBeChecked()
    expect(document.getElementById('slack-event-run.cancelled')).not.toBeChecked()

    // The per-variant lists moved onto the variant rows. Each
    // card says where they went, and no variant row is left here.
    expect(screen.getByText(/Deployment rules are set for each variant/i)).toBeInTheDocument()
    expect(screen.getByText(/Notification overrides are set for each variant/i)).toBeInTheDocument()
    expect(screen.getByText(/The pipeline step is set up for each variant/i)).toBeInTheDocument()
    expect(screen.queryByText('Production')).not.toBeInTheDocument()
    expect(screen.queryByText(/2 rules/i)).not.toBeInTheDocument()
  })

  it('closes only the picker on Escape, keeping the panel and its unsaved edits open', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      bindings: { github: null, slack: null, issueSource: null },
      github: {
        connected: true,
        repos: [
          { repoIdentifier: 'acme/webapp', owner: 'acme', name: 'webapp', htmlUrl: '' },
          { repoIdentifier: 'acme/admin', owner: 'acme', name: 'admin', htmlUrl: '' },
        ],
      },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    } satisfies AppIntegrationsResponse)
    renderPanel()
    const picker = await screen.findByRole('combobox', { name: /GitHub repository/i })
    fireEvent.click(picker)
    fireEvent.keyDown(await screen.findByPlaceholderText('Search repos…'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
    expect(screen.getByTestId('app-integrations-panel')).toBeInTheDocument()
  })

  it('keeps Save enabled when the repo list failed to load (does not block on an empty picker)', async () => {
    // When the GitHub repo list fetch fails
    // transiently (`connected: true`, `repos: []`, `error: '...'`),
    // the picker correctly stays disabled (nothing to pick from) but
    // Save was ALSO disabled, trapping the operator. The fix gates
    // Save on the in-flight save state only.
    //
    // Now the two side fields that motivated this contract
    // (defaultBranch + postCheckRunOnFailureDefault) are gone — the
    // only mutable GitHub field is the repo picker itself, so a
    // transient picker outage no longer leaves much to save. The test
    // still pins the Save-enablement contract because re-introducing
    // a "block Save when picker is empty" coupling would still be
    // wrong (e.g. a future per-app field would face the same trap).
    const res: AppIntegrationsResponse = {
      bindings: {
        issueSource: null,
        github: { repoIdentifier: 'acme/webapp' },
        slack: null,
      },
      github: {
        connected: true,
        repos: [],
        error: 'Unable to fetch repositories from GitHub.',
      },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    }
    apiMock.getIntegrations.mockResolvedValue(res)

    renderPanel()

    await waitFor(() => {
      // Picker is disabled (nothing to pick).
      const picker = screen.getByRole('combobox', { name: /GitHub repository/i })
      expect(picker).toBeDisabled()
    })
    // The transient-error banner surfaces the upstream failure.
    expect(screen.getByText(/Unable to fetch repositories/i)).toBeInTheDocument()
    // GitHub Save remains ENABLED — the customer can still commit
    // edits to default branch / toggle without picking a fresh repo.
    // Find the GitHub (native) option's Save button via its section. The
    // option also renders a SearchableSelect (which is a button with
    // role=combobox), so filter on role+name to land on Save.
    const githubOption = screen.getByRole('region', { name: /GitHub \(native\)/ })
    const saveButtons = within(githubOption).getAllByRole('button', { name: 'Save' })
    expect(saveButtons.length).toBe(1)
    // The picker-empty-blocks-save bug would have made this `true`.
    expect(saveButtons[0]).not.toBeDisabled()
  })

  it('renders empty-state forms with "Not linked" badges when both providers are connected but the app has no binding yet', async () => {
    const res: AppIntegrationsResponse = {
      bindings: { github: null, slack: null, issueSource: null },
      github: {
        connected: true,
        repos: [
          {
            repoIdentifier: 'acme/webapp',
            owner: 'acme',
            name: 'webapp',
            htmlUrl: '',
          },
        ],
      },
      slack: {
        connected: true,
        installId: 'si-1',
        teamName: 'acme',
        channels: [{ id: 'C1', name: 'general', isPrivate: false }],
      },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    }
    apiMock.getIntegrations.mockResolvedValue(res)

    renderPanel()

    await waitFor(() => {
      // GitHub picker is mounted + enabled (workspace has repos).
      const picker = screen.getByRole('combobox', { name: /GitHub repository/i })
      expect(picker).toBeInTheDocument()
      expect(picker).not.toBeDisabled()
    })
    // Both cards surface "Not linked" since neither has a selection.
    // Friendly-label rename.
    expect(screen.getAllByText(/Not linked/i).length).toBe(2)
  })
})

describe('AppIntegrationsPanel — the tracker list failed to load', () => {
  it('passes the failure to the issue tracker card instead of letting it say nothing is connected', async () => {
    const listError = 'Unable to fetch the issue tracker list. Try again in a moment.'
    const res: AppIntegrationsResponse = {
      bindings: { github: null, slack: null, issueSource: null },
      github: { connected: false },
      slack: { connected: false },
      issueTracker: { connections: [], error: listError },
      oversight: { github: [], slack: [] },
    }
    apiMock.getIntegrations.mockResolvedValue(res)

    renderPanel()

    expect(await screen.findByText(listError)).toBeInTheDocument()
    expect(screen.queryByText(/No issue tracker is connected/i)).toBeNull()
  })
})

const REPOS = [
  { repoIdentifier: 'acme/webapp', owner: 'acme', name: 'webapp', htmlUrl: '' },
  { repoIdentifier: 'acme/admin', owner: 'acme', name: 'admin', htmlUrl: '' },
]
/** An Issues link on two GitHub Issues repositories: a repository's key is
 * its number and its name is its full name. */
const ISSUES_ON_GITHUB = {
  connectionId: 'c-gh', projectKeys: ['901', '902'], projectNames: { '901': 'acme/other', '902': 'acme/admin' },
  classificationScheme: 'label' as const,
}

describe('AppIntegrationsPanel — cards named by their job', () => {
  it('shows Issues, CI integration and Notifications, in that order, each with its job line', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      bindings: { github: null, slack: null, issueSource: null },
      github: { connected: true, repos: REPOS },
      slack: { connected: true, installId: 'si-1', teamName: 'Acme', channels: [] },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    } satisfies AppIntegrationsResponse)
    renderPanel()
    const panel = await screen.findByTestId('app-integrations-panel')
    const titles = within(panel).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    expect(titles).toEqual(['Issues', 'CI integration', 'Notifications'])
    expect(screen.getByText(/Reads this app’s issues so OttoTester can suggest tests from them/)).toBeInTheDocument()
    expect(screen.getByText(/Hooks OttoTester into how you ship code/)).toBeInTheDocument()
    expect(screen.getByText(/Posts run results to a channel/)).toBeInTheDocument()
    // Notifications names its system on a Connection line.
    const notifications = screen.getByRole('region', { name: 'Notifications' })
    expect(within(notifications).getByText('Slack')).toBeInTheDocument()
    expect(within(notifications).getByText('Acme')).toBeInTheDocument()
  })

  it('holds both CI options in one card, each with its own status', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      bindings: { github: { repoIdentifier: 'acme/webapp' }, slack: null, issueSource: null },
      github: { connected: true, repos: REPOS },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    } satisfies AppIntegrationsResponse)
    renderPanel()
    const ci = await screen.findByRole('region', { name: 'CI integration' })
    const native = within(ci).getByRole('region', { name: /GitHub \(native\) · no code changes/ })
    const anyCi = within(ci).getByRole('region', { name: /Any CI · copy a step/ })
    expect(within(native).getByText('● Linked')).toHaveClass('bg-green-100')
    expect(within(native).getByRole('combobox', { name: 'GitHub repository' })).toHaveTextContent('acme/webapp')
    expect(within(native).getByText('The repository whose deployments start test runs.')).toBeInTheDocument()
    expect(within(anyCi).getByText('Available')).toHaveClass('bg-muted')
  })
})

describe('AppIntegrationsPanel — the repository is picked once', () => {
  it('starts the GitHub (native) picker on the first Issues repository the install can see, and saves it only on Save', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      bindings: { github: null, slack: null, issueSource: ISSUES_ON_GITHUB },
      github: { connected: true, repos: REPOS },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    } satisfies AppIntegrationsResponse)
    apiMock.updateIntegrations.mockResolvedValue({ bindings: { github: { repoIdentifier: 'acme/admin' }, slack: null, issueSource: ISSUES_ON_GITHUB } })
    renderPanel()
    const native = await screen.findByRole('region', { name: /GitHub \(native\)/ })
    // acme/other isn't in the install's list, so the first one it can see.
    expect(within(native).getByRole('combobox', { name: 'GitHub repository' })).toHaveTextContent('acme/admin')
    expect(within(native).getByText('Not linked')).toBeInTheDocument()
    expect(apiMock.updateIntegrations).not.toHaveBeenCalled()
    fireEvent.click(within(native).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(apiMock.updateIntegrations).toHaveBeenCalledWith('app-1', { github: { repoIdentifier: 'acme/admin' } }))
  })

  it('fills the empty GitHub (native) picker as soon as Issues is saved, with the panel still open', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      bindings: { github: null, slack: null, issueSource: null },
      github: { connected: true, repos: REPOS },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    } satisfies AppIntegrationsResponse)
    renderPanel(<SaveIssuesProbe />)
    const native = await screen.findByRole('region', { name: /GitHub \(native\)/ })
    const picker = within(native).getByRole('combobox', { name: 'GitHub repository' })
    expect(picker).not.toHaveTextContent('acme/admin')
    // What the Issues card's save does: write its saved link to the shared data.
    // An open dialog hides the page behind it from screen readers (React
    // Aria sets aria-hidden on everything outside it), so this looks there.
    fireEvent.click(screen.getByRole('button', { name: 'probe: save Issues', hidden: true }))
    await waitFor(() => expect(picker).toHaveTextContent('acme/admin'))
    expect(within(native).getByText('Not linked')).toBeInTheDocument()
    expect(apiMock.updateIntegrations).not.toHaveBeenCalled()
  })

  it('keeps a repository the admin picked by hand when Issues is saved afterwards', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      bindings: { github: null, slack: null, issueSource: null },
      github: { connected: true, repos: REPOS },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    } satisfies AppIntegrationsResponse)
    renderPanel(<SaveIssuesProbe />)
    const native = await screen.findByRole('region', { name: /GitHub \(native\)/ })
    const picker = within(native).getByRole('combobox', { name: 'GitHub repository' })
    fireEvent.click(picker)
    // An option picks on mouse-down, before the search box loses focus.
    fireEvent.mouseDown(within(await screen.findByRole('option', { name: 'acme/webapp' })).getByRole('button'))
    expect(picker).toHaveTextContent('acme/webapp')
    // An open dialog hides the page behind it from screen readers (React
    // Aria sets aria-hidden on everything outside it), so this looks there.
    fireEvent.click(screen.getByRole('button', { name: 'probe: save Issues', hidden: true }))
    await act(async () => { await Promise.resolve() })
    expect(picker).toHaveTextContent('acme/webapp')
  })

  it('never replaces a saved GitHub (native) repository with the Issues one', async () => {
    apiMock.getIntegrations.mockResolvedValue({
      bindings: { github: { repoIdentifier: 'acme/webapp' }, slack: null, issueSource: ISSUES_ON_GITHUB },
      github: { connected: true, repos: REPOS },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    } satisfies AppIntegrationsResponse)
    renderPanel()
    const native = await screen.findByRole('region', { name: /GitHub \(native\)/ })
    expect(within(native).getByRole('combobox', { name: 'GitHub repository' })).toHaveTextContent('acme/webapp')
  })

  it('suggests nothing when no Issues repository is in the install\'s list', () => {
    expect(suggestedGitHubRepo({
      bindings: { github: null, slack: null, issueSource: { ...ISSUES_ON_GITHUB, projectNames: { '901': 'acme/other' }, projectKeys: ['901'] } },
      github: { connected: true, repos: REPOS },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    })).toBeUndefined()
    expect(suggestedGitHubRepo({
      bindings: { github: null, slack: null, issueSource: ISSUES_ON_GITHUB },
      github: { connected: false },
      slack: { connected: false },
      issueTracker: { connections: [] },
      oversight: { github: [], slack: [] },
    })).toBeUndefined()
  })
})
