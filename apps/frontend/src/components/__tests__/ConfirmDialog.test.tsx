/**
 * ConfirmDialog + TypedConfirmDialog — component-level coverage.
 *
 * Both components are now wired into multiple call sites (the
 * Applications page's delete-app + delete-variant + delete-CI-variant
 * flows, the Preferences page's reset-to-defaults flow). The
 * components have no tests today; pinning the contract here means
 * any future refactor (e.g., switching the dialog primitive,
 * changing the busy-state shape) catches regressions before they
 * land on the call sites.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

const { ConfirmDialog, TypedConfirmDialog } = await import('../ConfirmDialog.js')

describe('ConfirmDialog (routine Cancel/Confirm)', () => {
  it('renders title + description and the action button using the supplied label', () => {
    render(
      <ConfirmDialog
        open
        onClose={() => {}}
        title="Delete this thing?"
        description="It will be gone forever."
        confirmLabel="Delete"
        onConfirm={() => {}}
      />,
    )
    expect(screen.getByRole('heading', { name: /Delete this thing\?/i })).toBeInTheDocument()
    expect(screen.getByText(/It will be gone forever/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Delete$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Cancel/i })).toBeInTheDocument()
  })

  it('renders nothing when `open` is false (dialog is closed)', () => {
    render(
      <ConfirmDialog
        open={false}
        onClose={() => {}}
        title="Should not appear"
        description="…"
        confirmLabel="Delete"
        onConfirm={() => {}}
      />,
    )
    expect(screen.queryByRole('heading', { name: /Should not appear/i })).toBeNull()
  })

  it('fires onConfirm when the action button is clicked', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined)
    render(
      <ConfirmDialog
        open
        onClose={() => {}}
        title="Confirm?"
        description="…"
        confirmLabel="Yes"
        onConfirm={onConfirm}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: /^Yes$/ }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('fires onClose when the Cancel button is clicked', async () => {
    const onClose = vi.fn()
    render(
      <ConfirmDialog
        open
        onClose={onClose}
        title="Confirm?"
        description="…"
        confirmLabel="Yes"
        onConfirm={() => {}}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: /Cancel/i }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows the busy label and disables both buttons when `busy` is true', () => {
    render(
      <ConfirmDialog
        open
        onClose={() => {}}
        title="Confirm?"
        description="…"
        confirmLabel="Delete"
        busy
        onConfirm={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: /Working/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Cancel/i })).toBeDisabled()
  })

  it('surfaces the error message when onConfirm throws — keeps the dialog open for retry', async () => {
    const onConfirm = vi.fn().mockRejectedValue(new Error('Backend hiccup'))
    render(
      <ConfirmDialog
        open
        onClose={() => {}}
        title="Confirm?"
        description="…"
        confirmLabel="Delete"
        onConfirm={onConfirm}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: /^Delete$/ }))
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Backend hiccup')
    })
    // Dialog stays mounted so the user can correct the underlying
    // problem and retry rather than start the flow over.
    expect(screen.getByRole('heading', { name: /Confirm/i })).toBeInTheDocument()
  })
})

describe('TypedConfirmDialog (gate enabled only on verbatim phrase match)', () => {
  it('disables the destructive button until the typed input matches `expectedPhrase` verbatim', async () => {
    render(
      <TypedConfirmDialog
        open
        onClose={() => {}}
        title="Delete variant?"
        description="…"
        expectedPhrase="production"
        confirmLabel="Delete"
        onConfirm={() => {}}
      />,
    )
    const destructive = screen.getByRole('button', { name: /^Delete$/ })
    expect(destructive).toBeDisabled()

    const input = screen.getByLabelText(/Type .* to confirm/i)
    await userEvent.type(input, 'prod')
    expect(destructive).toBeDisabled()

    await userEvent.type(input, 'uction')
    expect(destructive).not.toBeDisabled()
  })

  it('is case-sensitive (matches the strictness the CI-variant delete depends on)', async () => {
    render(
      <TypedConfirmDialog
        open
        onClose={() => {}}
        title="Delete variant?"
        description="…"
        expectedPhrase="Production"
        confirmLabel="Delete"
        onConfirm={() => {}}
      />,
    )
    const input = screen.getByLabelText(/Type .* to confirm/i)
    await userEvent.type(input, 'production') // wrong case
    expect(screen.getByRole('button', { name: /^Delete$/ })).toBeDisabled()
  })

  it('resets the typed input each time the dialog re-opens (no stale-match exploit)', async () => {
    const { rerender } = render(
      <TypedConfirmDialog
        open
        onClose={() => {}}
        title="Delete variant?"
        description="…"
        expectedPhrase="payments-prod"
        confirmLabel="Delete"
        onConfirm={() => {}}
      />,
    )
    // Operator types the phrase, then changes their mind and closes
    // the dialog via Cancel WITHOUT pressing the destructive button.
    await userEvent.type(screen.getByLabelText(/Type .* to confirm/i), 'payments-prod')
    rerender(
      <TypedConfirmDialog
        open={false}
        onClose={() => {}}
        title="Delete variant?"
        description="…"
        expectedPhrase="payments-prod"
        confirmLabel="Delete"
        onConfirm={() => {}}
      />,
    )
    // Re-open the dialog. The destructive button MUST NOT be enabled
    // from the prior session's typed value — that would let a user
    // re-open the dialog and Tab-Enter their way through a delete
    // they hadn't reconfirmed.
    rerender(
      <TypedConfirmDialog
        open
        onClose={() => {}}
        title="Delete variant?"
        description="…"
        expectedPhrase="payments-prod"
        confirmLabel="Delete"
        onConfirm={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: /^Delete$/ })).toBeDisabled()
  })

  it('fires onConfirm when the destructive button is clicked with a matching phrase', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined)
    render(
      <TypedConfirmDialog
        open
        onClose={() => {}}
        title="Delete variant?"
        description="…"
        expectedPhrase="acme"
        confirmLabel="Delete"
        onConfirm={onConfirm}
      />,
    )
    await userEvent.type(screen.getByLabelText(/Type .* to confirm/i), 'acme')
    await userEvent.click(screen.getByRole('button', { name: /^Delete$/ }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })
})
