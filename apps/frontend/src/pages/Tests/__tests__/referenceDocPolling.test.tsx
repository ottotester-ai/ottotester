/**
 * The Tests page refreshes its documents while they are still being read.
 *
 * The hook's own rules are covered in `useReferenceDocExtractionPolling`.
 * What this file pins is that the page actually CALLS it, which is the
 * part that was missing for ten days and the part nothing else can catch.
 * A page that does not poll throws nothing, renders nothing different at
 * mount, and fails no other test: the row simply never changes and only a
 * human watching it notices.
 *
 * That is the same shape as the two other things a move to this page left
 * behind. The move dropped the scripted-status fetch (restored later),
 * and a later change dropped this loop. Wiring a page to a hook is
 * exactly the kind of line a refactor deletes without consequence, so it
 * gets its own assertion.
 */
import { render, act } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const refreshApp = vi.hoisted(() => vi.fn(async () => null))
const appState = vi.hoisted(() => ({
  docs: [] as Array<{ id: string; filename: string; extractionStatus?: string; readProgress?: { partIds: string[]; partsDone: number; roundSize: number } }>,
}))
const listState = vi.hoisted(() => ({ refreshKeys: [] as Array<number | undefined> }))

// The page reads two permissions for the Copy Tests dialog's import.
vi.mock('@/hooks/useCanI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useCanI')>()),
  useCanIWorkspace: () => true,
}))
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('react-router-dom')),
  useNavigate: () => vi.fn(),
}))

const api = vi.hoisted(() => ({
  getTestCases: vi.fn(),
  listScripts: vi.fn(),
  getSuites: vi.fn(),
  listForVariant: vi.fn(),
  getApp: vi.fn(),
  scriptedStatus: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testPlansAPI: { getTestCases: api.getTestCases },
    testScriptsAPI: { list: api.listScripts },
    testSuitesAPI: { getByAppAndVariant: api.getSuites },
    runTemplatesAPI: { listForVariant: api.listForVariant },
    applicationsAPI: {
      ...(actual.applicationsAPI as Record<string, unknown>),
      getApp: api.getApp,
      scriptedStatus: api.scriptedStatus,
      getIntegrations: vi.fn(async () => ({})),
      listReferenceDocs: vi.fn(async () => []),
    },
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    selectedAppId: 'app-1',
    selectedVariantId: 'v-1',
    // Read at render time so a test can choose the statuses before mount.
    selectedApp: { id: 'app-1', name: 'USPTO Patent Search', referenceDocs: appState.docs },
    selectedVariant: { id: 'v-1', name: 'Staging' },
    allVariants: [{ id: 'v-1', name: 'Staging' }],
    refreshApp,
  }),
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/components/CandidatesSection', () => ({
  CandidatesSection: (props: { refreshKey?: number }) => {
    listState.refreshKeys.push(props.refreshKey)
    return <div data-testid="candidates-section" />
  },
}))
vi.mock('@/components/ReferenceDocsSection', () => ({
  ReferenceDocsSection: () => <div />,
  REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES: 50 * 1024 * 1024,
}))
vi.mock('@/pages/AppIssueSourceCard', () => ({ IssueSourceBrowser: () => <div /> }))
vi.mock('../components/TestDetail', () => ({ TestDetail: () => <div /> }))
vi.mock('../components/SuiteDetail', () => ({ SuiteDetail: () => <div /> }))

const TestsPage = (await import('../index')).default

function doc(extractionStatus?: string) {
  return { id: 'doc-1', filename: 'spec.pdf', ...(extractionStatus ? { extractionStatus } : {}) }
}

beforeEach(() => {
  // `shouldAdvanceTime` so the page's own async mount still settles while
  // the poll interval is under this test's control.
  vi.useFakeTimers({ shouldAdvanceTime: true })
  refreshApp.mockClear()
  api.getTestCases.mockReset().mockResolvedValue([])
  api.listScripts.mockReset().mockResolvedValue([])
  api.getSuites.mockReset().mockResolvedValue([])
  api.listForVariant.mockReset().mockResolvedValue([])
  api.scriptedStatus.mockReset().mockResolvedValue({ variantId: 'v-1', summary: { proposed: 0, planned: 0 }, uncountedTestIds: [] })
  api.getApp.mockReset().mockResolvedValue({ id: 'app-1', name: 'USPTO Patent Search' })
})

afterEach(() => { vi.useRealTimers() })

async function mountAndWait(): Promise<void> {
  render(<MemoryRouter><TestsPage /></MemoryRouter>, { wrapper: queryClientWrapper() })
  // Let the page's mount-time fetches settle so their own state updates
  // are not mistaken for a poll.
  await act(async () => { await Promise.resolve() })
  refreshApp.mockClear()
}

describe('Tests page — the Proposed list follows a read in rounds', () => {
  it('reloads the list when a round finishes, and not on an unchanged refresh', async () => {
    const reading = (partsDone: number) => [{
      ...doc('extracting'),
      readProgress: { partIds: Array.from({ length: 14 }, (_, i) => `p${i}`), partsDone, roundSize: 6 },
    }]
    appState.docs = reading(6)
    listState.refreshKeys = []
    const view = render(<MemoryRouter initialEntries={['/?stage=proposed']}><TestsPage /></MemoryRouter>, { wrapper: queryClientWrapper() })
    await act(async () => { await Promise.resolve() })
    const first = listState.refreshKeys.at(-1)
    expect(first).toBeDefined()

    view.rerender(<MemoryRouter initialEntries={['/?stage=proposed']}><TestsPage /></MemoryRouter>)
    await act(async () => { await Promise.resolve() })
    expect(listState.refreshKeys.at(-1)).toBe(first)

    appState.docs = reading(12)
    view.rerender(<MemoryRouter initialEntries={['/?stage=proposed']}><TestsPage /></MemoryRouter>)
    await act(async () => { await Promise.resolve() })
    expect(listState.refreshKeys.at(-1)).toBe((first ?? 0) + 1)
  })
})

describe('Tests page — coverage follows a read in rounds', () => {
  it('reads the status again and marks coverage out of date when a round finishes', async () => {
    const reading = (partsDone: number) => [{
      ...doc('extracting'),
      readProgress: { partIds: Array.from({ length: 14 }, (_, i) => `p${i}`), partsDone, roundSize: 6 },
    }]
    appState.docs = reading(6)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<MemoryRouter><TestsPage /></MemoryRouter>, { wrapper: queryClientWrapper(client) })
    await act(async () => { await Promise.resolve() })
    const reads = api.scriptedStatus.mock.calls.length
    client.setQueryData(['coverage', 'app-1', 'v-1'], { variantId: 'v-1' })

    appState.docs = reading(12)
    view.rerender(<MemoryRouter><TestsPage /></MemoryRouter>)
    await act(async () => { await Promise.resolve() })
    expect(api.scriptedStatus.mock.calls.length).toBeGreaterThan(reads)
    expect(client.getQueryState(['coverage', 'app-1', 'v-1'])?.isInvalidated).toBe(true)
  })
})

describe('Tests page — document status polling', () => {
  it('refreshes on its own while a document is still being read', async () => {
    appState.docs = [doc('extracting')]

    await mountAndWait()
    await act(async () => { vi.advanceTimersByTime(3000) })

    // The whole point: nobody clicked anything, and the page asked again.
    expect(refreshApp).toHaveBeenCalledWith('app-1')
  })

  it('refreshes while a document is still queued', async () => {
    // "Queued" is where a document waits behind another one, and it is the
    // status the reported failure was stuck on.
    appState.docs = [doc('pending')]

    await mountAndWait()
    await act(async () => { vi.advanceTimersByTime(3000) })

    expect(refreshApp).toHaveBeenCalledWith('app-1')
  })

  it('does not refresh when every document has settled', async () => {
    // The other half. A page that polls a finished document forever is a
    // page hammering the server for nothing.
    appState.docs = [doc('done')]

    await mountAndWait()
    await act(async () => { vi.advanceTimersByTime(9000) })

    expect(refreshApp).not.toHaveBeenCalled()
  })

  it('does not refresh when there are no documents at all', async () => {
    appState.docs = []

    await mountAndWait()
    await act(async () => { vi.advanceTimersByTime(9000) })

    expect(refreshApp).not.toHaveBeenCalled()
  })
})
