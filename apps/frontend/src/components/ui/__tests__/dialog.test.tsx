/**
 * Dialog primitive — ESC sweep coverage. Pins the universal
 * close-on-Escape behavior added at the primitive layer so every
 * Dialog-based modal (ConfirmDialog, SaveCommitDialog, NewSuiteDialog,
 * etc.) inherits the same contract: pressing Escape calls
 * `onOpenChange(false)`, identical in effect to clicking the
 * "Cancel" / X-close affordance the dialog body renders.
 *
 * Also pins the deliberate ABSENCE of any visible "Esc to close"
 * hint inside the primitive's chrome — the Cancel button conveys
 * closability sufficiently, and a hint adds noise without information.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../dialog'

afterEach(() => {
  cleanup()
})

function OpenDialog({
  onOpenChange,
  closeOnEscape,
}: {
  onOpenChange: (open: boolean) => void
  closeOnEscape?: boolean
}) {
  return (
    <Dialog open onOpenChange={onOpenChange} closeOnEscape={closeOnEscape}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit suite</DialogTitle>
        </DialogHeader>
        <DialogBody>Suite name and metadata edits…</DialogBody>
        <DialogFooter>
          <button type="button">Cancel</button>
          <button type="button">Save</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

describe('Dialog ESC behavior', () => {
  it('closes on Escape — same effect as clicking Cancel', () => {
    const onOpenChange = vi.fn()
    render(<OpenDialog onOpenChange={onOpenChange} />)
    expect(screen.getByText('Edit suite')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('opts out of ESC when `closeOnEscape={false}` (for forms with unsaved-changes guards)', () => {
    const onOpenChange = vi.fn()
    render(<OpenDialog onOpenChange={onOpenChange} closeOnEscape={false} />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('does NOT render any visible "Esc"/"Escape"/"Press Esc" hint text in the dialog chrome', () => {
    const { container } = render(<OpenDialog onOpenChange={() => {}} />)
    // Cancel button conveys closability — the hint would only add
    // noise. Pin the absence with a body-wide text scan.
    const text = (container.ownerDocument?.body.textContent ?? '').toLowerCase()
    expect(text).not.toMatch(/\besc\b/)
    expect(text).not.toMatch(/escape/)
  })

  it('closes only the TOP-MOST dialog when multiple are open (LIFO ESC stack)', () => {
    // Scenario: pages like `Hints` stack an Add/Edit dialog and a
    // Confirm dialog. ESC should dismiss only the inner one; without
    // a stack, every dialog's window-level handler would fire and
    // close them all at once.
    const onOuterChange = vi.fn()
    const onInnerChange = vi.fn()
    function Stacked() {
      return (
        <>
          <Dialog open onOpenChange={onOuterChange}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Outer</DialogTitle>
              </DialogHeader>
              <DialogBody>Outer body</DialogBody>
            </DialogContent>
          </Dialog>
          <Dialog open onOpenChange={onInnerChange}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Inner</DialogTitle>
              </DialogHeader>
              <DialogBody>Inner body</DialogBody>
            </DialogContent>
          </Dialog>
        </>
      )
    }
    render(<Stacked />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onInnerChange).toHaveBeenCalledWith(false)
    expect(onOuterChange).not.toHaveBeenCalled()
  })
})
