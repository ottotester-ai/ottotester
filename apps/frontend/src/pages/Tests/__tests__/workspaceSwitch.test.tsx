/**
 * The Tests page after a workspace switch.
 *
 * Switching workspace from the picker lands on Tests, so a switch made
 * while already on Tests keeps the page open. Its loads have no guard
 * against a late answer, so an answer for the workspace just left could
 * still fill the list. The page is keyed on the app context's workspace,
 * the way the Runs page is, so the old copy and its late answer go away
 * together.
 *
 * The context is switched the way the real one changes: first the new
 * workspace with no app or variant picked, then that workspace's app and
 * variant once its app list loads. The old workspace's answer is held
 * until the new one has shown, then released.
 *
 * The mocks are the ones the other whole-page Tests cases stand up, for
 * the same reason: the page reaches into several APIs as it loads.
 */
import { act, render, screen } from '@testing-library/react'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  getTestCases: vi.fn(),
  listScripts: vi.fn(),
  getSuites: vi.fn(),
  listForVariant: vi.fn(),
  getApp: vi.fn(),
  scriptedStatus: vi.fn(),
  coverage: vi.fn(),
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
    testScriptsAPI: { list: api.listScripts },
    testSuitesAPI: { getByAppAndVariant: api.getSuites },
    runTemplatesAPI: { listForVariant: api.listForVariant },
    runLimitsAPI: { get: vi.fn(async () => ({ maxTestCasesPerRun: 5 })) },
    applicationsAPI: {
      ...(actual.applicationsAPI as Record<string, unknown>),
      get: api.getApp,
      getIntegrations: vi.fn(async () => ({})),
      listReferenceDocs: vi.fn(async () => []),
      scriptedStatus: api.scriptedStatus,
      coverage: api.coverage,
    },
  }
})

/** The app context as the page sees it. A test changes it, then
 * re-renders, the way the real context changes under the page. */
const ctx = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
}))
function inWorkspace(workspace: 'a' | 'b') {
  ctx.value = {
    workspaceId: `ws-${workspace}`,
    selectedAppId: `app-${workspace}`,
    selectedVariantId: `v-${workspace}`,
    selectedApp: { id: `app-${workspace}`, name: `App ${workspace.toUpperCase()}` },
    selectedVariant: { id: `v-${workspace}`, name: 'Staging' },
    allVariants: [{ id: `v-${workspace}`, name: 'Staging' }],
    setSelectedAppId: () => {},
    setSelectedVariantId: () => {},
    refreshApp: async () => null,
  }
}
/** The real context's first step on a switch: the new workspace, with
 * the app and variant cleared until its app list loads. */
function switchedTo(workspace: 'a' | 'b') {
  ctx.value = {
    ...ctx.value,
    workspaceId: `ws-${workspace}`,
    selectedAppId: '',
    selectedVariantId: '',
    selectedApp: null,
    selectedVariant: null,
    allVariants: [],
  }
}
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ctx.value,
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/components/CandidatesSection', () => ({ CandidatesSection: () => <div /> }))
vi.mock('@/components/ReferenceDocsSection', () => ({
  ReferenceDocsSection: () => <div />,
  REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES: 50 * 1024 * 1024,
}))
vi.mock('@/pages/AppIssueSourceCard', () => ({ IssueSourceBrowser: () => <div /> }))
vi.mock('../components/TestDetail', () => ({ TestDetail: () => <div /> }))
vi.mock('../components/SuiteDetail', () => ({ SuiteDetail: () => <div /> }))

const TestsPage = (await import('../index')).default

function testCase(id: string, name: string) {
  return { id, name, status: 'scripted', priority: 'P1', tags: [], categories: ['ui'] }
}

beforeEach(() => {
  api.getTestCases.mockReset()
  api.listScripts.mockReset().mockResolvedValue([])
  api.getSuites.mockReset().mockResolvedValue([])
  api.listForVariant.mockReset().mockResolvedValue([])
  api.getApp.mockReset().mockResolvedValue(null)
  api.scriptedStatus.mockReset().mockResolvedValue({
    variantId: 'v-a', byCandidate: {}, linksByCandidate: {}, coverageByCandidate: {}, summary: {},
  })
  api.coverage.mockReset().mockResolvedValue(null)
})

describe('Tests page — switching workspace while on it', () => {
  it('lists only the new workspace tests, even when the old workspace answer arrives last', async () => {
    let answerForA!: (cases: unknown[]) => void
    api.getTestCases.mockImplementation((appId: string) =>
      appId === 'app-a'
        ? new Promise((resolve) => { answerForA = resolve })
        : Promise.resolve([testCase('tc-b', 'Search patents in B')]),
    )

    inWorkspace('a')
    const page = () => <MemoryRouter><TestsPage /></MemoryRouter>
    const { rerender } = render(page(), { wrapper: queryClientWrapper() })

    switchedTo('b')
    rerender(page())
    expect(await screen.findByText('Pick an app and variant')).toBeInTheDocument()

    inWorkspace('b')
    rerender(page())
    expect(await screen.findByText('Search patents in B')).toBeInTheDocument()

    await act(async () => {
      answerForA([testCase('tc-a', 'Search patents in A')])
    })

    expect(screen.queryByText('Search patents in A')).toBeNull()
    expect(screen.getByText('Search patents in B')).toBeInTheDocument()
  })
})
