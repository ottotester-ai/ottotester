/**
 * Save refuses steps whose number checks the server would refuse.
 *
 * A compare that names a number no earlier step saves is caught before
 * the commit-message dialog opens, and the error bar says which step and
 * which name, in the server's own words. Steps without that problem open
 * the dialog as before.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const update = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    testCasesAPI: { history: vi.fn(async () => []), update },
    testDataAPI: { get: vi.fn(async () => ({ credentials: [] })) },
    testPlansAPI: { updateTestCase: vi.fn() },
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
vi.mock('@/hooks/useIdentity', () => ({
  useIdentityReady: () => ({ user: { id: 'u-1', name: 'Tester', email: 't@example.com' } }),
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('../MonacoCodePane', () => ({ MonacoCodePane: () => <div /> }))
vi.mock('../DiffPane', () => ({ DiffPane: () => <div /> }))
vi.mock('../HistoryPanel', () => ({ HistoryPanel: () => <div /> }))
vi.mock('../TestDataBanner', () => ({ TestDataBanner: () => <div /> }))

const { TestDetail } = await import('../TestDetail')

const total = { target: 'the results total', measure: 'shown' }

function renderDetail(mcpSteps: unknown[]) {
  const testCase = { id: 'tc-1', name: 'Default operator', status: 'scripted', description: '', mcpSteps }
  render(
    <MemoryRouter>
      <TestDetail
        testCase={testCase as never}
        merged={{ ...testCase, scriptCode: '' } as never}
        allCases={[]}
        allSuites={[]}
        onReload={vi.fn()}
        onSelectTest={vi.fn()}
      />
    </MemoryRouter>,
  )
}

/** Switch to Edit, change the name so there is something to save, press Save. */
async function editAndSave() {
  await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
  const name = screen.getByDisplayValue('Default operator')
  await userEvent.type(name, ' changed')
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
}

describe('TestDetail — saving number checks', () => {
  it('names a compare with no earlier save and does not open the save dialog', async () => {
    renderDetail([
      { perform: 'search with OR', expect: [{ kind: 'number_compare', ...total, op: 'greater_than', against: 'AND total' }] },
      { perform: 'search with AND', expect: [{ kind: 'number_saved', ...total, name: 'AND total' }] },
    ])
    await editAndSave()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Couldn\'t save. Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    )
    expect(screen.queryByText('Save changes')).toBeNull()
    expect(update).not.toHaveBeenCalled()
  })

  it('opens the save dialog when every compare uses an earlier save', async () => {
    renderDetail([
      { perform: 'search with AND', expect: [{ kind: 'number_saved', ...total, name: 'AND total' }] },
      { perform: 'search with OR', expect: [{ kind: 'number_compare', ...total, op: 'greater_than', against: 'AND total' }] },
    ])
    await editAndSave()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Save changes')).toBeInTheDocument()
  })
})

describe('TestDetail — a failed save', () => {
  // The page behind an open dialog is hidden from screen readers, so the
  // error has to show in the save dialog, which stays open.
  it('shows why the save failed in the save dialog', async () => {
    update.mockRejectedValueOnce(new Error('Someone else saved this test first'))
    renderDetail([{ perform: 'open the page', expect: [] }])
    await editAndSave()
    const dialog = screen.getByRole('dialog', { name: 'Save changes' })
    await userEvent.type(within(dialog).getByLabelText(/Commit message/), 'rename')
    await userEvent.click(within(dialog).getByRole('button', { name: /^Save/ }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Someone else saved this test first')
  })
})

describe('TestDetail — a number-only edit', () => {
  // The plan pane, where the steps and the description live.
  beforeEach(() => localStorage.setItem('tests-view-mode', JSON.stringify('english')))
  afterEach(() => localStorage.removeItem('tests-view-mode'))

  it('turns Save on while the number box still has focus', async () => {
    renderDetail([
      { perform: 'Search', expect: [{ kind: 'number_compare', ...total, op: 'less_than', value: 5 }] },
    ])
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    const fixed = screen.getByRole('textbox', { name: 'Fixed number' })
    await userEvent.clear(fixed)
    await userEvent.type(fixed, '12')
    // Still in the box: the first press of Save works.
    expect(document.activeElement).toBe(fixed)
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })
})

describe('TestDetail — section headings', () => {
  // The plan pane, where the steps and the description live.
  beforeEach(() => localStorage.setItem('tests-view-mode', JSON.stringify('english')))
  afterEach(() => localStorage.removeItem('tests-view-mode'))

  it('marks Description and Steps as headings, and the description box takes its name from its heading', async () => {
    renderDetail([])
    expect(screen.getByRole('heading', { name: 'Description' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Steps' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('textbox', { name: 'Description' })).toBeInTheDocument()
  })
})
