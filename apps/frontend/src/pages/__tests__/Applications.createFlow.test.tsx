/**
 * Applications — what the page does when the New App dialog finishes.
 *
 * The dialog itself (steps, saving rules, retry) is pinned in
 * `NewAppWizard.test.tsx`. This file pins the page's half, through the
 * real dialog: after both saves, the page MUST
 *   1. await the app-list refresh, so the new app is in the list,
 *   2. then select the new app AND its new variant (the header resolves
 *      its selection against that list, and a new app must never be
 *      paired with the previous app's variant),
 *   3. leave the address alone: the page has no tabs any more, and the
 *      variant row, where a scan shows its progress, is always on screen,
 *   4. start a scan only for Create & Scan,
 * and a refresh failure after successful saves is not a save failure.
 *
 * Separate file from Applications.test.tsx (which carries pure-
 * helper tests with no rendering) so the heavy <Applications/>
 * render + module-scope vi.mock stubs don't contaminate the
 * pure-helper test isolation.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock the AppContext hook with module-scoped spy setters. The
// rendered `apps` array stays empty throughout these tests — the
// page mounts via the empty-state CTA, which is sufficient for the
// create-flow contract (we're verifying the setter calls, not the
// downstream Header rendering).
const mockSetSelectedAppId = vi.fn<(id: string) => void>()
const mockSetSelectedVariantId = vi.fn<(id: string) => void>()
const mockRefreshApps = vi.fn<() => Promise<unknown[]>>()
const mockRefreshApp = vi.fn()
const mockRefreshVariants = vi.fn()

// Empty for the New App tests; the Save & Scan tests put one app here.
let mockApps: Array<{ id: string; name: string }> = []

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    apps: mockApps,
    selectedAppId: '',
    setSelectedAppId: mockSetSelectedAppId,
    setSelectedVariantId: mockSetSelectedVariantId,
    refreshApps: mockRefreshApps,
    refreshApp: mockRefreshApp,
    refreshVariants: mockRefreshVariants,
  }),
}))

// Toast hook — the page calls `useToast()` at top level. Spy on
// the toast fn so we can assert failure-path messaging (the
// refresh-fails branch must NOT show a "Failed to save" toast,
// since the saves themselves succeeded).
const mockToast = vi.fn()
vi.mock('@/hooks/useToast', () => ({
  useToast: () => mockToast,
}))

// Applications calls useWorkspacePath() (for the old Candidate-Tests
// deep-link redirect). The real hook reads useAppContextOptional,
// which the useAppContext mock above doesn't provide; stub the path
// resolver to identity so the page mounts.
vi.mock('@/hooks/useWorkspacePath', () => ({
  useWorkspacePath: () => (p: string) => p,
}))

// API client mocks. The New App dialog saves through
// `applicationsAPI.create` then `variantsAPI.create`; Create & Scan
// then scans through `variantsAPI.rescan`. `variantsAPI.getByApp` is
// called by the per-app variants-load effect and is harmless empty.
const mockCreate = vi.fn()
const mockVariantCreate = vi.fn()
const mockRescan = vi.fn()
vi.mock('@/lib/api', () => ({
  applicationsAPI: {
    create: mockCreate,
    update: vi.fn(),
    delete: vi.fn(),
    getAll: vi.fn().mockResolvedValue([]),
    getById: vi.fn(),
    connectIssueTracking: vi.fn(),
    listIssueTrackingRepos: vi.fn(),
    scriptedStatus: vi.fn().mockResolvedValue({ summary: { ready: 0 }, variantId: '' }),
  },
  variantsAPI: {
    getByApp: vi.fn().mockResolvedValue([]),
    getById: vi.fn(),
    create: mockVariantCreate,
    update: vi.fn(),
    delete: vi.fn(),
    rescan: mockRescan,
  },
  // The read-only Sign-in tile loads the helper-name catalog and
  // per-variant credentials. Stubbed so this create-flow test mounts.
  systemFixturesAPI: { list: vi.fn().mockResolvedValue([]) },
  testDataAPI: { get: vi.fn().mockResolvedValue({ credentials: [] }) },
}))

// Heavy sub-components are stubbed so the page can mount without
// pulling in their fetch chains. The create flow we're testing
// doesn't interact with these panels.
vi.mock('@/components/ReferenceDocsSection', () => ({
  ReferenceDocsSection: () => null,
}))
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
vi.mock('@/components/ConfirmDialog', () => ({
  ConfirmDialog: () => null,
  TypedConfirmDialog: () => null,
}))

const { default: Applications } = await import('../Applications.js')

const SERVER_VARIANT_ID = 'server-variant-1'

beforeEach(() => {
  mockSetSelectedAppId.mockReset()
  mockSetSelectedVariantId.mockReset()
  mockRefreshApps.mockReset().mockResolvedValue([])
  mockRefreshApp.mockReset()
  mockRefreshVariants.mockReset()
  mockCreate.mockReset()
  mockApps = []
  // The server picks a new variant's id and ignores any id sent, so the
  // page must use the one it returns.
  mockVariantCreate.mockReset().mockResolvedValue({ id: SERVER_VARIANT_ID })
  mockRescan.mockReset().mockResolvedValue({ framework: 'react' })
  mockToast.mockReset()
})

/** Shows the page's query string, so a test can check the page adds no
 * `?tab=`. It used to switch to the Variants tab here; the variant rows
 * are now always on screen. */
function LocationProbe() {
  const { search } = useLocation()
  return <output data-testid="search">{search}</output>
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Applications />
      <LocationProbe />
    </MemoryRouter>,
  )
}

/** Open New App from the empty state and fill both steps. */
async function createThroughDialog(
  user: ReturnType<typeof userEvent.setup>,
  finish: RegExp = /Create & Scan/,
) {
  await user.click(screen.getByRole('button', { name: /Create app/i }))
  await user.type(await screen.findByPlaceholderText('My App'), 'Freshly Created')
  await user.click(screen.getByRole('button', { name: /Next/ }))
  await user.type(screen.getByPlaceholderText('Production'), 'Production')
  await user.type(screen.getByPlaceholderText('https://app.example.com'), 'https://shop.example.com')
  await user.click(screen.getByRole('button', { name: finish }))
}

/** The id the server gave the variant it saved. */
function savedVariantId(): string {
  return SERVER_VARIANT_ID
}

describe('Applications — after the New App dialog finishes', () => {
  it('selects the new app and its new variant', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValue({ id: 'app-new', name: 'Freshly Created' })
    renderPage()
    await createThroughDialog(user)

    await waitFor(() => expect(mockSetSelectedAppId).toHaveBeenCalledWith('app-new'))
    expect(mockVariantCreate.mock.calls[0][0].applicationId).toBe('app-new')
    expect(mockSetSelectedVariantId).toHaveBeenCalledWith(savedVariantId())
  })

  it('starts a scan of the new variant for Create & Scan, without changing the address', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValue({ id: 'app-new', name: 'Freshly Created' })
    renderPage()
    await createThroughDialog(user)

    await waitFor(() => expect(mockRescan).toHaveBeenCalledWith(savedVariantId()))
    expect(mockVariantCreate.mock.calls[0][0]).not.toHaveProperty('_id')
    expect(screen.getByTestId('search').textContent).toBe('')
  })

  it('starts no scan for Create without scanning', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValue({ id: 'app-new', name: 'Freshly Created' })
    renderPage()
    await createThroughDialog(user, /Create without scanning/)

    await waitFor(() => expect(mockSetSelectedVariantId).toHaveBeenCalledWith(savedVariantId()))
    expect(screen.getByTestId('search').textContent).toBe('')
    expect(mockRescan).not.toHaveBeenCalled()
  })

  it('refreshes the apps list BEFORE switching selection (no stale-list flash)', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValue({ id: 'app-new', name: 'Freshly Created' })

    // Track call order. The Header resolves `currentOption` against
    // the AppContext's `apps[]` array, so pointing at an id not yet
    // in the list would render "Select app…" for one frame.
    const callOrder: string[] = []
    mockRefreshApps.mockImplementation(async () => {
      callOrder.push('refreshApps')
      return []
    })
    mockSetSelectedAppId.mockImplementation(() => {
      callOrder.push('setSelectedAppId')
    })

    renderPage()
    await createThroughDialog(user)

    await waitFor(() => {
      expect(callOrder).toContain('setSelectedAppId')
    })
    // Assert refreshApps was actually recorded first; `indexOf === -1`
    // would otherwise false-pass, since -1 is less than any index.
    expect(callOrder).toContain('refreshApps')
    expect(callOrder.indexOf('refreshApps')).toBeLessThan(
      callOrder.indexOf('setSelectedAppId'),
    )
  })

  it('still switches selection (and does NOT toast "save failed") when both saves succeed but refresh fails', async () => {
    // The refresh runs after the saves, outside their error handling, so
    // a network blip after a successful save is not misreported as a
    // failed save. The header shows the new app after the next reload.
    const user = userEvent.setup()
    mockCreate.mockResolvedValue({ id: 'app-new', name: 'Freshly Created' })
    mockRefreshApps.mockRejectedValueOnce(new Error('Network blip'))

    renderPage()
    await createThroughDialog(user)

    await waitFor(() => {
      expect(mockSetSelectedAppId).toHaveBeenCalledWith('app-new')
    })
    expect(mockSetSelectedVariantId).toHaveBeenCalledWith(savedVariantId())
    const saveFailureToasts = mockToast.mock.calls.filter(
      ([opts]) => typeof opts === 'object' && /Failed to save/.test(opts?.title ?? ''),
    )
    expect(saveFailureToasts).toHaveLength(0)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('selects the app with no variant when the dialog is closed after the variant failed', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValue({ id: 'app-new', name: 'Freshly Created' })
    mockVariantCreate.mockReset().mockRejectedValue(new Error('bad url'))
    renderPage()
    await createThroughDialog(user)
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(mockSetSelectedAppId).toHaveBeenCalledWith('app-new'))
    expect(mockSetSelectedVariantId).toHaveBeenCalledWith('')
    expect(screen.getByTestId('search').textContent).toBe('')
    expect(mockRescan).not.toHaveBeenCalled()
  })

  it('does not call selection setters before the user finishes the dialog', async () => {
    // Mounting the page, opening the dialog and moving to step 2 must
    // not touch the selection; it changes only once an app is saved.
    const user = userEvent.setup()
    renderPage()
    expect(mockSetSelectedAppId).not.toHaveBeenCalled()
    expect(mockSetSelectedVariantId).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /Create app/i }))
    await user.type(await screen.findByPlaceholderText('My App'), 'Freshly Created')
    await user.click(screen.getByRole('button', { name: /Next/ }))
    expect(mockCreate).not.toHaveBeenCalled()
    expect(mockSetSelectedAppId).not.toHaveBeenCalled()
    expect(mockSetSelectedVariantId).not.toHaveBeenCalled()
  })

  it('opens the same dialog from the New App button', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: /New App/ }))
    expect(await screen.findByRole('list', { name: 'Step 1 of 2' })).toBeTruthy()
  })
})

describe('Applications — Save & Scan for a new variant of an existing app', () => {
  it('scans the id the server returns, and sends no id of its own', async () => {
    const user = userEvent.setup()
    mockApps = [{ id: 'app-1', name: 'Acme Shop' }]
    renderPage()
    await user.click((await screen.findAllByRole('button', { name: /Add variant/ }))[0])
    await user.type(await screen.findByPlaceholderText('Production'), 'Staging')
    await user.type(screen.getByPlaceholderText('https://app.example.com'), 'https://staging.acme.com')
    await user.click(screen.getByRole('button', { name: /Save & Scan/ }))

    await waitFor(() => expect(mockRescan).toHaveBeenCalledWith(SERVER_VARIANT_ID))
    expect(mockVariantCreate.mock.calls[0][0]).toMatchObject({ applicationId: 'app-1' })
    expect(mockVariantCreate.mock.calls[0][0]).not.toHaveProperty('_id')
  })
})
