/**
 * The Proposed list's filter to one document (`?referenceDocId=`) is
 * dropped when the application has no such document, so a deleted
 * document never leaves the list hiding everything behind a chip that
 * shows only an id. It is never checked against the wrong application:
 * a link into another application keeps its filter through the switch.
 */
import { render, act } from '@testing-library/react'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter, useLocation } from 'react-router-dom'

type Doc = { id: string; filename: string }
const appState = vi.hoisted(() => ({
  selectedAppId: 'app-1',
  apps: {} as Record<string, { id: string; name: string; referenceDocs?: Doc[] }>,
}))
const listState = vi.hoisted(() => ({ props: [] as Array<{ referenceDocId?: string | null; partId?: string | null }> }))

// The page reads two permissions for the Copy Tests dialog's import.
vi.mock('@/hooks/useCanI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useCanI')>()),
  useCanIWorkspace: () => true,
}))
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('react-router-dom')),
  useNavigate: () => vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testPlansAPI: { getTestCases: vi.fn(async () => []) },
    testScriptsAPI: { list: vi.fn(async () => []) },
    testSuitesAPI: { getByAppAndVariant: vi.fn(async () => []) },
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    applicationsAPI: {
      ...(actual.applicationsAPI as Record<string, unknown>),
      getApp: vi.fn(async () => null),
      scriptedStatus: vi.fn(async () => ({ variantId: 'v-1', summary: { proposed: 0, planned: 0 }, uncountedTestIds: [] })),
      getIntegrations: vi.fn(async () => ({})),
      listReferenceDocs: vi.fn(async () => []),
    },
  }
})

const setSelectedAppId = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useAppContext', () => ({
  // Read at render time, so a test can switch the selected app between renders.
  useAppContext: () => ({
    selectedAppId: appState.selectedAppId,
    selectedVariantId: 'v-1',
    selectedApp: appState.apps[appState.selectedAppId] ?? null,
    selectedVariant: { id: 'v-1', name: 'Staging' },
    allVariants: [{ id: 'v-1', name: 'Staging' }],
    setSelectedAppId,
    setSelectedVariantId: vi.fn(),
    refreshApp: vi.fn(async () => null),
  }),
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/components/CandidatesSection', () => ({
  CandidatesSection: (props: { referenceDocId?: string | null; partId?: string | null }) => {
    listState.props.push({ referenceDocId: props.referenceDocId, partId: props.partId })
    return <div />
  },
}))
vi.mock('@/components/ReferenceDocsSection', () => ({
  ReferenceDocsSection: () => <div />,
  REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES: 50 * 1024 * 1024,
}))
vi.mock('@/components/DocumentPartsReview', () => ({ DocumentReviewQueue: () => null }))
vi.mock('@/pages/AppIssueSourceCard', () => ({ IssueSourceBrowser: () => <div /> }))
vi.mock('../components/TestDetail', () => ({ TestDetail: () => <div /> }))
vi.mock('../components/SuiteDetail', () => ({ SuiteDetail: () => <div /> }))

const TestsPage = (await import('../index')).default

let search = ''
function LocationProbe() {
  search = useLocation().search
  return null
}

function page(url: string) {
  return (
    <MemoryRouter initialEntries={[url]}>
      <TestsPage />
      <LocationProbe />
    </MemoryRouter>
  )
}
const settle = () => act(async () => { await Promise.resolve() })
const params = () => new URLSearchParams(search)

beforeEach(() => {
  listState.props = []
  setSelectedAppId.mockReset()
  appState.selectedAppId = 'app-1'
  appState.apps = {
    'app-1': { id: 'app-1', name: 'USPTO Patents2', referenceDocs: [{ id: 'doc-1', filename: 'results.pdf' }] },
    'app-2': { id: 'app-2', name: 'USPTO Patents3', referenceDocs: [{ id: 'doc-2', filename: 'links.pdf' }] },
  }
})

describe('Tests page — a document filter for a document the app no longer has', () => {
  it('drops the document and part filters, and keeps the other parameters', async () => {
    render(page('/?stage=proposed&referenceDocId=deleted-doc&partId=p1&q=keep'), { wrapper: queryClientWrapper() })
    await settle()
    expect(params().get('referenceDocId')).toBeNull()
    expect(params().get('partId')).toBeNull()
    expect(params().get('stage')).toBe('proposed')
    expect(params().get('q')).toBe('keep')
    expect(listState.props.at(-1)?.referenceDocId).toBeNull()
  })

  it('keeps a filter for a document the app has', async () => {
    render(page('/?stage=proposed&referenceDocId=doc-1&partId=p1'), { wrapper: queryClientWrapper() })
    await settle()
    expect(params().get('referenceDocId')).toBe('doc-1')
    expect(params().get('partId')).toBe('p1')
  })

  it('leaves the filter alone while the app has not loaded', async () => {
    appState.apps = {}
    render(page('/?stage=proposed&referenceDocId=doc-1'), { wrapper: queryClientWrapper() })
    await settle()
    expect(params().get('referenceDocId')).toBe('doc-1')
  })

  it('leaves the filter alone while the app is shown but its documents have not loaded', async () => {
    appState.apps = { 'app-1': { id: 'app-1', name: 'USPTO Patents2' } }
    const view = render(page('/?stage=proposed&referenceDocId=doc-1'), { wrapper: queryClientWrapper() })
    await settle()
    expect(params().get('referenceDocId')).toBe('doc-1')
    appState.apps = { 'app-1': { id: 'app-1', name: 'USPTO Patents2', referenceDocs: [{ id: 'doc-1', filename: 'results.pdf' }] } }
    view.rerender(page('/?stage=proposed&referenceDocId=doc-1'))
    await settle()
    expect(params().get('referenceDocId')).toBe('doc-1')
  })

  it('a link to the selected app for a deleted document removes the handoff and both filters, and keeps the rest', async () => {
    render(page('/?stage=proposed&appId=app-1&variantId=v-1&referenceDocId=deleted-doc&partId=p1&q=keep'), { wrapper: queryClientWrapper() })
    await settle()
    await settle()
    for (const k of ['appId', 'variantId', 'referenceDocId', 'partId']) expect(params().get(k)).toBeNull()
    expect(params().get('stage')).toBe('proposed')
    expect(params().get('q')).toBe('keep')
  })

  it('keeps both filters through a link into another app, and checks them only once that app is showing', async () => {
    // The link names app-2 and its document; app-1 is selected when it lands.
    const view = render(
      page('/?stage=proposed&appId=app-2&variantId=v-1&referenceDocId=doc-2&partId=p2'),
      { wrapper: queryClientWrapper() },
    )
    await settle()
    expect(setSelectedAppId).toHaveBeenCalledWith('app-2')
    // Still on app-1, which has no doc-2: the filter must survive.
    expect(params().get('referenceDocId')).toBe('doc-2')
    expect(params().get('partId')).toBe('p2')

    appState.selectedAppId = 'app-2'
    view.rerender(page('/?stage=proposed&appId=app-2&variantId=v-1&referenceDocId=doc-2&partId=p2'))
    await settle()
    expect(params().get('referenceDocId')).toBe('doc-2')
    expect(params().get('partId')).toBe('p2')
    expect(params().get('appId')).toBeNull()
  })
})
