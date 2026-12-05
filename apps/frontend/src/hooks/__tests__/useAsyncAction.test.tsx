/**
 * useAsyncAction — the call-site default for "async mutation triggered
 * by a button click." Pins the contract:
 *   - trigger() runs the supplied `run` once; the in-flight `isRunning`
 *     flag toggles around it; a second trigger() while running is a
 *     no-op (the double-click guard).
 *   - When `confirm` is configured, trigger() shows the themed dialog
 *     first and only runs on confirm. Cancel resolves false → run is
 *     NOT invoked.
 *   - run rejecting captures the error onto `error`, fires `onError`,
 *     and clears `isRunning`.
 *   - A sample wrapped-delete integration flow: dialog shows, confirm
 *     fires the delete, success callback runs.
 */
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { ConfirmProvider } from '../useConfirm'
import { useAsyncAction } from '../useAsyncAction'

function wrapper({ children }: { children: React.ReactNode }) {
  return <ConfirmProvider>{children}</ConfirmProvider>
}

describe('useAsyncAction', () => {
  it('runs the supplied work when trigger is called', async () => {
    const run = vi.fn(async () => 'ok')
    const onSuccess = vi.fn()
    const { result } = renderHook(() => useAsyncAction({ run, onSuccess }), {
      wrapper,
    })

    await act(async () => {
      await result.current.trigger()
    })

    expect(run).toHaveBeenCalledTimes(1)
    expect(onSuccess).toHaveBeenCalledWith('ok')
    expect(result.current.isRunning).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it('toggles isRunning while the promise is in-flight', async () => {
    let resolveRun!: () => void
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRun = resolve
        }),
    )
    const { result } = renderHook(() => useAsyncAction({ run }), { wrapper })

    let pending!: Promise<void>
    act(() => {
      pending = result.current.trigger()
    })
    // The run promise hasn't resolved yet — `isRunning` should be true.
    await waitFor(() => expect(result.current.isRunning).toBe(true))
    expect(run).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRun()
      await pending
    })
    expect(result.current.isRunning).toBe(false)
  })

  it('ignores a second trigger while the first is in-flight (double-click guard)', async () => {
    let resolveRun!: () => void
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRun = resolve
        }),
    )
    const { result } = renderHook(() => useAsyncAction({ run }), { wrapper })

    let firstPending!: Promise<void>
    act(() => {
      firstPending = result.current.trigger()
    })
    await waitFor(() => expect(result.current.isRunning).toBe(true))

    // Second trigger while in-flight should be a no-op.
    await act(async () => {
      await result.current.trigger()
    })
    expect(run).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRun()
      await firstPending
    })
  })

  it('shows the confirm dialog and runs the work when the user confirms', async () => {
    const user = userEvent.setup()
    const run = vi.fn(async () => undefined)
    const onSuccess = vi.fn()

    function Harness() {
      const action = useAsyncAction({
        confirm: {
          title: 'Delete this row?',
          confirmLabel: 'Delete',
        },
        run,
        onSuccess,
      })
      return (
        <button disabled={action.isRunning} onClick={action.trigger}>
          go
        </button>
      )
    }

    render(
      <ConfirmProvider>
        <Harness />
      </ConfirmProvider>,
    )

    await user.click(screen.getByText('go'))
    expect(await screen.findByText('Delete this row?')).toBeInTheDocument()
    expect(run).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(onSuccess).toHaveBeenCalledTimes(1)
  })

  it('does NOT run the work when the user cancels the confirm dialog', async () => {
    const user = userEvent.setup()
    const run = vi.fn(async () => undefined)
    const onSuccess = vi.fn()

    function Harness() {
      const action = useAsyncAction({
        confirm: { title: 'Delete this row?', confirmLabel: 'Delete' },
        run,
        onSuccess,
      })
      return (
        <button onClick={action.trigger}>go</button>
      )
    }

    render(
      <ConfirmProvider>
        <Harness />
      </ConfirmProvider>,
    )

    await user.click(screen.getByText('go'))
    await screen.findByText('Delete this row?')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.queryByText('Delete this row?')).not.toBeInTheDocument()
    })
    expect(run).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('captures a thrown error and clears isRunning', async () => {
    const failure = new Error('boom')
    const run = vi.fn(async () => {
      throw failure
    })
    const onError = vi.fn()
    const onSuccess = vi.fn()
    const { result } = renderHook(
      () => useAsyncAction({ run, onError, onSuccess }),
      { wrapper },
    )

    await act(async () => {
      await result.current.trigger()
    })

    expect(result.current.isRunning).toBe(false)
    expect(result.current.error).toBe(failure)
    expect(onError).toHaveBeenCalledWith(failure)
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('clears a prior error when trigger is invoked again', async () => {
    let shouldFail = true
    const run = vi.fn(async () => {
      if (shouldFail) throw new Error('fail-1')
      return 'recovered'
    })
    const { result } = renderHook(() => useAsyncAction({ run }), { wrapper })

    await act(async () => {
      await result.current.trigger()
    })
    expect(result.current.error).toBeTruthy()

    shouldFail = false
    await act(async () => {
      await result.current.trigger()
    })
    expect(result.current.error).toBeNull()
  })

  it('integration: a wrapped delete handler shows the dialog, confirms, runs the delete, success path fires', async () => {
    const user = userEvent.setup()
    const deleteRow = vi.fn(async () => undefined)
    const reload = vi.fn()

    function RowWithDelete() {
      const action = useAsyncAction({
        confirm: {
          title: 'Delete this row?',
          description: "This can't be undone.",
          confirmLabel: 'Delete row',
        },
        run: deleteRow,
        onSuccess: reload,
      })
      return (
        <button disabled={action.isRunning} onClick={action.trigger}>
          {action.isRunning ? 'Deleting…' : 'Delete'}
        </button>
      )
    }

    render(
      <ConfirmProvider>
        <RowWithDelete />
      </ConfirmProvider>,
    )

    await user.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Delete this row?')).toBeInTheDocument()
    expect(deleteRow).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Delete row' }))
    await waitFor(() => expect(deleteRow).toHaveBeenCalledTimes(1))
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
