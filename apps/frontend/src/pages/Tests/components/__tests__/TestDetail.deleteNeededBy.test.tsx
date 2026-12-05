/**
 * The delete dialog warns when other tests need this one to run first
 * (ADR 0041), as the approved mockup shows: it names them, up to three
 * then "and N more", says what they wait for in words, and its button
 * reads "Delete anyway". A test nothing needs keeps today's dialog.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  neededBy: vi.fn(),
  deleteTestCase: vi.fn(async () => undefined),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    testCasesAPI: { history: vi.fn(async () => []) },
    testDataAPI: { get: vi.fn(async () => ({ credentials: [] })) },
    testPlansAPI: { updateTestCase: vi.fn(), neededBy: api.neededBy, deleteTestCase: api.deleteTestCase },
    applicationsAPI: {},
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    selectedAppId: 'app-1',
    selectedVariantId: 'v-1',
    selectedVariant: { id: 'v-1', name: 'Dev' },
  }),
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useIdentity', () => ({ useIdentityReady: () => ({ user: { id: 'u-1' } }) }))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('../MonacoCodePane', () => ({ MonacoCodePane: () => <div /> }))
vi.mock('../DiffPane', () => ({ DiffPane: () => <div /> }))
vi.mock('../HistoryPanel', () => ({ HistoryPanel: () => <div /> }))
vi.mock('../TestDataBanner', () => ({ TestDataBanner: () => <div /> }))

const { TestDetail } = await import('../TestDetail')

async function openDeleteDialog() {
  // The tests list sends a test's label in words with it.
  const testCase = { id: 'tc-create', name: 'Create an employee', status: 'scripted', description: '', mcpSteps: [], stateId: 'employee:active', stateInWords: 'an active employee' }
  render(
    <MemoryRouter>
      <TestDetail
        testCase={testCase as never}
        merged={{ ...testCase, scriptCode: '' } as never}
        allCases={[]}
        allSuites={[]}
        onReload={vi.fn()}
        onSelectTest={vi.fn()}
        suggestionsById={new Map()}
        onOpenSuggestion={vi.fn()}
      />
    </MemoryRouter>,
  )
  await userEvent.click(screen.getByRole('button', { name: 'Delete this Test' }))
  return screen.getByRole('dialog')
}

beforeEach(() => {
  localStorage.clear()
  api.neededBy.mockReset()
  api.deleteTestCase.mockClear()
})

describe('TestDetail — deleting a test other tests need', () => {
  it('names the tests that need it, says what they wait for, and offers Delete anyway', async () => {
    api.neededBy.mockResolvedValue({
      tests: [{ id: 'tc-t', name: 'Terminate an employee' }, { id: 'tc-u', name: "Update an employee's middle name" }],
    })
    const dialog = await openDeleteDialog()

    const warning = await within(dialog).findByTestId('delete-needed-by')
    expect(warning).toHaveTextContent('2 tests need this test to run first:')
    expect(within(warning).getAllByRole('listitem').map(li => li.textContent)).toEqual(['Terminate an employee', "Update an employee's middle name"])
    expect(warning).toHaveTextContent("Once it's deleted, they won't run until another test sets up an active employee for them. Create Tests can plan one.")
    expect(api.neededBy).toHaveBeenCalledWith('app-1', 'v-1', 'tc-create')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete anyway' }))
    expect(api.deleteTestCase).toHaveBeenCalledWith('app-1', 'v-1', 'tc-create')
  })

  it('names three, then says how many more', async () => {
    api.neededBy.mockResolvedValue({
      tests: ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(n => ({ id: n, name: `Test ${n}` })),
    })
    const dialog = await openDeleteDialog()

    const warning = await within(dialog).findByTestId('delete-needed-by')
    expect(warning).toHaveTextContent('7 tests need this test to run first:')
    expect(within(warning).getAllByRole('listitem').map(li => li.textContent)).toEqual(['Test A', 'Test B', 'Test C', 'and 4 more'])
  })

  it('says it, not they, for one test', async () => {
    api.neededBy.mockResolvedValue({ tests: [{ id: 'tc-t', name: 'Terminate an employee' }] })
    const dialog = await openDeleteDialog()

    const warning = await within(dialog).findByTestId('delete-needed-by')
    expect(warning).toHaveTextContent("1 test needs this test to run first:")
    expect(warning).toHaveTextContent("Once it's deleted, it won't run until another test sets up an active employee for it.")
  })

  it("keeps today's dialog for a test nothing needs", async () => {
    api.neededBy.mockResolvedValue({ tests: [] })
    const dialog = await openDeleteDialog()

    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled())
    expect(within(dialog).queryByTestId('delete-needed-by')).toBeNull()
    expect(dialog).toHaveTextContent('Permanently delete "Create an employee" and its script? This cannot be undone.')
  })

  it("keeps today's dialog when the check can't be made", async () => {
    api.neededBy.mockRejectedValue(new Error('offline'))
    const dialog = await openDeleteDialog()

    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeEnabled())
    expect(within(dialog).queryByTestId('delete-needed-by')).toBeNull()
  })
})
