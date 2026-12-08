/**
 * Entry-point pages render <EmptyState> when their lists are empty.
 * Pins the user-facing acceptance: each of the six
 * pages the issue called out shows the customer-engaging "Create
 * your first X" pattern when there's no data, not a bare "No results"
 * line.
 *
 * Per-page coverage:
 *   - Applications  → "No apps yet" + "Create app" CTA (also tested
 *     end-to-end via Applications.createFlow.test.tsx; here we pin
 *     the copy as a regression catch).
 *   - Tests         → "Pick an app and variant" entry-barrier state
 *                     and "No tests yet" empty-list state.
 *   - Hints         → "Pick an app and variant" entry-barrier state.
 *
 * Reference Docs, Variants, and Suites empty states aren't pure top-
 * level pages — they're sub-sections inside Applications / Tests.
 * Their copy is pinned by the page-level tests (Applications.createFlow
 * + Tests page renderer covers them by descendant).
 */
import { describe, it, expect, vi } from 'vitest'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

// --- Common module-scope mocks --------------------------------------

// Identity hook — none of the empty-state branches we test depend on
// a real user, but several deep imports call it transitively.
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({
    state: { status: 'ready', identity: { user: { timezone: 'UTC' } } },
  }),
}))

// Toast — present so `useToast()` resolves; never asserted here.
vi.mock('@/hooks/useToast', () => ({
  useToast: () => vi.fn(),
}))

// Workspace path resolver — returns the input verbatim so router
// links land on a deterministic href.
vi.mock('@/hooks/useWorkspacePath', () => ({
  useWorkspacePath: () => (p: string) => p,
}))

// --- Tests page -----------------------------------------------------

const ctxRef: {
  selectedApp: { id: string; name: string } | null
  selectedAppId: string
  selectedVariantId: string
} = {
  selectedApp: null,
  selectedAppId: '',
  selectedVariantId: '',
}

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    ...ctxRef,
    apps: [],
    setSelectedAppId: vi.fn(),
    setSelectedVariantId: vi.fn(),
    refreshApps: vi.fn(),
    refreshApp: vi.fn(),
    refreshVariants: vi.fn(),
  }),
}))

// Tests page's data hook — drive it from a module-scope state so each
// test can flip "no cases" vs "no app selected" without remounting
// React's tree.
const testsDataRef = {
  cases: [] as unknown[],
  suites: [] as unknown[],
  scriptByCaseId: {},
  loading: false,
  error: null as string | null,
  reload: vi.fn(),
}
vi.mock('@/pages/Tests/useTestsData', () => ({
  useTestsData: () => testsDataRef,
}))

// Tests page selection hook — stub to "nothing selected".
vi.mock('@/pages/Tests/useTestsSelection', () => ({
  useTestsSelection: () => ({
    selection: null,
    groupBy: 'suite',
    sortBy: 'name',
    setSelection: vi.fn(),
    setGroupBy: vi.fn(),
    setSortBy: vi.fn(),
  }),
  // The Tests page now imports parseStage from this module to
  // read the `?stage=` value; the mock must export it. Default (no
  // `?stage=`) resolves to the Active stage, which is where both
  // empty-state branches below live.
  parseStage: (raw: string | null) => (raw === 'proposed' ? 'proposed' : 'active'),
  // And `?step=`, the step a run log link opened a test at: none here.
  parseStepParam: () => undefined,
}))

// Heavy detail panes — stubbed so the empty-list branch is testable
// without mounting Monaco / drag-drop / dialog trees.
vi.mock('@/pages/Tests/components/TestsSidebar', () => ({
  TestsSidebar: () => <div data-testid="sidebar-stub" />,
}))
vi.mock('@/pages/Tests/components/TestDetail', () => ({
  TestDetail: () => <div data-testid="test-detail-stub" />,
}))
vi.mock('@/pages/Tests/components/SuiteDetail', () => ({
  SuiteDetail: () => <div data-testid="suite-detail-stub" />,
}))
vi.mock('@/pages/Tests/components/NewSuiteDialog', () => ({
  NewSuiteDialog: () => null,
}))
vi.mock('@/components/ConfirmDeleteDialog', () => ({
  ConfirmDeleteDialog: () => null,
}))
vi.mock('@/components/ResizablePanels', () => ({
  ResizablePanels: ({ left, right }: { left: React.ReactNode; right: React.ReactNode }) => (
    <div>{left}{right}</div>
  ),
}))

import TestsPage from '@/pages/Tests'
import HintsPage from '@/pages/Hints'

function inRouter(node: React.ReactNode) {
  return render(<MemoryRouter>{node}</MemoryRouter>, { wrapper: queryClientWrapper() })
}

describe('Tests page — empty-state copy', () => {
  it('shows the "Pick an app and variant" empty state when no scope is selected', () => {
    ctxRef.selectedApp = null
    ctxRef.selectedAppId = ''
    ctxRef.selectedVariantId = ''
    inRouter(<TestsPage />)
    expect(screen.getByText('Pick an app and variant')).toBeInTheDocument()
    expect(screen.getByText(/Tests are scoped to a specific app and variant/)).toBeInTheDocument()
  })

  it('shows the "No tests yet" empty state when scope is set but the variant has no tests', () => {
    ctxRef.selectedApp = { id: 'a-1', name: 'App' }
    ctxRef.selectedAppId = 'a-1'
    ctxRef.selectedVariantId = 'v-1'
    testsDataRef.cases = []
    testsDataRef.suites = []
    testsDataRef.loading = false
    inRouter(<TestsPage />)
    expect(screen.getByText('No tests yet')).toBeInTheDocument()
    // Creating tests lives on this page now (New Test), so the empty state
    // points there instead of sending you to the Runs page.
    expect(screen.getByText(/Press New Test to have OttoTester look around the app/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Go to Runs/i })).toBeNull()
  })
})

// --- Hints page -----------------------------------------------------

// hintsAPI is touched on mount only when a variant is selected — the
// empty-state branch we test renders BEFORE the fetch fires. A stub
// keeps the import path resolvable.
vi.mock('@/lib/api', async (orig) => {
  const actual = await orig<typeof import('@/lib/api')>()
  return {
    ...actual,
    hintsAPI: {
      list: vi.fn().mockResolvedValue([]),
      injected: vi.fn().mockResolvedValue([]),
    },
  }
})

vi.mock('@/hooks/usePersistedState', () => ({
  usePersistedState: (_k: string, initial: unknown) => {
    let v = initial
    return [v, (next: unknown) => { v = next }]
  },
}))
vi.mock('@/hooks/useConfirm', () => ({
  useConfirm: () => vi.fn(),
}))
vi.mock('@/hooks/useAsyncAction', () => ({
  useAsyncAction: (fn: () => Promise<unknown>) => ({
    trigger: fn,
    inFlight: false,
  }),
}))

describe('Hints page — empty-state copy', () => {
  it('shows the "Pick an app and variant" empty state when no variant is selected', () => {
    ctxRef.selectedApp = null
    ctxRef.selectedAppId = ''
    ctxRef.selectedVariantId = ''
    inRouter(<HintsPage />)
    expect(screen.getByText('Pick an app and variant')).toBeInTheDocument()
    expect(screen.getByText(/Memory entries are scoped/)).toBeInTheDocument()
  })
})
