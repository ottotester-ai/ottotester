/**
 * useToast — the app-wide transient toast primitive (sticky/action
 * taxonomy).
 *
 * Pins the contract the call sites rely on: toast() renders a themed
 * notification (error → assertive `alert` role, others → polite `status`),
 * stacks multiple, dismisses manually and on a timer, error toasts are
 * sticky by default, optional actions render as inline buttons, and the
 * built-in "Copy details" action opens a dialog with the raw underlying
 * message. The hook errors loudly if used without a provider.
 */
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { ToastProvider, useToast, type ToastOptions } from '../useToast'

/** Renders a button that fires the given toast options on click. */
function Harness({ opts }: { opts: ToastOptions }) {
  const toast = useToast()
  return <button onClick={() => toast(opts)}>fire</button>
}

function renderHarness(opts: ToastOptions) {
  return render(
    <ToastProvider>
      <Harness opts={opts} />
    </ToastProvider>,
  )
}

describe('useToast', () => {
  it('renders a toast with title + description as a polite status', async () => {
    const user = userEvent.setup()
    renderHarness({ title: 'Schedule saved', description: 'All set', variant: 'success' })
    await user.click(screen.getByText('fire'))
    const toast = await screen.findByRole('status')
    expect(toast).toHaveTextContent('Schedule saved')
    expect(toast).toHaveTextContent('All set')
  })

  it('uses the assertive alert role for errors', async () => {
    const user = userEvent.setup()
    renderHarness({ title: 'Failed to save', variant: 'error' })
    await user.click(screen.getByText('fire'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to save')
  })

  it('dismisses manually via the close button', async () => {
    const user = userEvent.setup()
    // durationMs 0 → sticky, so the only way it leaves is the manual dismiss.
    renderHarness({ title: 'Sticky note', variant: 'info', durationMs: 0 })
    await user.click(screen.getByText('fire'))
    await screen.findByText('Sticky note')
    await user.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    await waitFor(() => expect(screen.queryByText('Sticky note')).not.toBeInTheDocument())
  })

  it('stacks multiple toasts', async () => {
    const user = userEvent.setup()
    function MultiHarness() {
      const toast = useToast()
      return (
        <button
          onClick={() => {
            toast({ title: 'first', durationMs: 0 })
            toast({ title: 'second', durationMs: 0 })
          }}
        >
          fire
        </button>
      )
    }
    render(
      <ToastProvider>
        <MultiHarness />
      </ToastProvider>,
    )
    await user.click(screen.getByText('fire'))
    expect(await screen.findByText('first')).toBeInTheDocument()
    expect(screen.getByText('second')).toBeInTheDocument()
  })

  it('auto-dismisses transient toasts after the duration elapses', () => {
    // Synchronous fireEvent + fake timers — userEvent's internal async
    // delays deadlock against fake timers, so drive the click directly.
    vi.useFakeTimers()
    try {
      renderHarness({ title: 'Transient', variant: 'info', durationMs: 100 })
      fireEvent.click(screen.getByText('fire'))
      expect(screen.getByText('Transient')).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(150))
      expect(screen.queryByText('Transient')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('errors default to sticky — no auto-dismiss', () => {
    vi.useFakeTimers()
    try {
      renderHarness({ title: 'Boom', variant: 'error' })
      fireEvent.click(screen.getByText('fire'))
      expect(screen.getByText('Boom')).toBeInTheDocument()
      // Advance past any plausible transient duration; the error stays.
      act(() => vi.advanceTimersByTime(60_000))
      expect(screen.getByText('Boom')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sticky error renders the X close button', async () => {
    const user = userEvent.setup()
    renderHarness({ title: 'Boom', variant: 'error' })
    await user.click(screen.getByText('fire'))
    expect(
      await screen.findByRole('button', { name: 'Dismiss notification' }),
    ).toBeInTheDocument()
  })

  it('kind: "sticky" overrides a success variant', () => {
    vi.useFakeTimers()
    try {
      renderHarness({ title: 'Done — review?', variant: 'success', kind: 'sticky' })
      fireEvent.click(screen.getByText('fire'))
      act(() => vi.advanceTimersByTime(60_000))
      expect(screen.getByText('Done — review?')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('kind: "transient" makes an error auto-dismiss', () => {
    vi.useFakeTimers()
    try {
      renderHarness({ title: 'Soft fail', variant: 'error', kind: 'transient', durationMs: 50 })
      fireEvent.click(screen.getByText('fire'))
      expect(screen.getByText('Soft fail')).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(80))
      expect(screen.queryByText('Soft fail')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders actions as clickable buttons inside the toast body', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    renderHarness({
      title: 'Failed to save',
      variant: 'error',
      actions: [{ label: 'Retry', onAction: onRetry }],
    })
    await user.click(screen.getByText('fire'))
    const retryBtn = await screen.findByRole('button', { name: 'Retry' })
    await user.click(retryBtn)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('renders a built-in "Copy details" action when rawDetails is set', async () => {
    const user = userEvent.setup()
    renderHarness({
      title: "Couldn't load the run report",
      variant: 'error',
      rawDetails: "TypeError: Cannot read properties of undefined (reading 'status')",
    })
    await user.click(screen.getByText('fire'))
    expect(
      await screen.findByRole('button', { name: 'Copy details' }),
    ).toBeInTheDocument()
  })

  it('"Copy details" opens a dialog showing the raw underlying message', async () => {
    const user = userEvent.setup()
    const raw = "TypeError: Cannot read properties of undefined (reading 'status')"
    renderHarness({
      title: "Couldn't load the run report",
      variant: 'error',
      rawDetails: raw,
    })
    await user.click(screen.getByText('fire'))
    await user.click(screen.getByRole('button', { name: 'Copy details' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeInTheDocument()
    // The raw text lives in a textarea inside the dialog so the operator
    // can select / copy it without it being the toast's headline.
    const textarea = dialog.querySelector('textarea')
    expect(textarea).not.toBeNull()
    expect(textarea?.value).toBe(raw)
  })

  it('the details panel is the shared dialog: named, holds focus, and Escape closes it back to "Copy details"', async () => {
    const user = userEvent.setup()
    renderHarness({ title: 'Failed', variant: 'error', rawDetails: 'boom' })
    await user.click(screen.getByText('fire'))
    const open = screen.getByRole('button', { name: 'Copy details' })
    await user.click(open)
    const dialog = await screen.findByRole('dialog', { name: 'Error details' })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(open).toHaveFocus())
  })

  it('throws when used outside a <ToastProvider>', () => {
    function Bare() {
      useToast()
      return null
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Bare />)).toThrow(/ToastProvider/)
    spy.mockRestore()
  })
})
