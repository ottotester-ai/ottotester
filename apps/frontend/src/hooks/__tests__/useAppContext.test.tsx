/**
 * AppContextProvider — variant auto-selection behavior.
 *
 * Coverage focus: the recovery effect that fixes a stale
 * `selected-variant-id` in localStorage. Three meaningful cases:
 *   1. Stale id (localStorage points to a variant that doesn't exist)
 *      → auto-select the first loaded variant for the current app.
 *   2. Valid id → no change (don't clobber the user's selection).
 *   3. Mixed variants from multiple apps in state → pick the first
 *      that belongs to selectedAppId, not just variants[0].
 *
 * Rest of the provider (workspace boot, apps load, error surfaces)
 * isn't covered here — the test scope is the stale-variant recovery fix.
 */
import { render, screen, waitFor, act } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockGetMe = vi.fn()
const mockGetById = vi.fn()
const mockGetAllApps = vi.fn()
const mockGetVariantsByApp = vi.fn()

vi.mock('@/lib/api', () => ({
  applicationsAPI: { getAll: () => mockGetAllApps() },
  variantsAPI: { getByApp: (appId: string) => mockGetVariantsByApp(appId) },
  workspacesAPI: {
    getMe: () => mockGetMe(),
    getById: (id: string) => mockGetById(id),
  },
}))

vi.mock('@/lib/workspace', () => ({
  setActiveWorkspaceId: vi.fn(),
}))

const { AppContextProvider, useAppContext } = await import('../useAppContext.js')

interface ProbeProps {
  onContext: (ctx: ReturnType<typeof useAppContext>) => void
}

function Probe({ onContext }: ProbeProps) {
  const ctx = useAppContext()
  onContext(ctx)
  return <div data-testid="probe">{ctx.selectedVariantId}</div>
}

const fakeWorkspace = {
  _id: 'ws-1', orgId: 'org-1', name: 'WS', createdAt: '', updatedAt: '',
}

const appA = { id: 'app-A', name: 'App A', templates: [] }
const appB = { id: 'app-B', name: 'App B', templates: [] }

const variantA1 = { id: 'va-1', applicationId: 'app-A', name: 'Dev', baseUrl: 'https://a1' }
const variantA2 = { id: 'va-2', applicationId: 'app-A', name: 'Prod', baseUrl: 'https://a2' }
const variantB1 = { id: 'vb-1', applicationId: 'app-B', name: 'Dev', baseUrl: 'https://b1' }

beforeEach(() => {
  mockGetMe.mockReset()
  mockGetById.mockReset()
  mockGetAllApps.mockReset()
  mockGetVariantsByApp.mockReset()
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
})

describe('AppContextProvider — variant auto-selection', () => {
  it('auto-selects first variant when localStorage id is stale', async () => {
    localStorage.setItem('selected-app-id', 'app-A')
    localStorage.setItem('selected-variant-id', 'STALE-DOES-NOT-EXIST')

    mockGetMe.mockResolvedValue(fakeWorkspace)
    mockGetAllApps.mockResolvedValue([appA])
    mockGetVariantsByApp.mockResolvedValue([variantA1, variantA2])

    let captured: ReturnType<typeof useAppContext> | undefined
    render(
      <MemoryRouter>
        <AppContextProvider>
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(captured?.selectedVariantId).toBe('va-1')
    })
    expect(captured?.selectedVariant?.id).toBe('va-1')
  })

  it('does NOT change selection when localStorage id is valid', async () => {
    localStorage.setItem('selected-app-id', 'app-A')
    localStorage.setItem('selected-variant-id', 'va-2')

    mockGetMe.mockResolvedValue(fakeWorkspace)
    mockGetAllApps.mockResolvedValue([appA])
    mockGetVariantsByApp.mockResolvedValue([variantA1, variantA2])

    let captured: ReturnType<typeof useAppContext> | undefined
    render(
      <MemoryRouter>
        <AppContextProvider>
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(captured?.selectedVariant?.id).toBe('va-2')
    })
    // Still the user's original choice — auto-select didn't fire.
    expect(captured?.selectedVariantId).toBe('va-2')
  })

  it('picks the first variant matching selectedAppId, not just variants[0]', async () => {
    // localStorage points to app-A; the variants list (returned from
    // refreshVariants for selectedAppId='app-A') would normally only
    // contain app-A variants, but if mixed state ever leaks in (e.g.,
    // race on app switch), the auto-select must still pick a valid
    // app-A variant rather than blindly grabbing variants[0].
    localStorage.setItem('selected-app-id', 'app-A')
    localStorage.setItem('selected-variant-id', 'STALE')

    mockGetMe.mockResolvedValue(fakeWorkspace)
    mockGetAllApps.mockResolvedValue([appA, appB])
    // Mixed: variantB1 first, then variantA1. The fix must skip B1
    // (different applicationId) and pick A1.
    mockGetVariantsByApp.mockResolvedValue([variantB1, variantA1])

    let captured: ReturnType<typeof useAppContext> | undefined
    render(
      <MemoryRouter>
        <AppContextProvider>
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(captured?.selectedVariantId).toBe('va-1')
    })
    expect(captured?.selectedVariant?.applicationId).toBe('app-A')
  })

  it('preserves the variant id when variants load REJECTS (transient error)', async () => {
    // Previously the .catch path cleared `selectedVariantId` on
    // ANY rejection, which silently destroyed the user's live
    // selection on transient errors (network blip, 5xx, brief
    // auth tick). The new behavior keeps the id; the next
    // successful fetch validates and either keeps or replaces.
    //
    // Mocking ordering — same as before: refreshVariants's
    // getByApp call fires first (synchronous before its await),
    // then refreshApps's Promise.all calls getByApp per app.
    localStorage.setItem('selected-app-id', 'app-A')
    localStorage.setItem('selected-variant-id', 'va-keep-me')

    mockGetMe.mockResolvedValue(fakeWorkspace)
    mockGetAllApps.mockResolvedValue([appA])
    mockGetVariantsByApp
      .mockRejectedValueOnce(new Error('boom'))    // 1st: refreshVariants
      .mockResolvedValueOnce([variantA1])          // 2nd: refreshApps bulk

    let captured: ReturnType<typeof useAppContext> | undefined
    render(
      <MemoryRouter>
        <AppContextProvider>
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    // Wait long enough for the rejected promise's microtask to
    // settle; the variant id must still be the localStorage value.
    await new Promise(r => setTimeout(r, 0))
    await waitFor(() => {
      expect(captured?.selectedVariantId).toBe('va-keep-me')
    })
  })

  it('clears selection on an ACTUAL workspace switch (post-boot)', async () => {
    // Distinct from the refresh case above: here the user is
    // already on ws-1, then navigates to /workspaces/ws-2/...
    // The boot effect must clear selection so the apps/variants
    // refetches don't briefly render with the old workspace's
    // selection.
    localStorage.setItem('selected-app-id', 'app-A')
    localStorage.setItem('selected-variant-id', 'va-1')

    const ws2 = { ...fakeWorkspace, _id: 'ws-2', name: 'WS-2' }
    // Each getById call returns the matching workspace.
    mockGetById.mockImplementation((id: string) =>
      Promise.resolve(id === 'ws-2' ? ws2 : fakeWorkspace),
    )
    // ws-1 has the user's app/variant; ws-2 has no apps so neither
    // the apps-load auto-select nor the variants-load auto-select can
    // re-populate the cleared selection and mask the assertion.
    mockGetAllApps
      .mockResolvedValueOnce([appA])
      .mockResolvedValueOnce([])
    mockGetVariantsByApp.mockResolvedValue([variantA1])

    let captured: ReturnType<typeof useAppContext> | undefined
    let goTo: ((path: string) => void) | undefined
    function NavCapture() {
      const navigate = useNavigate()
      goTo = (p: string) => navigate(p)
      return null
    }
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <AppContextProvider>
          <NavCapture />
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    // Wait for initial boot to settle on ws-1 with selection intact.
    await waitFor(() => {
      expect(captured?.workspaceId).toBe('ws-1')
      expect(captured?.selectedVariantId).toBe('va-1')
    })

    // Now simulate the user clicking a different workspace in the
    // header (or pasting a different URL) — selection must clear.
    await act(async () => {
      goTo!('/workspaces/ws-2/runner')
    })
    await waitFor(() => {
      expect(captured?.workspaceId).toBe('ws-2')
      expect(captured?.selectedAppId).toBe('')
      expect(captured?.selectedVariantId).toBe('')
    })
  })

  it('preserves selection on page refresh when URL workspace matches loaded one (initial boot)', async () => {
    // Bug repro: every refresh on a /workspaces/:wid/... URL was
    // clearing the user's persisted selection because the boot
    // effect couldn't tell "initial boot" from "active workspace
    // switch" (both saw `workspace?._id` as undefined). With the
    // gate on `workspace !== null`, initial boot now lets the
    // localStorage selection ride through; the downstream apps
    // and variants loaders validate it.
    localStorage.setItem('selected-app-id', 'app-A')
    localStorage.setItem('selected-variant-id', 'va-1')

    mockGetById.mockResolvedValue(fakeWorkspace)
    mockGetAllApps.mockResolvedValue([appA])
    mockGetVariantsByApp.mockResolvedValue([variantA1, variantA2])

    let captured: ReturnType<typeof useAppContext> | undefined
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <AppContextProvider>
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(captured?.workspaceId).toBe('ws-1')
    })
    // The whole point: selection is NOT wiped on boot.
    expect(captured?.selectedAppId).toBe('app-A')
    expect(captured?.selectedVariantId).toBe('va-1')
  })

  it('clears stale variant id when variants load resolves empty', async () => {
    // App exists but has no variants. Previously this state stuck
    // the user on a grayed Run button with the misleading "Variant
    // is selected but not loaded yet" tooltip — they had to switch
    // apps to recover. Now we clear the stale id so the tooltip
    // becomes "Select a variant from the header" (accurate) and
    // the empty header dropdown matches the empty state.
    localStorage.setItem('selected-app-id', 'app-A')
    localStorage.setItem('selected-variant-id', 'va-stale-from-prior-session')

    mockGetMe.mockResolvedValue(fakeWorkspace)
    mockGetAllApps.mockResolvedValue([appA])
    mockGetVariantsByApp.mockResolvedValue([])

    let captured: ReturnType<typeof useAppContext> | undefined
    render(
      <MemoryRouter>
        <AppContextProvider>
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(captured?.selectedVariantId).toBe('')
    })
  })
})

// "No apps yet" means the list has loaded and is empty: `apps` starts
// empty, so a screen telling someone to add their first app waits for this.
describe('AppContextProvider — appsLoaded', () => {
  it('is false while the app list loads, and true once it has, empty or not', async () => {
    let resolveApps: (apps: unknown[]) => void = () => {}
    mockGetMe.mockResolvedValue(fakeWorkspace)
    mockGetAllApps.mockReturnValue(new Promise(r => { resolveApps = r }))
    mockGetVariantsByApp.mockResolvedValue([])

    let captured: ReturnType<typeof useAppContext> | undefined
    render(
      <MemoryRouter>
        <AppContextProvider>
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )

    await waitFor(() => expect(captured).toBeDefined())
    expect(captured?.apps).toEqual([])
    expect(captured?.appsLoaded).toBe(false)

    await act(async () => { resolveApps([]) })
    await waitFor(() => expect(captured?.appsLoaded).toBe(true))
    expect(captured?.apps).toEqual([])
  })
})

// After a workspace switch, a slower answer for the workspace left behind
// must not replace the current one's list. An empty one would read as
// "no apps yet" in a workspace that has some.
describe('AppContextProvider — a late app list for a workspace already left', () => {
  it('keeps the current workspace\'s apps when the old one\'s answer arrives after them', async () => {
    const ws2 = { ...fakeWorkspace, _id: 'ws-2', name: 'WS-2' }
    mockGetById.mockImplementation((id: string) => Promise.resolve(id === 'ws-2' ? ws2 : fakeWorkspace))
    let resolveOld: (apps: unknown[]) => void = () => {}
    let resolveNew: (apps: unknown[]) => void = () => {}
    mockGetAllApps
      .mockReturnValueOnce(new Promise(r => { resolveOld = r }))
      .mockReturnValueOnce(new Promise(r => { resolveNew = r }))
    mockGetVariantsByApp.mockResolvedValue([])

    let captured: ReturnType<typeof useAppContext> | undefined
    let goTo: ((path: string) => void) | undefined
    function NavCapture() {
      const navigate = useNavigate()
      goTo = (p: string) => navigate(p)
      return null
    }
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <AppContextProvider>
          <NavCapture />
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(captured?.workspaceId).toBe('ws-1'))
    await act(async () => { goTo!('/workspaces/ws-2/runner') })
    await waitFor(() => expect(captured?.workspaceId).toBe('ws-2'))
    await waitFor(() => expect(mockGetAllApps).toHaveBeenCalledTimes(2))

    // The new workspace answers first, the one left behind second.
    await act(async () => { resolveNew([appB]) })
    await waitFor(() => expect(captured?.appsLoaded).toBe(true))
    await act(async () => { resolveOld([]) })

    expect(captured?.apps).toEqual([appB])
    expect(captured?.appsLoaded).toBe(true)
  })
})

describe('AppContextProvider — a failed app list for a workspace already left', () => {
  it('does not replace the current workspace\'s pages with the old one\'s error', async () => {
    const ws2 = { ...fakeWorkspace, _id: 'ws-2', name: 'WS-2' }
    mockGetById.mockImplementation((id: string) => Promise.resolve(id === 'ws-2' ? ws2 : fakeWorkspace))
    let rejectOld: (err: Error) => void = () => {}
    mockGetAllApps
      .mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject }))
      .mockResolvedValueOnce([appB])
    mockGetVariantsByApp.mockResolvedValue([])
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    let captured: ReturnType<typeof useAppContext> | undefined
    let goTo: ((path: string) => void) | undefined
    function NavCapture() {
      const navigate = useNavigate()
      goTo = (p: string) => navigate(p)
      return null
    }
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runner']}>
        <AppContextProvider>
          <NavCapture />
          <Probe onContext={c => { captured = c }} />
        </AppContextProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(captured?.workspaceId).toBe('ws-1'))
    await act(async () => { goTo!('/workspaces/ws-2/runner') })
    await waitFor(() => expect(captured?.appsLoaded).toBe(true))
    await act(async () => { rejectOld(new Error('workspace not found')) })

    expect(screen.queryByText(/Failed to load applications/)).toBeNull()
    expect(captured?.apps).toEqual([appB])
    consoleError.mockRestore()
  })
})
