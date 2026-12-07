/**
 * `IssueTrackerCard`. Covers the two states + the typed
 * connect result: the descriptor-driven connect form, a successful connect
 * reloading into the connected block, a failed connect surfacing the typed
 * reason (and NOT persisting), and the connected block's details.
 */
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { GitHubInstallationAccount } from '@/lib/api'
import { closeLayerWithEscape } from '@/__tests__/popupLayer'

const api = {
  list: vi.fn(),
  listProviders: vi.fn(),
  connect: vi.fn(),
  validate: vi.fn(),
  updateCredentials: vi.fn(),
  delete: vi.fn(),
  listProjects: vi.fn(),
  switchToApp: vi.fn(),
}
const install = { getDetails: vi.fn() }

vi.mock('@/lib/api', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@/lib/api')),
  issueTrackersAPI: api,
  githubInstallationAPI: install,
}))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

const { IssueTrackerCard } = await import('@/pages/WorkspaceSettings/IssueTrackerCard')
const { invalidateTrackerDescriptors } = await import('@/hooks/useTrackerDescriptors')

const DESCRIPTOR = {
  provider: 'jira',
  displayName: 'Jira',
  logoKey: 'jira',
  projectNoun: 'project',
  issueTypeNoun: 'issue type',
  filterLanguage: 'jql',
  capabilities: { inboundIssues: true },
  classificationScheme: 'issueType',
  credentialSchema: [
    { key: 'baseUrl', label: 'Base URL' },
    { key: 'email', label: 'Email' },
    { key: 'token', label: 'API token', secret: true },
  ],
  pagination: 'cursor',
}

const CONNECTION = {
  id: 'c-1',
  provider: 'jira',
  providerConfig: { baseUrl: 'https://acme.atlassian.net', email: 'ci@acme.com' },
  hasSecret: true,
  lastValidatedAt: '2026-07-22T12:00:00.000Z',
  createdAt: '2026-07-20T00:00:00.000Z',
  updatedAt: '2026-07-22T12:00:00.000Z',
}

/** The page's install parts, as stubs the tests can see. `lookup` is the
 * page's one lookup of the install: present on acme-co, able to write
 * issues, unless a test says otherwise. */
function makeSlot(lookup: Partial<{
  status: 'none' | 'loading' | 'present' | 'gone' | 'unknown'
  account: GitHubInstallationAccount | null
  issuesPermission: string | null
}> = {}, extra: { issueWritesWanted?: boolean | null } = {}) {
  return {
    ...extra,
    lookup: {
      status: 'present' as const,
      account: { login: 'acme-co', avatarUrl: '', type: 'Organization' } as GitHubInstallationAccount,
      issuesPermission: 'write',
      refresh: vi.fn(),
      ...lookup,
    },
    repositories: <div data-testid="slot-repositories">repositories</div>,
    usedBy: <div data-testid="slot-used-by">used by apps</div>,
    menuItems: [{ key: 'reauthorize', label: 'Re-authorize / refresh access', onClick: vi.fn() }],
    installLine: 'Organization · Installation #7',
    installOnlyAbility: 'Post checks on pull requests',
    installPurpose: 'posting checks on pull requests',
    disconnectAll: vi.fn(async () => {}),
    install: vi.fn(),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  invalidateTrackerDescriptors()
  api.listProviders.mockResolvedValue([DESCRIPTOR])
})


/** Open every closed card, as a person clicks a card's header to see its
 * body. A closed card's body is hidden, so its buttons can't be reached. */
function openCards(): void {
  for (const header of Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="provider-card-"] h3 > button[aria-expanded="false"]'))) {
    fireEvent.click(header)
  }
}

describe('IssueTrackerCard — not connected', () => {
  it('renders as a provider card with a centered "Connect Jira" CTA (matching GitHub/Slack)', async () => {
    api.list.mockResolvedValue([])
    render(<IssueTrackerCard />)
    // The card is now the shared collapsible provider shell (not a bare
    // "Issue tracker" heading) — same primitive as the GitHub/Slack cards.
    expect(await screen.findByTestId('provider-card-jira')).toBeInTheDocument()
    // Centered CTA, not an inline form: fields are behind the button.
    expect(screen.getByRole('button', { name: /connect jira/i })).toBeInTheDocument()
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument()
  })

  it('opens the descriptor-driven connect dialog from the CTA (no hard-coded fields)', async () => {
    api.list.mockResolvedValue([])
    render(<IssueTrackerCard />)
    fireEvent.click(await screen.findByRole('button', { name: /connect jira/i }))
    expect(await screen.findByLabelText('Base URL')).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByLabelText('API token')).toBeInTheDocument()
    // API token is a secret field → password input.
    expect(screen.getByLabelText('API token')).toHaveAttribute('type', 'password')
  })

  it('connects with the entered credentials and reloads into the connected state', async () => {
    api.list.mockResolvedValueOnce([]).mockResolvedValueOnce([CONNECTION])
    api.connect.mockResolvedValue({ ok: true, connection: CONNECTION })
    render(<IssueTrackerCard />)

    fireEvent.click(await screen.findByRole('button', { name: /connect jira/i }))
    fireEvent.change(await screen.findByLabelText('Base URL'), { target: { value: 'https://acme.atlassian.net' } })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ci@acme.com' } })
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'tok' } })
    // The dialog's submit button is exactly "Connect" (the CTA is "Connect Jira").
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    await waitFor(() =>
      expect(api.connect).toHaveBeenCalledWith({
        provider: 'jira',
        credentials: { baseUrl: 'https://acme.atlassian.net', email: 'ci@acme.com', token: 'tok' },
      }),
    )
    // Reloaded into the connected block (subtitle shows the base URL).
    expect(await screen.findByText('https://acme.atlassian.net')).toBeInTheDocument()
  })

  it('shows the typed reason on a failed connect and does not reload', async () => {
    api.list.mockResolvedValue([])
    api.connect.mockResolvedValue({
      ok: false,
      validation: { ok: false, reason: 'invalid_credentials', message: 'Jira rejected the email or API token.' },
    })
    render(<IssueTrackerCard />)

    fireEvent.click(await screen.findByRole('button', { name: /connect jira/i }))
    fireEvent.change(await screen.findByLabelText('Base URL'), { target: { value: 'https://x' } })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@b.c' } })
    fireEvent.change(screen.getByLabelText('API token'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByText('Jira rejected the email or API token.')).toBeInTheDocument()
    // list called once (initial load only) — no reload after a failed connect.
    expect(api.list).toHaveBeenCalledTimes(1)
  })
  // The page behind an open dialog is hidden from screen readers, so a
  // request that fails outright shows its reason in the dialog, which
  // stays open.
  it('shows why a connect request failed in the dialog', async () => {
    api.list.mockResolvedValue([])
    api.connect.mockRejectedValue(new Error('Network error'))
    render(<IssueTrackerCard />)

    fireEvent.click(await screen.findByRole('button', { name: /connect jira/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' })
    fireEvent.change(within(dialog).getByLabelText('Base URL'), { target: { value: 'https://x' } })
    fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'a@b.c' } })
    fireEvent.change(within(dialog).getByLabelText('API token'), { target: { value: 'tok' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Network error')
  })
})

describe('IssueTrackerCard — connected', () => {
  it('renders the base URL, sign-in identity, and last-checked time', async () => {
    api.list.mockResolvedValue([CONNECTION])
    render(<IssueTrackerCard />)
    expect(await screen.findByText('https://acme.atlassian.net')).toBeInTheDocument()
    expect(screen.getByText(/Signed in as ci@acme\.com/)).toBeInTheDocument()
    expect(screen.getByText(/Last checked:/)).toBeInTheDocument()
  })
})

describe('IssueTrackerCard — connected actions (kebab)', () => {
  async function openKebab() {
    openCards()
    fireEvent.click(await screen.findByRole('button', { name: /more actions/i }))
  }

  it('Test connection re-validates the stored connection and shows the result', async () => {
    api.list.mockResolvedValue([CONNECTION])
    api.validate.mockResolvedValue({ ok: true })
    render(<IssueTrackerCard />)
    await screen.findByText('https://acme.atlassian.net')

    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: /test connection/i }))

    await waitFor(() => expect(api.validate).toHaveBeenCalledWith('c-1'))
    expect(await screen.findByText(/the credentials work/i)).toBeInTheDocument()
  })

  it('Disconnect deletes the connection and returns to the connect CTA', async () => {
    api.list.mockResolvedValueOnce([CONNECTION]).mockResolvedValueOnce([])
    api.delete.mockResolvedValue(undefined)
    render(<IssueTrackerCard />)
    await screen.findByText('https://acme.atlassian.net')

    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: /disconnect/i }))
    // Confirm dialog → confirm button (the menu item has closed).
    fireEvent.click(await screen.findByRole('button', { name: /^disconnect$/i }))

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('c-1'))
    // Back to the not-connected state — the centered CTA, not an inline form.
    expect(await screen.findByRole('button', { name: /connect jira/i })).toBeInTheDocument()
  })

  it('Disconnect says, before it goes, that an app importing from it must pick another source first', async () => {
    api.list.mockResolvedValue([CONNECTION])
    render(<IssueTrackerCard />)
    openCards()
    await screen.findByText('https://acme.atlassian.net')
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: /disconnect/i }))
    const dialog = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'))
    expect(dialog).toHaveTextContent('An app that imports issues from it must pick another source first.')
    expect(dialog).not.toHaveTextContent('will show as disconnected')
  })

  it('a refused Disconnect closes the dialog and shows the reason, naming the apps, and keeps the connection', async () => {
    const reason = "Can't disconnect Jira: Demo Shop and Docs Site import issues from it. Pick another source for those apps first."
    api.list.mockResolvedValue([CONNECTION])
    api.delete.mockRejectedValue(new Error(reason))
    render(<IssueTrackerCard />)
    await screen.findByText('https://acme.atlassian.net')
    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: /disconnect/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^disconnect$/i }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(reason))
    expect(screen.queryByRole('button', { name: /^disconnect$/i })).toBeNull()
    expect(screen.getByText('https://acme.atlassian.net')).toBeInTheDocument()
  })

  it('Update credentials rotates the token via the dialog', async () => {
    api.list.mockResolvedValue([CONNECTION])
    api.updateCredentials.mockResolvedValue({ ok: true, connection: CONNECTION })
    render(<IssueTrackerCard />)
    await screen.findByText('https://acme.atlassian.net')

    openCards()
    await openKebab()
    fireEvent.click(await screen.findByRole('menuitem', { name: /update credentials/i }))

    // Dialog: base URL / email pre-filled, token blank. Enter a new token.
    fireEvent.change(await screen.findByLabelText('API token'), { target: { value: 'rotated' } })
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    await waitFor(() =>
      expect(api.updateCredentials).toHaveBeenCalledWith(
        'c-1',
        expect.objectContaining({
          token: 'rotated',
          baseUrl: 'https://acme.atlassian.net',
          email: 'ci@acme.com',
        }),
      ),
    )
  })
})

describe('IssueTrackerCard — the tracker descriptions fail to load', () => {
  it('keeps the connection reading as connected and offers a retry that recovers', async () => {
    api.list.mockResolvedValue([CONNECTION])
    api.listProviders.mockRejectedValueOnce(new Error('boom')).mockResolvedValue([DESCRIPTOR])
    render(<IssueTrackerCard />)
    expect(await screen.findByText(/Couldn.t load the issue-tracker details/)).toBeInTheDocument()
    expect(screen.getByText(/^Connected/)).toBeInTheDocument()
    expect(screen.queryByText(/No issue-tracker providers are available/)).toBeNull()
    openCards()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText(/Couldn.t load the issue-tracker details/)).toBeNull())
    expect(api.listProviders).toHaveBeenCalledTimes(2)
  })
})

describe('IssueTrackerCard — GitHub Issues, signed in through the GitHub App', () => {
  const GITHUB = {
    provider: 'github',
    displayName: 'GitHub',
    connectionName: 'GitHub Issues',
    logoKey: 'github',
    projectNoun: 'repository',
    issueTypeNoun: 'label',
    credentialSource: 'workspace-github-app',
    strictFieldPrefix: 'section:',
    capabilities: { inboundIssues: true },
    classificationScheme: 'label',
    credentialSchema: [],
    pagination: 'cursor',
  }
  const GH_CONNECTION = {
    id: 'c-gh',
    provider: 'github',
    providerConfig: { account: 'acme-co' },
    hasSecret: false,
    lastValidatedAt: '2026-10-24T15:12:00.000Z',
    createdAt: '2026-10-24T15:12:00.000Z',
    updatedAt: '2026-10-24T15:12:00.000Z',
  }
  const INSTALL = { installationId: 42 }

  beforeEach(() => {
    api.listProviders.mockResolvedValue([DESCRIPTOR, GITHUB])
    install.getDetails.mockResolvedValue({ account: { login: 'acme-co', avatarUrl: '', type: 'Organization' }, repositories: [], permissions: { issues: 'write' } })
    api.listProjects.mockResolvedValue(Array.from({ length: 14 }, (_, i) => ({ id: String(i), key: String(i), name: `acme-co/r${i}` })))
  })

  it('shows one card per tracker: Jira, then GitHub Issues', async () => {
    api.list.mockResolvedValue([])
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
    const jira = await screen.findByTestId('provider-card-jira')
    const github = screen.getByTestId('provider-card-github issues')
    expect(jira.compareDocumentPosition(github) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('1 · App installed: connects with nothing to type', async () => {
    api.list.mockResolvedValueOnce([]).mockResolvedValue([GH_CONNECTION])
    api.connect.mockResolvedValue({ ok: true, connection: GH_CONNECTION })
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
    expect(await screen.findByText('Connect GitHub Issues to pull issues into coverage')).toBeInTheDocument()
    expect(await screen.findByText('acme-co')).toBeInTheDocument()
    expect(screen.getByText(/There’s no token to store\. Each app then picks which repositories to pull from\./)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub Issues' }))
    await waitFor(() => expect(api.connect).toHaveBeenCalledWith({ provider: 'github', credentials: {} }))
    // No dialog: straight to the connected block.
    expect(await screen.findByText('Through the GitHub App on acme-co')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('2 · App not installed: says the install comes first and cannot connect', async () => {
    api.list.mockResolvedValue([])
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} />)
    expect(await screen.findByText('Install the GitHub App first')).toBeInTheDocument()
    expect(screen.getByText(/GitHub Issues uses the same GitHub App as test runs\. Install the GitHub App on this workspace first/)).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByRole('button', { name: 'Connect GitHub Issues' })).toBeDisabled()
  })

  it("3 · App can't read issues: links to the install's settings on GitHub", async () => {
    api.list.mockResolvedValue([])
    api.connect.mockResolvedValue({
      ok: false,
      validation: { ok: false, reason: 'missing_permission', message: "The GitHub App can't read issues." },
    })
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
    await screen.findByText('acme-co')
    fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub Issues' }))
    expect(await screen.findByText(/The GitHub App on acme-co doesn’t have permission to read issues\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Approve the new permission on GitHub' }))
      .toHaveAttribute('href', 'https://github.com/organizations/acme-co/settings/installations/42')
    expect(api.list).toHaveBeenCalledTimes(1)
  })

  it('names the account the install is on now, not the one saved when it connected', async () => {
    api.list.mockResolvedValue([{ ...GH_CONNECTION, providerConfig: { ...GH_CONNECTION.providerConfig, account: 'old-co' } }])
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
    expect(await screen.findByText('Connected · acme-co')).toBeInTheDocument()
    expect(screen.getByText('Through the GitHub App on acme-co')).toBeInTheDocument()
    expect(screen.queryByText(/old-co/)).toBeNull()
  })

  it("says when the App can read issues but not write them, with where to approve it", async () => {
    install.getDetails.mockResolvedValue({ account: { login: 'acme-co', avatarUrl: '', type: 'Organization' }, repositories: [], permissions: { issues: 'read' } })
    api.list.mockResolvedValue([GH_CONNECTION])
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
    expect(await screen.findByText(/The GitHub App needs permission to write issues, so failed tests can't open issues yet\./)).toBeInTheDocument()
    openCards()
    expect(screen.getByRole('link', { name: 'Approve the new permission on GitHub' }))
      .toHaveAttribute('href', 'https://github.com/organizations/acme-co/settings/installations/42')
  })

  it('clears the write message by itself once the org approves, checking once a minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const details = (issues: string) => ({ account: { login: 'acme-co', avatarUrl: '', type: 'Organization' }, repositories: [], permissions: { issues } })
      install.getDetails.mockResolvedValueOnce(details('read')).mockResolvedValue(details('write'))
      api.list.mockResolvedValue([GH_CONNECTION])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
      expect(await screen.findByText(/needs permission to write issues/)).toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      await waitFor(() => expect(screen.queryByText(/needs permission to write issues/)).toBeNull())
      expect(install.getDetails).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('says nothing about writing once the App can write issues', async () => {
    api.list.mockResolvedValue([GH_CONNECTION])
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
    expect(await screen.findByText('Connected · acme-co')).toBeInTheDocument()
    await screen.findByText('Can read issues in 14 repositories')
    expect(screen.queryByText(/needs permission to write issues/)).toBeNull()
  })

  it('4 · Connected: says what it can read, and has no credentials to update', async () => {
    api.list.mockResolvedValue([GH_CONNECTION])
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
    expect(await screen.findByText('Connected · acme-co')).toBeInTheDocument()
    expect(screen.getByText('Through the GitHub App on acme-co')).toBeInTheDocument()
    expect(await screen.findByText('Can read issues in 14 repositories')).toBeInTheDocument()
    openCards()
    fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
    expect(await screen.findByRole('menuitem', { name: /test connection/i })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /disconnect/i })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /update credentials/i })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: /disconnect/i }))
    expect(await screen.findByText(/The GitHub App stays installed\./)).toBeInTheDocument()
  })

  it('5 · App removed later: sync is paused and the card says how to fix it', async () => {
    api.list.mockResolvedValue([GH_CONNECTION])
    render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} />)
    expect(await screen.findByText('GitHub App not installed')).toBeInTheDocument()
    expect(screen.getByText('App not installed')).toHaveClass('rounded-full', 'bg-amber-100')
    expect(screen.getByText('Was using the GitHub App on acme-co')).toBeInTheDocument()
    expect(screen.getByText(/The GitHub App was removed from acme-co, so sync is paused\./)).toBeInTheDocument()
    expect(screen.getByText(/Install it again on this workspace/)).toBeInTheDocument()
    expect(screen.getByText(/Nothing else needs to change; the next sync picks it up\./)).toBeInTheDocument()
    expect(api.listProjects).not.toHaveBeenCalled()
  })

  describe('with a choice of the GitHub App or a personal token', () => {
    const BOTH = { ...GITHUB, credentialSchema: [{ key: 'token', label: 'Personal token', secret: true }] }
    const TOKEN_CONNECTION = { ...GH_CONNECTION, providerConfig: { account: 'mlee' }, hasSecret: true, signIn: 'token' }

    beforeEach(() => {
      api.listProviders.mockResolvedValue([DESCRIPTOR, BOTH])
    })

    it('offers both, with the App picked and marked recommended', async () => {
      api.list.mockResolvedValue([])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
      const app = await screen.findByRole('radio', { name: /GitHub App/ })
      const token = screen.getByRole('radio', { name: /Personal token/ })
      expect(app).toBeChecked()
      expect(token).not.toBeChecked()
      // A tag on the option: a plain span, not something to press.
      expect(screen.getByText('Recommended').tagName).toBe('SPAN')
      expect(screen.getByText(/isn’t tied to one person/)).toBeInTheDocument()
      expect(screen.getByText(/stops working if you leave or the token expires/)).toBeInTheDocument()
    })

    it('connects through the App, saying so', async () => {
      api.list.mockResolvedValueOnce([]).mockResolvedValue([{ ...GH_CONNECTION, signIn: 'app' }])
      api.connect.mockResolvedValue({ ok: true, connection: GH_CONNECTION })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Connect GitHub Issues' }))
      await waitFor(() => expect(api.connect).toHaveBeenCalledWith({ provider: 'github', signIn: 'app', credentials: {} }))
      expect(await screen.findByText('Through the GitHub App on acme-co')).toBeInTheDocument()
    })

    it('with no App installed, the App choice installs it right here', async () => {
      api.list.mockResolvedValue([])
      const slot = makeSlot()
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={slot} />)
      const button = await screen.findByRole('button', { name: 'Install the GitHub App' })
      expect(button).toBeEnabled()
      fireEvent.click(button)
      expect(slot.install).toHaveBeenCalledTimes(1)
    })

    it('connects with a personal token, and shows the reason when it is refused', async () => {
      api.list.mockResolvedValue([])
      api.connect.mockResolvedValueOnce({
        ok: false,
        validation: { ok: false, reason: 'missing_permission', message: "That token can't read issues." },
      })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} />)
      fireEvent.click(await screen.findByRole('radio', { name: /Personal token/ }))
      expect(screen.getByText(/A token belongs to one person\./)).toBeInTheDocument()
      const connect = screen.getByRole('button', { name: 'Connect with this token' })
      expect(connect).toBeDisabled()
      fireEvent.change(screen.getByLabelText('Personal token'), { target: { value: '  ghp_abc  ' } })
      fireEvent.click(connect)
      await waitFor(() => expect(api.connect).toHaveBeenCalledWith({ provider: 'github', signIn: 'token', credentials: { token: 'ghp_abc' } }))
      expect(await screen.findByText("That token can't read issues.")).toBeInTheDocument()
      expect(api.list).toHaveBeenCalledTimes(1)
    })

    openCards()
    it('a token connection says whose it is, warns, and offers to switch to the App', async () => {
      api.list.mockResolvedValue([TOKEN_CONNECTION])
      api.switchToApp.mockResolvedValue({ ok: true, connection: { ...GH_CONNECTION, signIn: 'app' } })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
      expect(await screen.findByText('Connected · token from mlee')).toBeInTheDocument()
      expect(screen.getByText('Personal token from mlee')).toBeInTheDocument()
      expect(await screen.findByText('Can read issues in 14 repositories')).toBeInTheDocument()
      expect(screen.getByText(/If mlee leaves or the token expires, OttoTester stops reading issues\./)).toBeInTheDocument()
      openCards()
      fireEvent.click(screen.getByRole('button', { name: 'Switch to the GitHub App' }))
      await waitFor(() => expect(api.switchToApp).toHaveBeenCalledWith('c-gh'))
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      expect(await screen.findByRole('menuitem', { name: /replace token/i })).toBeInTheDocument()
    })

    it('a token connection with no App installed points at installing it first', async () => {
      api.list.mockResolvedValue([TOKEN_CONNECTION])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} />)
      expect(await screen.findByText('To switch, install the GitHub App on this workspace first.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Switch to the GitHub App' })).toBeNull()
      // A token connection is not an App connection whose install was removed.
      expect(screen.queryByText('GitHub App not installed')).toBeNull()
    })

    openCards()
    it("after disconnecting the App and connecting a token, names the token's owner, not the App's account", async () => {
      api.list.mockResolvedValueOnce([{ ...GH_CONNECTION, signIn: 'app' }]).mockResolvedValueOnce([]).mockResolvedValue([TOKEN_CONNECTION])
      api.delete.mockResolvedValue(undefined)
      api.connect.mockResolvedValue({ ok: true, connection: TOKEN_CONNECTION })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
      expect(await screen.findByText('Through the GitHub App on acme-co')).toBeInTheDocument()
      openCards()
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      fireEvent.click(await screen.findByRole('menuitem', { name: /disconnect/i }))
      fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
      fireEvent.click(await screen.findByRole('radio', { name: /Personal token/ }))
      fireEvent.change(screen.getByLabelText('Personal token'), { target: { value: 'ghp_abc' } })
      fireEvent.click(screen.getByRole('button', { name: 'Connect with this token' }))
      expect(await screen.findByText('Personal token from mlee')).toBeInTheDocument()
      expect(screen.getByText('Connected · token from mlee')).toBeInTheDocument()
      expect(screen.queryByText(/acme-co/)).toBeNull()
    })

    openCards()
    it('after switching to the App, counts the App’s repositories, not the token’s', async () => {
      api.list.mockResolvedValueOnce([TOKEN_CONNECTION]).mockResolvedValue([
        { ...GH_CONNECTION, signIn: 'app', updatedAt: '2026-10-25T10:00:00.000Z' },
      ])
      api.listProjects.mockReset()
      api.listProjects
        .mockResolvedValueOnce(Array.from({ length: 14 }, (_, i) => ({ id: String(i), key: String(i), name: `r${i}` })))
        .mockResolvedValue([{ id: '1', key: '1', name: 'acme-co/web' }, { id: '2', key: '2', name: 'acme-co/api' }])
      api.switchToApp.mockResolvedValue({ ok: true, connection: GH_CONNECTION })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
      expect(await screen.findByText('Can read issues in 14 repositories')).toBeInTheDocument()
      openCards()
      fireEvent.click(screen.getByRole('button', { name: 'Switch to the GitHub App' }))
      expect(await screen.findByText('Can read issues in 2 repositories')).toBeInTheDocument()
      expect(screen.queryByText('Can read issues in 14 repositories')).toBeNull()
    })

    openCards()
    it('a refused switch says why and changes nothing', async () => {
      api.list.mockResolvedValue([TOKEN_CONNECTION])
      api.switchToApp.mockResolvedValue({ ok: false, validation: { ok: false, reason: 'missing_permission', message: "The GitHub App can't read issues." } })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} />)
      await screen.findByText('Personal token from mlee')
      openCards()
      fireEvent.click(await screen.findByRole('button', { name: 'Switch to the GitHub App' }))
      expect(await screen.findByText("The GitHub App can't read issues.")).toBeInTheDocument()
      expect(api.list).toHaveBeenCalledTimes(1)
    })
  })

  describe('as the one GitHub card (the page passes the install)', () => {
    const BOTH = { ...GITHUB, credentialSchema: [{ key: 'token', label: 'Personal token', secret: true }] }
    const TOKEN_CONNECTION = { ...GH_CONNECTION, providerConfig: { account: 'mlee' }, hasSecret: true, signIn: 'token' }
    const APP_CONNECTION = { ...GH_CONNECTION, signIn: 'app' }
    // Opens the card first: a connected card starts closed.
    const abilities = () => {
      openCards()
      return screen.getByRole('list', { name: 'What OttoTester can do' })
    }

    beforeEach(() => {
      api.listProviders.mockResolvedValue([DESCRIPTOR, BOTH])
      api.validate.mockResolvedValue({ ok: true })
    })

    it('is titled GitHub and says what the connection is for', async () => {
      api.list.mockResolvedValue([])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={makeSlot({ status: 'none', account: null })} />)
      expect(await screen.findByTestId('provider-card-github')).toBeInTheDocument()
      expect(screen.queryByTestId('provider-card-github issues')).toBeNull()
      expect(screen.getByText('Connect OttoTester to GitHub')).toBeInTheDocument()
      expect(screen.getByText(/Used for posting checks on pull requests, and for reading and opening issues\./)).toBeInTheDocument()
      expect(screen.getByText(/Only the App can post checks on pull requests\./)).toBeInTheDocument()
    })

    it('reads the install only from the page, never asking again itself', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot()} />)
      await screen.findByText('Connected · GitHub App on acme-co')
      expect(install.getDetails).not.toHaveBeenCalled()
    })

    openCards()
    it('connected through the App: the install, all three abilities, and the apps using it', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot()} />)
      expect(await screen.findByText('Connected · GitHub App on acme-co')).toBeInTheDocument()
      expect(screen.getByText('GitHub App on acme-co · Organization · Installation #7')).toBeInTheDocument()
      expect(screen.getByTestId('slot-repositories')).toBeInTheDocument()
      expect(screen.getByTestId('slot-used-by')).toBeInTheDocument()
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Available: Read issues for coverage'))
      expect(abilities()).toHaveTextContent('Available: Post checks on pull requests')
      expect(abilities()).toHaveTextContent('Available: Open issues when a test fails')
      expect(api.validate).toHaveBeenCalledWith('c-gh')
    })

    openCards()
    it("the App's Disconnect removes the install too, through the page", async () => {
      api.list.mockResolvedValueOnce([APP_CONNECTION]).mockResolvedValue([])
      const slot = makeSlot()
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={slot} />)
      await screen.findByText('Connected · GitHub App on acme-co')
      openCards()
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      expect(await screen.findByRole('menuitem', { name: /re-authorize/i })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('menuitem', { name: /disconnect/i }))
      expect(await screen.findByText(/OttoTester stops posting checks on pull requests and stops reading and opening issues\./)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(slot.disconnectAll).toHaveBeenCalledTimes(1))
      expect(api.delete).not.toHaveBeenCalled()
    })

    openCards()
    it("the App's Disconnect says an app importing through it must move first, and shows a refusal", async () => {
      const reason = "Can't disconnect GitHub Issues: Demo Shop imports issues from it. Pick another source for that app first."
      api.list.mockResolvedValue([APP_CONNECTION])
      const slot = makeSlot()
      slot.disconnectAll.mockRejectedValue(new Error(reason))
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={slot} />)
      await screen.findByText('Connected · GitHub App on acme-co')
      openCards()
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      fireEvent.click(await screen.findByRole('menuitem', { name: /disconnect/i }))
      expect(await screen.findByText(/An app that imports issues through it must pick another source first\./)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(reason))
      expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()
    })

    openCards()
    it('writing: not available without the permission, checking while asked, not checked when GitHub can’t be asked', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])

      const first = render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ issuesPermission: 'read' })} />)
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Not available: Open issues when a test fails'))
      first.unmount()

      const second = render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ status: 'loading', issuesPermission: null })} />)
      await waitFor(() => expect(abilities()).toHaveTextContent('Checking: Open issues when a test fails: checking…'))
      second.unmount()

      // An earlier answer said read-only; the refresh then failed. That
      // earlier answer is not current, so it is not checked.
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ status: 'unknown', issuesPermission: 'read' })} />)
      await waitFor(() => expect(abilities()).toHaveTextContent('Not checked: Open issues when a test fails: not checked, because GitHub couldn’t be asked.'))
      expect(abilities()).toHaveTextContent('Not checked: Post checks on pull requests: not checked')
      expect(abilities()).toHaveTextContent('Not checked: Read issues for coverage: not checked')
    })

    openCards()
    it('asks for write access only when some app opens issues for failed tests', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      const notice = /needs permission to write issues/

      // Read-only, and no app opens issues: reading is all that's needed.
      const none = render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ issuesPermission: 'read' }, { issueWritesWanted: false })} />)
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Not available: Open issues when a test fails'))
      expect(screen.queryByText(notice)).toBeNull()
      none.unmount()

      // An app opens issues: the notice and its approve link.
      const wanted = render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ issuesPermission: 'read' }, { issueWritesWanted: true })} />)
      expect(await screen.findByText(notice)).toBeInTheDocument()
      openCards()
      expect(screen.getByRole('link', { name: 'Approve the new permission on GitHub' })).toBeInTheDocument()
      wanted.unmount()

      // Not known yet (the app list hasn't loaded or failed): keep the notice.
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ issuesPermission: 'read' }, { issueWritesWanted: null })} />)
      expect(await screen.findByText(notice)).toBeInTheDocument()
    })

    openCards()
    it('does not keep re-checking for an approval no app needs', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      try {
        api.list.mockResolvedValue([APP_CONNECTION])
        const slot = makeSlot({ issuesPermission: 'read' }, { issueWritesWanted: false })
        render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={slot} />)
        openCards()
        await waitFor(() => expect(abilities()).toHaveTextContent('Not available: Open issues when a test fails'))
        await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
        expect(slot.lookup.refresh).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    openCards()
    it('reading is the connection’s own check: refused is not available, unreachable is not checked', async () => {
      api.list.mockResolvedValue([TOKEN_CONNECTION])
      api.validate.mockResolvedValue({ ok: false, reason: 'invalid_credentials', message: 'GitHub rejected the token.' })
      const first = render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={makeSlot({ status: 'none', account: null })} />)
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Not available: Read issues for coverage'))
      first.unmount()

      api.validate.mockResolvedValue({ ok: false, reason: 'unreachable', message: 'GitHub could not be reached.' })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={makeSlot({ status: 'none', account: null })} />)
      await waitFor(() => expect(abilities()).toHaveTextContent('Not checked: Read issues for coverage: not checked'))
    })

    openCards()
    it('Test connection updates reading', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      api.validate.mockResolvedValueOnce({ ok: true }).mockResolvedValue({ ok: false, reason: 'missing_permission', message: "The GitHub App can't read issues." })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot()} />)
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Available: Read issues for coverage'))
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      fireEvent.click(await screen.findByRole('menuitem', { name: /test connection/i }))
      await waitFor(() => expect(abilities()).toHaveTextContent('Not available: Read issues for coverage'))
    })

    openCards()
    it('Test connection says checking while it runs, and not checked if it fails', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      let reject: (e: Error) => void = () => {}
      api.validate
        .mockResolvedValueOnce({ ok: true })
        .mockImplementationOnce(() => new Promise((_res, rej) => { reject = rej }))
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot()} />)
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Available: Read issues for coverage'))
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      fireEvent.click(await screen.findByRole('menuitem', { name: /test connection/i }))
      await waitFor(() => expect(abilities()).toHaveTextContent('Checking: Read issues for coverage: checking…'))
      await act(async () => { reject(new Error('network down')) })
      await waitFor(() => expect(abilities()).toHaveTextContent('Not checked: Read issues for coverage: not checked'))
    })

    openCards()
    it('an install record GitHub says is gone: the removed state, and nothing claimed', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ status: 'gone' })} />)
      expect(await screen.findByText(/so sync is paused/)).toBeInTheDocument()
      // The repositories slot carries the Reconnect / Remove banner.
      expect(screen.getByTestId('slot-repositories')).toBeInTheDocument()
      openCards()
      expect(abilities()).toHaveTextContent('Not available: Post checks on pull requests')
      expect(abilities()).toHaveTextContent('Not available: Read issues for coverage')
      expect(abilities()).toHaveTextContent('Not available: Open issues when a test fails')
    })

    openCards()
    it('a token with no install: no checks, writing not checked, and Install the App', async () => {
      api.list.mockResolvedValue([TOKEN_CONNECTION])
      const slot = makeSlot({ status: 'none', account: null })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={slot} />)
      expect(await screen.findByText('Connected · token from mlee')).toBeInTheDocument()
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Available: Read issues for coverage'))
      expect(abilities()).toHaveTextContent('Not available: Post checks on pull requests. Only the GitHub App can do this.')
      expect(abilities()).toHaveTextContent('Not checked: Open issues when a test fails: not checked. GitHub only confirms a token can read issues.')
      fireEvent.click(screen.getByRole('button', { name: 'Install the GitHub App' }))
      expect(slot.install).toHaveBeenCalledTimes(1)
    })

    openCards()
    it('a token beside an install: checks through the App on its account, and Switch is offered', async () => {
      api.list.mockResolvedValue([TOKEN_CONNECTION])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot()} />)
      expect(await screen.findByText('Connected · token from mlee')).toBeInTheDocument()
      expect(screen.getByText('Personal token from mlee')).toBeInTheDocument()
      openCards()
      expect(abilities()).toHaveTextContent('Available: Post checks on pull requests through the GitHub App on acme-co')
      expect(screen.getByRole('button', { name: 'Switch to the GitHub App' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      expect(await screen.findByRole('menuitem', { name: /replace token/i })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: /re-authorize/i })).toBeNull()
    })

    it('installed but never connected: one click finishes it, and Disconnect is still there', async () => {
      api.list.mockResolvedValueOnce([]).mockResolvedValue([APP_CONNECTION])
      api.connect.mockResolvedValue({ ok: true, connection: GH_CONNECTION })
      const slot = makeSlot()
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={slot} />)
      expect(await screen.findByText('Not finished · GitHub App on acme-co')).toBeInTheDocument()
      expect(screen.getByText('Not finished')).toHaveClass('rounded-full', 'bg-amber-100')
      expect(screen.getByTestId('slot-repositories')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /more actions/i }))
      expect(await screen.findByRole('menuitem', { name: /disconnect/i })).toBeInTheDocument()
      // The open menu hides the page, so close it fully before going on.
      await closeLayerWithEscape(() => screen.queryByRole('menu'))
      fireEvent.click(screen.getByRole('button', { name: 'Finish connecting' }))
      await waitFor(() => expect(api.connect).toHaveBeenCalledWith({ provider: 'github', signIn: 'app', credentials: {} }))
      expect(await screen.findByText('Connected · GitHub App on acme-co')).toBeInTheDocument()
    })

    it.each([
      ['loading', 'Checking: Post checks on pull requests: checking…'],
      ['unknown', 'Not checked: Post checks on pull requests: not checked'],
      ['gone', 'Not available: Post checks on pull requests. Only the GitHub App can do this.'],
    ] as const)('installed but never connected, lookup %s: checks follow the one lookup', async (status, line) => {
      api.list.mockResolvedValue([])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={INSTALL} installSlot={makeSlot({ status })} />)
      await waitFor(() => expect(abilities()).toHaveTextContent(line))
      // The repositories slot shows the same lookup, so the two agree.
      expect(screen.getByTestId('slot-repositories')).toBeInTheDocument()
      expect(install.getDetails).not.toHaveBeenCalled()
    })

    it('reloads its connections when the page asks', async () => {
      api.list.mockResolvedValueOnce([APP_CONNECTION]).mockResolvedValue([])
      const slot = makeSlot({ status: 'none', account: null })
      const view = render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={slot} reloadKey={0} />)
      expect(await screen.findByText(/so sync is paused/)).toBeInTheDocument()
      view.rerender(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={slot} reloadKey={1} />)
      expect(await screen.findByText('Connect OttoTester to GitHub')).toBeInTheDocument()
    })

    openCards()
    it('App removed on GitHub: Install it again starts the install', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      const slot = makeSlot({ status: 'none', account: null })
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={null} installSlot={slot} />)
      expect(await screen.findByText(/The GitHub App was removed from acme-co, so sync is paused\./)).toBeInTheDocument()
      openCards()
      fireEvent.click(screen.getByRole('button', { name: 'Install it again' }))
      expect(slot.install).toHaveBeenCalledTimes(1)
    })

    openCards()
    it('while the page is still finding the install, its lines say checking', async () => {
      api.list.mockResolvedValue([APP_CONNECTION])
      render(<IssueTrackerCard workspaceId="ws-1" appInstall={undefined} installSlot={makeSlot({ status: 'loading', account: null, issuesPermission: null })} />)
      openCards()
      await waitFor(() => expect(abilities()).toHaveTextContent('Checking: Post checks on pull requests: checking…'))
      expect(abilities()).toHaveTextContent('Checking: Read issues for coverage: checking…')
      expect(abilities()).toHaveTextContent('Checking: Open issues when a test fails: checking…')
    })
  })
})
