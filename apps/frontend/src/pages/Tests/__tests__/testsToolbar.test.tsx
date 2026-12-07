/**
 * The Tests page's actions, grouped by what they act on.
 *
 * The defect was that five controls sat across two rows with no grouping,
 * and two of them said "Delete" one row apart, differing by the word "All".
 * So what is worth pinning is not that each action exists — it is WHERE
 * each one lives, because that is the whole change and it is the thing a
 * later edit would quietly undo.
 *
 * Deleting every test also asks for the application's name now. Typing
 * DELETE is muscle memory from every other product and can be done without
 * reading; the name cannot be typed absently.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient } from '@tanstack/react-query'
import { queryClientWrapper } from '@/__tests__/queryClientWrapper'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { setActiveWorkspaceId } from '@/lib/workspace'
import { optionLabels, selectButtons } from '@/__tests__/chooseOption'

const navigate = vi.hoisted(() => vi.fn())
// The page reads permissions for the Copy Tests dialog's import and for
// Export Tests. Every one is granted unless a test denies it.
const caps = vi.hoisted(() => ({ denied: new Set<string>() }))
vi.mock('@/hooks/useCanI', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useCanI')>()),
  useCanIWorkspace: (action: string) => !caps.denied.has(action),
}))
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('react-router-dom')),
  useNavigate: () => navigate,
}))

const api = vi.hoisted(() => ({
  getTestCases: vi.fn(),
  listScripts: vi.fn(),
  getSuites: vi.fn(),
  listForVariant: vi.fn(),
  deleteAllByApp: vi.fn(),
  getApp: vi.fn(),
  triggerRun: vi.fn(),
  scriptedStatus: vi.fn(),
  coverage: vi.fn(),
  updateReplay: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testPlansAPI: { getTestCases: api.getTestCases },
    testScriptsAPI: { list: api.listScripts },
    testSuitesAPI: { getByAppAndVariant: api.getSuites },
    runTemplatesAPI: { listForVariant: api.listForVariant },
    // The per-run ceiling the Create and Resume settings read.
    runLimitsAPI: { get: vi.fn(async () => ({ maxTestCasesPerRun: 5 })) },
    testCasesAPI: { deleteAllByApp: api.deleteAllByApp },
    // The Run Tests settings save through these, and list the CI triggers
    // set on them.
    replayTemplatesAPI: { update: api.updateReplay, create: vi.fn() },
    triggerRulesAPI: { listForTemplate: vi.fn(async () => []) },
    triggerRun: api.triggerRun,
    // Spread the real one: this page reaches into several of its methods,
    // and listing them here is a mock that breaks whenever the page grows
    // rather than when this behavior does.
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

// The variant the page shows. A test can switch it and render again.
const shown = vi.hoisted(() => ({
  variant: { id: 'v-1', name: 'Staging' } as { id: string; name: string },
  variants: undefined as Array<{ id: string; name: string }> | undefined,
}))
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({
    selectedAppId: 'app-1',
    selectedVariantId: shown.variant.id,
    selectedApp: { id: 'app-1', name: 'USPTO Patent Search' },
    selectedVariant: shown.variant,
    allVariants: [{ id: 'v-1', name: 'Staging' }],
    ...(shown.variants ? { variants: shown.variants } : {}),
    refreshApp: async () => null,
  }),
  useAppContextOptional: () => null,
}))
const toast = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useToast', () => ({ useToast: () => toast }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/components/CandidatesSection', () => ({
  // Expose whether the page threaded a `sourcesPanel` so the
  // wiring is asserted rather than silently dropped, and the statuses it
  // was handed, so a test can see what the Proposed tab would show.
  CandidatesSection: ({ sourcesPanel, scriptedStatus, proposedTests }: {
    sourcesPanel?: import('react').ReactNode
    scriptedStatus?: { byCandidate: Record<string, string> }
    proposedTests?: { scripted: number; total: number }
  }) => (
    <div data-testid="candidates-section">
      {sourcesPanel != null ? <div data-testid="sources-panel-wired">{sourcesPanel}</div> : null}
      <div data-testid="candidate-statuses">{JSON.stringify(scriptedStatus?.byCandidate ?? null)}</div>
      <div data-testid="proposed-tests">{JSON.stringify(proposedTests ?? null)}</div>
    </div>
  ),
}))
// Keeps the documents manager's `onChange`, so a test can play a save.
const docsSection = vi.hoisted(() => ({ onChange: null as null | (() => void) }))
vi.mock('@/components/ReferenceDocsSection', () => ({
  ReferenceDocsSection: (props: { onChange: () => void }) => {
    docsSection.onChange = props.onChange
    return <div />
  },
  REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES: 50 * 1024 * 1024,
}))
vi.mock('@/pages/AppIssueSourceCard', () => ({ IssueSourceBrowser: () => <div /> }))
vi.mock('../components/TestDetail', () => ({ TestDetail: () => <div /> }))
vi.mock('../components/SuiteDetail', () => ({ SuiteDetail: () => <div /> }))

const TestsPage = (await import('../index')).default

const CASES = [
  { id: 'tc-1', name: 'Search patents', status: 'scripted', priority: 'P1', tags: [], categories: ['ui'] },
]

beforeEach(() => {
  api.getTestCases.mockReset().mockResolvedValue(CASES)
  api.listScripts.mockReset().mockResolvedValue([])
  api.getSuites.mockReset().mockResolvedValue([])
  api.listForVariant.mockReset().mockResolvedValue([
    { id: 'tpl-gen', kind: 'generation', isDefault: true, pool: 'manual', name: 'Default Generation', aiInstructions: 'explore the app' },
  ])
  api.deleteAllByApp.mockReset().mockResolvedValue(undefined)
  api.getApp.mockReset().mockResolvedValue({ id: 'app-1', name: 'USPTO Patent Search' })
  api.triggerRun.mockReset().mockResolvedValue({ runId: 'run-1' })
  api.scriptedStatus.mockReset().mockResolvedValue(statusFor('scripted'))
  api.coverage.mockReset().mockResolvedValue(coverageFor('v-1'))
  api.updateReplay.mockReset().mockResolvedValue({})
  navigate.mockReset()
  toast.mockReset()
})

function statusFor(tier: string) {
  return { variantId: 'v-1', byCandidate: { 'cand-1': tier }, linksByCandidate: {}, coverageByCandidate: {}, summary: {} }
}

function coverageFor(variantId: string) {
  return {
    applicationId: 'app-1',
    variantId,
    requirements: { total: 0, coveredCount: 0, coveredPct: 0, byIssue: [] },
    defects: { total: 0, coveredCount: 0, coveredPct: 0, byIssue: [] },
    proposedTests: { total: 14, scripted: 11, passing: 9, scriptedPct: 79, passingPct: 64 },
  }
}

function renderPage() {
  return render(<MemoryRouter><TestsPage /></MemoryRouter>, { wrapper: queryClientWrapper() })
}

describe('Tests page — actions grouped by what they act on', () => {
  it('shows the all-tests actions as direct icon buttons, not a kebab', async () => {
    renderPage()
    // Each icon names itself through its title/accessible name.
    expect(await screen.findByRole('button', { name: 'New Suite' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New Test' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export Tests' })).toBeInTheDocument()
    // Copying to another variant needs another variant: this app has one.
    expect(screen.getByRole('button', { name: 'Copy Tests to another variant' })).toHaveAttribute('aria-disabled', 'true')
    // The destructive action is a direct, visible button now, not a menu item.
    expect(screen.getByRole('button', { name: 'Delete all Tests' })).toBeInTheDocument()
    // No kebab, and no counts summary.
    expect(screen.queryByRole('button', { name: /More actions for all tests/i })).toBeNull()
    expect(screen.queryByText(/scripted · .* planned/)).toBeNull()
  })

  it('does not offer New Test before its settings have loaded', async () => {
    // The dialog needs those settings, so an enabled button would set a
    // flag, render nothing, and read as broken (Copilot review).
    api.listForVariant.mockResolvedValue([])
    renderPage()
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: /New Test/i })).toHaveAttribute('aria-disabled', 'true')
  })

  it('threads the sources panel into CandidatesSection on the Proposed tab', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: /Proposed/i }))
    // The reference-docs manager + Jira import are handed to the list
    // component as `sourcesPanel` rather than stacked above it.
    expect(await screen.findByTestId('sources-panel-wired')).toBeInTheDocument()
  })

  it('marks the dashboard coverage and its trend out of date when a document changes', async () => {
    // A document's kind decides what counts as a requirement or defect, and
    // the server recounts every trend point with it. A cached line from
    // before the change must not be shown when the user returns.
    const client = new QueryClient()
    client.setQueryData(['coverage', 'app-1', 'v-1'], { total: 1 })
    client.setQueryData(['issue-coverage-trend', 'v-1', 'requirement', '30d'], { points: [] })
    render(<MemoryRouter><TestsPage /></MemoryRouter>, { wrapper: queryClientWrapper(client) })
    fireEvent.click(await screen.findByRole('tab', { name: /Proposed/i }))
    await screen.findByTestId('sources-panel-wired')
    expect(client.getQueryState(['issue-coverage-trend', 'v-1', 'requirement', '30d'])?.isInvalidated).toBe(false)

    docsSection.onChange!()

    await waitFor(() => {
      expect(client.getQueryState(['coverage', 'app-1', 'v-1'])?.isInvalidated).toBe(true)
      expect(client.getQueryState(['issue-coverage-trend', 'v-1', 'requirement', '30d'])?.isInvalidated).toBe(true)
    })
  })

  it('opens the Create Tests settings from New Test', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /New Test/i }))
    // The same editor the Proposed tab opens, rather than a second one,
    // titled for the button that opened it rather than for the settings.
    expect(await screen.findByRole('dialog', { name: 'New Test' })).toBeInTheDocument()
    expect(screen.queryByText(/Test Authoring Template/i)).toBeNull()
  })

  it('lets New Test actually start the run it set up', async () => {
    // Without a launch path the dialog offers Save and Cancel only, so the
    // button opens settings you can edit but never run from — which is not
    // what it says (Codex review).
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /New Test/i }))
    await screen.findByRole('dialog', { name: 'New Test' })

    expect(screen.getByRole('button', { name: /^Run$/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Run$/ }))

    await waitFor(() => expect(api.triggerRun).toHaveBeenCalledWith('tpl-gen', expect.anything()))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/results?run=run-1')))
  })
})

describe('Tests page — Export Tests', () => {
  // The export address is workspace-scoped.
  beforeEach(() => {
    setActiveWorkspaceId('ws-1')
    caps.denied.clear()
  })

  const PASSPHRASE = 'correct horse battery staple'

  function refuse(status: number, message: string) {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('tests.zip')) {
        return { ok: false, status, json: async () => ({ error: 'x', message }) } as unknown as Response
      }
      throw new Error(`unexpected fetch ${String(input)}`)
    })
  }

  /** Open Export Tests and type the passphrase into both fields. */
  async function exportWith(first: string, second = first) {
    fireEvent.click(await screen.findByRole('button', { name: 'Export Tests' }))
    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: first } })
    fireEvent.change(screen.getByLabelText('Confirm passphrase'), { target: { value: second } })
  }

  it('shows its name in the shared tooltip on hover, and keeps the folder icon', async () => {
    renderPage()
    const button = await screen.findByRole('button', { name: 'Export Tests' })
    expect(button).not.toHaveAttribute('title')
    fireEvent.mouseEnter(button.parentElement!)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Export Tests')
  })

  it('shows the name of a grayed-out icon on keyboard focus, and a click on it does nothing', async () => {
    // This app has one variant, so there is nowhere to copy to.
    renderPage()
    const copy = await screen.findByRole('button', { name: 'Copy Tests to another variant' })
    expect(copy).toHaveAttribute('aria-disabled', 'true')
    copy.focus()
    expect(copy).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Copy Tests to another variant')
    fireEvent.click(copy)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('asks for the passphrase twice, and posts it in the body to export the selected variant', async () => {
    const fetchMock = refuse(409, 'This variant has no tests to export yet. Add or generate a test first.')
    renderPage()
    await exportWith(PASSPHRASE)
    expect(screen.getByText('Download everything for Staging as a locked zip.')).toBeInTheDocument()
    expect(screen.getByText("Anyone opening the zip needs it. It can't be recovered.")).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))

    await waitFor(() => expect(toast).toHaveBeenCalled())
    const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit]
    expect(String(url)).toMatch(/\/applications\/app-1\/variants\/v-1\/tests\.zip$/)
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ passphrase: PASSPHRASE })
    fetchMock.mockRestore()
  })

  it('keeps Export grayed out until the passphrase has 12 characters and both match, saying why', async () => {
    renderPage()
    await exportWith('too short', 'too shor')
    expect(screen.getByText('Use at least 12 characters.')).toBeInTheDocument()
    expect(screen.getByText("Doesn't match.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Passphrase'), { target: { value: PASSPHRASE } })
    fireEvent.change(screen.getByLabelText('Confirm passphrase'), { target: { value: PASSPHRASE } })
    expect(screen.queryByText('Use at least 12 characters.')).toBeNull()
    expect(screen.queryByText("Doesn't match.")).toBeNull()
    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled()
  })

  it("shows the server's reason when it refuses the export", async () => {
    const reason = "The login for Shopper on Staging can't be read, so its password can't be exported. Save it again on the Credentials tab, then export."
    const fetchMock = refuse(409, reason)
    renderPage()
    await exportWith(PASSPHRASE)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not export', description: reason })))
    // The dialog stays open, so the person can try again.
    expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument()
    fetchMock.mockRestore()
  })

  it('shows the general message, naming the variant, for any other failure', async () => {
    const fetchMock = refuse(500, 'Failed to build tests archive')
    renderPage()
    await exportWith(PASSPHRASE)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))

    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      description: "Couldn't export the tests for Staging. Try again.",
    })))
    fetchMock.mockRestore()
  })

  it.each(['testData.write', 'credentials.readPlaintext'])(
    'is grayed out for a Reviewer, who lacks %s, with the reason in its tooltip',
    async (permission) => {
      caps.denied.add(permission)
      renderPage()
      const button = await screen.findByRole('button', { name: 'Export Tests' })
      expect(button).toHaveAttribute('aria-disabled', 'true')
      fireEvent.mouseEnter(button.parentElement!)
      expect(await screen.findByRole('tooltip')).toHaveTextContent("Reviewers can't export tests.")
      fireEvent.click(button)
      expect(screen.queryByLabelText('Passphrase')).toBeNull()
    },
  )
})

describe('Tests page — Import Tests', () => {
  beforeEach(() => {
    caps.denied.clear()
    shown.variant = { id: 'v-1', name: 'Staging' }
    shown.variants = undefined
  })

  it('opens on the variant shown each time, after the page switched variants', async () => {
    shown.variants = [{ id: 'v-1', name: 'Staging' }, { id: 'v-2', name: 'Local' }]
    const page = renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Import Tests' }))
    expect(await screen.findByRole('combobox', { name: 'Into' })).toHaveTextContent('Staging')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Into' })).toBeNull())

    shown.variant = { id: 'v-2', name: 'Local' }
    page.rerender(<MemoryRouter><TestsPage /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Import Tests' }))
    expect(await screen.findByRole('combobox', { name: 'Into' })).toHaveTextContent('Local')
  })

  it('sits after Export Tests, says in its tooltip where tests come from, and opens the import', async () => {
    renderPage()
    const button = await screen.findByRole('button', { name: 'Import Tests' })
    const names = screen.getAllByRole('button').map(b => b.getAttribute('aria-label'))
    expect(names.indexOf('Import Tests')).toBe(names.indexOf('Export Tests') + 1)
    fireEvent.mouseEnter(button.parentElement!)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Import tests from another app, workspace or OttoTester install')
    fireEvent.click(button)
    expect(await screen.findByText(/^Pick an export file from another app, workspace or OttoTester install\./)).toBeInTheDocument()
  })

  it.each(['testCases.write', 'testData.write', 'credentials.write'])(
    'is grayed out for a Reviewer, who lacks %s, with the reason in its tooltip',
    async (permission) => {
      caps.denied.add(permission)
      renderPage()
      const button = await screen.findByRole('button', { name: 'Import Tests' })
      expect(button).toHaveAttribute('aria-disabled', 'true')
      fireEvent.mouseEnter(button.parentElement!)
      expect(await screen.findByRole('tooltip')).toHaveTextContent("Reviewers can't import tests.")
      fireEvent.click(button)
      expect(screen.queryByText(/^Pick an export file from another app, workspace or OttoTester install\./)).toBeNull()
    },
  )
})

describe('Tests page — Resume Tests', () => {
  const GENERATION = { id: 'tpl-gen', kind: 'generation', isDefault: true, pool: 'manual', name: 'Default Generation', aiInstructions: 'explore the app' }
  const RESUME = { id: 'tpl-res', kind: 'resume', isDefault: true, pool: 'manual', name: 'Default Resume Incomplete Work', maxTestCases: 5 }

  /** Two planned, one blocked, one written with a failing script, one
   * passing and one never run: Resume works on the first four. */
  function mixedTests() {
    api.getTestCases.mockResolvedValue([
      { id: 'tc-p1', name: 'Rename a team', status: 'planned', priority: 'P1', tags: [], categories: ['ui'] },
      { id: 'tc-p2', name: 'Add a member', status: 'planned', priority: 'P1', tags: [], categories: ['ui'] },
      { id: 'tc-b', name: 'Sign in as admin', status: 'blocked', priority: 'P1', tags: [], categories: ['ui'] },
      { id: 'tc-f', name: 'Filter by date', status: 'scripted', priority: 'P1', tags: [], categories: ['ui'] },
      { id: 'tc-ok', name: 'Search patents', status: 'scripted', priority: 'P1', tags: [], categories: ['ui'] },
      { id: 'tc-new', name: 'Sort results', status: 'scripted', priority: 'P1', tags: [], categories: ['ui'] },
    ])
    api.listScripts.mockResolvedValue([
      { _id: 's-f', testCaseId: 'tc-f', healthStatus: 'failing', scriptCode: 'x' },
      { _id: 's-ok', testCaseId: 'tc-ok', healthStatus: 'passing', scriptCode: 'x' },
      { _id: 's-new', testCaseId: 'tc-new', healthStatus: 'unknown', scriptCode: 'x' },
    ])
  }

  it('shows Resume Tests with the number of tests Resume would work on', async () => {
    mixedTests()
    api.listForVariant.mockResolvedValue([GENERATION, RESUME])
    renderPage()
    const button = await screen.findByRole('button', { name: /^Resume Tests/ })
    await waitFor(() => expect(button).toHaveTextContent(/^Resume Tests4$/))
    expect(button).toBeEnabled()
  })

  it('is grayed out, saying so on screen, when there is nothing to resume', async () => {
    api.listForVariant.mockResolvedValue([GENERATION, RESUME])
    renderPage()
    const button = await screen.findByRole('button', { name: /^Resume Tests/ })
    await waitFor(() => expect(button).toBeDisabled())
    expect(screen.getByText('Nothing to resume.')).toBeInTheDocument()
  })

  it('stays usable, with no number, when the script list could not be read', async () => {
    // Which scripts fail is then unknown, and the server may still find
    // work, so the page must not say there is nothing to resume.
    api.listScripts.mockRejectedValue(new Error('scripts unavailable'))
    api.listForVariant.mockResolvedValue([GENERATION, RESUME])
    renderPage()
    const button = await screen.findByRole('button', { name: /^Resume Tests/ })
    await waitFor(() => expect(button).toBeEnabled())
    expect(button).toHaveTextContent(/^Resume Tests$/)
    expect(screen.queryByText('Nothing to resume.')).toBeNull()
  })

  it('is not offered when the variant has no Resume settings', async () => {
    mixedTests()
    renderPage()
    await screen.findByRole('button', { name: 'New Test' })
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /^Resume Tests/ })).toBeNull()
  })

  it('opens the Resume settings, starting nothing, and Run starts the run and goes to watch it', async () => {
    mixedTests()
    api.listForVariant.mockResolvedValue([GENERATION, RESUME])
    renderPage()
    const button = await screen.findByRole('button', { name: /^Resume Tests/ })
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)

    expect(await screen.findByText('Edit Resume Template')).toBeInTheDocument()
    expect(api.triggerRun).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /^Run$/ }))
    await waitFor(() => expect(api.triggerRun).toHaveBeenCalledWith('tpl-res', expect.anything()))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/results?run=run-1')))
  })
})

describe('Tests page — Run Tests', () => {
  // Runs no longer starts runs; Run Tests moved here, beside Resume Tests,
  // and opens the same settings the Runs page did.
  const GENERATION = { id: 'tpl-gen', kind: 'generation', isDefault: true, pool: 'manual', name: 'Default Generation', aiInstructions: 'explore the app' }
  const REPLAY = { id: 'tpl-rep', kind: 'replay', isDefault: true, pool: 'manual', name: 'Default Replay', playwrightTimeout: 12_000 }

  async function openRunTests() {
    const button = await screen.findByRole('button', { name: /^Run Tests$/ })
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    return screen.findByText('Edit Replay Template')
  }

  it('asks only for the settings a person starts runs with', async () => {
    api.listForVariant.mockResolvedValue([GENERATION, REPLAY])
    renderPage()
    await screen.findByRole('button', { name: /^Run Tests$/ })
    // Without the pool the list would include settings a schedule or a CI
    // rule owns.
    expect(api.listForVariant).toHaveBeenCalledWith('v-1', 'manual')
  })

  it('opens the Run Tests settings and starts nothing', async () => {
    api.listForVariant.mockResolvedValue([GENERATION, REPLAY])
    renderPage()
    await openRunTests()
    expect(api.triggerRun).not.toHaveBeenCalled()
  })

  it('runs with what is on screen, saves nothing, and goes to watch the run', async () => {
    api.listForVariant.mockResolvedValue([GENERATION, REPLAY])
    renderPage()
    await openRunTests()

    fireEvent.change(screen.getByDisplayValue('12'), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: /^Run$/ }))

    await waitFor(() => expect(api.triggerRun).toHaveBeenCalledWith(
      'tpl-rep',
      { settingsOverride: expect.objectContaining({ playwrightTimeout: 30_000 }) },
    ))
    expect(api.updateReplay).not.toHaveBeenCalled()
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/results?run=run-1')))
  })

  it('with Save settings selected, saves first and then runs what was saved', async () => {
    api.listForVariant.mockResolvedValue([GENERATION, REPLAY])
    renderPage()
    await openRunTests()

    fireEvent.change(screen.getByDisplayValue('12'), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Save settings' }))
    fireEvent.click(screen.getByRole('button', { name: /^Run$/ }))

    await waitFor(() => expect(api.updateReplay).toHaveBeenCalledWith(
      'tpl-rep',
      expect.objectContaining({ playwrightTimeout: 30_000 }),
    ))
    // No override: the saved values are the settings now.
    await waitFor(() => expect(api.triggerRun).toHaveBeenCalledWith('tpl-rep', {}))
  })

  it("offers this variant's suites under Which tests", async () => {
    api.listForVariant.mockResolvedValue([GENERATION, REPLAY])
    api.getSuites.mockResolvedValue([
      { id: 's-smoke', name: 'Smoke Tests', variantId: 'v-1', applicationId: 'app-1', testCaseIds: [] },
    ])
    renderPage()
    await openRunTests()
    expect(selectButtons().some((b) => optionLabels(b).includes('Smoke Tests'))).toBe(true)
    expect(api.getSuites).toHaveBeenCalledWith('app-1', 'v-1')
  })

  it("says the variant isn't set up, with a link to Apps, when it has no Run Tests settings", async () => {
    renderPage()
    expect(await screen.findByText(/This variant isn't set up to run tests yet\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Apps' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Run Tests$/ })).toBeNull()
  })

  it("doesn't say so while the settings are still loading", async () => {
    api.listForVariant.mockImplementation(() => new Promise(() => {}))
    renderPage()
    await screen.findByRole('button', { name: 'New Test' })
    expect(screen.queryByText(/isn't set up to run tests/)).toBeNull()
  })

  it('is grayed out when the variant has no tests', async () => {
    api.listForVariant.mockResolvedValue([GENERATION, REPLAY])
    api.getTestCases.mockResolvedValue([])
    renderPage()
    await screen.findByText('No tests yet')
    expect(screen.getByRole('button', { name: /^Run Tests$/ })).toBeDisabled()
  })
})

describe('Tests page — an empty Active tab', () => {
  it('offers New Test rather than sending you to the Runs page', async () => {
    api.getTestCases.mockResolvedValue([])
    renderPage()
    expect(await screen.findByText('No tests yet')).toBeInTheDocument()
    expect(screen.getByText(/Press New Test to have OttoTester look around the app/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Go to Runs/i })).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'New Test' }).at(-1)!)
    expect(await screen.findByRole('dialog', { name: 'New Test' })).toBeInTheDocument()
  })
})

describe('Tests page — Proposed statuses after a delete', () => {
  it('reads the statuses again once the test list has reloaded, and shows the new ones', async () => {
    renderPage()
    const deleteAll = await screen.findByRole('button', { name: 'Delete all Tests' })
    await waitFor(() => expect(deleteAll).not.toHaveAttribute('aria-disabled'))
    expect(api.scriptedStatus).toHaveBeenCalledTimes(1)

    // Hold the test-list reload open, so a status read that started too
    // early (and so could still see the deleted test) would show up here.
    let finishReload!: (cases: unknown[]) => void
    api.getTestCases.mockImplementationOnce(() => new Promise(r => { finishReload = r }))
    api.scriptedStatus.mockResolvedValue(statusFor('proposed'))

    fireEvent.click(deleteAll)
    fireEvent.change(screen.getByPlaceholderText('Type USPTO Patent Search'), {
      target: { value: 'USPTO Patent Search' },
    })
    fireEvent.click(screen.getByRole('button', { name: /^Delete$/ }))

    await waitFor(() => expect(api.deleteAllByApp).toHaveBeenCalledWith('app-1'))
    await waitFor(() => expect(api.getTestCases).toHaveBeenCalledTimes(2))
    expect(api.scriptedStatus).toHaveBeenCalledTimes(1)

    finishReload([])
    await waitFor(() => expect(api.scriptedStatus).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByRole('tab', { name: /Proposed/i }))
    expect(await screen.findByTestId('candidate-statuses')).toHaveTextContent('{"cand-1":"proposed"}')
  })
})

describe('Tests page — counts and coverage', () => {
  it('leaves sign-in helpers out of the Active count', async () => {
    api.getTestCases.mockResolvedValue([
      ...CASES,
      { id: 'tc-2', name: 'Add to watchlist', status: 'planned', priority: 'P2', tags: [], categories: ['ui'] },
      { id: 'fx-1', name: 'Sign in as admin', status: 'scripted', priority: 'P1', tags: [], categories: [], type: 'fixture' },
    ])
    renderPage()
    const active = await screen.findByRole('tab', { name: /^Active/ })
    await waitFor(() => expect(active).toHaveTextContent(/^Active2$/))

    // The list shows the helper, so the tab's tip says it is left out. It
    // opens from anywhere on the tab, not only the number.
    await userEvent.hover(active)
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      '2 tests, not counting 1 fixture. A fixture signs in or gets things ready before the tests run.',
    )
    await userEvent.unhover(active)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('has no tip on the Active tab when there are no fixtures', async () => {
    renderPage()
    const active = await screen.findByRole('tab', { name: /^Active/ })
    await waitFor(() => expect(active).toHaveTextContent(/^Active1$/))
    await userEvent.hover(active)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(active).not.toHaveAttribute('aria-describedby')
  })

  it('hands the Proposed tab the totals from the one coverage read', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: /Proposed/i }))
    await waitFor(() => expect(screen.getByTestId('proposed-tests')).toHaveTextContent('"scripted":11'))
    expect(api.coverage).toHaveBeenCalledWith('app-1', 'v-1')
  })

  it('does not hand over totals that belong to another variant', async () => {
    api.coverage.mockResolvedValue(coverageFor('v-other'))
    renderPage()
    fireEvent.click(await screen.findByRole('tab', { name: /Proposed/i }))
    await waitFor(() => expect(api.coverage).toHaveBeenCalled())
    expect(screen.getByTestId('proposed-tests')).toHaveTextContent('null')
  })
})
