/**
 * `ConfirmDeleteDialog` — what has to be typed before something is destroyed.
 *
 * The phrase is configurable so deleting every test in an
 * application can demand the application's NAME. Typing DELETE is muscle
 * memory from every other product and can be done without reading the
 * dialog; typing "USPTO Patent Search" cannot be done absently, and proves
 * the person knows which thing they are about to empty.
 *
 * The default stays DELETE, because most callers name one thing the
 * operator is already looking at, and making them all type a name would
 * turn a proportionate guard into a chore people learn to rush.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { ConfirmDeleteDialog } from '../ConfirmDeleteDialog'

function setup(confirmPhrase?: string, onConfirmImpl?: () => Promise<void>) {
  const onConfirm = vi.fn(onConfirmImpl ?? (async () => {}))
  const onCancel = vi.fn()
  render(
    <ConfirmDeleteDialog
      title="Delete all 11 tests?"
      message="This removes every test and every script."
      confirmPhrase={confirmPhrase}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  )
  return {
    onConfirm,
    onCancel,
    confirm: screen.getByRole('button', { name: 'Delete' }),
    box: screen.getByRole('textbox'),
  }
}

describe('ConfirmDeleteDialog', () => {
  it('still asks for DELETE when no phrase is given', () => {
    const { confirm, box } = setup()
    fireEvent.change(box, { target: { value: 'DELETE' } })
    expect(confirm).toBeEnabled()
  })

  it('asks for the phrase it was given instead', () => {
    const { confirm, box } = setup('USPTO Patent Search')
    fireEvent.change(box, { target: { value: 'USPTO Patent Search' } })
    expect(confirm).toBeEnabled()
  })

  it('does not accept DELETE when a phrase was given', () => {
    // The whole point: the habit that works everywhere else must not work
    // here, or the guard is decoration.
    const { confirm, box } = setup('USPTO Patent Search')
    fireEvent.change(box, { target: { value: 'DELETE' } })
    expect(confirm).toBeDisabled()
  })

  it('is exact — near misses do not count', () => {
    const { confirm, box } = setup('USPTO Patent Search')
    for (const near of ['uspto patent search', 'USPTO Patent', ' USPTO Patent Search ']) {
      fireEvent.change(box, { target: { value: near } })
      expect(confirm).toBeDisabled()
    }
  })

  it('says which phrase it wants, in the prompt and the box', () => {
    setup('USPTO Patent Search')
    // A dialog that demands a phrase without showing it is a puzzle.
    expect(screen.getByText('USPTO Patent Search')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Type USPTO Patent Search')).toBeInTheDocument()
  })

  it('stays open and says so when the delete fails', async () => {
    // The rejection used to leave this handler uncaught: an unhandled
    // promise rejection, the dialog closed regardless, and nothing telling
    // the operator the thing they confirmed did not happen.
    const { confirm, box, onCancel } = setup('APP', async () => {
      throw new Error('server said no')
    })
    fireEvent.change(box, { target: { value: 'APP' } })
    fireEvent.click(confirm)

    expect(await screen.findByRole('alert')).toHaveTextContent(/server said no/)
    // Still open — closing on failure is what made it look like it worked.
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('closes only when the delete actually succeeded', async () => {
    const { confirm, box, onCancel } = setup('APP')
    fireEvent.change(box, { target: { value: 'APP' } })
    fireEvent.click(confirm)
    await waitFor(() => expect(onCancel).toHaveBeenCalled())
  })

  it('destroys nothing until the phrase matches', () => {
    const { confirm, onConfirm } = setup('USPTO Patent Search')
    fireEvent.click(confirm)
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
