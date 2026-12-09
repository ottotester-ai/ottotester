/**
 * A test OttoTester couldn't write. Its script pane says so and shows the
 * reason right there, with the steps it names, and what to do next, in
 * plain words. The red box on the Test Case pane says "Couldn't write this
 * test" for a writing block; a sign-in block keeps its own wording.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('react-router-dom')),
  useNavigate: () => navigate,
}))

const api = vi.hoisted(() => ({
  listForVariant: vi.fn(),
  triggerRun: vi.fn(),
  updateTestCase: vi.fn(),
  // The variant's saved logins, as the test-data read returns them.
  testDataGet: vi.fn(),
  // Saving the Run Tests settings, which Run this test must never do.
  updateReplay: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: api.listForVariant },
    // The per-run ceiling the Resume settings read.
    runLimitsAPI: { get: vi.fn(async () => ({ maxTestCasesPerRun: 5 })) },
    triggerRun: api.triggerRun,
    replayTemplatesAPI: { update: api.updateReplay, create: api.updateReplay },
    testCasesAPI: { history: vi.fn(async () => []) },
    testDataAPI: { get: api.testDataGet },
    testPlansAPI: { updateTestCase: api.updateTestCase },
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

// The editor panes pull in Monaco and a diff engine; neither is the subject.
vi.mock('../MonacoCodePane', () => ({ MonacoCodePane: () => <div /> }))
vi.mock('../DiffPane', () => ({ DiffPane: () => <div /> }))
vi.mock('../HistoryPanel', () => ({ HistoryPanel: () => <div /> }))

const { TestDetail } = await import('../TestDetail')

const CASE = {
  id: 'tc-1',
  name: 'Checkout with a saved card',
  status: 'scripted',
  description: '',
  mcpSteps: [],
}

function detailFor(overrides: Record<string, unknown> = {}) {
  const merged = { ...CASE, ...overrides, scriptCode: overrides.scriptCode ?? 'test("x", async () => {})' }
  return (
    <MemoryRouter>
      <TestDetail
        testCase={{ ...CASE, ...overrides } as never}
        merged={merged as never}
        allCases={[]}
        allSuites={[]}
        onReload={vi.fn()}
        onSelectTest={vi.fn()}
      />
    </MemoryRouter>
  )
}


beforeEach(() => {
  localStorage.clear()
  api.listForVariant.mockReset().mockResolvedValue([])
  api.testDataGet.mockReset().mockResolvedValue({ credentials: [] })
})

/** A reason as the server saves it (`sendBackNotSeenWorking`): its summary,
 * then each step it couldn't see working, named as on the proposed test,
 * one per line. */
const REASON = [
  "OttoTester couldn't see one step working in the app, so it didn't save a test with guessed checks.",
  'Step 3 ("Pick Returned in Status"): The Status list never opened.',
].join('\n')

/** A deleted prerequisite's saved reason (`prerequisiteDeletedReason`). */
const DELETED = 'This test needs "Create a loan" to run first, and that test was deleted. It won\'t run until another test sets up a loan. Create Tests can plan one.'

/** A blocked test with no script, of the given kind. */
function blocked(blockedKind: string | undefined, blockedReason = REASON, more: Record<string, unknown> = {}) {
  return detailFor({ status: 'blocked', blockedKind, blockedReason, scriptCode: '', scriptId: undefined, ...more })
}

async function showScript() {
  await userEvent.click(within(screen.getByRole('radiogroup', { name: 'View' })).getByRole('radio', { name: 'Test Script' }))
}

describe("TestDetail — a test OttoTester couldn't write", () => {
  it('shows the reason in the script pane, with the steps it names and what to do next', async () => {
    // A writing block can be steps not seen working, a test with no
    // provider for what it needs, or tries used up, so the next step
    // points at the reason, which says which.
    render(blocked('generation'))
    await showScript()
    expect(screen.getByText("OttoTester couldn't write this test's script.")).toBeTruthy()
    // Shown whole, its step on its own line.
    expect(screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === REASON)).toBeTruthy()
    expect(screen.getByText('Fix what the reason above says, then write it again.')).toBeTruthy()
    // Nothing sends the tester to another pane.
    expect(screen.queryByText(/English pane|Blocked reason/)).toBeNull()
  })

  it('says to get the test it needs written first, when that is what stopped it', async () => {
    render(blocked('prerequisite', 'This test needs a prerequisite test that is not ready.'))
    await showScript()
    expect(screen.getByText('Get the test it needs written first, then write this one again.')).toBeTruthy()
  })

  it('names the red box "Couldn\'t write this test" for a writing block', async () => {
    render(blocked('generation'))
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'View' })).getByRole('radio', { name: 'Test Case' }))
    expect(screen.getByRole('heading', { name: "Couldn't write this test" })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Blocked' })).toBeNull()
  })

  it('keeps a sign-in block\'s own wording', async () => {
    render(blocked('sign-in', 'The app refused the saved login for the "librarian" role.'))
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'View' })).getByRole('radio', { name: 'Test Case' }))
    expect(screen.getByRole('heading', { name: 'Blocked' })).toBeTruthy()
    await showScript()
    expect(screen.getByText("OttoTester couldn't write this test's script, because its sign-in isn't ready.")).toBeTruthy()
    expect(screen.getByText('Check its role on the Credentials tab of Test Data, then try again.')).toBeTruthy()
    expect(screen.queryByText('Fix what the reason above says, then write it again.')).toBeNull()
  })

  it('shows only the saved guidance for a test whose prerequisite was deleted', async () => {
    render(blocked('prerequisite', DELETED, { cutOffByDeletedTest: true }))
    await showScript()
    expect(screen.getByText(DELETED)).toBeTruthy()
    expect(screen.queryByText('Get the test it needs written first, then write this one again.')).toBeNull()
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'View' })).getByRole('radio', { name: 'Test Case' }))
    expect(screen.queryByRole('heading', { name: "Couldn't write this test" })).toBeNull()
  })
})

