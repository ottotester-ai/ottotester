/**
 * Applications → Edit Application: the repository a failed test opens its
 * issue in. The list comes from the workspace's GitHub Issues connection,
 * so the app holds no token; an app that reads requirements from exactly
 * one repository through it starts on that one.
 */
import { render, screen, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  apps: [] as unknown[],
  update: vi.fn(),
  listConnections: vi.fn(),
  getIssueSourceProjects: vi.fn(),
}))

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    apps: h.apps,
    selectedAppId: '',
    setSelectedAppId: vi.fn(),
    setSelectedVariantId: vi.fn(),
    refreshApps: vi.fn().mockResolvedValue([]),
    refreshApp: vi.fn(),
    refreshVariants: vi.fn(),
  }),
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useWorkspacePath', () => ({ useWorkspacePath: () => (p: string) => `/workspaces/ws-1${p}` }))
vi.mock('@/lib/api', () => ({
  applicationsAPI: {
    create: vi.fn(),
    update: h.update,
    delete: vi.fn(),
    getAll: vi.fn().mockResolvedValue([]),
    getById: vi.fn(),
    getFailedTestRepositoryOptions: async (appId: string) => {
      const c = (await h.listConnections()).find((x: { provider: string }) => x.provider === 'github')
      return c ? { connectionId: c.id, repos: await h.getIssueSourceProjects(appId, c.id) } : null
    },
    scriptedStatus: vi.fn().mockResolvedValue({ summary: { ready: 0 }, variantId: '' }),
  },
  variantsAPI: {
    getByApp: vi.fn().mockResolvedValue([]),
    getById: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    rescan: vi.fn(),
  },
  systemFixturesAPI: { list: vi.fn().mockResolvedValue([]) },
  testDataAPI: { get: vi.fn().mockResolvedValue({ credentials: [] }) },
}))
vi.mock('@/components/ReferenceDocsSection', () => ({ ReferenceDocsSection: () => null }))
vi.mock('@/pages/AppIntegrationsPanel', () => ({
  AppIntegrationsPanel: () => null,
}))
vi.mock('@/pages/AppIntegrationsPanel/useAppIntegrations', () => ({
  AppIntegrationsProvider: ({ children }: { children: unknown }) => children,
}))
vi.mock('@/pages/AppIntegrationsPanel/AppIntegrationsSummary', () => ({
  AppIntegrationsSummary: () => null,
}))
vi.mock('@/pages/AppIntegrationsPanel/VariantIntegrationLinks', () => ({
  VariantIntegrationLinks: () => null,
}))
vi.mock('@/components/ConfirmDialog', () => ({ ConfirmDialog: () => null, TypedConfirmDialog: () => null }))

const { default: Applications } = await import('../Applications.js')

const REPOS = [
  { id: '11', key: '11', name: 'acme/shop-web' },
  { id: '22', key: '22', name: 'acme/shop-api' },
]
const APP = { id: 'app-1', name: 'Shop web', variants: [] }

async function openEdit() {
  const user = userEvent.setup()
  render(<MemoryRouter><Applications /></MemoryRouter>)
  await user.click(await screen.findByRole('button', { name: 'Edit application' }))
  return user
}

beforeEach(() => {
  vi.clearAllMocks()
  h.apps = [APP]
  h.update.mockResolvedValue(APP)
  h.listConnections.mockResolvedValue([{ id: 'gh-1', provider: 'github' }])
  h.getIssueSourceProjects.mockResolvedValue(REPOS)
})

describe('Edit Application — when a test fails, open a GitHub issue in', () => {
  it("lists the connection's repositories, with None first, and no token field", async () => {
    await openEdit()
    const picker = await screen.findByLabelText('When a test fails, open a GitHub issue in')
    expect([...(picker as HTMLSelectElement).options].map((o) => o.text)).toEqual(['None', 'acme/shop-web', 'acme/shop-api'])
    expect(h.getIssueSourceProjects).toHaveBeenCalledWith('app-1', 'gh-1')
    expect(screen.queryByPlaceholderText('ghp_...')).toBeNull()
    expect(screen.queryByText('Personal Access Token')).toBeNull()
  })

  it('starts on the one repository the app already reads from', async () => {
    h.apps = [{ ...APP, issueSource: { connectionId: 'gh-1', projectKeys: ['22'] } }]
    await openEdit()
    const picker = await screen.findByLabelText('When a test fails, open a GitHub issue in')
    expect((picker as HTMLSelectElement).value).toBe('22')
  })

  it('keeps an existing pick over the read repository', async () => {
    h.apps = [{ ...APP, failedTestRepositoryId: '11', issueSource: { connectionId: 'gh-1', projectKeys: ['22'] } }]
    await openEdit()
    const picker = await screen.findByLabelText('When a test fails, open a GitHub issue in')
    expect((picker as HTMLSelectElement).value).toBe('11')
  })

  it('saves the pick as the repository id, and None as no pick', async () => {
    const user = await openEdit()
    const picker = await screen.findByLabelText('When a test fails, open a GitHub issue in')
    await user.selectOptions(picker, '22')
    await user.click(screen.getByRole('button', { name: /^Save$/ }))
    expect(h.update).toHaveBeenCalledWith('app-1', expect.objectContaining({ failedTestRepositoryId: '22' }))
    expect(h.update.mock.calls[0][1]).not.toHaveProperty('issueTracking')
  })

  it('points at Workspace Settings when there is no GitHub Issues connection', async () => {
    h.listConnections.mockResolvedValue([])
    await openEdit()
    expect(await screen.findByRole('link', { name: 'Workspace Settings → Integrations' }))
      .toHaveAttribute('href', '/workspaces/ws-1/settings?tab=workspace.integrations')
  })

  it('keeps None on reopen, even when the app reads exactly one repository', async () => {
    h.apps = [{ ...APP, failedTestRepositoryId: null, issueSource: { connectionId: 'gh-1', projectKeys: ['22'] } }]
    await openEdit()
    const picker = await screen.findByLabelText('When a test fails, open a GitHub issue in')
    expect((picker as HTMLSelectElement).value).toBe('')
  })

  it("ignores a late reply for another app's dialog", async () => {
    let finishA: (repos: unknown) => void = () => {}
    h.apps = [
      { ...APP, id: 'app-a', name: 'A', issueSource: { connectionId: 'gh-1', projectKeys: ['11'] } },
      { ...APP, id: 'app-b', name: 'B', failedTestRepositoryId: '22' },
    ]
    h.getIssueSourceProjects.mockImplementation((appId: string) =>
      appId === 'app-a' ? new Promise((resolve) => { finishA = resolve }) : Promise.resolve(REPOS))
    const user = userEvent.setup()
    render(<MemoryRouter><Applications /></MemoryRouter>)
    const [editA, editB] = await screen.findAllByRole('button', { name: 'Edit application' })
    await user.click(editA)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(editB)
    const picker = await screen.findByLabelText('When a test fails, open a GitHub issue in')
    expect((picker as HTMLSelectElement).value).toBe('22')
    await act(async () => { finishA(REPOS) })
    expect((screen.getByLabelText('When a test fails, open a GitHub issue in') as HTMLSelectElement).value).toBe('22')
  })
})
