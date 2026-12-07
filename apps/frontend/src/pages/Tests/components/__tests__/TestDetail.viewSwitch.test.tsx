/**
 * The View and Mode switches at the top of a test. Each is a row of radio
 * choices, one picked at a time: View picks the panes shown (the test
 * case, its script, or both), and Mode turns the test's fields into
 * boxes to edit.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: vi.fn(async () => []) },
    testCasesAPI: { history: vi.fn(async () => []) },
    testDataAPI: { get: vi.fn(async () => ({ credentials: [] })) },
    testPlansAPI: { updateTestCase: vi.fn() },
    systemFixturesAPI: { list: vi.fn(async () => []) },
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
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('../MonacoCodePane', () => ({ MonacoCodePane: () => <div /> }))
vi.mock('../DiffPane', () => ({ DiffPane: () => <div /> }))
vi.mock('../HistoryPanel', () => ({ HistoryPanel: () => <div /> }))
vi.mock('../TestDataBanner', () => ({ TestDataBanner: () => <div /> }))

const { TestDetail } = await import('../TestDetail')

function renderTest(over: Record<string, unknown> = {}) {
  const testCase = { id: 'tc-1', name: 'Apply a discount code', status: 'scripted', description: '', mcpSteps: [], ...over }
  render(
    <MemoryRouter>
      <TestDetail
        testCase={testCase as never}
        merged={{ ...testCase, scriptId: 's-1', scriptCode: "test('x', async () => {})" } as never}
        allCases={[]}
        allSuites={[]}
        onReload={vi.fn()}
        onSelectTest={vi.fn()}
      />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  // Both switches remember the last pick, so each test starts fresh.
  localStorage.clear()
})

describe('the View switch', () => {
  it('is a radio group, and picking a view changes the panes shown', async () => {
    renderTest()
    const view = screen.getByRole('radiogroup', { name: 'View' })
    expect(within(view).getAllByRole('radio').map((r) => r.closest('label')?.textContent)).toEqual([
      'Test Case',
      'Test Script',
      'Side-by-side',
    ])
    expect(within(view).getByRole('radio', { name: 'Test Script' })).toBeChecked()
    expect(screen.getByText('Playwright spec')).toBeInTheDocument()
    expect(screen.queryByText('Steps')).toBeNull()

    await userEvent.click(within(view).getByRole('radio', { name: 'Test Case' }))
    expect(within(view).getByRole('radio', { name: 'Test Case' })).toBeChecked()
    expect(within(view).getByRole('radio', { name: 'Test Script' })).not.toBeChecked()
    expect(screen.getByText('Steps')).toBeInTheDocument()
    expect(screen.queryByText('Playwright spec')).toBeNull()

    await userEvent.click(within(view).getByRole('radio', { name: 'Side-by-side' }))
    expect(screen.getByText('Steps')).toBeInTheDocument()
    expect(screen.getByText('Playwright spec')).toBeInTheDocument()
  })
})

describe('the Mode switch', () => {
  it('is a radio group, and picking Edit turns the name into a box to edit', async () => {
    renderTest()
    const mode = screen.getByRole('radiogroup', { name: 'Mode' })
    expect(within(mode).getByRole('radio', { name: 'Read' })).toBeChecked()
    expect(screen.getByRole('heading', { name: 'Apply a discount code' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Test name' })).toBeNull()

    await userEvent.click(within(mode).getByRole('radio', { name: 'Edit' }))
    expect(within(mode).getByRole('radio', { name: 'Edit' })).toBeChecked()
    expect(within(mode).getByRole('radio', { name: 'Read' })).not.toBeChecked()
    expect(screen.getByRole('textbox', { name: 'Test name' })).toHaveValue('Apply a discount code')

    await userEvent.click(within(mode).getByRole('radio', { name: 'Read' }))
    expect(screen.queryByRole('textbox', { name: 'Test name' })).toBeNull()
  })
})

describe('the Page Snapshots section', () => {
  it('shows and hides the list, and each snapshot one at a time', async () => {
    localStorage.setItem('tests-view-mode', JSON.stringify('english'))
    renderTest({
      snapshots: [
        { stepIndex: 1, url: 'https://shop.example.com/cart', snapshot: 'cart snapshot' },
        { stepIndex: 2, url: 'https://shop.example.com/pay', snapshot: 'pay snapshot' },
      ],
    })
    const section = screen.getByRole('button', { name: /Page Snapshots \(2\)/ })
    expect(section).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('https://shop.example.com/cart')).toBeNull()

    await userEvent.click(section)
    expect(section).toHaveAttribute('aria-expanded', 'true')
    const cart = screen.getByRole('button', { name: /Step 1/ })
    const pay = screen.getByRole('button', { name: /Step 2/ })
    expect(screen.queryByText('cart snapshot')).toBeNull()

    await userEvent.click(cart)
    expect(cart).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('cart snapshot')).toBeInTheDocument()

    await userEvent.click(pay)
    expect(pay).toHaveAttribute('aria-expanded', 'true')
    expect(cart).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('pay snapshot')).toBeInTheDocument()
    expect(screen.queryByText('cart snapshot')).toBeNull()

    await userEvent.click(section)
    expect(screen.queryByText('pay snapshot')).toBeNull()
  })
})
