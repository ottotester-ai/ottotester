/**
 * ReplayTemplateDialog — captureScreenshot field smoke.
 *
 * Covers:
 *   - the Screenshot capture row is rendered with the tri-state Select
 *   - on a fresh template the default selected option is 'on-failure'
 *     (mirrors the schema-level default at the backend)
 *   - on an existing template the dialog reflects the saved value
 *   - saving with a changed value calls the update API with the right body
 *
 * Mirrors the TestAuthoringTemplateDialog test pattern (mock @/lib/api,
 * import-after-mock, drive via user events).
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
// ReplayTemplateDialog calls useToast() (save-failure path) and renders
// <TriggersSection>, which calls useConfirm(). Both hooks throw outside
// their providers, so the renders must wrap in ConfirmProvider + ToastProvider,
// mirroring main.tsx wrapping the whole app.
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'

import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS } from '@ottotester/shared-types'
import { chooseOptionAsUser, selectedValue, optionValues, optionLabels } from '@/__tests__/chooseOption'
/** Confirm + toast providers, mirroring the app root. */
function Providers({ children }: { children: ReactNode }) {
  return (
    <ConfirmProvider>
      <ToastProvider>{children}</ToastProvider>
    </ConfirmProvider>
  )
}

vi.mock('@/lib/api', () => ({
  replayTemplatesAPI: {
    create: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
  },
}))

const { ReplayTemplateDialog } = await import('../ReplayTemplateDialog.js')
const { replayTemplatesAPI } = await import('@/lib/api')

function freshDialog() {
  render(
    <Providers>
      <ReplayTemplateDialog
        template={null}
        variantId="v-1"
      applicationId="app-1"
        suites={[]}
        onClose={() => {}}
        onSaved={() => {}}
      />
    </Providers>,
  )
}

function existingDialog(overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  render(
    <Providers>
      <ReplayTemplateDialog
        template={{
        id: 't-1',
        variantId: 'v-1',
        name: 'Nightly',
        testDataMode: 'off',
        healOnFailure: false,
        playwrightTimeout: 10000,
        captureTrace: 'on-failure',
        captureScreenshot: 'on-failure',
        logLevel: 'info',
        createIssueOnFailure: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
      } as any}
      variantId="v-1"
      applicationId="app-1"
      suites={[]}
      onClose={() => {}}
      onSaved={() => {}}
      {...extra}
      />
    </Providers>,
  )
}

/** Find the Select control bound to a Label whose text matches `labelText`.
 * The dialog renders Labels above their Select controls without explicit
 * htmlFor wiring, so we resolve by traversal: label → parent → drop-down. */
function selectFor(labelText: string): HTMLElement {
  const label = screen.getByText(labelText)
  const container = label.closest('div')
  // The drop-down's button; the browser's own <select> for any not moved yet.
  const select = container?.querySelector<HTMLElement>('button[aria-haspopup="listbox"]') ?? container?.querySelector('select')
  if (!select) throw new Error(`No drop-down found near label "${labelText}"`)
  return select
}

/** The number input rendered beneath a label (same traversal as
 * `selectFor`, for an <input> instead of a <select>). */
function numberInputFor(labelText: string): HTMLInputElement {
  const label = screen.getByText(labelText)
  const input = label.closest('div')?.querySelector('input')
  if (!input) throw new Error(`No <input> found near label "${labelText}"`)
  return input as HTMLInputElement
}

beforeEach(() => {
  ;(replayTemplatesAPI.create as ReturnType<typeof vi.fn>).mockClear()
  ;(replayTemplatesAPI.update as ReturnType<typeof vi.fn>).mockClear()
})

describe('ReplayTemplateDialog — drop-downs are named by their labels', () => {
  // A drop-down's button would otherwise be read out by its value alone
  // ("On failure"), which doesn't say which setting it is.
  it('names each capture and log drop-down by the label above it', () => {
    freshDialog()
    for (const name of ['Trace capture', 'Screenshot capture', 'Log verbosity']) {
      expect(screen.getByRole("button", { name: new RegExp(name) })).toBeInTheDocument()
    }
  })
})

describe('ReplayTemplateDialog — Screenshot capture row', () => {
  it('renders a Screenshot capture row with the tri-state options', () => {
    freshDialog()
    expect(screen.getByText('Screenshot capture')).toBeInTheDocument()
    const select = selectFor('Screenshot capture')
    const values = optionValues(select)
    expect(values).toEqual(['off', 'on-failure', 'always'])
  })

  it("defaults to 'on-failure' on a fresh template (mirrors the schema default)", () => {
    freshDialog()
    expect(selectedValue(selectFor('Screenshot capture'))).toBe('on-failure')
  })

  it("reflects the saved captureScreenshot value when editing 'always'", () => {
    existingDialog({ captureScreenshot: 'always' })
    expect(selectedValue(selectFor('Screenshot capture'))).toBe('always')
  })

  it("reflects the saved captureScreenshot value when editing 'off'", () => {
    existingDialog({ captureScreenshot: 'off' })
    expect(selectedValue(selectFor('Screenshot capture'))).toBe('off')
  })

  it("falls back to 'on-failure' when the existing template doc has the field undefined (legacy doc)", () => {
    // Legacy template docs created before this field was added may surface without the
    // field on the frontend type. The dialog defaults to 'on-failure'
    // for the read path (mirrors the schema default + dispatcher's
    // coalesce). Without this, opening a legacy template would surface
    // the Select with a blank value.
    existingDialog({ captureScreenshot: undefined })
    expect(selectedValue(selectFor('Screenshot capture'))).toBe('on-failure')
  })

  it("coerces an unrecognized persisted value to 'on-failure' (defensive — route doesn't run schema validators on update)", () => {
    // The replay-template PUT route uses `findOneAndUpdate` without
    // `runValidators: true`, so a malformed body could persist a value
    // outside the tri-state enum. The dialog must coerce rather than
    // render a Select with a value that matches no <option>.
    existingDialog({ captureScreenshot: 'garbage-value' as any })
    expect(selectedValue(selectFor('Screenshot capture'))).toBe('on-failure')
  })

  it("coerces an unrecognized captureTrace value the same way", () => {
    // Same coercion applies to captureTrace — both knobs are
    // tri-state and route through the same `captureTriState` guard.
    existingDialog({ captureTrace: 'garbage-value' as any })
    expect(selectedValue(selectFor('Trace capture'))).toBe('on-failure')
  })
})

describe('ReplayTemplateDialog — captureScreenshot save round-trip', () => {
  it('persists the chosen captureScreenshot via update() with the right body', async () => {
    const user = userEvent.setup()
    existingDialog({ captureScreenshot: 'on-failure' })
    await chooseOptionAsUser(user, selectFor('Screenshot capture'), 'always')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ captureScreenshot: 'always' }),
    )
  })

  it('persists the captureScreenshot field on create()', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Nightly Smoke'), 'My Template')
    await chooseOptionAsUser(user, selectFor('Screenshot capture'), 'off')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    expect(replayTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ captureScreenshot: 'off' }),
    )
  })
})

describe('ReplayTemplateDialog — Time limit per test default (pin)', () => {
  // Replay templates don't carry a maxTestCases field (a suite runs all
  // its tests; the cap concept doesn't apply). The only default
  // we can pin on this dialog is the time limit per test (formerly
  // "Page timeout"); pinning it guarantees a silent drift here is caught.
  function findPageTimeoutInput(): HTMLInputElement {
    return screen.getByLabelText('Time limit per test (sec)') as HTMLInputElement
  }

  it('has no browser action limit: these runs take no browser actions', () => {
    freshDialog()
    expect(screen.queryByLabelText('Time limit per browser action (sec)')).toBeNull()
    expect(screen.queryByText(/Page timeout/)).toBeNull()
  })

  it('defaults Page timeout to the shared default on a fresh template', () => {
    // The dialog always sends a timeout on save, so this number IS the
    // default for an operator-created template — the schema default never
    // applies. It now points at the shared constant so the two cannot
    // drift apart again.
    freshDialog()
    expect(findPageTimeoutInput().value).toBe(String(DEFAULT_PLAYWRIGHT_TIMEOUT_MS / 1000))
  })

  it('editing an existing template preserves its persisted playwrightTimeout (does NOT reset to 10s)', () => {
    existingDialog({ playwrightTimeout: 25000 })
    expect(findPageTimeoutInput().value).toBe('25')
  })
})

describe('ReplayTemplateDialog — captureTrace row remains unchanged (regression)', () => {
  // Tripwire so that adding the Screenshot capture row didn't break
  // the existing Trace capture surface.
  it('still renders the Trace capture row with the same tri-state options', () => {
    freshDialog()
    expect(screen.getByText('Trace capture')).toBeInTheDocument()
    const select = selectFor('Trace capture')
    const values = optionValues(select)
    expect(values).toEqual(['off', 'on-failure', 'always'])
  })

  it("defaults Trace capture to 'on-failure' on a fresh template", () => {
    freshDialog()
    expect(selectedValue(selectFor('Trace capture'))).toBe('on-failure')
  })
})

describe('ReplayTemplateDialog — Issue reporting toggles', () => {
  it('renders both toggles in the Issue reporting section', () => {
    freshDialog()
    expect(screen.getByText(/Issue reporting/i)).toBeInTheDocument()
    expect(screen.getByText(/Report console errors/i)).toBeInTheDocument()
    expect(screen.getByText(/Report network errors/i)).toBeInTheDocument()
  })

  it('defaults both flags to OFF for a fresh template (opt-in)', () => {
    freshDialog()
    expect(screen.getByRole('checkbox', { name: /Report console errors/i }))
      .not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Report network errors/i }))
      .not.toBeChecked()
  })

  it('hydrates from existing template values with one flag explicitly off (independence)', () => {
    existingDialog({ reportConsoleErrors: false, reportNetworkErrors: true })
    expect(screen.getByRole('checkbox', { name: /Report console errors/i }))
      .not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Report network errors/i }))
      .toBeChecked()
  })

  it('coalesces undefined values to OFF on a legacy template (opt-in default)', () => {
    // A ReplayTemplate fetched without the fields reads as OFF — the
    // opt-in default. Existing templates that stored `true` keep it.
    existingDialog({})
    expect(screen.getByRole('checkbox', { name: /Report console errors/i }))
      .not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Report network errors/i }))
      .not.toBeChecked()
  })

  it('sends the current toggle values to the create API on save (default OFF)', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Nightly Smoke'), 'My Template')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    expect(replayTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({
        reportConsoleErrors: false,
        reportNetworkErrors: false,
      }),
    )
  })

  it('sends the current toggle values to the update API when editing', async () => {
    const user = userEvent.setup()
    existingDialog({ reportConsoleErrors: true, reportNetworkErrors: true })
    // Flip console off, keep network on.
    await user.click(screen.getByRole('checkbox', { name: /Report console errors/i }))
    // Replay dialog renders "Update" for editing, "Create" for new.
    await user.click(screen.getByRole('button', { name: /Update/i }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({
        reportConsoleErrors: false,
        reportNetworkErrors: true,
      }),
    )
  })
})

describe('ReplayTemplateDialog — Assertion timeout', () => {
  // Per-assertion polling timeout exposed in the editor UI in SECONDS
  // (to match the sibling Page timeout row — operators reading
  // "Assertion timeout: 5000" next to "Page timeout: 10" couldn't tell
  // whether the units were mismatched or mistyped). The schema and
  // Playwright API still use milliseconds; the editor converts s→ms
  // at save time and ms→s at init.
  function findAssertionInput(): HTMLInputElement {
    // The shared row ties its label to the field.
    return screen.getByLabelText('Wait for each check (sec)') as HTMLInputElement
  }

  it('renders the check wait row (formerly "Assertion timeout") with its tooltip', () => {
    freshDialog()
    expect(screen.getByText('Wait for each check (sec)')).toBeInTheDocument()
    // The tooltip's triggerLabel is what surfaces as the icon's
    // aria-label; assert it so a future change to the tooltip
    // accessibility shape doesn't silently drop it.
    expect(screen.getByLabelText('What is the wait for each check?')).toBeInTheDocument()
  })

  it('defaults to 5 seconds on a fresh template (matches Playwright built-in 5000ms)', () => {
    freshDialog()
    expect(findAssertionInput().value).toBe('5')
  })

  it('reflects the saved assertionTimeout when editing an existing template', () => {
    existingDialog({ assertionTimeout: 12000 })
    expect(findAssertionInput().value).toBe('12')
  })

  it('coalesces to 5 seconds when the existing template doc has the field undefined (legacy doc)', () => {
    // An older ReplayTemplate fetched from the server won't carry
    // the field; the dialog must surface 5 (=5000ms) so the operator
    // sees the same effective behavior they had before the field existed and isn't
    // greeted by a blank input.
    existingDialog({ assertionTimeout: undefined })
    expect(findAssertionInput().value).toBe('5')
  })

  it('converts seconds back to ms when persisting via update()', async () => {
    const user = userEvent.setup()
    existingDialog({ assertionTimeout: 5000 })
    const input = findAssertionInput()
    await user.clear(input)
    await user.type(input, '20')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ assertionTimeout: 20000 }),
    )
  })

  it('converts seconds back to ms when persisting via create()', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Nightly Smoke'), 'My Template')
    const input = findAssertionInput()
    await user.clear(input)
    await user.type(input, '15')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    expect(replayTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ assertionTimeout: 15000 }),
    )
  })
})

describe('ReplayTemplateDialog — Pause between tests row', () => {
  it('renders the row with its help tooltip', () => {
    freshDialog()
    expect(screen.getByText('Pause between tests (sec)')).toBeInTheDocument()
    expect(screen.getByLabelText('What is the pause between tests?')).toBeInTheDocument()
  })

  it('starts a fresh template at 2 seconds', () => {
    freshDialog()
    expect(numberInputFor('Pause between tests (sec)').value).toBe('2')
  })

  it('reflects the saved interTestDelayMs when editing (ms→s)', () => {
    existingDialog({ interTestDelayMs: 3000 })
    expect(numberInputFor('Pause between tests (sec)').value).toBe('3')
  })

  it('coalesces to 0 when the existing template lacks the field (legacy doc)', () => {
    existingDialog({ interTestDelayMs: undefined })
    expect(numberInputFor('Pause between tests (sec)').value).toBe('0')
  })

  it('converts seconds back to ms when persisting (s→ms)', async () => {
    const user = userEvent.setup()
    existingDialog({ interTestDelayMs: 0 })
    const input = numberInputFor('Pause between tests (sec)')
    await user.clear(input)
    await user.type(input, '5')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ interTestDelayMs: 5000 }),
    )
  })
})

describe('ReplayTemplateDialog — Pause between test steps row', () => {
  /** The number input within the BetweenStepsPauseRow. */
  function slowMoInput(): HTMLInputElement {
    const label = screen.getByText('Pause between test steps (ms)')
    const input = label.closest('div')?.querySelector('input[type="number"]')
    if (!input) throw new Error('No "pause between test steps" number input found')
    return input as HTMLInputElement
  }

  it('renders the row with its help tooltip', () => {
    freshDialog()
    expect(screen.getByText('Pause between test steps (ms)')).toBeInTheDocument()
    expect(screen.getByLabelText('What is the pause between test steps?')).toBeInTheDocument()
  })

  it('starts a fresh template at 1000 ms', () => {
    freshDialog()
    expect(slowMoInput().value).toBe('1000')
  })

  it('shows 0 when the existing template lacks the field, and keeps 0 on save', async () => {
    // The new starting value is for new templates only; an existing one
    // keeps what it stores.
    const user = userEvent.setup()
    existingDialog({ slowMotionMs: undefined, interTestDelayMs: undefined })
    expect(slowMoInput().value).toBe('0')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ slowMotionMs: 0, interTestDelayMs: 0 }),
    )
  })

  it('creates a fresh template with both pauses', async () => {
    const user = userEvent.setup()
    freshDialog()
    await user.type(screen.getByPlaceholderText('Nightly Smoke'), 'My Template')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    expect(replayTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ slowMotionMs: 1000, interTestDelayMs: 2000 }),
    )
  })

  it('reflects the saved slowMotionMs when editing', () => {
    existingDialog({ slowMotionMs: 250 })
    expect(slowMoInput().value).toBe('250')
  })

  it('persists slowMotionMs (ms) on update', async () => {
    const user = userEvent.setup()
    existingDialog({ slowMotionMs: 0 })
    const input = slowMoInput()
    await user.clear(input)
    await user.type(input, '300')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ slowMotionMs: 300 }),
    )
  })
})

describe('ReplayTemplateDialog — polish (headed-mode removal + browser captions)', () => {
  it('does NOT render the Headed-mode checkbox (retired — Docker has no X server)', () => {
    freshDialog()
    // Any flavor of the label that USED to exist must be gone.
    expect(screen.queryByText(/Headed mode/i)).toBeNull()
    expect(screen.queryByText(/show browser/i)).toBeNull()
  })

  it('does NOT emit `headedMode` in the create payload', async () => {
    freshDialog()
    await userEvent.type(screen.getByPlaceholderText(/Nightly Smoke/i), 'My Template')
    // Save button on a fresh dialog is labeled "Create".
    await userEvent.click(screen.getByRole('button', { name: /create/i }))
    const createMock = vi.mocked(replayTemplatesAPI.create)
    expect(createMock).toHaveBeenCalledTimes(1)
    const payload = createMock.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('headedMode')
  })

  it('does NOT emit `headedMode` in the update payload', async () => {
    existingDialog()
    // Save button on an existing dialog is labeled "Update".
    await userEvent.click(screen.getByRole('button', { name: /update/i }))
    const updateMock = vi.mocked(replayTemplatesAPI.update)
    expect(updateMock).toHaveBeenCalledTimes(1)
    const payload = updateMock.mock.calls[0]![1] as Record<string, unknown>
    expect(payload).not.toHaveProperty('headedMode')
  })

  it('renders the brand-proxy caption under each browser option', () => {
    // Operators need to know what each engine acts as a proxy for at
    // runtime; the captions live on the BrowserSelect rows. Asserting
    // by visible text keeps us style-agnostic.
    freshDialog()
    expect(screen.getByText('Chrome, Edge, Opera, Brave')).toBeInTheDocument()
    // "Firefox" (the caption) and "Firefox" (the label) both appear
    // as siblings under the same option. `getAllByText` confirms at
    // least one — the visual layout pins which one is which.
    expect(screen.getAllByText('Firefox').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Safari (desktop + iOS)')).toBeInTheDocument()
  })
})

describe('ReplayTemplateDialog — Test data', () => {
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
    expect(saveBox()).toBeNull()

    await chooseOptionAsUser(userEvent, testData(), 'all-rows')
    expect(saveBox()).toBeInTheDocument()

    await chooseOptionAsUser(userEvent, testData(), 'off')
    expect(saveBox()).toBeNull()
  })

  it('saves One row as off', async () => {
    const user = userEvent.setup()
    existingDialog({ testDataMode: 'single-row' })
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith(
      't-1',
      expect.objectContaining({ testDataMode: 'off' }),
    )
  })
})

describe('ReplayTemplateDialog — Video capture', () => {
  it('offers the three choices beside the other capture settings, On failure by default', () => {
    freshDialog()
    const select = (screen.getByLabelText('Video capture'))
    expect(optionLabels(select)).toEqual(['Off', 'On failure', 'Always'])
    expect(selectedValue(select)).toBe('on-failure')
  })

  it('opens a template saved before the setting on On failure', () => {
    existingDialog({ captureVideo: undefined })
    expect(selectedValue((screen.getByLabelText('Video capture')))).toBe('on-failure')
  })

  it('shows the saved choice', () => {
    existingDialog({ captureVideo: 'always' })
    expect(selectedValue((screen.getByLabelText('Video capture')))).toBe('always')
  })

  it('saves the choice', async () => {
    const user = userEvent.setup()
    existingDialog()
    await chooseOptionAsUser(user, (screen.getByLabelText('Video capture')), 'always')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(replayTemplatesAPI.update).toHaveBeenCalledWith('t-1', expect.objectContaining({ captureVideo: 'always' }))
  })

  it('sends the choice with Run for this run only, saving nothing', async () => {
    const user = userEvent.setup()
    const launch = vi.fn()
    existingDialog({}, { launch })
    await chooseOptionAsUser(user, (screen.getByLabelText('Video capture')), 'off')
    await user.click(screen.getByRole('button', { name: 'Run' }))
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ captureVideo: 'off' }))
    expect(replayTemplatesAPI.update).not.toHaveBeenCalled()
  })
})
