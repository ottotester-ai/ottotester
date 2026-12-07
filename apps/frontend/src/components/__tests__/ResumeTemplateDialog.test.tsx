/**
 * ResumeTemplateDialog — empty-form default pins, how many tests
 * one run writes, and the one-test settings Write this Test and Run and
 * Fix open.
 *
 * The time limit per test starts at the shared default; pinning it
 * guarantees a silent drift here is caught. The browser action limit
 * shows only while the run writes (Generate selected).
 *
 * Mirrors the ReplayTemplateDialog test pattern (mock @/lib/api,
 * import-after-mock, drive via user events).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// ResumeTemplateDialog calls useToast() (save-failure path).
import { ToastProvider } from '@/hooks/useToast'

import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS } from '@ottotester/shared-types'
import { chooseOptionAsUser, selectedValue, optionValues, optionLabels } from '@/__tests__/chooseOption'
// The per-run ceiling the test-count field reads. Each test decides when,
// or whether, it arrives.
const runLimitsGet = vi.fn()
vi.mock('@/lib/api', () => ({
  runTemplatesAPI: {
    create: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
  },
  runLimitsAPI: { get: () => runLimitsGet() },
}))

const { ResumeTemplateDialog } = await import('../ResumeTemplateDialog.js')
const { runTemplatesAPI } = await import('@/lib/api')
const { invalidateRunLimits } = await import('@/hooks/useRunLimits')

beforeEach(() => {
  invalidateRunLimits()
  runLimitsGet.mockReset().mockResolvedValue({ maxTestCasesPerRun: 5 })
})

/** A ceiling that arrives only when the test says so. */
function ceilingLater() {
  let arrive!: (n: number) => void
  runLimitsGet.mockReset().mockReturnValue(
    new Promise(resolve => { arrive = (n: number) => resolve({ maxTestCasesPerRun: n }) }),
  )
  return (n: number) => arrive(n)
}

function freshDialog() {
  render(
    <ToastProvider>
      <ResumeTemplateDialog
        template={null}
        variantId="v-1"
        applicationId="app-1"
        onClose={() => {}}
        onSaved={() => {}}
      />
    </ToastProvider>,
  )
}

function existingDialog(
  overrides: Record<string, unknown> = {},
  extra: Partial<Parameters<typeof ResumeTemplateDialog>[0]> = {},
) {
  render(
    <ToastProvider>
      <ResumeTemplateDialog
        template={{
          id: 't-1',
          kind: 'resume',
          variantId: 'v-1',
          name: 'Resume Daily',
          phaseFilter: ['generate', 'execute', 'heal'],
          playwrightTimeout: 10000,
          captureTrace: 'on-failure',
          logLevel: 'info',
          testDataMode: 'off',
          ...overrides,
        } as any}
        variantId="v-1"
        applicationId="app-1"
        onClose={() => {}}
        onSaved={() => {}}
        {...extra}
      />
    </ToastProvider>,
  )
}

function findPageTimeoutInput(): HTMLInputElement {
  return screen.getByLabelText('Time limit per test (sec)') as HTMLInputElement
}

describe('ResumeTemplateDialog — Time limit per test default', () => {
  it('defaults Page timeout to the shared default on a fresh template', () => {
    // See ReplayTemplateDialog's equivalent — the dialog's number is the
    // real default for anything created through the UI.
    freshDialog()
    expect(findPageTimeoutInput().value).toBe(String(DEFAULT_PLAYWRIGHT_TIMEOUT_MS / 1000))
  })

  it('editing an existing template preserves its persisted playwrightTimeout (does NOT reset to 10s)', () => {
    existingDialog({ playwrightTimeout: 30000 })
    expect(findPageTimeoutInput().value).toBe('30')
  })
})

describe('ResumeTemplateDialog — starting pauses', () => {
  function inputNear(label: string): HTMLInputElement {
    const input = screen.getByText(label).closest('div')?.querySelector('input')
    if (!input) throw new Error(`No input near "${label}"`)
    return input as HTMLInputElement
  }

  it('starts a fresh template at 1000 ms between steps and 2 seconds between tests', () => {
    freshDialog()
    expect(inputNear('Pause between test steps (ms)').value).toBe('1000')
    expect(inputNear('Pause between tests (sec)').value).toBe('2')
  })

  it('shows 0 for an existing template that stores no pauses', () => {
    existingDialog({ slowMotionMs: undefined, interTestDelayMs: undefined })
    expect(inputNear('Pause between test steps (ms)').value).toBe('0')
    expect(inputNear('Pause between tests (sec)').value).toBe('0')
  })

  it('keeps explicit zeros when an existing template is saved', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ slowMotionMs: 0, interTestDelayMs: 0 })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ slowMotionMs: 0, interTestDelayMs: 0 }),
    )
  })

  it('creates a fresh template with both pauses', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    freshDialog()
    const name = screen.getAllByRole('textbox')[0]
    await user.type(name, 'Nightly resume')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ slowMotionMs: 1000, interTestDelayMs: 2000 }),
    )
  })
})

/** The number input that sits with a label in one field. */
function inputBy(label: string): HTMLInputElement {
  const input = screen.getByText(label).closest('div')?.querySelector('input')
  if (!input) throw new Error(`No input near "${label}"`)
  return input as HTMLInputElement
}

describe('ResumeTemplateDialog — how many tests one run writes', () => {
  it('shows what an existing template stores, and the cap once it is known', async () => {
    existingDialog({ maxTestCases: 3 })
    expect(inputBy('Max test cases').value).toBe('3')
    expect(await screen.findByText('Capped at 5.')).toBeInTheDocument()
    expect(screen.getByText('Each run writes up to this many unfinished tests.')).toBeInTheDocument()
  })

  it('shows 1 for an existing template that stores no number, which is how the server reads it', () => {
    existingDialog({ maxTestCases: undefined })
    expect(inputBy('Max test cases').value).toBe('1')
  })

  it('shows no number for a new template until the cap arrives, then the cap', async () => {
    const arrive = ceilingLater()
    freshDialog()
    expect(inputBy('Max test cases').value).toBe('')
    expect(screen.queryByText(/Capped at/)).not.toBeInTheDocument()
    arrive(5)
    await waitFor(() => expect(inputBy('Max test cases').value).toBe('5'))
  })

  it('keeps a number typed before the cap arrives when it is within the cap', async () => {
    const arrive = ceilingLater()
    freshDialog()
    fireEvent.change(inputBy('Max test cases'), { target: { value: '3' } })
    arrive(5)
    expect(await screen.findByText('Capped at 5.')).toBeInTheDocument()
    expect(inputBy('Max test cases').value).toBe('3')
  })

  it('drops a number typed above the cap to the cap when it arrives', async () => {
    const arrive = ceilingLater()
    freshDialog()
    fireEvent.change(inputBy('Max test cases'), { target: { value: '9' } })
    arrive(5)
    await waitFor(() => expect(inputBy('Max test cases').value).toBe('5'))
  })

  it('leaves the number out when a new template is saved before the cap arrives', async () => {
    ceilingLater()
    const user = userEvent.setup()
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    freshDialog()
    await user.type(screen.getAllByRole('textbox')[0]!, 'Nightly resume')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const sent = (runTemplatesAPI.create as ReturnType<typeof vi.fn>).mock.calls[0]![0]
    expect(sent).not.toHaveProperty('maxTestCases')
  })

  it('saves the number on the template', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ maxTestCases: 1 })
    await screen.findByText('Capped at 5.')
    fireEvent.change(inputBy('Max test cases'), { target: { value: '4' } })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.update).toHaveBeenCalledWith('t-1', expect.objectContaining({ maxTestCases: 4 }))
  })

  it('sends the number with Run for this run only, saving nothing', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ maxTestCases: 1 }, { launch })
    await screen.findByText('Capped at 5.')
    fireEvent.change(inputBy('Max test cases'), { target: { value: '2' } })
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ maxTestCases: 2 }))
    expect(runTemplatesAPI.update).not.toHaveBeenCalled()
  })
})

describe('ResumeTemplateDialog — Save settings', () => {
  it('offers no Save settings box until something is changed, and none once it is put back', async () => {
    existingDialog({ maxTestCases: 1 }, { launch: vi.fn() })
    await screen.findByText('Capped at 5.')
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()

    fireEvent.change(inputBy('Max test cases'), { target: { value: '3' } })
    expect(screen.getByRole('checkbox', { name: 'Save settings' })).not.toBeChecked()

    fireEvent.change(inputBy('Max test cases'), { target: { value: '1' } })
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
  })

  it('shows the box cleared again after it was selected and the change was put back', async () => {
    const user = userEvent.setup()
    existingDialog({ maxTestCases: 1 }, { launch: vi.fn() })
    await screen.findByText('Capped at 5.')
    fireEvent.change(inputBy('Max test cases'), { target: { value: '3' } })
    await user.click(screen.getByRole('checkbox', { name: 'Save settings' }))
    fireEvent.change(inputBy('Max test cases'), { target: { value: '1' } })
    fireEvent.change(inputBy('Max test cases'), { target: { value: '4' } })
    expect(screen.getByRole('checkbox', { name: 'Save settings' })).not.toBeChecked()
  })

  it('counts Set as default as a change', async () => {
    const user = userEvent.setup()
    existingDialog({ maxTestCases: 1 }, { launch: vi.fn() })
    await screen.findByText('Capped at 5.')
    await user.click(screen.getByText('Set as default template'))
    expect(screen.getByRole('checkbox', { name: 'Save settings' })).toBeInTheDocument()
  })

  it('with the box selected, saves first and then runs what was saved', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ maxTestCases: 1 }, { launch })
    await screen.findByText('Capped at 5.')
    fireEvent.change(inputBy('Max test cases'), { target: { value: '3' } })
    await user.click(screen.getByRole('checkbox', { name: 'Save settings' }))
    await user.click(screen.getByRole('button', { name: 'Run' }))

    await waitFor(() => expect(launch).toHaveBeenCalledWith())
    expect(runTemplatesAPI.update).toHaveBeenCalledWith('t-1', expect.objectContaining({ maxTestCases: 3 }))
  })

  it('with the box selected and a failed save, starts nothing', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('server said no'))
    existingDialog({ maxTestCases: 1 }, { launch })
    await screen.findByText('Capped at 5.')
    fireEvent.change(inputBy('Max test cases'), { target: { value: '3' } })
    await user.click(screen.getByRole('checkbox', { name: 'Save settings' }))
    await user.click(screen.getByRole('button', { name: 'Run' }))

    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalled())
    expect(launch).not.toHaveBeenCalled()
  })

  it('hides the box again when an edit made before the cap arrived is undone', async () => {
    // Opened at 8, timeout changed, then the cap trims 8 to 5, then the
    // timeout is put back: nothing the operator made is left (Codex review).
    const arrive = ceilingLater()
    existingDialog({ maxTestCases: 8, playwrightTimeout: 10_000 }, { launch: vi.fn() })
    fireEvent.change(findPageTimeoutInput(), { target: { value: '30' } })
    expect(screen.getByRole('checkbox', { name: 'Save settings' })).toBeInTheDocument()

    arrive(5)
    await waitFor(() => expect(inputBy('Max test cases').value).toBe('5'))
    expect(screen.getByRole('checkbox', { name: 'Save settings' })).toBeInTheDocument()

    fireEvent.change(findPageTimeoutInput(), { target: { value: '10' } })
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
  })

  it('offers no box when the saved number is over the cap and only trimmed to it', async () => {
    // The cap arrives after the dialog opens and trims 8 to 5. Nobody
    // changed anything, so there is nothing to keep.
    existingDialog({ maxTestCases: 8 }, { launch: vi.fn() })
    await screen.findByText('Capped at 5.')
    // The note and the trimmed value can land a render apart.
    await waitFor(() => expect(inputBy('Max test cases').value).toBe('5'))
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
  })
})

describe('ResumeTemplateDialog — one test', () => {
  const runAndFix = {
    title: 'Run and Fix',
    testName: 'User filters results by date',
    initial: {
      phaseFilter: ['execute', 'heal'] as Array<'execute' | 'heal'>,
      playwrightTimeout: 60_000,
      assertionTimeout: 15_000,
      captureTrace: 'always' as const,
      logLevel: 'debug' as const,
      reportConsoleErrors: true,
      reportNetworkErrors: true,
    },
  }

  it('is titled for the button, names the test, and hides what only a saved template needs', () => {
    existingDialog({}, { launch: vi.fn(), oneTest: runAndFix })
    expect(screen.getByRole('heading', { name: 'Run and Fix' })).toBeInTheDocument()
    expect(screen.getByText('User filters results by date')).toBeInTheDocument()
    expect(screen.queryByText('Name')).not.toBeInTheDocument()
    expect(screen.queryByText('Description (optional)')).not.toBeInTheDocument()
    expect(screen.queryByText('Set as default template')).not.toBeInTheDocument()
    expect(screen.queryByText('Max test cases')).not.toBeInTheDocument()
  })

  it('offers Cancel and Run, and no Save settings box even after a change', () => {
    existingDialog({}, { launch: vi.fn(), oneTest: runAndFix })
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run' })).toBeInTheDocument()
    fireEvent.change(findPageTimeoutInput(), { target: { value: '90' } })
    expect(screen.queryByRole('checkbox', { name: 'Save settings' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save and run' })).not.toBeInTheDocument()
  })

  it("starts from the button's own values, laid over the saved ones", () => {
    existingDialog({}, { launch: vi.fn(), oneTest: runAndFix })
    expect(findPageTimeoutInput().value).toBe('60')
    expect((screen.getByLabelText('Wait for each check (sec)') as HTMLInputElement).value).toBe('15')
    expect(screen.getByRole('button', { name: 'Generate' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Execute' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Heal' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('sends what is on screen with Run, with no test count, and saves nothing', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ maxTestCases: 4 }, { launch, oneTest: runAndFix })
    await user.click(screen.getByRole('button', { name: 'Run' }))
    const sent = launch.mock.calls[0]![0]
    expect(sent).toMatchObject({
      phaseFilter: ['execute', 'heal'],
      playwrightTimeout: 60_000,
      assertionTimeout: 15_000,
      captureTrace: 'always',
      logLevel: 'debug',
      reportConsoleErrors: true,
      reportNetworkErrors: true,
    })
    expect(sent).not.toHaveProperty('maxTestCases')
    expect(runTemplatesAPI.update).not.toHaveBeenCalled()
  })
})

describe('ResumeTemplateDialog — Time limit per browser action', () => {
  const field = () => screen.queryByLabelText('Time limit per browser action (sec)') as HTMLInputElement | null

  it('shows while Generate is selected, and goes when it is cleared', async () => {
    existingDialog({ playwrightTimeout: 180_000 })
    expect(field()?.value).toBe('120')
    await userEvent.click(screen.getByRole('button', { name: 'Generate' }))
    expect(field()).toBeNull()
  })

  it('holds a hidden limit under the limit per test, so the save is not refused for it', async () => {
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ phaseFilter: ['execute', 'heal'], playwrightTimeout: 180_000, browserStepTimeout: 120_000 })
    expect(field()).toBeNull()
    fireEvent.change(findPageTimeoutInput(), { target: { value: '60' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ playwrightTimeout: 60_000, browserStepTimeout: 60_000 }),
    ))
  })

  it('clears a hidden limit when even its minimum is above a limit per test under 10 seconds', async () => {
    // Saved before: the saved 120 seconds would make the save refused.
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ phaseFilter: ['execute', 'heal'], playwrightTimeout: 60_000, browserStepTimeout: 120_000 })
    fireEvent.change(findPageTimeoutInput(), { target: { value: '7' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ playwrightTimeout: 7_000, browserStepTimeout: null }),
    ))
  })

  it('clears it on new settings too, and leaves it out of a run started from them', async () => {
    ;(runTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
    freshDialog()
    await userEvent.type(screen.getByPlaceholderText('Default Resume Incomplete Work'), 'Nightly')
    await userEvent.click(screen.getByRole('button', { name: 'Generate' }))
    fireEvent.change(findPageTimeoutInput(), { target: { value: '7' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ playwrightTimeout: 7_000, browserStepTimeout: null }),
    ))
  })

  it('sends no limit at all with Run in that case, since a run refuses an empty number', async () => {
    const launch = vi.fn()
    existingDialog({ phaseFilter: ['execute', 'heal'], playwrightTimeout: 7_000, browserStepTimeout: 120_000 }, { launch })
    await userEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch.mock.calls[0]![0]).not.toHaveProperty('browserStepTimeout')
  })

  it('never shows for Run and Fix, which writes nothing, and its shorter limit per test still runs', async () => {
    const launch = vi.fn()
    existingDialog({ browserStepTimeout: 120_000 }, {
      launch,
      oneTest: {
        title: 'Run and Fix',
        testName: 'User filters results by date',
        initial: { phaseFilter: ['execute', 'heal'], playwrightTimeout: 60_000 },
      },
    })
    expect(field()).toBeNull()
    expect(screen.queryByText(/Can't be more than/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch.mock.calls[0]![0]).toMatchObject({ playwrightTimeout: 60_000, browserStepTimeout: 60_000 })
  })

  it('shows for Write this Test, which writes, and turns Run off above the limit per test', () => {
    existingDialog({ playwrightTimeout: 180_000 }, {
      launch: vi.fn(),
      oneTest: { title: 'Write this Test', testName: 'User filters results by date', initial: { phaseFilter: ['generate', 'execute', 'heal'] } },
    })
    expect(field()?.value).toBe('120')
    fireEvent.change(findPageTimeoutInput(), { target: { value: '60' } })
    expect(screen.getByText("Can't be more than the time limit per test, 60 seconds (1 minute).")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
  })
})

describe('ResumeTemplateDialog — no prerequisite test setting', () => {
  it('shows no "Automatically plan prerequisite tests" checkbox, since Resume never plans', () => {
    existingDialog({ maxTestCases: 1 })
    expect(screen.queryByRole('checkbox', { name: /automatically plan prerequisite tests/i })).not.toBeInTheDocument()
  })
})

describe('ResumeTemplateDialog — Test data', () => {
  const testData = () => screen.getByLabelText('Test data')
  const saveBox = () => screen.queryByRole('checkbox', { name: 'Save settings' })

  it('opens a template saved as single-row on One row, the only other choice being All rows', () => {
    existingDialog({ testDataMode: 'single-row' })
    expect(optionLabels(testData())).toEqual(['One row', 'All rows'])
    expect(selectedValue(testData())).toBe('off')
  })

  it('offers no Save settings box for a saved single-row until the choice is changed', async () => {
    // Kept as single-row in the form, picking One row back would read as a
    // change from how the dialog opened.
    existingDialog({ testDataMode: 'single-row' }, { launch: vi.fn() })
    await screen.findByText('Capped at 5.')
    expect(saveBox()).toBeNull()

    await chooseOptionAsUser(userEvent, testData(), 'all-rows')
    expect(saveBox()).toBeInTheDocument()

    await chooseOptionAsUser(userEvent, testData(), 'off')
    expect(saveBox()).toBeNull()
  })

  it('saves One row as off', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ testDataMode: 'single-row' })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(runTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ testDataMode: 'off' }),
    ))
  })
})

describe('ResumeTemplateDialog — Video capture', () => {
  function videoSelect(): HTMLElement {
    return screen.getByLabelText('Video capture')
  }

  it('opens a template saved before the setting on On failure, and saves a change', async () => {
    const user = userEvent.setup()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog()
    expect(optionValues(videoSelect())).toEqual(['off', 'on-failure', 'always'])
    expect(selectedValue(videoSelect())).toBe('on-failure')
    await chooseOptionAsUser(user, videoSelect(), 'always')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(runTemplatesAPI.update).toHaveBeenCalledWith('t-1', expect.objectContaining({ captureVideo: 'always' }))
  })

  it('sends the choice with Run for this run only, saving nothing', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    ;(runTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
    existingDialog({ captureVideo: 'always' }, { launch })
    expect(selectedValue(videoSelect())).toBe('always')
    await chooseOptionAsUser(user, videoSelect(), 'off')
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ captureVideo: 'off' }))
    expect(runTemplatesAPI.update).not.toHaveBeenCalled()
  })
})
