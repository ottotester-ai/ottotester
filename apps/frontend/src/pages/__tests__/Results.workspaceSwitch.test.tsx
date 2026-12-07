/**
 * The Runs page after a workspace switch.
 *
 * The page used to load its lists once, when it first appeared, and stay
 * open across a switch, so it kept listing the workspace the user had left.
 * It is now keyed on the app context's workspace, so a switch gives a fresh
 * copy. These tests switch the mocked context the way the real one changes:
 * the API answers for whichever workspace is current when a request is made.
 *
 * The lookup for a run still going is the real `getActiveRuns`, not a mock,
 * because the bug it had was in what it asked the server for. The server
 * stand-in answers with the old workspace's run to any request except one
 * for the new workspace by name, the way the old all-workspaces list did.
 *
 * Standing the page up costs the mocks below; the two other Runs page tests
 * pay the same price for the same reason. The bug was in the page, not in a
 * component it renders.
 */
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { ReactElement } from 'react'
import { setActiveWorkspaceId } from '@/lib/workspace'

type Ctx = Record<string, unknown>

const appCtx = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
/** The workspace the API sends requests for, as `lib/workspace` would. */
const active = vi.hoisted(() => ({ workspace: 'ws-a' }))
const sockets = vi.hoisted(() => [] as Array<{ close: ReturnType<typeof vi.fn> }>)
const api = vi.hoisted(() => ({
  getAllRuns: vi.fn(),
  getAllSuites: vi.fn(),
  getAllSchedules: vi.fn(),
  getByApp: vi.fn(),
  listForVariant: vi.fn(),
  getTestRunStatus: vi.fn(),
  cancelTestRun: vi.fn(),
  updateRun: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testRunsAPI: { getAll: api.getAllRuns, update: api.updateRun, getLogs: vi.fn().mockResolvedValue({ logs: [] }) },
    testSuitesAPI: { getAll: api.getAllSuites },
    scheduledRunsAPI: { getAll: api.getAllSchedules },
    variantsAPI: { getByApp: api.getByApp },
    runTemplatesAPI: { listForVariant: api.listForVariant },
    getTestRunStatus: api.getTestRunStatus,
    cancelTestRun: api.cancelTestRun,
    createWebSocketConnection: () => {
      const socket = { close: vi.fn() }
      sockets.push(socket)
      return socket
    },
  }
})

vi.mock('@/hooks/useAppContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAppContext: () => appCtx.value,
}))

const Results = (await import('../Results')).default

function run(id: string, appId: string, variantId: string) {
  return {
    id, applicationId: appId, variantId, testSuiteId: 'suite-' + id, runType: 'replay', status: 'completed',
    results: [], logs: [], startedAt: new Date().toISOString(),
    summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
  }
}

/** Workspace A has two runs, a suite each, a schedule and an app. */
const A = {
  ctx: { workspaceId: 'ws-a', selectedAppId: 'app-a', selectedVariantId: 'v-a', apps: [{ id: 'app-a' }], appsLoaded: true },
  runs: [run('a1', 'app-a', 'v-a'), run('a2', 'app-a', 'v-a')],
  suites: [{ id: 'suite-a1', name: 'Checkout A', variantId: 'v-a' }, { id: 'suite-a2', name: 'Login A', variantId: 'v-a' }],
  schedules: [{ _id: 's-a', templateName: 'Nightly A', variantId: 'v-a', status: 'active', frequency: 'daily', timezone: 'UTC' }],
  variants: [{ id: 'v-a', name: 'Staging A' }],
}
/** Workspace B is new: no apps, no runs, no schedules. */
const B = {
  ctx: { workspaceId: 'ws-b', selectedAppId: '', selectedVariantId: '', apps: [], appsLoaded: true },
  runs: [] as ReturnType<typeof run>[],
  suites: [] as unknown[],
  schedules: [] as unknown[],
  variants: [] as unknown[],
}
/** Workspace C has an app and a schedule of its own. */
const C = {
  ctx: { workspaceId: 'ws-c', selectedAppId: 'app-c', selectedVariantId: 'v-c', apps: [{ id: 'app-c' }], appsLoaded: true },
  runs: [] as ReturnType<typeof run>[],
  suites: [] as unknown[],
  schedules: [{ _id: 's-c', templateName: 'Weekly C', variantId: 'v-c', status: 'active', frequency: 'daily', timezone: 'UTC' }],
  variants: [{ id: 'v-c', name: 'Staging C' }],
}
const WORKSPACES: Record<string, typeof A | typeof B | typeof C> = { 'ws-a': A, 'ws-b': B, 'ws-c': C }
const forActive = () => WORKSPACES[active.workspace]

/** Running run ids the server stand-in answers with: `run-9` in A, unless
 * a test sets it. Any request that doesn't name the workspace it asks
 * about gets A's, the way the old all-workspaces list did. */
const running = vi.hoisted(() => ({ inA: [] as string[] }))
const activeRunRequests: string[] = []
function serverStandIn(input: RequestInfo | URL): Promise<Response> {
  const url = String(input)
  activeRunRequests.push(url)
  const runs = /\/workspaces\/ws-[bc]\/test-runs\/active$/.test(url) ? [] : running.inA
  return Promise.resolve(new Response(JSON.stringify({ runs }), { status: 200 }))
}

beforeEach(() => {
  sockets.length = 0
  activeRunRequests.length = 0
  running.inA = []
  vi.stubGlobal('fetch', vi.fn(serverStandIn))
  active.workspace = 'ws-a'
  setActiveWorkspaceId('ws-a')
  appCtx.value = A.ctx
  api.getAllRuns.mockReset().mockImplementation(async () => ({ runs: forActive().runs }))
  api.getAllSuites.mockReset().mockImplementation(async () => forActive().suites)
  api.getAllSchedules.mockReset().mockImplementation(async () => forActive().schedules)
  api.getByApp.mockReset().mockImplementation(async () => forActive().variants)
  api.listForVariant.mockReset().mockResolvedValue([])
  api.getTestRunStatus.mockReset().mockResolvedValue(null)
  api.cancelTestRun.mockReset().mockResolvedValue(undefined)
  api.updateRun.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const page = () => <MemoryRouter initialEntries={['/workspaces/ws-a/results']}><Results /></MemoryRouter>

/** Switch the way the app does: the API moves to the new workspace and
 * the context names it in the same step. */
function switchTo(rerender: (ui: ReactElement) => void, ws: { ctx: Ctx }) {
  active.workspace = ws.ctx.workspaceId as string
  setActiveWorkspaceId(ws.ctx.workspaceId as string)
  appCtx.value = ws.ctx
  rerender(page())
}

const completedTab = () => screen.getByRole('tab', { name: /^Completed/ })

describe('Runs page after a workspace switch', () => {
  it('lists none of the old workspace\'s runs after switching to an empty one on the page', async () => {
    const { rerender } = render(page())
    expect(await screen.findByText('Checkout A')).toBeInTheDocument()
    expect(completedTab()).toHaveTextContent('Completed (2)')
    // A run in the list is a toggle: pressed while it's the one shown.
    const run = screen.getByText('Checkout A').closest('[aria-pressed]')!
    fireEvent.click(run)
    expect(run).toHaveAttribute('aria-pressed', 'true')

    switchTo(rerender, B)

    expect(await screen.findByText('No runs yet.')).toBeInTheDocument()
    expect(screen.queryByText('Checkout A')).not.toBeInTheDocument()
    expect(screen.queryByText('Login A')).not.toBeInTheDocument()
    expect(completedTab()).toHaveTextContent(/^Completed$/)
  })

  it('ignores a slow answer for the old workspace that arrives after the switch', async () => {
    // The old workspace's run list is still on its way when the switch happens:
    // the Apps page path, where the page opens before the context catches up.
    let answerOld!: (value: { runs: ReturnType<typeof run>[] }) => void
    api.getAllRuns.mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve }))
    const { rerender } = render(page())

    switchTo(rerender, B)
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument()

    answerOld({ runs: A.runs })
    // Give the late answer every chance to land.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await waitFor(() => expect(api.getAllRuns).toHaveBeenCalledTimes(2))

    expect(screen.getByText('No runs yet.')).toBeInTheDocument()
    expect(screen.queryByText('Checkout A')).not.toBeInTheDocument()
    expect(completedTab()).toHaveTextContent(/^Completed$/)
  })

  it('lists the first workspace\'s runs again after switching back', async () => {
    const { rerender } = render(page())
    expect(await screen.findByText('Checkout A')).toBeInTheDocument()

    switchTo(rerender, B)
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument()

    switchTo(rerender, A)
    expect(await screen.findByText('Checkout A')).toBeInTheDocument()
    expect(screen.getByText('Login A')).toBeInTheDocument()
    expect(completedTab()).toHaveTextContent('Completed (2)')
  })

  it('shows only the current workspace\'s schedules on the Scheduled tab', async () => {
    const { rerender } = render(page())
    // Completed and Scheduled are tabs, each with its own panel.
    expect(screen.getByRole('tablist', { name: 'Runs' })).toBeInTheDocument()
    expect(completedTab()).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(await screen.findByRole('tab', { name: /^Scheduled/ }))
    expect(screen.getByRole('tab', { name: /^Scheduled/ })).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByText('Nightly A')).toBeInTheDocument()
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Nightly A')

    switchTo(rerender, C)
    fireEvent.click(await screen.findByRole('tab', { name: /^Scheduled/ }))

    expect(await screen.findByText('Weekly C')).toBeInTheDocument()
    expect(screen.queryByText('Nightly A')).not.toBeInTheDocument()
  })

  it('shows an empty list, not the old one, when the new workspace\'s load fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rerender } = render(page())
    expect(await screen.findByText('Checkout A')).toBeInTheDocument()

    api.getAllRuns.mockRejectedValueOnce(new Error('Failed to fetch test runs'))
    switchTo(rerender, C)

    await waitFor(() => expect(logged).toHaveBeenCalledWith('[Results] loading runs failed:', expect.any(Error)))
    expect(screen.getByText(/^No runs yet\./)).toBeInTheDocument()
    expect(screen.queryByText('Checkout A')).not.toBeInTheDocument()
  })

  it('takes the run card off the page without stopping the run, and does not bring it back', async () => {
    running.inA = ['run-9']
    api.getTestRunStatus.mockResolvedValue({ status: 'running', results: [], logs: [], summary: undefined, ranPhases: [] })
    const { rerender } = render(page())
    expect(await screen.findByTestId('live-run')).toBeInTheDocument()
    expect(sockets).toHaveLength(1)

    switchTo(rerender, B)

    // The new copy asked about the new workspace by name, as opening the page does.
    await waitFor(() => expect(activeRunRequests).toHaveLength(2))
    expect(activeRunRequests[1]).toMatch(/\/workspaces\/ws-b\/test-runs\/active$/)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByTestId('live-run')).not.toBeInTheDocument()
    // Only A's run was ever looked up, and only one socket opened for it.
    expect(api.getTestRunStatus).toHaveBeenCalledTimes(1)
    expect(sockets).toHaveLength(1)
    // The card let go of the run's updates, and nothing told the server to stop it.
    expect(sockets[0].close).toHaveBeenCalled()
    expect(api.cancelTestRun).not.toHaveBeenCalled()
    expect(api.updateRun).not.toHaveBeenCalled()
  })
})
