/**
 * Run this test.
 *
 * Three things are worth pinning, and each fails quietly if it breaks.
 *
 * It must run **only** the open test. The id travels as a one-run override,
 * so getting that wrong runs the whole suite and looks like a slow but
 * successful button.
 *
 * It must **save nothing**. That is the promise the settings dialog's Run
 * button already makes, and it is what stops a one-off changing what every
 * later run does — the drift that removing per-call settings was meant to prevent.
 *
 * It must not appear on a test with **no script**, where pressing it would
 * start a run with nothing to execute.
 *
 * Every one of these buttons shows its settings first: pressing Run this
 * test opens the Run Tests settings for this test, and Write this test and
 * Run and fix open the Resume settings for it. The dialog's Run starts it,
 * and none of them offers to save.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { chooseOptionAsUser, optionLabels, selectedLabel } from '@/__tests__/chooseOption'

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

function renderDetail(overrides: Record<string, unknown> = {}) {
  return render(detailFor(overrides))
}

beforeEach(() => {
  localStorage.clear()
  navigate.mockReset()
  api.updateTestCase.mockReset().mockResolvedValue(undefined)
  api.testDataGet.mockReset().mockResolvedValue({ credentials: [] })
  api.listForVariant.mockReset().mockResolvedValue([
    // The stage line reads these, so the fixtures carry what the real rows
    // carry: replay heals or not, resume names its phases. The
    // replay row also saves a suite, which Run this test must not widen to.
    { id: 'tpl-replay', kind: 'replay', isDefault: true, pool: 'manual', healOnFailure: false,
      name: 'Default Replay', suiteId: 's-smoke', playwrightTimeout: 12_000 },
    { id: 'tpl-resume', kind: 'resume', isDefault: true, pool: 'manual',
      phaseFilter: ['generate', 'execute', 'heal'] },
  ])
  api.triggerRun.mockReset().mockResolvedValue({ runId: 'run-1' })
  api.updateReplay.mockReset().mockResolvedValue({})
})

/** Press Run this test and wait for its settings. */
async function openRunThisTest() {
  await userEvent.click(await screen.findByRole('button', { name: /Run this test/i }))
  await screen.findByRole('heading', { name: 'Run this Test' })
}

describe('TestDetail — the script pane before the test is generated', () => {
  it('blocks script editing on a not-yet-generated test — the placeholder shows in Edit mode', async () => {
    // Planned test, no script row (scriptId absent, empty scriptCode).
    render(detailFor({ status: 'planned', scriptCode: '' }))
    await userEvent.click(screen.getByRole('button', { name: 'Test Script' }))
    // Scope to the Mode toggle — "Edit" also appears elsewhere on the screen.
    const modeGroup = screen.getByRole('button', { name: 'Read' }).parentElement as HTMLElement
    await userEvent.click(within(modeGroup).getByRole('button', { name: 'Edit' }))
    // The script pane shows "not written yet", not a writable editor — so a
    // script cannot be typed and then silently dropped on save.
    expect(screen.getByText(/has not been written yet/i)).toBeTruthy()
  })
})

describe('TestDetail — Run this test', () => {
  it('asks only for the settings a person starts runs with', async () => {
    renderDetail()
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalledWith('v-1', 'manual'))
  })

  it('shows its settings before it starts anything', async () => {
    renderDetail()
    await openRunThisTest()
    expect(screen.getByText(/Only this test:/)).toBeInTheDocument()
    // Named in the dialog as well as in the page header behind it.
    expect(screen.getAllByText('Checkout with a saved card').length).toBeGreaterThan(1)
    expect(api.triggerRun).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api.triggerRun).not.toHaveBeenCalled()
  })

  it('leaves out what belongs to the saved settings, and never offers to save', async () => {
    renderDetail()
    await openRunThisTest()
    // Name, description, Which tests and the CI triggers are the saved
    // settings' own; this run is one test and saves nothing.
    expect(screen.queryByPlaceholderText('Nightly Smoke')).toBeNull()
    expect(screen.queryByPlaceholderText('Brief description')).toBeNull()
    expect(screen.queryByLabelText('Which tests')).toBeNull()
    expect(screen.queryByText(/Triggers/)).toBeNull()

    // Not even after a change: saving would write this one run into the
    // settings every later Run Tests uses.
    fireEvent.change(screen.getByDisplayValue('12'), { target: { value: '30' } })
    expect(screen.getByDisplayValue('30')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save and run' })).toBeNull()
  })

  it('runs only this test with the changed timeout, and saves nothing', async () => {
    renderDetail()
    await openRunThisTest()
    fireEvent.change(screen.getByDisplayValue('12'), { target: { value: '30' } })
    await userEvent.click(screen.getByRole('button', { name: /^Run$/ }))

    await waitFor(() => expect(api.triggerRun).toHaveBeenCalled())
    const [templateId, opts] = api.triggerRun.mock.calls[0]
    expect(templateId).toBe('tpl-replay')
    expect(opts.settingsOverride).toMatchObject({ playwrightTimeout: 30_000 })
    // Only this test — a missing or wider selection runs the whole suite,
    // and the saved suite choice must not widen it.
    expect(opts.settingsOverride.testCaseIds).toEqual(['tc-1'])
    expect(api.updateReplay).not.toHaveBeenCalled()
  })

  it('opens the run log, rather than leaving a link to notice', async () => {
    renderDetail()
    await openRunThisTest()
    await userEvent.click(screen.getByRole('button', { name: /^Run$/ }))
    // Watching it is why the button was pressed. The earlier
    // version stayed put and offered a link, which was the thing the
    // maintainer could not find on screen.
    //
    // It went to `/runs/<id>/report` first, which is the Playwright HTML
    // report — an artifact of a FINISHED run, so a run one second old
    // rendered "Report not found". The destination is the Runs
    // page, named so it attaches to this run and not to whichever the
    // active list returns first.
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/results?run=run-1')))
    expect(navigate).not.toHaveBeenCalledWith(expect.stringContaining('/report'))
  })

  it('shows no stage line under Run this test, which would only repeat it', async () => {
    renderDetail()
    expect(await screen.findByRole('button', { name: /Run this test/i })).toBeInTheDocument()
    expect(screen.queryByText('Run')).toBeNull()
  })

  it('says Run and fix will run and heal, and nothing before that', async () => {
    renderDetail({ status: 'scripted', scriptCode: 'x', healthStatus: 'failing' })
    expect(await screen.findByRole('button', { name: /Run and fix/i })).toBeInTheDocument()
    expect(screen.getByText('Run → Heal')).toBeInTheDocument()
    expect(screen.queryByText(/Plan/)).toBeNull()
  })

  it('is not offered on a test that was never written', async () => {
    renderDetail({ status: 'planned', scriptCode: '' })
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /Run this test/i })).toBeNull()
  })

  it('offers Write this test instead when there is no script', async () => {
    renderDetail({ status: 'planned', scriptCode: '' })
    expect(await screen.findByRole('button', { name: /Write this test/i })).toBeInTheDocument()
    // The two are exclusive: exactly one button occupies that spot.
    expect(screen.queryByRole('button', { name: /Run this test/i })).toBeNull()
  })

  it('offers Write this test, not Run or Run and fix, once the steps changed after the script was written', async () => {
    renderDetail({ status: 'planned', scriptId: 's-1', scriptCode: 'old()', healthStatus: 'failing' })
    expect(await screen.findByRole('button', { name: /Write this test/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run this test/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Run and fix/i })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Test Script' }))
    expect(screen.getByText(/Steps changed\. This script will be rewritten on the next run that writes tests\./)).toBeInTheDocument()
  })

  it('shows the settings before Write this test starts anything', async () => {
    renderDetail({ status: 'planned', scriptCode: '' })
    await userEvent.click(await screen.findByRole('button', { name: /Write this test/i }))
    expect(await screen.findByRole('heading', { name: 'Write this Test' })).toBeInTheDocument()
    // Named in the dialog as well as in the page header behind it.
    expect(screen.getAllByText('Checkout with a saved card').length).toBeGreaterThan(1)
    expect(screen.queryByRole('button', { name: 'Save and run' })).toBeNull()
    expect(api.triggerRun).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api.triggerRun).not.toHaveBeenCalled()
  })

  it('adds the writing step when the saved resume settings only run and heal', async () => {
    api.listForVariant.mockResolvedValue([
      { id: 'tpl-replay', kind: 'replay', isDefault: true, pool: 'manual', healOnFailure: false },
      { id: 'tpl-resume', kind: 'resume', isDefault: true, pool: 'manual', phaseFilter: ['execute', 'heal'] },
    ])
    renderDetail({ status: 'planned', scriptId: 's-1', scriptCode: 'old()' })
    await userEvent.click(await screen.findByRole('button', { name: /Write this test/i }))
    expect(await screen.findByRole('button', { name: 'Generate' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: /^Run$/ }))
    await waitFor(() => expect(api.triggerRun).toHaveBeenCalled())
    expect(api.triggerRun.mock.calls[0][1].settingsOverride).toMatchObject({
      phaseFilter: ['generate', 'execute', 'heal'],
      testCaseIds: ['tc-1'],
    })
  })

  it('writes only this test, using the resume settings', async () => {
    renderDetail({ status: 'planned', scriptCode: '' })
    await userEvent.click(await screen.findByRole('button', { name: /Write this test/i }))
    await userEvent.click(await screen.findByRole('button', { name: /^Run$/ }))

    await waitFor(() => expect(api.triggerRun).toHaveBeenCalled())
    const [templateId, opts] = api.triggerRun.mock.calls[0]
    // Resume settings, not replay — writing is not running.
    expect(templateId).toBe('tpl-resume')
    // Scoped, because a resume otherwise takes the oldest unfinished test.
    expect(opts.settingsOverride.testCaseIds).toEqual(['tc-1'])
    // One test, so no test count rides along.
    expect(opts.settingsOverride).not.toHaveProperty('maxTestCases')
  })

  it('does not offer Write this test without settings to write with', async () => {
    api.listForVariant.mockResolvedValue([
      { id: 'tpl-replay', kind: 'replay', isDefault: true, pool: 'manual' },
    ])
    renderDetail({ status: 'planned', scriptCode: '' })
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /Write this test/i })).toBeNull()
  })

  it('offers no Run and fix on a test a deleted prerequisite test cut off, which runs leave out', async () => {
    renderDetail({ status: 'blocked', blockedKind: 'prerequisite', cutOffByDeletedTest: true, blockedReason: 'This test needs "Create an employee" to run first, and that test was deleted.' })
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /Run and fix/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /Run this test/i })).toBeNull()
  })

  it('offers no Run and fix on a cut-off test that keeps a sign-in block', async () => {
    renderDetail({ status: 'blocked', blockedKind: 'sign-in', cutOffByDeletedTest: true, blockedReason: 'Sign-in details are missing.' })
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /Run and fix/i })).toBeNull()
  })

  it('offers Run and fix on a failing test, not Run this test', async () => {
    renderDetail({ healthStatus: 'failing' })
    expect(await screen.findByRole('button', { name: /Run and fix/i })).toBeInTheDocument()
    // Exactly one button beside the name, so the next step is never a choice
    // between two things that sound alike.
    expect(screen.queryByRole('button', { name: /Run this test/i })).toBeNull()
  })

  it('shows the settings Run and fix will use before it starts anything', async () => {
    renderDetail({ healthStatus: 'failing' })
    await userEvent.click(await screen.findByRole('button', { name: /Run and fix/i }))
    expect(await screen.findByRole('heading', { name: 'Run and Fix' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Generate' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Heal' })).toHaveAttribute('aria-pressed', 'true')
    expect(api.triggerRun).not.toHaveBeenCalled()
  })

  it('fixes with the resume settings, narrowed to execute and heal', async () => {
    renderDetail({ healthStatus: 'failing' })
    await userEvent.click(await screen.findByRole('button', { name: /Run and fix/i }))
    await userEvent.click(await screen.findByRole('button', { name: /^Run$/ }))

    await waitFor(() => expect(api.triggerRun).toHaveBeenCalled())
    const [templateId, opts] = api.triggerRun.mock.calls[0]
    expect(templateId).toBe('tpl-resume')
    expect(opts.settingsOverride).toMatchObject({
      testCaseIds: ['tc-1'],
      phaseFilter: ['execute', 'heal'],
      captureTrace: 'always',
      playwrightTimeout: 60_000,
    })
  })

  it('offers Run and fix, not Run this test, on a passed test whose cleanup was not confirmed', async () => {
    renderDetail({ healthStatus: 'passing', cleanupStatus: 'not-confirmed' })
    const button = await screen.findByRole('button', { name: /Run and fix/i })
    expect(button.closest('span')).toHaveAttribute('title', 'Run this test and fix its cleanup.')
    expect(screen.queryByRole('button', { name: /Run this test/i })).toBeNull()
  })

  it('keeps Run this test on a passed test whose cleanup confirmed', async () => {
    renderDetail({ healthStatus: 'passing', cleanupStatus: 'confirmed' })
    expect(await screen.findByRole('button', { name: /Run this test/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run and fix/i })).toBeNull()
  })

  it('keeps today\'s hover text on a failing test, whatever its cleanup did', async () => {
    renderDetail({ healthStatus: 'failing', cleanupStatus: 'not-confirmed' })
    const button = await screen.findByRole('button', { name: /Run and fix/i })
    expect(button.closest('span')).toHaveAttribute('title', 'Run this test and try to fix it if it fails.')
  })

  it('offers Run and fix on a blocked test, which had nothing before', async () => {
    renderDetail({ status: 'blocked' })
    expect(await screen.findByRole('button', { name: /Run and fix/i })).toBeInTheDocument()
  })

  it('says how many fixes were already tried, and never blocks on it', async () => {
    renderDetail({ healthStatus: 'failing', healAttempts: 2 })
    expect(await screen.findByText(/Tried to fix 2 times/)).toBeInTheDocument()
    // Information, not permission: the button stays usable.
    expect(screen.getByRole('button', { name: /Run and fix/i })).toBeEnabled()
  })

  it('says nothing about attempts when there have been none', async () => {
    renderDetail({ healthStatus: 'failing' })
    expect(screen.queryByText(/Tried to fix/i)).toBeNull()
  })

  it('is not offered when the variant has no settings to run with', async () => {
    api.listForVariant.mockResolvedValue([])
    renderDetail()
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /Run this test/i })).toBeNull()
  })
})

describe('TestDetail — Details drawer', () => {
  it('opens and closes the drawer of informational fields', async () => {
    renderDetail()
    // Closed by default: the drawer-only fields are not on screen.
    expect(screen.queryByText('Categories')).toBeNull()

    await userEvent.click(await screen.findByRole('button', { name: 'Details' }))
    expect(await screen.findByText('Categories')).toBeInTheDocument()
    expect(screen.getByText('Status')).toBeInTheDocument()

    // The Details button is the only toggle — there is no in-panel
    // "Hide" and no "Details" heading. Clicking Details again closes it.
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Details' }))
    await waitFor(() => expect(screen.queryByText('Categories')).toBeNull())
  })

  it('deletes this test from a direct icon button, not a kebab', async () => {
    renderDetail()
    expect(await screen.findByRole('button', { name: 'Delete this Test' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /More actions for this test/i })).toBeNull()
  })

  it('still edits a field from inside the drawer (adding a category)', async () => {
    renderDetail()
    await userEvent.click(await screen.findByRole('button', { name: 'Details' }))
    // Scope to the Categories header so its "Edit" isn't confused with the
    // Mode toggle's "Edit".
    const catHeader = screen.getByText('Categories').closest('div') as HTMLElement
    await userEvent.click(within(catHeader).getByRole('button', { name: 'Edit' }))
    await userEvent.type(screen.getByPlaceholderText('Add…'), 'smoke{Enter}')

    await waitFor(() => expect(api.updateTestCase).toHaveBeenCalled())
    const [appId, variantId, caseId, patch] = api.updateTestCase.mock.calls[0]
    expect([appId, variantId, caseId]).toEqual(['app-1', 'v-1', 'tc-1'])
    expect(patch).toEqual({ categories: ['smoke'] })
  })

  it('remembers its open state per browser (localStorage), across remounts', async () => {
    // Toggling writes the preference…
    const { unmount } = renderDetail()
    await userEvent.click(await screen.findByRole('button', { name: 'Details' }))
    expect(localStorage.getItem('tests-details-open')).toBe('true')
    unmount()

    // …and a fresh mount reads it back open, no click needed.
    renderDetail()
    expect(await screen.findByText('Categories')).toBeInTheDocument()
  })
})

describe('TestDetail — the Auth dropdown lists each saved login once', () => {
  // "Admn" was renamed to "Admin" and given a second role; its tests still
  // hold the fixed name it was saved with.
  const logins = {
    credentials: [
      { id: 'l1', key: 'Admn', roles: ['Admin', 'Reviewer'] },
      { id: 'l2', key: 'Member', roles: ['Member'] },
    ],
  }

  /** The Auth drop-down's button; its hover text sits on a span inside it. */
  const authButton = async () =>
    (await screen.findByTitle('The saved login this test signs in with')).closest('button')!
  async function authDropdown(): Promise<HTMLElement> {
    await userEvent.click(await screen.findByRole('button', { name: 'Details' }))
    return authButton()
  }
  const shown = (button: HTMLElement) => selectedLabel(button)

  beforeEach(() => {
    api.testDataGet.mockResolvedValue(logins)
  })

  it('lists each login once, labeled with its current roles', async () => {
    renderDetail({ role: 'Admn' })
    const select = await authDropdown()
    await waitFor(() => expect(optionLabels(select)).toEqual(['unauthenticated', 'Admin, Reviewer', 'Member']))
  })

  it("shows a test tagged before the rename under the login's current roles", async () => {
    renderDetail({ role: 'Admn' })
    const select = await authDropdown()
    await waitFor(() => expect(shown(select)).toBe('Admin, Reviewer'))
    expect(screen.queryByText(/not in credentials/)).toBeNull()
  })

  it('finds the login by a current role too, ignoring capitals and spaces', async () => {
    renderDetail({ role: ' reviewer ' })
    const select = await authDropdown()
    await waitFor(() => expect(shown(select)).toBe('Admin, Reviewer'))
  })

  it("saves the login's fixed name when picked, so reopening shows the same login", async () => {
    const { unmount } = renderDetail({ role: undefined })
    const select = await authDropdown()
    await waitFor(() => expect(optionLabels(select)).toHaveLength(3))
    await chooseOptionAsUser(userEvent, select, 'Admn')
    await waitFor(() => expect(api.updateTestCase).toHaveBeenCalled())
    expect(api.updateTestCase.mock.calls[0][3]).toEqual({ role: 'Admn' })
    unmount()

    renderDetail({ role: 'Admn' })
    const reopened = await authButton()
    await waitFor(() => expect(shown(reopened)).toBe('Admin, Reviewer'))
  })

  it('still marks a role that no saved login has', async () => {
    renderDetail({ role: 'Guest' })
    const select = await authDropdown()
    await waitFor(() => expect(shown(select)).toBe('Guest (not in credentials)'))
  })
})
