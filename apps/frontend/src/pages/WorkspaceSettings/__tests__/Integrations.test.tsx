/**
 * Workspace Settings → Integrations.
 *
 * Focused tests for the consolidated Integrations tab:
 *
 *   1. Card rendering combinations
 *      - One GitHub card: the issue-tracker card gets the install's parts
 *        as a slot, and there is no separate GitHub card any more
 *      - Slack connected or not → its card or its empty CTA
 *
 *   2. OAuth callback `?github=<code>` / `?slackError=<code>` status
 *      banners carry over from the prior CiIntegrations / Notifications
 *      pages — same mapping, same copy, same fallback to the legacy
 *      generic bucket on an unknown code.
 *
 *   3. "Used by apps" oversight aggregation
 *      - Per-app rows render with binding state + counts
 *      - Apps without a binding render muted with a "Configure →" link
 *
 * Sub-components (`IssueTrackerCard`, the GitHub install parts,
 * `WebhookIntegrationBlock`) are mocked to dom stubs so the test focuses
 * on the page's own wiring. The card has its own tests.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { optionValues } from '@/__tests__/chooseOption'

const ciIntegrationsAPIMock = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  rotateSecret: vi.fn(),
  disconnectGitHub: vi.fn(),
}

const slackAPIMock = {
  listInstalls: vi.fn(),
  initiateOAuth: vi.fn(),
  disconnectInstall: vi.fn(),
}

const applicationsAPIMock = {
  getAll: vi.fn(),
  getIntegrations: vi.fn(),
}

// The Integrations page now also renders <IssueTrackerCard/>, which
// loads its own connection list + provider descriptors on mount. Mock it so
// this test doesn't make real calls; the card's own behavior is covered in
// IssueTrackerCard.test.tsx.
const issueTrackersAPIMock = {
  list: vi.fn(),
  listProviders: vi.fn(),
  connect: vi.fn(),
  validate: vi.fn(),
  updateCredentials: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    ciIntegrationsAPI: ciIntegrationsAPIMock,
    slackAPI: slackAPIMock,
    applicationsAPI: applicationsAPIMock,
    issueTrackersAPI: issueTrackersAPIMock,
    API_BASE: 'http://localhost:9999/api',
  }
})

vi.mock('@/hooks/useOrgEntitlements', () => ({
  useOrgEntitlements: vi.fn(() => ({
    loading: false,
    hasFeature: (k: string) => k === 'integration.slack',
  })),
}))

vi.mock('@/components/LockedCapability', () => ({
  LockedCapability: ({ featureName }: { featureName: string }) => (
    <div data-testid="locked">{featureName} is locked</div>
  ),
}))

// The install parts fetch details on mount: stub them so the test checks
// only what the page hands the card.
vi.mock('@/pages/WorkspaceSettings/GitHubInstall', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/pages/WorkspaceSettings/GitHubInstall')
  return {
    ...actual,
    useGitHubInstall: (_ws: string, installationId: number | null) => ({
      installationId, details: null, loading: false, fetchError: null, menuItems: [], reauthorize: () => {},
    }),
    InstallRepositories: ({ install }: { install: { installationId: number | null } }) => (
      <div data-testid="install-repositories">repositories of #{install.installationId}</div>
    ),
  }
})
// The one GitHub card. A stub that shows what the page passed in.
vi.mock('@/pages/WorkspaceSettings/IssueTrackerCard', () => ({
  IssueTrackerCard: ({
    appInstall,
    installSlot,
  }: {
    appInstall?: { installationId: number } | null
    installSlot?: {
      repositories: unknown
      usedBy: unknown
      installOnlyAbility: string
      disconnectAll: () => Promise<void>
      install: () => void
      issueWritesWanted?: boolean | null
    }
  }) => (
    <div
      data-testid="github-card"
      data-install={appInstall ? String(appInstall.installationId) : 'none'}
      data-issue-writes-wanted={String(installSlot?.issueWritesWanted)}
    >
      <span>{installSlot?.installOnlyAbility}</span>
      {appInstall ? (installSlot?.repositories as never) : null}
      {installSlot?.usedBy as never}
      <button type="button" onClick={() => void installSlot?.disconnectAll()}>Disconnect GitHub</button>
    </div>
  ),
}))
// The test mailbox card loads its own mailbox: a stub keeps it off the
// network here, and shows where the page puts it.
vi.mock('@/pages/WorkspaceSettings/MailboxCard', () => ({
  MailboxCard: ({ workspaceId }: { workspaceId: string }) => (
    <div data-testid="mailbox-card" data-workspace-id={workspaceId} />
  ),
}))
vi.mock('@/pages/WorkspaceSettings/WebhookIntegrationBlock', () => ({
  WebhookIntegrationBlock: ({ integration }: { integration: { id: string } }) => (
    <div data-testid="webhook-block" data-integration-id={integration.id}>
      Webhook block stub
    </div>
  ),
}))

const { WorkspaceIntegrations } = await import('@/pages/WorkspaceSettings/Integrations')

const WS = { _id: 'ws-1', orgId: 'org-1', name: 'QA' } as never

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<WorkspaceIntegrations workspace={WS} />} />
      </Routes>
    </MemoryRouter>,
  )
}

const SAMPLE_GH_INTEGRATION = {
  id: 'gh-1',
  workspaceId: 'ws-1',
  provider: 'github' as const,
  secretSet: true,
  providerConfig: { installationId: 7 },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const SAMPLE_SLACK_INSTALL = {
  _id: 'install-1',
  workspaceId: 'ws-1',
  slackTeamId: 'T1',
  slackTeamName: 'Acme Corp',
  slackTeamDomain: 'acme-corp',
  botUserId: 'U-BOT',
  scopes: ['chat:write'],
  installedBy: 'u-1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  // Defaults: nothing connected, no apps. Individual tests override.
  ciIntegrationsAPIMock.list.mockResolvedValue([])
  slackAPIMock.listInstalls.mockResolvedValue([])
  issueTrackersAPIMock.list.mockResolvedValue([])
  issueTrackersAPIMock.listProviders.mockResolvedValue([])
  applicationsAPIMock.getAll.mockResolvedValue([])
  applicationsAPIMock.getIntegrations.mockResolvedValue({
    bindings: { github: null, slack: null },
    github: { connected: false },
    slack: { connected: false },
    oversight: { github: [], slack: [] },
  })
})


/** Open every closed card, as a person clicks a card's header to see its
 * body. A closed card's body is hidden, so its buttons can't be reached. */
function openCards(): void {
  for (const header of Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="provider-card-"] h3 > button[aria-expanded="false"]'))) {
    fireEvent.click(header)
  }
}
/** Whether a card is open, from its header button. */
const isOpen = (card: HTMLElement) => card.querySelector('h3 > button')?.getAttribute('aria-expanded') === 'true'

describe('WorkspaceIntegrations — card rendering combinations', () => {
  it('renders one GitHub card, holding the install, and no separate GitHub card', async () => {
    ciIntegrationsAPIMock.list.mockResolvedValue([SAMPLE_GH_INTEGRATION])
    slackAPIMock.listInstalls.mockResolvedValue([SAMPLE_SLACK_INSTALL])
    renderAt('/')
    const card = await screen.findByTestId('github-card')
    await waitFor(() => expect(card).toHaveAttribute('data-install', '7'))
    expect(screen.getByTestId('install-repositories')).toHaveTextContent('#7')
    expect(screen.getByText('Post checks on pull requests')).toBeInTheDocument()
    expect(screen.queryByTestId('provider-card-github')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /connect to github/i })).not.toBeInTheDocument()
    expect(await screen.findByText('Acme Corp')).toBeInTheDocument()
  })

  it('puts the test mailbox card after the issue tracker cards, for this workspace', async () => {
    renderAt('/')
    const mailbox = await screen.findByTestId('mailbox-card')
    const trackers = screen.getByTestId('github-card')
    expect(trackers.compareDocumentPosition(mailbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(mailbox.getAttribute('data-workspace-id')).toBeTruthy()
  })

  it('hands the card no install when GitHub is not connected', async () => {
    renderAt('/')
    const card = await screen.findByTestId('github-card')
    await waitFor(() => expect(card).toHaveAttribute('data-install', 'none'))
    expect(screen.queryByTestId('install-repositories')).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /connect to slack/i })).toBeInTheDocument()
  })

  it('disconnects GitHub through the one call, then reloads the install', async () => {
    ciIntegrationsAPIMock.list.mockResolvedValue([SAMPLE_GH_INTEGRATION])
    ciIntegrationsAPIMock.disconnectGitHub.mockResolvedValue(undefined)
    renderAt('/')
    const card = await screen.findByTestId('github-card')
    await waitFor(() => expect(card).toHaveAttribute('data-install', '7'))
    ciIntegrationsAPIMock.list.mockResolvedValue([])
    screen.getByRole('button', { name: 'Disconnect GitHub' }).click()
    await waitFor(() => expect(card).toHaveAttribute('data-install', 'none'))
    expect(ciIntegrationsAPIMock.disconnectGitHub).toHaveBeenCalledTimes(1)
    expect(ciIntegrationsAPIMock.remove).not.toHaveBeenCalled()
  })

  it('no longer offers GitHub in the Add CI provider dialog', async () => {
    renderAt('/')
    ;(await screen.findByRole('button', { name: /add another ci provider/i })).click()
    const select = await screen.findByLabelText('Provider')
    const values = optionValues(select)
    expect(values).not.toContain('github')
    expect(values).toContain('webhook')
  })
})

describe('WorkspaceIntegrations — whether any app opens issues for failed tests', () => {
  const card = () => screen.getByTestId('github-card')

  it('tells the GitHub card no app opens issues when the workspace has no apps', async () => {
    renderAt('/')
    await waitFor(() => expect(card()).toHaveAttribute('data-issue-writes-wanted', 'false'))
  })

  it('tells the card when an app has a failed-test repository chosen', async () => {
    applicationsAPIMock.getAll.mockResolvedValue([
      { id: 'app-1', name: 'Webapp' },
      { id: 'app-2', name: 'Marketing', failedTestRepositoryId: '7001' },
    ])
    renderAt('/')
    await waitFor(() => expect(card()).toHaveAttribute('data-issue-writes-wanted', 'true'))
  })

  it('keeps that answer when the app’s own integrations fail to load', async () => {
    applicationsAPIMock.getAll.mockResolvedValue([{ id: 'app-2', name: 'Marketing', failedTestRepositoryId: '7001' }])
    applicationsAPIMock.getIntegrations.mockRejectedValue(new Error('Network unreachable'))
    renderAt('/')
    await waitFor(() => expect(card()).toHaveAttribute('data-issue-writes-wanted', 'true'))
  })

  it('leaves it unknown when the app list fails to load, so the card keeps its notice', async () => {
    applicationsAPIMock.getAll.mockRejectedValue(new Error('Network unreachable'))
    renderAt('/')
    await screen.findByTestId('github-card')
    await waitFor(() => expect(applicationsAPIMock.getAll).toHaveBeenCalled())
    expect(card()).toHaveAttribute('data-issue-writes-wanted', 'null')
  })
})

describe('WorkspaceIntegrations — OAuth status banners (carried over from the old page)', () => {
  it('renders the success banner on ?github=connected', async () => {
    renderAt('/?github=connected')
    await waitFor(() =>
      expect(
        screen.getByText(/GitHub connected\. Finished test runs will post a check/i),
      ).toBeInTheDocument(),
    )
  })

  it('renders the not-configured banner on ?github=error-not-configured', async () => {
    renderAt('/?github=error-not-configured')
    await waitFor(() =>
      expect(
        screen.getByText(/GitHub integration isn't set up on this installation/i),
      ).toBeInTheDocument(),
    )
  })

  it('falls back to the legacy generic banner on an unknown ?github= code', async () => {
    renderAt('/?github=error-future-code')
    await waitFor(() =>
      expect(
        screen.getByText(/Couldn't complete the GitHub connection/i),
      ).toBeInTheDocument(),
    )
  })

  it('maps ?slackError=error-not-configured to the Slack server-config message', async () => {
    renderAt('/?slackError=error-not-configured')
    expect(
      await screen.findByText(/Slack integration isn't set up on this installation/i),
    ).toBeInTheDocument()
  })

  it('keeps the legacy Slack-side toast copy for Slack-emitted codes', async () => {
    renderAt('/?slackError=invalid_code&slackErrorDescription=Bad+code')
    expect(
      await screen.findByText(/Slack rejected the connection/i),
    ).toBeInTheDocument()
  })
})

describe('WorkspaceIntegrations — "Used by apps" oversight', () => {
  beforeEach(() => {
    ciIntegrationsAPIMock.list.mockResolvedValue([SAMPLE_GH_INTEGRATION])
    slackAPIMock.listInstalls.mockResolvedValue([SAMPLE_SLACK_INSTALL])
    applicationsAPIMock.getAll.mockResolvedValue([
      { id: 'app-1', name: 'Webapp', workspaceId: 'ws-1' },
      { id: 'app-2', name: 'Marketing', workspaceId: 'ws-1' },
    ])
    applicationsAPIMock.getIntegrations.mockImplementation(async (appId: string) => {
      if (appId === 'app-1') {
        return {
          bindings: {
            github: { repoIdentifier: 'acme/webapp' },
            slack: { defaultChannelId: 'C-WEBAPP' },
          },
          github: { connected: true, repos: [], error: undefined },
          slack: {
            connected: true,
            installId: 'install-1',
            teamName: 'Acme Corp',
            channels: [
              { id: 'C-WEBAPP', name: 'webapp-qa', isPrivate: false },
            ],
          },
          oversight: {
            github: [
              { variantId: 'v-prod', variantName: 'Production', count: 2 },
              { variantId: 'v-dev', variantName: 'Development', count: 0 },
            ],
            slack: [
              { variantId: 'v-prod', variantName: 'Production', count: 1 },
            ],
          },
        }
      }
      return {
        bindings: { github: null, slack: null },
        github: { connected: true, repos: [] },
        slack: {
          connected: true,
          installId: 'install-1',
          teamName: 'Acme Corp',
          channels: [],
        },
        oversight: { github: [], slack: [] },
      }
    })
  })

  it('renders per-app rows with binding state on the GitHub card', async () => {
    renderAt('/')
    // Each app name renders TWICE — once per provider card's
    // oversight section — so we assert via findAllByText.
    const webappOccurrences = await screen.findAllByText('Webapp')
    expect(webappOccurrences.length).toBe(2)
    // GitHub card surfaces the bound repo identifier; this string is
    // unique to the GitHub side.
    expect(await screen.findByText('acme/webapp')).toBeInTheDocument()
    // Marketing row renders muted because it has no GitHub binding.
    const marketingOccurrences = await screen.findAllByText('Marketing')
    expect(marketingOccurrences.length).toBe(2)
    // Muted-row fallback copy renders on both cards for the
    // marketing row (no repo + no default channel).
    expect(
      (await screen.findAllByText(/no repo selected/i)).length,
    ).toBeGreaterThan(0)
  })

  it('renders muted rows with a Configure CTA for apps without a binding', async () => {
    renderAt('/')
    // Configure → links use the working `?app=<id>&tab=integrations`
    // query shape (the prior `applications/<appId>?tab=integrations`
    // shape had no matching route and fell through to the workspace
    // index `<Navigate to="runner" />`, which is what the customer
    // observed as the bug).
    const configureLinks = await screen.findAllByRole('link', { name: /Configure/i })
    expect(configureLinks.length).toBeGreaterThan(0)
    const marketingLink = configureLinks.find((el) => {
      const href = el.getAttribute('href') ?? ''
      return href.includes('/applications?') && href.includes('app=app-2') && href.includes('tab=integrations')
    })
    expect(marketingLink).toBeTruthy()
  })

  it('renders the Slack channel name (prettified with #) on connected rows', async () => {
    renderAt('/')
    expect(await screen.findByText('#webapp-qa')).toBeInTheDocument()
  })

  it('renders the GitHub trigger-rule count on the GitHub card', async () => {
    renderAt('/')
    // Webapp has 2 rules across 1 variant (only v-prod has count > 0).
    expect(
      await screen.findByText(/2 trigger rules/i),
    ).toBeInTheDocument()
  })

  it('renders a fallback row when a single app\'s integrations fetch rejects (does not drop the app)', async () => {
    // Regression: previously a rejected per-app fetch was filtered out
    // of the oversight list, which silently erased the failed app —
    // an intermittent endpoint blip would have read to the operator
    // as "the app was deleted." Now every app surfaces; rejected ones
    // render with "unable to load — try again" in the binding cell
    // and counts hidden.
    applicationsAPIMock.getIntegrations.mockImplementation(async (appId: string) => {
      if (appId === 'app-2') {
        throw new Error('Network unreachable')
      }
      return {
        bindings: {
          github: { repoIdentifier: 'acme/webapp' },
          slack: null,
        },
        github: { connected: true, repos: [] },
        slack: { connected: false },
        oversight: {
          github: [{ variantId: 'v-prod', variantName: 'Production', count: 1 }],
          slack: [],
        },
      }
    })
    renderAt('/')
    // Both apps still render — Marketing shouldn't disappear because
    // its endpoint rejected.
    expect((await screen.findAllByText('Webapp')).length).toBe(2)
    expect((await screen.findAllByText('Marketing')).length).toBe(2)
    // Marketing's rows surface the failure marker.
    expect(
      (await screen.findAllByText(/unable to load/i)).length,
    ).toBeGreaterThan(0)
  })

  it('renders "app default" on Slack rows without variant overrides', async () => {
    // Override the mock so Webapp's slack oversight has zero counts —
    // the row should read "app default" instead of "N variant overrides".
    applicationsAPIMock.getIntegrations.mockImplementation(async (appId: string) => {
      if (appId === 'app-1') {
        return {
          bindings: {
            github: null,
            slack: { defaultChannelId: 'C-WEBAPP' },
          },
          github: { connected: false },
          slack: {
            connected: true,
            installId: 'install-1',
            teamName: 'Acme Corp',
            channels: [{ id: 'C-WEBAPP', name: 'webapp-qa', isPrivate: false }],
          },
          oversight: {
            github: [],
            slack: [{ variantId: 'v-prod', variantName: 'Production', count: 0 }],
          },
        }
      }
      return {
        bindings: { github: null, slack: null },
        github: { connected: false },
        slack: {
          connected: true,
          installId: 'install-1',
          teamName: 'Acme Corp',
          channels: [],
        },
        oversight: { github: [], slack: [] },
      }
    })
    renderAt('/')
    // "app default" copy reads cleanly next to the channel name.
    expect(await screen.findByText(/^app default$/i)).toBeInTheDocument()
  })
})

// Bug sweep: the workspace oversight's "Open" link landed on
// the workspace's Start page because the URL had an extra path
// segment (`/applications/<appId>`) that didn't match any route. The
// fix routes to the App Integrations tab's per-variant drawer when
// there's exactly one variant carrying rules / overrides (the common
// dogfooding case), and to the app's Integrations tab via
// `?app=<id>&tab=integrations` otherwise. Now the single-variant
// link composes `variantConfig=<vid>&variantConfigKind=<trigger|slack>`
// onto the App Integrations tab URL — the standalone Automation page
// retired and the drawer replaced it.
describe('WorkspaceIntegrations — Open link routes correctly', () => {
  it('routes "Open" to the App Integrations tab\'s trigger-rules drawer when exactly one variant carries rules', async () => {
    ciIntegrationsAPIMock.list.mockResolvedValue([SAMPLE_GH_INTEGRATION])
    slackAPIMock.listInstalls.mockResolvedValue([])
    applicationsAPIMock.getAll.mockResolvedValue([
      { id: 'app-1', name: 'Webapp', workspaceId: 'ws-1' },
    ])
    applicationsAPIMock.getIntegrations.mockResolvedValue({
      bindings: {
        github: { repoIdentifier: 'acme/webapp' },
        slack: null,
      },
      github: { connected: true, repos: [] },
      slack: { connected: false },
      oversight: {
        github: [
          { variantId: 'v-prod', variantName: 'Production', count: 3 },
          { variantId: 'v-dev', variantName: 'Development', count: 0 },
        ],
        slack: [],
      },
    })
    renderAt('/')
    const openLink = await screen.findByRole('link', { name: /Open/i })
    const href = openLink.getAttribute('href') ?? ''
    // Composes ?app=&tab=integrations with the drawer state — no
    // standalone Automation page in the destination URL.
    expect(href).toContain('/applications?')
    expect(href).toContain('app=app-1')
    expect(href).toContain('tab=integrations')
    expect(href).toContain('variantConfig=v-prod')
    expect(href).toContain('variantConfigKind=trigger')
    expect(href).not.toContain('/automation')
  })

  it('routes "Open" to the app Integrations tab when multiple variants carry rules', async () => {
    ciIntegrationsAPIMock.list.mockResolvedValue([SAMPLE_GH_INTEGRATION])
    slackAPIMock.listInstalls.mockResolvedValue([])
    applicationsAPIMock.getAll.mockResolvedValue([
      { id: 'app-1', name: 'Webapp', workspaceId: 'ws-1' },
    ])
    applicationsAPIMock.getIntegrations.mockResolvedValue({
      bindings: {
        github: { repoIdentifier: 'acme/webapp' },
        slack: null,
      },
      github: { connected: true, repos: [] },
      slack: { connected: false },
      oversight: {
        github: [
          { variantId: 'v-prod', variantName: 'Production', count: 2 },
          { variantId: 'v-dev', variantName: 'Development', count: 1 },
        ],
        slack: [],
      },
    })
    renderAt('/')
    const openLink = await screen.findByRole('link', { name: /Open/i })
    // Multi-variant fallback: route to the app's Integrations tab
    // where the per-variant OversightSection lets the operator pick.
    const href = openLink.getAttribute('href') ?? ''
    expect(href).toContain('/applications?')
    expect(href).toContain('app=app-1')
    expect(href).toContain('tab=integrations')
    // Specifically NOT the broken `/applications/<appId>` shape and
    // NOT the workspace's Start page.
    expect(href).not.toContain('/applications/app-1')
    expect(href).not.toContain('/runner')
  })
})

// Collapsible provider cards. The default-open heuristic
// lives in `computeDefaultExpanded`; the integration test below
// covers the runtime wiring (the cards render `<details>` elements
// with the right `open` attribute initially).
describe('WorkspaceIntegrations — collapsible provider cards', () => {
  it('collapses the Slack card when Slack is connected', async () => {
    slackAPIMock.listInstalls.mockResolvedValue([SAMPLE_SLACK_INSTALL])
    renderAt('/')
    const slackCard = await screen.findByTestId('provider-card-slack')
    // The default is set once both lists have loaded, which can take a
    // while on a busy test run.
    await waitFor(() => expect(isOpen(slackCard)).toBe(false), { timeout: 10_000 })
  }, 15_000)

  it('expands the Slack card when Slack is not connected', async () => {
    renderAt('/')
    const slackCard = await screen.findByTestId('provider-card-slack')
    expect(isOpen(slackCard)).toBe(true)
  })
})

describe('WorkspaceIntegrations — a failed Slack disconnect', () => {
  // The page behind an open dialog is hidden from screen readers, so the
  // error shows in the dialog, which stays open.
  it('shows why the disconnect failed in its dialog', async () => {
    slackAPIMock.listInstalls.mockResolvedValue([SAMPLE_SLACK_INSTALL])
    slackAPIMock.disconnectInstall.mockRejectedValue(new Error('Slack did not answer'))
    renderAt('/')
    await screen.findByText('Acme Corp')
    openCards()
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    const dialog = screen.getByRole('dialog', { name: 'Disconnect Slack?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Failed to disconnect: Slack did not answer')
  })
})
