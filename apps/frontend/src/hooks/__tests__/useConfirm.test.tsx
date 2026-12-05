/**
 * useConfirm — the app-wide imperative themed confirm primitive.
 * Pins the contract the call sites rely on: confirm() shows the themed
 * dialog and resolves true on confirm / false on cancel, and the hook
 * errors loudly if used without a provider.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { ConfirmProvider, useConfirm } from '../useConfirm'

function Harness({ onResult }: { onResult: (v: boolean) => void }) {
  const confirm = useConfirm()
  return (
    <button
      onClick={async () => {
        onResult(await confirm({ title: 'Delete template?', confirmLabel: 'Delete' }))
      }}
    >
      trigger
    </button>
  )
}

describe('useConfirm', () => {
  it('resolves true and dismisses when the user confirms', async () => {
    const user = userEvent.setup()
    let result: boolean | undefined
    render(
      <ConfirmProvider>
        <Harness onResult={(v) => (result = v)} />
      </ConfirmProvider>,
    )
    await user.click(screen.getByText('trigger'))
    expect(await screen.findByText('Delete template?')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(result).toBe(true))
    expect(screen.queryByText('Delete template?')).not.toBeInTheDocument()
  })

  it('resolves false when the user cancels', async () => {
    const user = userEvent.setup()
    let result: boolean | undefined
    render(
      <ConfirmProvider>
        <Harness onResult={(v) => (result = v)} />
      </ConfirmProvider>,
    )
    await user.click(screen.getByText('trigger'))
    await screen.findByText('Delete template?')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(result).toBe(false))
  })

  it('supersedes an unanswered confirm — the earlier promise resolves false', async () => {
    const user = userEvent.setup()
    const results: boolean[] = []
    function Multi() {
      const confirm = useConfirm()
      return (
        <button
          onClick={() => {
            void confirm({ title: 'first' }).then((v) => results.push(v))
            void confirm({ title: 'second' }).then((v) => results.push(v))
          }}
        >
          go
        </button>
      )
    }
    render(
      <ConfirmProvider>
        <Multi />
      </ConfirmProvider>,
    )
    await user.click(screen.getByText('go'))
    // Only the second dialog is shown; the first was superseded → false.
    expect(await screen.findByText('second')).toBeInTheDocument()
    await waitFor(() => expect(results).toContain(false))
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(results).toEqual([false, true]))
  })

  it('throws when used outside a <ConfirmProvider>', () => {
    function Bare() {
      useConfirm()
      return null
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Bare />)).toThrow(/ConfirmProvider/)
    spy.mockRestore()
  })
})
