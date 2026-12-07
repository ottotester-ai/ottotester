/**
 * Which tests — one control over two stored fields.
 *
 * `suiteId` and `testCaseIds` are separate fields, and at run time the id
 * list silently wins over the suite. Two controls on screen could therefore
 * disagree with nothing saying which one actually ran. There is one, and
 * what it must guarantee is that a save never leaves both set: choosing a
 * suite clears the picks, and picking tests clears the suite.
 *
 * That is the assertion worth having. A control that merely *looks* right
 * while writing both fields would run the picks and show the suite.
 */
import { render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'
import { chooseOptionAsUser, selectedValue, optionLabels } from '@/__tests__/chooseOption'

const api = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  getTestCases: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  replayTemplatesAPI: { create: api.create, update: api.update },
  testPlansAPI: { getTestCases: api.getTestCases },
}))

const { ReplayTemplateDialog } = await import('../ReplayTemplateDialog.js')

function Providers({ children }: { children: ReactNode }) {
  return <ConfirmProvider><ToastProvider>{children}</ToastProvider></ConfirmProvider>
}

const SUITES = [
  { id: 'suite-checkout', name: 'Checkout Suite' },
  { id: 'suite-smoke', name: 'Smoke Suite' },
]

function renderDialog(template: Record<string, unknown> | null = null, extra: Record<string, unknown> = {}) {
  return render(
    <Providers>
      <ReplayTemplateDialog
        template={template as never}
        variantId="v-1"
        applicationId="app-1"
        suites={SUITES as never}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        {...extra}
      />
    </Providers>,
  )
}

/** The saved body from whichever write the dialog made. */
function savedBody(): Record<string, unknown> {
  const call = api.update.mock.calls[0] ?? api.create.mock.calls[0]
  return (api.update.mock.calls.length ? call[1] : call[0]) as Record<string, unknown>
}

beforeEach(() => {
  api.create.mockReset().mockResolvedValue({})
  api.update.mockReset().mockResolvedValue({})
  api.getTestCases.mockReset().mockResolvedValue([
    { id: 'tc-1', name: 'Checkout with a saved card' },
    { id: 'tc-2', name: 'Sign in with SSO' },
  ])
})

describe('ReplayTemplateDialog — Which tests', () => {
  it('offers all tests, each suite, and specific tests, in one control', async () => {
    renderDialog()
    const select = screen.getByLabelText('Which tests')
    expect(optionLabels(select)).toEqual([
      'All tests', 'Checkout Suite', 'Smoke Suite', 'Specific tests…',
    ])
  })

  it('says how many are chosen without being reopened', async () => {
    // "Specific tests…" reads the same for one test and for twenty, so the
    // closed control has to carry the count or the operator must reopen the
    // picker to find out what their own settings do. Checked on the button,
    // which is what the operator sees.
    renderDialog({ id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-1', 'tc-2'] })
    const select = screen.getByLabelText('Which tests')
    await waitFor(() =>
      expect(select).toHaveTextContent('2 tests chosen'),
    )
  })

  it('counts one test in the singular', async () => {
    renderDialog({ id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-1'] })
    const select = screen.getByLabelText('Which tests')
    await waitFor(() =>
      expect(select).toHaveTextContent('1 test chosen'),
    )
  })

  it('refuses to save specific tests with none ticked', async () => {
    // It would not run nothing — it would run EVERYTHING. An empty id list
    // falls through to the suite at trigger time, which this choice sets to
    // all tests, so the screen would say Specific tests while the whole
    // suite ran.
    renderDialog({ id: 'tpl-1', name: 'Nightly' })
    await chooseOptionAsUser(userEvent, screen.getByLabelText('Which tests'), '__pick__')
    await screen.findByText('Checkout with a saved card')

    expect(screen.getByRole('button', { name: /Update/i })).toBeDisabled()
    expect(screen.getByText(/Select at least one test/i)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('checkbox', { name: /Checkout with a saved card/i }))
    expect(screen.getByRole('button', { name: /Update/i })).toBeEnabled()
  })

  it('does not call a failed read an empty variant', async () => {
    // Both leave nothing to show, but "this variant has no tests" is a
    // claim about their app and would be a lie when the read just failed.
    api.getTestCases.mockRejectedValue(new Error('offline'))
    renderDialog()
    await chooseOptionAsUser(userEvent, screen.getByLabelText('Which tests'), '__pick__')
    expect(await screen.findByText(/Couldn't load this variant's tests/i)).toBeInTheDocument()
    expect(screen.queryByText(/no tests yet/i)).toBeNull()
  })

  it('does not ask for the variant tests until they are needed', async () => {
    renderDialog()
    // Most runs are "all tests". They should not pay for a list nobody opens.
    expect(api.getTestCases).not.toHaveBeenCalled()

    await chooseOptionAsUser(userEvent, screen.getByLabelText('Which tests'), '__pick__')
    await waitFor(() => expect(api.getTestCases).toHaveBeenCalledWith('app-1', 'v-1'))
  })

  it('saves a suite with no picks left behind', async () => {
    renderDialog({ id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-1'] })
    // Opens on the picks it had saved, then the operator switches to a suite.
    await chooseOptionAsUser(userEvent, screen.getByLabelText('Which tests'), 'suite-checkout')
    await userEvent.click(screen.getByRole('button', { name: /Update/i }))

    await waitFor(() => expect(api.update).toHaveBeenCalled())
    expect(savedBody().suiteId).toBe('suite-checkout')
    // The stale picks would have won at run time over the suite just chosen.
    expect(savedBody().testCaseIds).toEqual([])
  })

  it('saves picks with no suite left behind', async () => {
    renderDialog({ id: 'tpl-1', name: 'Nightly', suiteId: 'suite-checkout' })
    await chooseOptionAsUser(userEvent, screen.getByLabelText('Which tests'), '__pick__')
    await screen.findByText('Checkout with a saved card')
    await userEvent.click(screen.getByRole('checkbox', { name: /Checkout with a saved card/i }))
    await userEvent.click(screen.getByRole('button', { name: /Update/i }))

    await waitFor(() => expect(api.update).toHaveBeenCalled())
    expect(savedBody().testCaseIds).toEqual(['tc-1'])
    expect(savedBody().suiteId).toBe('__all__')
  })

  it('opens on the picks a saved template already has', async () => {
    renderDialog({ id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-2'] })
    expect(selectedValue((screen.getByLabelText('Which tests')))).toBe('__pick__')
    await waitFor(() => expect(api.getTestCases).toHaveBeenCalled())
    expect(await screen.findByRole('checkbox', { name: /Sign in with SSO/i })).toBeChecked()
  })

  describe('a chosen test that was deleted', () => {
    // tc-1 still exists; tc-gone was deleted, and the template still names it.
    const WITH_DELETED = { id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-gone', 'tc-1'] }

    it('is not counted', async () => {
      api.getTestCases.mockResolvedValue([{ id: 'tc-1', name: 'Checkout with a saved card' }])
      renderDialog(WITH_DELETED)
      expect(await screen.findByText('1 of 1 chosen')).toBeInTheDocument()
      const select = screen.getByLabelText('Which tests')
      expect(select).toHaveTextContent('1 test chosen')
    })

    it('is left out when the settings are saved', async () => {
      api.getTestCases.mockResolvedValue([{ id: 'tc-1', name: 'Checkout with a saved card' }])
      renderDialog(WITH_DELETED)
      await screen.findByText('1 of 1 chosen')
      await userEvent.click(screen.getByRole('button', { name: /Update/i }))

      await waitFor(() => expect(api.update).toHaveBeenCalled())
      expect(savedBody().testCaseIds).toEqual(['tc-1'])
    })

    it('blocks saving when every chosen test was deleted', async () => {
      // Saving would store an empty list, and an empty list runs every test.
      renderDialog({ id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-gone'] })
      await screen.findByText('0 of 2 chosen')

      const select = screen.getByLabelText('Which tests')
      expect(select).toHaveTextContent('Specific tests…')
      expect(screen.getByText(/Select at least one test, or choose All tests/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Update/i })).toBeDisabled()
    })

    it('blocks Run when every chosen test was deleted', async () => {
      renderDialog({ id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-gone'] }, { launch: vi.fn() })
      await screen.findByText('0 of 2 chosen')

      expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()
    })

    it('offers no Save settings box for dropping the deleted test, which nobody changed', async () => {
      // The list loads after the dialog opens and drops tc-gone. That is the
      // dialog's own doing, so there is nothing to offer to save.
      api.getTestCases.mockResolvedValue([{ id: 'tc-1', name: 'Checkout with a saved card' }])
      renderDialog(WITH_DELETED, { launch: vi.fn() })
      await screen.findByText('1 of 1 chosen')
      expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()

      // Choosing differently still counts.
      await userEvent.click(screen.getByRole('checkbox', { name: /Checkout with a saved card/i }))
      await userEvent.click(screen.getByRole('checkbox', { name: /Checkout with a saved card/i }))
      expect(screen.queryByRole('checkbox', { name: 'Save settings' })).toBeNull()
      await chooseOptionAsUser(userEvent, screen.getByLabelText('Which tests'), 'suite-smoke')
      expect(screen.getByRole('checkbox', { name: 'Save settings' })).toBeInTheDocument()
    })

    it('shows Settings and Schedule as tabs, and the two ways to run as radio cards', async () => {
      renderDialog({ id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-1'] }, { schedulable: true })
      const tabs = await screen.findByRole('tablist', { name: 'Run settings or schedule' })
      expect(within(tabs).getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true')
      await userEvent.click(within(tabs).getByRole('tab', { name: 'Schedule' }))
      expect(within(tabs).getByRole('tab', { name: 'Schedule' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByRole('tabpanel', { name: 'Schedule' })).toBeInTheDocument()

      const when = screen.getByRole('radiogroup', { name: 'When to run' })
      expect(within(when).getByRole('radio', { name: /Run now/ })).toBeChecked()
      await userEvent.click(within(when).getByRole('radio', { name: /Schedule for later/ }))
      expect(within(when).getByRole('radio', { name: /Schedule for later/ })).toBeChecked()
    })

    it('blocks updating a schedule when every chosen test was deleted', async () => {
      renderDialog(
        { id: 'tpl-1', name: 'Nightly', testCaseIds: ['tc-gone'] },
        { schedulable: true, editingSchedule: { _id: 'sched-1', frequency: 'daily' } },
      )
      await screen.findByText('0 of 2 chosen')
      // The timetable is read from the Schedule tab. Opening it means the
      // button can only be off because no chosen test is left.
      await userEvent.click(screen.getByRole('tab', { name: 'Schedule' }))
      await screen.findAllByText(/daily/i)

      expect(screen.getByRole('button', { name: 'Update Schedule' })).toBeDisabled()
    })

    it('keeps every saved id when the test list could not be read', async () => {
      // With nothing to check against, dropping ids would drop tests that
      // exist. The run start skips the deleted one instead.
      api.getTestCases.mockRejectedValue(new Error('offline'))
      renderDialog(WITH_DELETED)
      await screen.findByText(/Couldn't load this variant's tests/i)
      const select = screen.getByLabelText('Which tests')
      expect(select).toHaveTextContent('2 tests chosen')

      await userEvent.click(screen.getByRole('button', { name: /Update/i }))
      await waitFor(() => expect(api.update).toHaveBeenCalled())
      expect(savedBody().testCaseIds).toEqual(['tc-gone', 'tc-1'])
    })
  })

  it('says so when the variant has no tests to pick', async () => {
    api.getTestCases.mockResolvedValue([])
    renderDialog()
    await chooseOptionAsUser(userEvent, screen.getByLabelText('Which tests'), '__pick__')
    // An empty box would read as a broken picker rather than an empty variant.
    expect(await screen.findByText(/no tests yet/i)).toBeInTheDocument()
  })
})
