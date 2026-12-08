/**
 * The Suggestion chip on a test, and "Add as a proposed test".
 *
 * A test that counts toward no suggestion runs and passes like any other,
 * but coverage cannot say what it checks. The chip is where that shows
 * and where it is fixed. Pinned here: which tests get the button, that
 * the action reloads the page (so the counts move without a reload), and
 * what the screen says when the server reused a suggestion instead of
 * making one.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  addSuggestionFromTest: vi.fn(),
  updateCandidate: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    testCasesAPI: { history: vi.fn(async () => []) },
    testDataAPI: { get: vi.fn(async () => ({ credentials: [] })) },
    testPlansAPI: { updateTestCase: vi.fn() },
    applicationsAPI: {
      addSuggestionFromTest: api.addSuggestionFromTest,
      updateCandidate: api.updateCandidate,
    },
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    selectedAppId: 'app-1',
    selectedVariantId: 'v-1',
    selectedVariant: { id: 'v-1', name: 'Production' },
  }),
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useIdentity', () => ({ useIdentityReady: () => ({ user: { id: 'u-1' } }) }))
const toast = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useToast', () => ({ useToast: () => toast }))
vi.mock('../MonacoCodePane', () => ({ MonacoCodePane: () => <div /> }))
vi.mock('../DiffPane', () => ({ DiffPane: () => <div /> }))
vi.mock('../HistoryPanel', () => ({ HistoryPanel: () => <div /> }))
vi.mock('../TestDataBanner', () => ({ TestDataBanner: () => <div /> }))

const { TestDetail } = await import('../TestDetail')

const SUGGESTIONS = new Map([
  ['c-active', { name: 'Search for a Design Patent Number via Quick Lookup', active: true }],
  ['c-archived', { name: 'Search Using Truncation for Variant Word Endings', active: false }],
])

function renderDetail(
  over: Record<string, unknown> = {},
  props: { onReload?: () => void; onOpenSuggestion?: (id: string) => void; suggestionsById?: typeof SUGGESTIONS } = {},
) {
  const testCase = {
    id: 'tc-1', name: 'Search for a design patent using Quick Lookup with D prefix',
    status: 'scripted', description: '', mcpSteps: [], ...over,
  }
  return render(
    <MemoryRouter>
      <TestDetail
        testCase={testCase as never}
        merged={{ ...testCase, scriptCode: '' } as never}
        allCases={[]}
        allSuites={[]}
        onReload={props.onReload ?? vi.fn()}
        onSelectTest={vi.fn()}
        suggestionsById={'suggestionsById' in props ? props.suggestionsById : SUGGESTIONS}
        onOpenSuggestion={props.onOpenSuggestion ?? vi.fn()}
      />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  localStorage.clear()
  toast.mockReset()
  api.addSuggestionFromTest.mockReset()
  api.updateCandidate.mockReset().mockResolvedValue({})
})

describe('TestDetail — Suggestion chip', () => {
  it('an unlinked test shows None and Add as a proposed test, with the hover text', () => {
    renderDetail()
    const button = screen.getByRole('button', { name: 'Add as a proposed test' })
    expect(button.parentElement).toHaveAttribute(
      'title', "Not linked to a proposed test, so it doesn't count toward coverage.",
    )
    expect(screen.getByText('None')).toBeInTheDocument()
  })

  it('a test whose suggestion was deleted is treated as unlinked', () => {
    renderDetail({ candidateTestId: 'c-deleted' })
    expect(screen.getByRole('button', { name: 'Add as a proposed test' })).toBeInTheDocument()
  })

  it('a linked test names its suggestion and opens it on the Proposed tab', async () => {
    const onOpenSuggestion = vi.fn()
    renderDetail({ candidateTestId: 'c-active' }, { onOpenSuggestion })
    expect(screen.queryByRole('button', { name: 'Add as a proposed test' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /Search for a Design Patent Number via Quick Lookup/ }))
    expect(onOpenSuggestion).toHaveBeenCalledWith('c-active')
  })

  it('a test linked to an archived suggestion says archived and has no Add button', () => {
    renderDetail({ candidateTestId: 'c-archived' })
    expect(screen.getByText('(archived)')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add as a proposed test' })).toBeNull()
  })

  it('a sign-in helper gets no chip at all', () => {
    renderDetail({ type: 'fixture' })
    expect(screen.queryByText('Proposed test')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add as a proposed test' })).toBeNull()
  })

  it('shows nothing while the suggestion list is unknown, rather than guessing', () => {
    renderDetail({}, { suggestionsById: undefined })
    expect(screen.queryByRole('button', { name: 'Add as a proposed test' })).toBeNull()
  })
})

describe('TestDetail — Add as a proposed test', () => {
  it('adds it and reloads the page so the counts move', async () => {
    api.addSuggestionFromTest.mockResolvedValue({
      outcome: 'created', candidate: { _id: 'c-new', name: 'x', active: true },
    })
    const onReload = vi.fn()
    renderDetail({}, { onReload })
    await userEvent.click(screen.getByRole('button', { name: 'Add as a proposed test' }))
    await waitFor(() => expect(api.addSuggestionFromTest).toHaveBeenCalledWith('app-1', 'tc-1'))
    await waitFor(() => expect(onReload).toHaveBeenCalled())
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Added as a proposed test' }))
  })

  it('says when it linked to an existing suggestion with the same text', async () => {
    api.addSuggestionFromTest.mockResolvedValue({
      outcome: 'existing', candidate: { _id: 'c-1', name: 'Quick Lookup by design number', active: true },
    })
    renderDetail()
    await userEvent.click(screen.getByRole('button', { name: 'Add as a proposed test' }))
    expect(await screen.findByText(
      'Linked to the existing proposed test with the same text: Quick Lookup by design number.',
    )).toBeInTheDocument()
  })

  it('offers Restore when the same text belongs to an archived suggestion', async () => {
    api.addSuggestionFromTest.mockResolvedValue({
      outcome: 'archived', candidate: { _id: 'c-arch', name: 'Old idea', active: false },
    })
    const onReload = vi.fn()
    renderDetail({}, { onReload })
    await userEvent.click(screen.getByRole('button', { name: 'Add as a proposed test' }))
    expect(await screen.findByText(
      'Linked to an archived proposed test with the same text: Old idea. Restore it to count this test.',
    )).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Restore/ }))
    await waitFor(() => expect(api.updateCandidate).toHaveBeenCalledWith('app-1', 'c-arch', { active: true }))
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(2))
  })

  it("shows the server's refusal in plain words", async () => {
    api.addSuggestionFromTest.mockRejectedValue(new Error(
      "A different proposed test already uses this wording. Change the test's name or description, then try again.",
    ))
    renderDetail()
    await userEvent.click(screen.getByRole('button', { name: 'Add as a proposed test' }))
    expect(await screen.findByText(/A different proposed test already uses this wording/)).toBeInTheDocument()
  })
})

describe('TestDetail — a link that opens a test at a step, over saved choices', () => {
  const steps = [{ perform: 'Open the loans page', expect: [] }, { perform: 'Pick Returned in Status', expect: [] }]
  const testCase = { id: 'tc-1', name: 'Filter loans by date', status: 'scripted', description: '', mcpSteps: steps }
  const renderAt = (highlightStep?: number) => render(
    <MemoryRouter>
      <TestDetail testCase={testCase as never} merged={{ ...testCase, scriptCode: '' } as never} allCases={[]} allSuites={[]}
        onReload={vi.fn()} onSelectTest={vi.fn()} suggestionsById={SUGGESTIONS} onOpenSuggestion={vi.fn()}
        {...(highlightStep !== undefined ? { highlightStep } : {})} />
    </MemoryRouter>,
  )
  beforeEach(() => {
    localStorage.setItem('tests-view-mode', JSON.stringify('script'))
    localStorage.setItem('tests-edit-mode', JSON.stringify('edit'))
  })

  it('shows the plan in read view with the step marked, for that visit only', () => {
    renderAt(2)
    const marked = document.querySelectorAll('[aria-current="step"]')
    expect(marked).toHaveLength(1)
    expect(marked[0]!.textContent).toContain('Pick Returned in Status')
    // The saved choices are left as they were.
    expect(JSON.parse(localStorage.getItem('tests-view-mode')!)).toBe('script')
    expect(JSON.parse(localStorage.getItem('tests-edit-mode')!)).toBe('edit')
  })

  it('keeps the saved choices on an ordinary visit', () => {
    renderAt()
    expect(document.querySelectorAll('[aria-current="step"]')).toHaveLength(0)
    expect(screen.queryByText('Pick Returned in Status')).toBeNull()
  })
})

describe('TestDetail — a link that opens a test at a step', () => {
  it('points out that step, and no other', () => {
    const steps = [{ perform: 'Open the loans page', expect: [] }, { perform: 'Pick Returned in Status', expect: [] }]
    const testCase = { id: 'tc-1', name: 'Filter loans by date', status: 'scripted', description: '', mcpSteps: steps }
    render(
      <MemoryRouter>
        <TestDetail testCase={testCase as never} merged={{ ...testCase, scriptCode: '' } as never} allCases={[]} allSuites={[]}
          onReload={vi.fn()} onSelectTest={vi.fn()} suggestionsById={SUGGESTIONS} onOpenSuggestion={vi.fn()} highlightStep={2} />
      </MemoryRouter>,
    )
    const marked = document.querySelectorAll('[aria-current="step"]')
    expect(marked).toHaveLength(1)
    expect(marked[0]!.textContent).toContain('Pick Returned in Status')
  })
})
