/**
 * The Tests page's side of one coverage count: the Proposed badge, and
 * "Show them" narrowing the Active list to the tests that count toward
 * no active suggestion.
 *
 * Both read the same status response as the Proposed tab's bar and
 * summary line, so what is worth pinning is that the badge is the
 * waiting count (proposed + planned) for the selected variant rather
 * than the app-wide total, and that the narrowed list is exactly the ids
 * in that response.
 */
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  getTestCases: vi.fn(),
  scriptedStatus: vi.fn(),
  listCandidates: vi.fn(),
}))

// The page reads two permissions for the Copy Tests dialog's import.
vi.mock('@/hooks/useCanI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useCanI')>()),
  useCanIWorkspace: () => true,
}))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testPlansAPI: { getTestCases: api.getTestCases },
    testScriptsAPI: { list: vi.fn(async () => []) },
    testSuitesAPI: { getByAppAndVariant: vi.fn(async () => []) },
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    testCasesAPI: { deleteAllByApp: vi.fn() },
    applicationsAPI: {
      ...(actual.applicationsAPI as Record<string, unknown>),
      getIntegrations: vi.fn(async () => ({})),
      scriptedStatus: api.scriptedStatus,
      listCandidates: api.listCandidates,
    },
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    selectedAppId: 'app-1',
    selectedVariantId: 'v-1',
    // The app-wide total the badge used to show. It must not appear.
    selectedApp: { id: 'app-1', name: 'USPTO Patent Search', candidateTestCount: 37 },
    selectedVariant: { id: 'v-1', name: 'Production' },
    allVariants: [{ id: 'v-1', name: 'Production' }],
  }),
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/components/CandidatesSection', () => ({
  // Stands in for the summary line's "Show them" link.
  CandidatesSection: ({ onShowUncounted }: { onShowUncounted?: () => void }) => (
    <button type="button" onClick={onShowUncounted}>Show them</button>
  ),
}))
vi.mock('@/components/ReferenceDocsSection', () => ({
  ReferenceDocsSection: () => <div />,
  REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES: 50 * 1024 * 1024,
}))
vi.mock('@/pages/AppIssueSourceCard', () => ({ IssueSourceBrowser: () => <div /> }))
vi.mock('../components/TestDetail', () => ({ TestDetail: () => <div /> }))
vi.mock('../components/SuiteDetail', () => ({ SuiteDetail: () => <div /> }))

const TestsPage = (await import('../index')).default

const CASES = [
  { id: 't-linked', name: 'Basic search with AND', status: 'scripted', priority: 'P1', categories: [] },
  { id: 't-loose-1', name: 'Design patent via Quick Lookup', status: 'scripted', priority: 'P1', categories: [] },
  { id: 't-loose-2', name: 'Seven-digit utility number', status: 'scripted', priority: 'P1', categories: [] },
]

const STATUS = {
  variantId: 'v-1',
  byCandidate: {},
  linksByCandidate: {},
  coverageByCandidate: {},
  summary: { total: 37, proposed: 26, planned: 2, scripted: 0, ready: 9 },
  uncountedTestIds: ['t-loose-1', 't-loose-2'],
}

beforeEach(() => {
  localStorage.clear()
  api.getTestCases.mockReset().mockResolvedValue(CASES)
  api.scriptedStatus.mockReset().mockResolvedValue(STATUS)
  api.listCandidates.mockReset().mockResolvedValue([])
})

const renderPage = () => render(<MemoryRouter><TestsPage /></MemoryRouter>, { wrapper: queryClientWrapper() })

describe('Tests page — the Proposed badge', () => {
  it('counts suggestions still waiting for a script in this variant, not every suggestion', async () => {
    renderPage()
    const tab = await screen.findByRole('tab', { name: /Proposed/ })
    // 26 proposed + 2 planned.
    await waitFor(() => expect(within(tab).getByText('28')).toBeInTheDocument())
    expect(within(tab).queryByText('37')).toBeNull()
  })

  // 9 ready and none only scripted: the 9 with tests.
  const TIP = "28 proposed tests don't have a test script yet in Production. The other 9 already have tests on the Active tab."

  it('says what it counts in the shared tip when the pointer is anywhere on the tab', async () => {
    renderPage()
    const tab = await screen.findByRole('tab', { name: /Proposed/ })
    await waitFor(() => expect(within(tab).getByText('28')).toBeInTheDocument())
    expect(within(tab).getByText('28')).not.toHaveAttribute('title')
    expect(screen.queryByRole('tooltip')).toBeNull()

    // The tab itself, not only its number.
    await userEvent.hover(tab)
    expect(screen.getByRole('tooltip')).toHaveTextContent(TIP)
    await userEvent.unhover(tab)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows the tip when the tab has keyboard focus, and still works as a tab', async () => {
    renderPage()
    const tab = await screen.findByRole('tab', { name: /Proposed/ })
    await waitFor(() => expect(within(tab).getByText('28')).toBeInTheDocument())
    fireEvent.click(tab)
    expect(tab).toHaveAttribute('aria-selected', 'true')
    act(() => tab.focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent(TIP)
    expect(tab).toHaveAccessibleDescription(TIP)

    fireEvent.keyDown(tab, { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: /^Active/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('shows no badge until the status is in, rather than the app-wide total', async () => {
    api.scriptedStatus.mockReturnValue(new Promise(() => {}))
    renderPage()
    const tab = await screen.findByRole('tab', { name: /Proposed/ })
    expect(within(tab).queryByText('37')).toBeNull()
    expect(within(tab).queryByText('28')).toBeNull()
  })
})

describe('Tests page — Show them', () => {
  it('opens the Active tab narrowed to exactly the uncounted tests, removable', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: /Proposed/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Show them' }))

    expect(await screen.findByText('Not counted toward coverage · 2')).toBeInTheDocument()
    expect(screen.getByText('Design patent via Quick Lookup')).toBeInTheDocument()
    expect(screen.getByText('Seven-digit utility number')).toBeInTheDocument()
    expect(screen.queryByText('Basic search with AND')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Clear this filter' }))
    expect(await screen.findByText('Basic search with AND')).toBeInTheDocument()
    expect(screen.queryByText(/Not counted toward coverage/)).toBeNull()
  })
})
