/**
 * Run Suite.
 *
 * The button existed and ran nothing: it navigated to the Runs page and
 * left the operator to start a run themselves, while being labeled "Run
 * this" and styled as a secondary action beside Delete.
 *
 * It now opens the replay settings aimed at this suite. That is the same
 * shape the Runs page and Create Tests already use, and it matters because
 * a manual run is the only moment those knobs — browser, tracing, heal on
 * failure, test data — are in front of anyone. Reaching them any other way
 * means editing the saved template, which changes every future run.
 *
 * Two things here fail quietly if they break. Pressing the button must
 * OPEN rather than run, or the settings are skipped. And the dialog is
 * keyed by the suite, because `presetSuiteId` seeds its state on mount and
 * nothing watches it after: without the key, opening for a second suite
 * runs the first one while showing its name.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { ComponentProps } from 'react'
import { selectedValue } from '@/__tests__/chooseOption'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('react-router-dom')),
  useNavigate: () => navigate,
}))

const api = vi.hoisted(() => ({
  listForVariant: vi.fn(),
  triggerRun: vi.fn(),
  getTestCases: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: api.listForVariant },
    triggerRun: api.triggerRun,
    testPlansAPI: { getTestCases: api.getTestCases },
    replayTemplatesAPI: { create: vi.fn(), update: vi.fn() },
    testSuitesAPI: { ...(actual.testSuitesAPI as Record<string, unknown>), update: vi.fn(async () => ({})) },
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
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn(), ToastProvider: ({ children }: { children: unknown }) => children }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true), ConfirmProvider: ({ children }: { children: unknown }) => children }))

const { SuiteDetail } = await import('../SuiteDetail')

function suiteFixture(over: Record<string, unknown> = {}) {
  return {
    id: 'suite-1',
    name: 'Smoke Tests',
    description: '',
    applicationId: 'app-1',
    // Deliberately not alphabetical: order is the suite's, not the list's.
    testCaseIds: ['tc-b', 'tc-a'],
    isWorkflow: false,
    ciProtected: false,
    ...over,
  }
}

const ALL_CASES = [
  { id: 'tc-a', name: 'A test', status: 'scripted', priority: 'P1', tags: [] },
  { id: 'tc-b', name: 'B test', status: 'scripted', priority: 'P1', tags: [] },
]
const WRITTEN = {
  'tc-a': { id: 'tc-a', scriptCode: 'test("a", () => {})' },
  'tc-b': { id: 'tc-b', scriptCode: 'test("b", () => {})' },
}

function renderSuite(over: Record<string, unknown> = {}) {
  const props = {
    suite: suiteFixture(),
    allCases: ALL_CASES,
    scriptByCaseId: WRITTEN,
    onReload: vi.fn(),
    onSelectTest: vi.fn(),
    onSuiteDeleted: vi.fn(),
    ...over,
  }
  return render(
    <MemoryRouter>
      <SuiteDetail {...(props as unknown as ComponentProps<typeof SuiteDetail>)} />
    </MemoryRouter>,
  )
}

const runSuiteButton = () => screen.findByRole('button', { name: /Run Suite/i })

/** Which browser the open dialog is showing. It is a radiogroup, not a
 * select, so the checked option is the value. */
async function checkedBrowser(): Promise<string> {
  const group = await screen.findByRole('radiogroup', { name: /Browser/i })
  const checked = within(group).getByRole('radio', { checked: true }) as HTMLInputElement
  return checked.value
}

beforeEach(() => {
  vi.clearAllMocks()
  api.listForVariant.mockResolvedValue([
    { id: 'tpl-replay', kind: 'replay', pool: 'manual', isDefault: true, name: 'Default Replay' },
  ])
  api.triggerRun.mockResolvedValue({ runId: 'run-1' })
  api.getTestCases.mockResolvedValue([])
})

describe('the button', () => {
  it('is named for what it runs', async () => {
    renderSuite()
    expect(await runSuiteButton()).toBeInTheDocument()
    // "Run this" said nothing about what "this" was, beside a Delete that
    // acts on the suite.
    expect(screen.queryByRole('button', { name: /^Run this$/i })).toBeNull()
  })

  it('is a primary action, like the per-test Run button', async () => {
    // It was `variant="outline"`, so selecting a suite gave no highlighted
    // way to run it while selecting a test did. `bg-primary` and
    // `border-input` are what the two variants actually differ by.
    renderSuite()
    const btn = await runSuiteButton()
    expect(btn.className).toMatch(/bg-primary/)
    expect(btn.className).not.toMatch(/border-input/)
  })
})

describe('what pressing it does', () => {
  it('opens the settings on this suite rather than running straight away', async () => {
    renderSuite()
    await userEvent.click(await runSuiteButton())

    const which = await screen.findByLabelText('Which tests')
    expect(selectedValue((which))).toBe('suite-1')
    // The whole point of the dialog: nothing has started yet.
    expect(api.triggerRun).not.toHaveBeenCalled()
  })

  it('runs from the dialog with the suite named and no leftover ids', async () => {
    renderSuite()
    await userEvent.click(await runSuiteButton())
    await userEvent.click(await screen.findByRole('button', { name: /^Run$/i }))

    await waitFor(() => expect(api.triggerRun).toHaveBeenCalledTimes(1))
    const [templateId, opts] = api.triggerRun.mock.calls[0] as [
      string,
      { settingsOverride: { suiteId: string; testCaseIds: string[] } },
    ]
    expect(templateId).toBe('tpl-replay')
    // The pairing the dialog owns: naming a suite while leaving stale ids
    // behind runs the ids, and looks entirely normal doing it.
    expect(opts.settingsOverride.suiteId).toBe('suite-1')
    expect(opts.settingsOverride.testCaseIds).toEqual([])
  })

  it('goes to the run it started', async () => {
    renderSuite()
    await userEvent.click(await runSuiteButton())
    await userEvent.click(await screen.findByRole('button', { name: /^Run$/i }))

    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(String(navigate.mock.calls.at(-1)?.[0])).toContain('run=run-1')
  })

  it('follows the suite when it changes with the dialog still open', async () => {
    // `presetSuiteId` seeds the dialog on mount and nothing watches it, so
    // the mount is keyed by the suite. Selecting another suite in the
    // sidebar swaps this component's prop WITHOUT closing the dialog, and
    // without the key the dialog would keep the first suite selected — and
    // run it — while the header beside it reads the second one.
    //
    // Deliberately no close in between: closing unmounts the dialog, so a
    // close-then-reopen version of this test passes with or without the
    // key and proves nothing.
    const { rerender } = renderSuite()
    await userEvent.click(await runSuiteButton())
    expect(selectedValue((await screen.findByLabelText('Which tests')))).toBe('suite-1')

    rerender(
      <MemoryRouter>
        <SuiteDetail
          {...({
            suite: suiteFixture({ id: 'suite-2', name: 'Regression' }),
            allCases: ALL_CASES,
            scriptByCaseId: WRITTEN,
            onReload: vi.fn(),
            onSelectTest: vi.fn(),
            onSuiteDeleted: vi.fn(),
          } as unknown as ComponentProps<typeof SuiteDetail>)}
        />
      </MemoryRouter>,
    )
    // Still open, now showing the suite the operator switched to.
    expect(selectedValue((await screen.findByLabelText('Which tests')))).toBe('suite-2')
  })
})

describe('saving from Run Suite', () => {
  it('offers no Save settings box, even after a change', async () => {
    // Run Suite opens the Run Tests settings aimed at one suite. Saving
    // from it would write that suite as Which tests and its name as the
    // settings' name, so Run Tests would run only that suite from then on.
    api.listForVariant.mockResolvedValue([
      { id: 'tpl-replay', kind: 'replay', pool: 'manual', isDefault: true, name: 'Default Replay', browser: 'chromium' },
    ])
    renderSuite()
    await userEvent.click(await runSuiteButton())
    expect(await checkedBrowser()).toMatch(/chromium/i)

    await userEvent.click(screen.getByRole('radio', { name: /Firefox/i }))
    expect(await checkedBrowser()).toMatch(/firefox/i)
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Save and run/i })).toBeNull()
  })
})

describe('when running is not worth offering', () => {
  it('says so when no member has been written yet', async () => {
    // A run over unwritten tests executes nothing. The per-test button
    // hides for the same reason and the script pane explains instead.
    renderSuite({ scriptByCaseId: {} })
    expect(await screen.findByText(/Not written yet/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run Suite/i })).toBeNull()
  })

  it('does not call deleted members unwritten', async () => {
    // A suite can hold the id of a test that was deleted. Those already
    // render as missing in the member list; calling them "not written"
    // would explain the wrong problem and point at the writer.
    renderSuite({ allCases: [], scriptByCaseId: {} })
    expect(await screen.findByDisplayValue('Smoke Tests')).toBeInTheDocument()
    expect(screen.queryByText(/Not written yet/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /Run Suite/i })).toBeNull()
  })

  it('is absent when the suite has no members', async () => {
    renderSuite({ suite: suiteFixture({ testCaseIds: [] }) })
    expect(await screen.findByDisplayValue('Smoke Tests')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run Suite/i })).toBeNull()
  })

  it('is absent when the variant has no replay settings', async () => {
    api.listForVariant.mockResolvedValue([])
    renderSuite()
    expect(await screen.findByDisplayValue('Smoke Tests')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run Suite/i })).toBeNull()
  })
})
