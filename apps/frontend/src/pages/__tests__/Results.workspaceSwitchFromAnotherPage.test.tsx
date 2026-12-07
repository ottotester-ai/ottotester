/**
 * Switching workspace on another page, then landing on Runs, through the
 * real app context.
 *
 * The header picker always sends the user to the Runs page, and the app
 * context only learns the new workspace after looking it up. So when the
 * switch starts on another page, the Runs page opens while the context, and
 * the workspace the API calls go to, still name the old one. Its first load
 * fetches the old workspace's runs. Before the fix nothing loaded again, so
 * those runs stayed under the new workspace's name.
 *
 * The page is keyed on the context's workspace, not the address's, for
 * exactly this case. This test holds the lookup open, as a slow network
 * would, and checks that the page ends up showing the new workspace once
 * the context catches up. The other switch tests mock the context and move
 * it in one step, so they can't reach this path.
 */
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom'
import { getActiveWorkspaceId } from '@/lib/workspace'

const api = vi.hoisted(() => ({
  getById: vi.fn(),
  getMe: vi.fn(),
}))

/** What each workspace holds. The API answers for whichever workspace
 * `lib/workspace` names when the request is made, as `ws()` does. */
const DATA = vi.hoisted(() => ({
  'ws-a': {
    apps: [{ id: 'app-a', name: 'Shop', templates: [] }],
    variants: [{ id: 'v-a', applicationId: 'app-a', name: 'Staging A', baseUrl: 'https://a' }],
    runs: [{
      id: 'a1', applicationId: 'app-a', variantId: 'v-a', testSuiteId: 'suite-a1', runType: 'replay',
      status: 'completed', results: [], logs: [], startedAt: new Date().toISOString(),
      summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
    }],
    suites: [{ id: 'suite-a1', name: 'Checkout A', variantId: 'v-a' }],
  },
  'ws-b': { apps: [], variants: [], runs: [], suites: [] },
} as Record<string, {
  apps: unknown[]
  variants: Array<{ id: string; applicationId: string; name: string; baseUrl: string }>
  runs: unknown[]
  suites: unknown[]
}>))

const current = () => DATA[getActiveWorkspaceId() ?? 'ws-a']

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    workspacesAPI: { getById: api.getById, getMe: api.getMe },
    applicationsAPI: { getAll: async () => current().apps },
    variantsAPI: { getByApp: async (appId: string) => current().variants.filter((v) => v.applicationId === appId) },
    testRunsAPI: { getAll: async () => ({ runs: current().runs }), update: vi.fn(), getLogs: vi.fn().mockResolvedValue({ logs: [] }) },
    testSuitesAPI: { getAll: async () => current().suites },
    scheduledRunsAPI: { getAll: async () => [] },
    runTemplatesAPI: { listForVariant: async () => [] },
    getActiveRuns: async () => [],
    getTestRunStatus: async () => null,
    createWebSocketConnection: () => ({ close: vi.fn() }),
  }
})

const { AppContextProvider } = await import('@/hooks/useAppContext')
const Results = (await import('../Results')).default

/** Stands in for the Apps page: its only job here is the picker's jump. */
function AppsPage() {
  const navigate = useNavigate()
  return <button onClick={() => navigate('/workspaces/ws-b/results')}>Pick workspace B</button>
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('selected-app-id', 'app-a')
  api.getMe.mockReset()
  api.getById.mockReset().mockImplementation(async (id: string) => ({ _id: id, orgId: 'org-1', name: id }))
})

afterEach(() => {
  localStorage.clear()
})

describe('Runs page after switching workspace on another page', () => {
  it("shows the new workspace once the app finishes looking it up, not the old one's runs", async () => {
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-a/applications']}>
        <AppContextProvider>
          <Routes>
            <Route path="/workspaces/:workspaceId/applications" element={<AppsPage />} />
            <Route path="/workspaces/:workspaceId/results" element={<Results />} />
          </Routes>
        </AppContextProvider>
      </MemoryRouter>,
    )
    const pick = await screen.findByRole('button', { name: 'Pick workspace B' })

    // The lookup of B is slow: the Runs page opens before it ends.
    let finishLookup!: () => void
    api.getById.mockImplementationOnce((id: string) => new Promise((resolve) => {
      finishLookup = () => resolve({ _id: id, orgId: 'org-1', name: id })
    }))
    fireEvent.click(pick)
    await screen.findByRole('heading', { name: 'Runs' })
    expect(getActiveWorkspaceId()).toBe('ws-a')

    await act(async () => { finishLookup() })

    await waitFor(() => expect(getActiveWorkspaceId()).toBe('ws-b'))
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument()
    expect(screen.queryByText('Checkout A')).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^Completed/ }).closest('label')).toHaveTextContent(/^Completed$/)
  })
})
