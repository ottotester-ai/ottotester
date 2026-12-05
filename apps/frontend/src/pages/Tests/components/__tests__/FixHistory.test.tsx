/**
 * Fix history: what went wrong, what the healer changed, and whether it
 * worked, for every attempt to fix a test.
 *
 * Pinned here: the three ways in (header button, the line under Run and
 * fix, the Details drawer row) appear only when there is something to
 * show, and the panel lists attempts that did not work instead of hiding
 * them, since hiding them would misstate what happened to the test.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  listForVariant: vi.fn(),
  getFixes: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: api.listForVariant },
    triggerRun: vi.fn(),
    testCasesAPI: { history: vi.fn(async () => []) },
    testDataAPI: { get: vi.fn(async () => ({ credentials: [] })) },
    testPlansAPI: { updateTestCase: vi.fn() },
    testScriptsAPI: { getFixes: api.getFixes },
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    selectedAppId: 'app-1',
    selectedVariantId: 'v-1',
    selectedVariant: { id: 'v-1', name: 'Staging' },
  }),
  useAppContextOptional: () => null,
}))
vi.mock('@/hooks/useIdentity', () => ({ useIdentityReady: () => ({ user: { id: 'u-1' } }) }))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('../MonacoCodePane', () => ({ MonacoCodePane: () => <div /> }))
vi.mock('../DiffPane', () => ({ DiffPane: () => <div /> }))
vi.mock('../HistoryPanel', () => ({ HistoryPanel: () => <div data-testid="version-history" /> }))

const { TestDetail } = await import('../TestDetail')

const CASE = {
  id: 'tc-1',
  name: 'Patent search returns the matching record',
  status: 'scripted',
  description: '',
  mcpSteps: [],
}

const TRIES = [
  {
    runId: 'run-3333', healedAt: '2026-07-09T10:00:00.000Z', wasSuccessful: true,
    failureReason: "Error: strict mode violation\nLocator: getByRole('link')\nCall log:\n  - waiting",
    changesDescription: 'Scoped the link check to the first result row.',
  },
  {
    runId: 'run-2222', healedAt: '2026-07-08T10:00:00.000Z', wasSuccessful: false,
    failureReason: 'Test timeout of 10000ms exceeded.',
    changesDescription: 'Added a wait for the first suggestion.',
  },
]

function renderDetail(overrides: Record<string, unknown> = {}) {
  const merged = { ...CASE, scriptId: 's-1', scriptCode: 'test("x", async () => {})', ...overrides }
  return render(
    <MemoryRouter>
      <TestDetail
        testCase={{ ...CASE, ...overrides } as never}
        merged={merged as never}
        allCases={[]}
        allSuites={[]}
        onReload={vi.fn()}
        onSelectTest={vi.fn()}
      />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  localStorage.clear()
  api.listForVariant.mockReset().mockResolvedValue([
    { id: 'tpl-replay', kind: 'replay', isDefault: true, pool: 'manual', healOnFailure: false },
    { id: 'tpl-resume', kind: 'resume', isDefault: true, pool: 'manual', phaseFilter: ['generate', 'execute', 'heal'] },
  ])
  api.getFixes.mockReset().mockResolvedValue(TRIES)
})

describe('Fix history — ways in', () => {
  it('offers nothing on a test that was never fixed', async () => {
    renderDetail({ healthStatus: 'failing' })
    await userEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.queryByRole('button', { name: 'Fix history' })).toBeNull()
    expect(screen.queryByText('Fixes')).toBeNull()
    expect(screen.queryByRole('button', { name: 'See why' })).toBeNull()
  })

  it('shows the count and a Fixes row on a passing test that was fixed', async () => {
    renderDetail({ healthStatus: 'passing', healAttempts: 2, healSuccesses: 1 })
    expect(screen.getByRole('button', { name: 'Fix history' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByText('Fixes')).toBeInTheDocument()
    expect(screen.getByText('2 tried · 1 worked')).toBeInTheDocument()
  })

  it('opens the panel from the line under Run and fix', async () => {
    renderDetail({ healthStatus: 'failing', healAttempts: 2, healSuccesses: 1 })
    const line = await screen.findByText(/Tried to fix 2 times/)
    await userEvent.click(within(line).getByRole('button', { name: 'See why' }))
    expect(await screen.findByRole('complementary', { name: 'Fix history' })).toBeInTheDocument()
    expect(api.getFixes).toHaveBeenCalledWith('s-1')
  })

  it('closes the Details drawer when its See why opens the panel, so the drawer cannot cover it', async () => {
    renderDetail({ healthStatus: 'passing', healAttempts: 2, healSuccesses: 1 })
    await userEvent.click(screen.getByRole('button', { name: 'Details' }))
    await userEvent.click(screen.getByRole('button', { name: 'See why' }))
    expect(await screen.findByRole('complementary', { name: 'Fix history' })).toBeInTheDocument()
    expect(screen.queryByText('Fixes')).toBeNull()
    expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('closes Version history when Fix history opens, and the other way round', async () => {
    renderDetail({ healthStatus: 'passing', healAttempts: 2, healSuccesses: 1 })
    await userEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(screen.getByTestId('version-history')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Fix history' }))
    expect(screen.queryByTestId('version-history')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(screen.queryByRole('complementary', { name: 'Fix history' })).toBeNull()
  })
})

describe('Fix history — the panel', () => {
  async function openPanel() {
    renderDetail({ healthStatus: 'passing', healAttempts: 2, healSuccesses: 1 })
    await userEvent.click(screen.getByRole('button', { name: 'Fix history' }))
    return screen.findByRole('complementary', { name: 'Fix history' })
  }

  it('lists every attempt newest first, including the one that did not work', async () => {
    const panel = await openPanel()
    await waitFor(() => expect(within(panel).getAllByRole('listitem')).toHaveLength(2))
    const [first, second] = within(panel).getAllByRole('listitem')
    expect(within(first).getByText('Fixed')).toBeInTheDocument()
    expect(within(first).getByText('Scoped the link check to the first result row.')).toBeInTheDocument()
    expect(within(second).getByText("Didn't work · not saved")).toBeInTheDocument()
    expect(within(second).getByText('Test timeout of 10000ms exceeded.')).toBeInTheDocument()
    expect(within(panel).getByText('2 tried · 1 worked')).toBeInTheDocument()
  })

  it('shows the first two lines of a long error until asked for the rest', async () => {
    const panel = await openPanel()
    const first = (await within(panel).findAllByRole('listitem'))[0]
    expect(within(first).queryByText(/Call log/)).toBeNull()
    await userEvent.click(within(first).getByRole('button', { name: 'Show full error' }))
    expect(within(first).getByText(/Call log/)).toBeInTheDocument()
  })

  it('says so when the history cannot be loaded', async () => {
    api.getFixes.mockRejectedValue(new Error('Failed to load the fix history'))
    const panel = await openPanel()
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Failed to load the fix history')
  })
})
