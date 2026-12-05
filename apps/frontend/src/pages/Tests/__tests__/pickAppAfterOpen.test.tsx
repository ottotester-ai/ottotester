/**
 * The Tests page opened before an app and variant are picked, then given
 * one. The first render stops at the "Pick an app and variant" screen,
 * and the next renders the whole page, so every hook the page uses must
 * run before that early return. A hook placed after it makes React throw
 * ("rendered more hooks than during the previous render") the moment an
 * app is picked, and the page shows its error screen instead of tests.
 */
import { render, screen, waitFor } from '@testing-library/react'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const ctx = vi.hoisted(() => ({
  value: {
    selectedAppId: null as string | null,
    selectedVariantId: null as string | null,
    selectedApp: null as { id: string; name: string } | null,
    selectedVariant: null as { id: string; name: string } | null,
    allVariants: [] as Array<{ id: string; name: string }>,
  },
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
    testPlansAPI: {
      getTestCases: vi.fn(async () => [
        // Planned, so Resume Tests has one test to pick up.
        { id: 't-1', name: 'Basic search with AND', status: 'planned', priority: 'P1', categories: [] },
      ]),
    },
    testScriptsAPI: { list: vi.fn(async () => []) },
    testSuitesAPI: { getByAppAndVariant: vi.fn(async () => []) },
    runTemplatesAPI: {
      listForVariant: vi.fn(async () => [
        { id: 'tpl-res', kind: 'resume', isDefault: true, pool: 'manual', name: 'Default Resume Incomplete Work', maxTestCases: 5 },
      ]),
    },
    testCasesAPI: { deleteAllByApp: vi.fn() },
    applicationsAPI: {
      ...(actual.applicationsAPI as Record<string, unknown>),
      getIntegrations: vi.fn(async () => ({})),
      scriptedStatus: vi.fn(async () => ({
        variantId: 'v-1',
        byCandidate: {},
        linksByCandidate: {},
        coverageByCandidate: {},
        summary: { total: 0, proposed: 0, planned: 0, scripted: 0, ready: 0 },
        uncountedTestIds: [],
      })),
      listCandidates: vi.fn(async () => []),
    },
  }
})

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

describe('Tests page — an app picked after the page opens', () => {
  it('shows the tests and Resume Tests, not an error, once an app and variant are picked', async () => {
    // A fresh element each time, so React renders the page again rather
    // than skipping an element it has already seen.
    const page = () => <MemoryRouter initialEntries={['/tests?stage=active']}><TestsPage /></MemoryRouter>
    const { rerender } = render(page(), { wrapper: queryClientWrapper() })
    expect(screen.getByText('Pick an app and variant')).toBeInTheDocument()

    ctx.value = {
      selectedAppId: 'app-1',
      selectedVariantId: 'v-1',
      selectedApp: { id: 'app-1', name: 'USPTO Patent Search' },
      selectedVariant: { id: 'v-1', name: 'Production' },
      allVariants: [{ id: 'v-1', name: 'Production' }],
    }
    rerender(page())

    expect(await screen.findByText('Basic search with AND')).toBeInTheDocument()
    expect(screen.queryByText('Pick an app and variant')).toBeNull()
    // The count the crashing hook computed, shown on the button.
    const resume = await screen.findByRole('button', { name: /^Resume Tests/ })
    await waitFor(() => expect(resume).toHaveTextContent(/^Resume Tests1$/))
  })
})
