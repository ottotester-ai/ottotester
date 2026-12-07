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
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../dialog'
import { ToastProvider, useToast } from '@/hooks/useToast'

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
  // Escape is pressed where focus is, as a person would press it. The
  // dialog takes focus when it opens.
  it('closes on Escape — same effect as clicking Cancel', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<OpenDialog onOpenChange={onOpenChange} />)
    expect(screen.getByText('Edit suite')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Edit suite' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('opts out of ESC when `closeOnEscape={false}` (for forms with unsaved-changes guards)', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<OpenDialog onOpenChange={onOpenChange} closeOnEscape={false} />)
    expect(screen.getByRole('dialog', { name: 'Edit suite' })).toHaveFocus()
    await user.keyboard('{Escape}')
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

  it('closes only the TOP-MOST dialog when multiple are open', async () => {
    const user = userEvent.setup()
    // Scenario: pages like `Hints` stack an Add/Edit dialog and a
    // Confirm dialog. ESC should dismiss only the inner one; without
    // care, every open dialog would close at once.
    const onOuterChange = vi.fn()
    const onInnerChange = vi.fn()
    function Stacked({ innerOpen }: { innerOpen: boolean }) {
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
          <Dialog open={innerOpen} onOpenChange={onInnerChange}>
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
    // The inner one opens over the outer one, as on the Hints page.
    const { rerender } = render(<Stacked innerOpen={false} />)
    rerender(<Stacked innerOpen />)
    expect(screen.getByRole('dialog', { name: 'Inner' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onInnerChange).toHaveBeenCalledWith(false)
    expect(onOuterChange).not.toHaveBeenCalled()
  })
})

describe('Dialog and the page behind it', () => {
  it('hides the page from screen readers, but an error toast stays available to them', async () => {
    const user = userEvent.setup()
    function Page() {
      const toast = useToast()
      return (
        <>
          <h1>Suites</h1>
          <Dialog open onOpenChange={() => {}}>
            <DialogContent>
              <DialogHeader><DialogTitle>Edit suite</DialogTitle></DialogHeader>
              <DialogFooter>
                <button type="button" onClick={() => toast({ title: 'Save failed', variant: 'error' })}>Save</button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      )
    }
    render(<ToastProvider><Page /></ToastProvider>)
    expect(screen.queryByRole('heading', { name: 'Suites' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Save failed')
  })
})

describe('Dialog and a click outside it', () => {
  // A stray click must not throw away what someone typed in a form dialog.
  it('stays open when the page around it is clicked', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<OpenDialog onOpenChange={onOpenChange} />)
    const dialog = screen.getByRole('dialog', { name: 'Edit suite' })
    const overlay = dialog.closest('.fixed.inset-0') as HTMLElement
    await user.click(overlay)
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})

describe('Dialog with a toast showing', () => {
  // The toast area stays readable and clickable over a dialog, but the
  // Tab key still goes round inside the dialog, never to the toast.
  it('keeps Tab inside the dialog while a toast with buttons is showing', async () => {
    const user = userEvent.setup()
    function Page() {
      const toast = useToast()
      return (
        <Dialog open onOpenChange={() => {}}>
          <DialogContent>
            <DialogHeader><DialogTitle>Edit suite</DialogTitle></DialogHeader>
            <DialogFooter>
              <button type="button" onClick={() => toast({ title: 'Save failed', variant: 'error', kind: 'sticky' })}>Save</button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )
    }
    render(<ToastProvider><Page /></ToastProvider>)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Save failed')
    // The toast has a button of its own (Dismiss) that Tab could reach.
    expect(within(screen.getByRole('region', { name: 'Notifications' })).getAllByRole('button').length).toBeGreaterThan(0)
    const dialog = screen.getByRole('dialog', { name: 'Edit suite' })
    for (let i = 0; i < 6; i++) {
      await user.tab()
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
    for (let i = 0; i < 6; i++) {
      await user.tab({ shift: true })
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
  })
})

describe('Dialog scrolling', () => {
  /** Every element in the dialog whose own classes or style let it
   * scroll on a normal window. A class under a media rule, such as the
   * short-window fallback, isn't counted. */
  const scrollAreas = (root: HTMLElement) =>
    [root, ...root.querySelectorAll<HTMLElement>('*')].filter(
      (el) =>
        [...el.classList].some((c) => /^overflow(-y)?-(auto|scroll)$/.test(c)) && el.style.overflow !== 'hidden',
    )

  it('has one scroll area, the body, even when a screen asks the panel to scroll', () => {
    render(
      <Dialog open onOpenChange={() => {}}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Long form</DialogTitle>
          </DialogHeader>
          <DialogBody>Long content</DialogBody>
          <DialogFooter>Save</DialogFooter>
        </DialogContent>
      </Dialog>,
    )
    const panel = screen.getByRole('dialog').parentElement as HTMLElement
    // The panel's inline style wins over any class a screen passes.
    expect(panel.style.overflow).toBe('hidden')
    const areas = scrollAreas(panel)
    expect(areas).toHaveLength(1)
    expect(areas[0]).toHaveTextContent('Long content')
  })
})

describe('Dialog with a form around its body and footer', () => {
  // jsdom applies no CSS, so this pins the rule rather than the layout,
  // which the PR checked in Chromium: a <form> that is a direct child of
  // the dialog joins its flex column. Without that, the body inside the
  // form gets no height, never scrolls, and the clipped panel cuts off
  // the footer (CandidateEditDialog, the typed ConfirmDialog).
  it('makes the form a shrinking flex column, so the body inside still scrolls', () => {
    render(
      <Dialog open onOpenChange={() => {}}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add a test</DialogTitle>
          </DialogHeader>
          <form aria-label="Test form">
            <DialogBody>Long content</DialogBody>
            <DialogFooter>Save</DialogFooter>
          </form>
        </DialogContent>
      </Dialog>,
    )
    const dialog = screen.getByRole('dialog')
    const form = screen.getByRole('form', { name: 'Test form' })
    expect(form.parentElement).toBe(dialog)
    for (const rule of ['[&>form]:flex', '[&>form]:min-h-0', '[&>form]:flex-1', '[&>form]:flex-col']) {
      expect(dialog.classList).toContain(rule)
    }
  })
})

describe('Dialog on a short window', () => {
  // jsdom has no window height and applies no CSS, so this pins the
  // rules; Chromium on a 375 by 200 window showed every footer button
  // reachable. Under 30rem tall, the dialog scrolls as one and the body
  // stops scrolling on its own, so there is still one scroll area.
  it('lets the whole dialog scroll, and not the body, under 30rem tall', () => {
    render(
      <Dialog open onOpenChange={() => {}}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New application</DialogTitle>
          </DialogHeader>
          <DialogBody>Step one</DialogBody>
          <DialogFooter>Next</DialogFooter>
        </DialogContent>
      </Dialog>,
    )
    expect(screen.getByRole('dialog').classList).toContain('[@media(max-height:30rem)]:overflow-y-auto')
    const body = screen.getByText('Step one')
    expect(body.classList).toContain('[@media(max-height:30rem)]:overflow-visible')
    expect(body.classList).toContain('[@media(max-height:30rem)]:flex-none')
  })
})
