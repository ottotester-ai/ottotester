/**
 * The Runs page as a page: the live run, the past-runs list, attaching to
 * the run a Tests page button just started, and what an empty list says.
 *
 * The page watches runs and no longer starts them; Run Tests moved to the
 * Tests page with every other way to start one. A test below pins that the
 * start bar is gone, so it does not come back with nothing above the empty
 * list to point at.
 *
 * This repo generally avoids standing pages up, and for good reason — the mocks
 * below are the cost. It is worth paying here because these are branches of
 * the page, not of any component.
 */
import { render, screen, waitFor, act, within, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import userEvent from '@testing-library/user-event'

const wsProgress = vi.hoisted(() => [] as Array<(p: unknown) => void>)
/** The app context the page reads; a test changes it for a new account. */
const appCtx = vi.hoisted(() => ({
  value: { selectedAppId: 'app-1', selectedVariantId: 'v-1', apps: [{ id: 'app-1' }], appsLoaded: true } as Record<string, unknown>,
}))
const api = vi.hoisted(() => ({
  getAllRuns: vi.fn(),
  getAllSuites: vi.fn(),
  getAllSchedules: vi.fn(),
  getByApp: vi.fn(),
  listForVariant: vi.fn(),
  getActiveRuns: vi.fn(),
  getTestRunStatus: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    testRunsAPI: { getAll: api.getAllRuns, update: vi.fn(), getLogs: vi.fn().mockResolvedValue({ logs: [] }) },
    testSuitesAPI: { getAll: api.getAllSuites },
    scheduledRunsAPI: { getAll: api.getAllSchedules },
    variantsAPI: { getByApp: api.getByApp },
    runTemplatesAPI: { listForVariant: api.listForVariant },
    getActiveRuns: api.getActiveRuns,
    getTestRunStatus: api.getTestRunStatus,
    // Capture the progress callback so a test can deliver the update that
    // finishes a run — the only way this state is reachable, since resume()
    // reattaches to RUNNING runs only.
    createWebSocketConnection: (_runId: string, onProgress: (p: unknown) => void) => {
      wsProgress.push(onProgress)
      return { close: vi.fn() }
    },
  }
})

vi.mock('@/hooks/useAppContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAppContext: () => appCtx.value,
}))

const Results = (await import('../Results')).default

beforeEach(() => {
  wsProgress.length = 0
  appCtx.value = { selectedAppId: 'app-1', selectedVariantId: 'v-1', apps: [{ id: 'app-1' }], appsLoaded: true }
  api.getAllRuns.mockReset().mockResolvedValue({ runs: [] })
  api.getAllSuites.mockReset().mockResolvedValue([])
  api.getAllSchedules.mockReset().mockResolvedValue([])
  api.getByApp.mockReset().mockResolvedValue([])
  api.getActiveRuns.mockReset().mockResolvedValue([])
  api.getTestRunStatus.mockReset().mockResolvedValue(null)
  api.listForVariant.mockReset().mockResolvedValue([
    { id: 'tpl-rep', kind: 'replay', isDefault: true },
    { id: 'tpl-gen', kind: 'generation', isDefault: true },
    { id: 'tpl-res', kind: 'resume', isDefault: true },
  ])
})

function renderPage(url = '/results') {
  return render(<MemoryRouter initialEntries={[url]}><Results /></MemoryRouter>)
}

describe('Runs — a live run must not squeeze the list off the page', () => {
  /** jsdom computes no layout, so this asserts the STRUCTURE that caused
   * the bug rather than the pixels that showed it.
   *
   * The card used to sit above the page's flex boundary, in a block that
   * neither shrank nor scrolled. The list below it took what was left,
   * which with a run's log on screen was almost nothing — and since the
   * list scrolls internally, the page did not scroll either, so rows below
   * the fold could not be reached at all.
   *
   * Both are now children of one bounded row that scrolls: the card at its
   * natural height, the list floored. Moving either back out breaks this. */
  it('keeps the live run and the past-runs list in one bounded row, list collapsed', async () => {
    // The list is floored so a live run's log cannot squeeze it to a
    // sliver. Going further: while a run is on the card the past-runs list
    // collapses to a strip, so it is never squeezed and is one click from the
    // full browser. The card and the strip still share one bounded, scrolling
    // row, so neither is ever trapped.
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], logs: [], summary: undefined, ranPhases: [],
    })

    renderPage()

    const card = await screen.findByTestId('live-run')
    const list = screen.getByTestId('run-list')
    expect(card.parentElement).toBe(list.parentElement)

    const row = card.parentElement!
    expect(row.className).toContain('flex-1')
    expect(row.className).toContain('min-h-0')
    // The row scrolls, so when the two cannot both fit neither is trapped.
    expect(row.className).toContain('overflow-y-auto')
    // Collapsed while a run is on the card: the two-pane browser is a strip.
    expect(within(list).getByRole('button', { name: /Past runs/i })).toBeInTheDocument()
    // The card still does not get its own scrollbar (it has one in the log).
    expect(card.className).not.toContain('overflow-y-auto')
  })

  it("draws a live run's log lines without crashing the page", async () => {
    // The run log is a table. On the card outside a tab panel, React Aria
    // took its header for part of the tab list and the page crashed as
    // soon as a live run had a line to show.
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], summary: undefined, ranPhases: [],
      logs: [{ timestamp: new Date().toISOString(), level: 'info', message: 'Planning tests for the app', agent: 'planner' }],
    })

    const user = userEvent.setup()
    renderPage()

    /** The open tab's panel holds the one live card, and the card its log. */
    async function expectCardInOpenPanel() {
      const panel = await screen.findByRole('tabpanel')
      const card = await within(panel).findByTestId('live-run')
      const log = await within(card).findByRole('grid', { name: 'Run log' })
      expect(within(log).getByText('Planning tests for the app')).toBeInTheDocument()
      expect(screen.getAllByTestId('live-run')).toHaveLength(1)
    }

    await expectCardInOpenPanel()
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Completed', 'Scheduled'])

    await user.click(screen.getByRole('tab', { name: 'Scheduled' }))
    expect(screen.getByRole('tab', { name: 'Scheduled' })).toHaveAttribute('aria-selected', 'true')
    await expectCardInOpenPanel()

    await user.click(screen.getByRole('tab', { name: 'Completed' }))
    expect(screen.getByRole('tab', { name: 'Completed' })).toHaveAttribute('aria-selected', 'true')
    await expectCardInOpenPanel()
  })

  it('floors and shows the two-pane browser when no run is on screen', async () => {
    // With nothing current, the past-runs list is the focus: it keeps its
    // floor and is NOT collapsed to a strip.
    api.getAllRuns.mockResolvedValue({
      runs: [{
        id: 'r1', applicationId: 'app-1', variantId: 'v-1', status: 'completed',
        results: [], logs: [], startedAt: new Date().toISOString(),
        summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      }],
    })
    renderPage()
    await screen.findByText('Test Run')
    const list = screen.getByTestId('run-list')
    expect(list.className).toContain('min-h-[14rem]')
    expect(within(list).queryByRole('button', { name: /Past runs/i })).toBeNull()
    // Picking the run shows it on the right, with a link to its report.
    fireEvent.click(screen.getByText('Test Run'))
    expect(await screen.findByRole('link', { name: /Detailed test results/i }))
      .toHaveAttribute('href', expect.stringMatching(/\/runs\/r1\/report$/))
  })
})

describe('Runs — a run whose sign-in or setup step failed', () => {
  function listRun(summary: Record<string, number>) {
    api.getAllRuns.mockResolvedValue({
      runs: [{
        id: 'r1', applicationId: 'app-1', variantId: 'v-1', status: 'completed',
        results: [], logs: [], startedAt: new Date().toISOString(), summary,
      }],
    })
  }
  const runRow = async () => (await screen.findByText(/^\d+ passed$/)).closest('button')!

  it('is marked failed though no test failed, because its tests could not run', async () => {
    listRun({ total: 3, passed: 0, failed: 0, skipped: 3, setupFailed: 1 })
    renderPage()
    const row = await runRow()
    expect(row.querySelector('svg.text-destructive')).not.toBeNull()
    expect(row.querySelector('svg.text-success')).toBeNull()
  })

  it('stays passed when every setup step passed', async () => {
    listRun({ total: 3, passed: 3, failed: 0, skipped: 0 })
    renderPage()
    const row = await runRow()
    expect(row.querySelector('svg.text-success')).not.toBeNull()
  })
})

describe('Runs — attaching to the run a button just started', () => {
  it('attaches to the run named in the URL, not to whichever is active first', async () => {
    // Two runs going. The active list returns the OTHER one first, which
    // is what this page used to show — a coin flip between the run the
    // operator started and one that happened to already be in flight.
    api.getActiveRuns.mockResolvedValue(['run-other', 'run-mine'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], logs: [], summary: undefined, ranPhases: [],
    })

    renderPage('/results?run=run-mine')

    await waitFor(() => expect(api.getTestRunStatus).toHaveBeenCalled())
    expect(api.getTestRunStatus).toHaveBeenCalledWith('run-mine')
    // Naming a run means the active list is not consulted at all.
    expect(api.getActiveRuns).not.toHaveBeenCalled()
  })

  it('selects a named run that finished before the page mounted', async () => {
    // A very short run can end between the trigger and this page loading.
    // It arrives terminal rather than transitioning, so an effect keyed on
    // "was running, now is not" would never fire for it — which is why the
    // effect keys on the id.
    api.getTestRunStatus.mockResolvedValue({
      status: 'completed',
      results: [{ id: 'r1', runId: 'run-mine', category: 'smoke', name: 'A test', status: 'passed', steps: [] }],
      logs: [], summary: { total: 1, passed: 1, failed: 0, skipped: 0 }, ranPhases: [],
    })
    api.getAllRuns.mockResolvedValue({
      runs: [{
        id: 'run-mine', applicationId: 'app-1', variantId: 'v-1', status: 'completed',
        results: [], logs: [], startedAt: new Date().toISOString(),
        summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      }],
    })

    renderPage('/results?run=run-mine')

    // Landing on?run=<finished> shows the run on the current-run
    // card, whose report link is the one that exists.
    expect(await screen.findByRole('link', { name: /Detailed test results/i }))
      .toHaveAttribute('href', expect.stringMatching(/\/runs\/run-mine\/report$/))
  })

  it('still falls back to the active list when no run is named', async () => {
    api.getActiveRuns.mockResolvedValue(['run-other'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], logs: [], summary: undefined, ranPhases: [],
    })

    renderPage()

    await waitFor(() => expect(api.getTestRunStatus).toHaveBeenCalledWith('run-other'))
  })
})

describe('Runs — a finished run offers its results', () => {
  it('shows the outcome and results on the card once the run finishes', async () => {
    // Asserting the FINISHED state matters: a version where nothing ever
    // appears would pass a test that only checks it is absent beforehand.
    // Reachable only through the socket, because resume() reattaches to
    // running runs only.
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], logs: [], summary: undefined, ranPhases: [],
    })
    renderPage()
    await waitFor(() => expect(wsProgress.length).toBeGreaterThan(0))

    act(() => {
      wsProgress[0]({
        status: 'completed',
        results: [{ id: 'r1', runId: 'run-9', category: 'smoke', name: 'A test', status: 'passed', steps: [] }],
        logs: [],
        summary: { total: 3, passed: 2, failed: 1, skipped: 0 },
        ranPhases: [],
      })
    })

    // The card is now the current run's single detail surface: the four
    // figures, the per-test rows, and one report button — all here.
    const card = await screen.findByTestId('live-run')
    await waitFor(() => expect(card.textContent).toMatch(/Passed/))
    expect(card.textContent).toMatch(/Failed/)
    expect(within(card).getByText('A test')).toBeInTheDocument()
    expect(within(card).getByRole('link', { name: /Detailed test results/i }))
      .toHaveAttribute('href', expect.stringMatching(/\/runs\/run-9\/report$/))
  })

  it('offers no report on the card when the run produced no tests', async () => {
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], logs: [], summary: undefined, ranPhases: [],
    })
    renderPage()
    await waitFor(() => expect(wsProgress.length).toBeGreaterThan(0))
    act(() => {
      wsProgress[0]({
        status: 'failed', results: [], logs: [],
        summary: { total: 0, passed: 0, failed: 0, skipped: 0 }, ranPhases: [],
      })
    })
    const card = await screen.findByTestId('live-run')
    // Nothing ran, so there is nothing to report — no button on the card.
    expect(within(card).queryByRole('link', { name: /Detailed test results/i })).toBeNull()
  })

  it('streams rows but withholds the report on the card while the run is going', async () => {
    // Per-test rows land as they go, but the report is not ready until the run
    // finishes, so the button is withheld until then.
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running',
      results: [{ id: 'r1', runId: 'run-9', category: 'smoke', name: 'A test', status: 'running', steps: [] }],
      logs: [], summary: { total: 1, passed: 0, failed: 0, skipped: 0 }, ranPhases: [],
    })
    renderPage()
    const card = await screen.findByTestId('live-run')
    expect(within(card).getByText('A test')).toBeInTheDocument()
    expect(within(card).queryByRole('link', { name: /Detailed test results/i })).toBeNull()
  })

  it('collapses the past-runs list to a strip while a run is on the card, expandable', async () => {
    api.getAllRuns.mockResolvedValue({
      runs: [{
        id: 'r-old', applicationId: 'app-1', variantId: 'v-1', status: 'completed',
        results: [], logs: [], startedAt: new Date().toISOString(),
        summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      }],
    })
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], logs: [], summary: undefined, ranPhases: [],
    })
    renderPage()

    await screen.findByTestId('live-run')
    const list = screen.getByTestId('run-list')
    const strip = await within(list).findByRole('button', { name: /Past runs/i })
    expect(strip).toBeInTheDocument()

    // Clicking expands the two-pane browser without dismissing the run.
    fireEvent.click(strip)
    await waitFor(() => expect(within(list).queryByRole('button', { name: /Past runs/i })).toBeNull())
    expect(screen.queryByTestId('live-run')).toBeInTheDocument()
  })

  it('never shows the current run in the pane too when the strip is expanded', async () => {
    // The just-finished run keeps its list row (for the count), but its detail
    // lives on the card — expanding the strip and landing on that run leaves
    // the right pane empty, so the run has one detail surface, not two.
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue({
      status: 'running', results: [], logs: [], summary: undefined, ranPhases: [],
    })
    api.getAllRuns.mockResolvedValue({
      runs: [{
        id: 'run-9', applicationId: 'app-1', variantId: 'v-1', status: 'completed',
        results: [{ id: 'r1', runId: 'run-9', category: 'smoke', name: 'Card-only test', status: 'passed', steps: [], duration: 5000 }],
        logs: [], startedAt: new Date().toISOString(),
        summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      }],
    })
    renderPage()
    await waitFor(() => expect(wsProgress.length).toBeGreaterThan(0))
    act(() => {
      wsProgress[0]({
        status: 'completed',
        results: [{ id: 'r1', runId: 'run-9', category: 'smoke', name: 'Card-only test', status: 'passed', steps: [] }],
        logs: [], summary: { total: 1, passed: 1, failed: 0, skipped: 0 }, ranPhases: [],
      })
    })
    const card = await screen.findByTestId('live-run')
    await waitFor(() => expect(within(card).getByText('Card-only test')).toBeInTheDocument())

    // Expand the strip: the finished run auto-selects, but the pane must not
    // render its detail again — the test name appears once (on the card).
    const list = screen.getByTestId('run-list')
    fireEvent.click(await within(list).findByRole('button', { name: /Past runs/i }))
    await waitFor(() => expect(within(list).queryByRole('button', { name: /Past runs/i })).toBeNull())
    expect(screen.getAllByText('Card-only test')).toHaveLength(1)
  })

  it('drops the two labels that said nothing', async () => {
    const { container } = renderPage()
    await screen.findByText(/No runs yet/)
    // The tab already says Completed (N), so a second count is not the one
    // you came for; and the right pane instructed you to do the thing you
    // were already doing.
    expect(container.textContent).not.toContain('Select a run to view details')
    expect(container.textContent).not.toMatch(/[0-9]+ runs?(?![a-zA-Z])/)
  })
})

describe('Runs — watching only, no way to start a run here', () => {
  it('offers no Run Tests and no start bar, and points an empty list at the Tests page', async () => {
    const { container } = renderPage()
    expect(await screen.findByText('No runs yet. Start one from the Tests page.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Run Tests$/i })).toBeNull()
    expect(container.textContent).not.toMatch(/isn't set up|Start one above/)
  })

  it('does not read the run settings, which only starting a run needed', async () => {
    renderPage()
    await screen.findByText(/No runs yet/)
    expect(api.listForVariant).not.toHaveBeenCalled()
  })
})

// A brand-new account: no app, so no variant either.
describe('Runs — an account with no app yet', () => {
  it('says only that there are no runs once the app list has loaded empty', async () => {
    appCtx.value = { selectedAppId: '', selectedVariantId: '', apps: [], appsLoaded: true }
    renderPage()
    expect(await screen.findByText('No runs yet.')).toBeInTheDocument()
    expect(screen.queryByText(/Tests page/)).toBeNull()
  })
})

// What each run is called, in the list and as the selected run's heading.
describe('Runs — run names', () => {
  const run = (id: string, extra: Record<string, unknown>) => ({
    id, applicationId: 'app-1', variantId: 'v-1', status: 'completed', results: [], logs: [],
    startedAt: new Date().toISOString(), summary: { total: 1, passed: 1, failed: 0, skipped: 0 }, ...extra,
  })

  it('names a replay "Replay", a run that wrote tests "Generation", a suite run by its suite, and an older run "Test Run"', async () => {
    api.getAllSuites.mockResolvedValue([{ id: 's-1', name: 'Smoke suite' }])
    api.getAllRuns.mockResolvedValue({
      runs: [
        run('r1', { runType: 'replay' }),
        run('r2', { runType: 'discovery' }),
        run('r3', { runType: 'replay', testSuiteId: 's-1' }),
        run('r4', { testSuiteId: 's-gone' }),
        run('r5', {}),
      ],
    })
    renderPage()
    for (const name of ['Replay', 'Generation', 'Smoke suite', 'Test Suite Run', 'Test Run']) {
      expect(await screen.findByText(name)).toBeInTheDocument()
    }
    expect(screen.queryByText('AI Discovery')).toBeNull()
  })

  it('gives the selected run the same name as its heading', async () => {
    api.getAllRuns.mockResolvedValue({ runs: [run('r1', { runType: 'replay' })] })
    renderPage()
    fireEvent.click(await screen.findByText('Replay'))
    expect(await screen.findByRole('heading', { name: 'Replay' })).toBeInTheDocument()
  })
})
