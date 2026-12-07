/**
 * Tooltip: when a tip shows, where it is drawn, and how a tip with a link
 * in it (`holdOnPress`) opens with a press. React Aria places the tip and
 * keeps it on screen; jsdom has no layout, so placement on screen is
 * checked in a real browser, not here.
 */
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { Tooltip } from '../tooltip'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../dialog'

describe('Tooltip — the default (i) button', () => {
  it('shows on focus, describes the button, and hides on blur', () => {
    render(<Tooltip content="help" triggerLabel="info"><span>i</span></Tooltip>)
    const button = screen.getByRole('button', { name: 'info' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    act(() => button.focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent('help')
    expect(button).toHaveAccessibleDescription('help')
    act(() => button.blur())
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('is drawn at the page level, so a scrolling container cannot cut it off', () => {
    render(
      <div data-testid="scroller" style={{ overflow: 'auto' }}>
        <Tooltip content="help" triggerLabel="info" align="end"><span>i</span></Tooltip>
      </div>,
    )
    act(() => screen.getByRole('button', { name: 'info' }).focus())
    expect(screen.getByTestId('scroller').contains(screen.getByRole('tooltip'))).toBe(false)
  })

  it('opens on the side it is given', () => {
    render(<Tooltip content="help" triggerLabel="info" side="top"><span>i</span></Tooltip>)
    act(() => screen.getByRole('button', { name: 'info' }).focus())
    expect(screen.getByRole('tooltip')).toHaveAttribute('data-placement', 'top')
  })

  it('closes on Esc', async () => {
    render(<Tooltip content="help" triggerLabel="info"><span>i</span></Tooltip>)
    act(() => screen.getByRole('button', { name: 'info' }).focus())
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})

describe('Tooltip — in a dialog', () => {
  it('closes on the first Esc, and the dialog only on the next', async () => {
    const onOpenChange = vi.fn()
    render(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader><DialogTitle>Edit</DialogTitle></DialogHeader>
          <Tooltip content="help" triggerLabel="info"><span>i</span></Tooltip>
        </DialogContent>
      </Dialog>,
    )
    act(() => screen.getByRole('button', { name: 'info' }).focus())
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('Tooltip — wrap, a tip on a real control', () => {
  it('opens on the control itself, describes it, and adds no button of its own', async () => {
    render(<Tooltip wrap content="what it does"><button type="button">Go</button></Tooltip>)
    expect(screen.getAllByRole('button')).toHaveLength(1)
    await userEvent.hover(screen.getByRole('button', { name: 'Go' }))
    expect(screen.getByRole('button', { name: 'Go' })).toHaveAccessibleDescription('what it does')
    // A tip never takes clicks, and closes the moment the pointer leaves.
    expect(screen.getByRole('tooltip')).toHaveClass('pointer-events-none')
    await userEvent.unhover(screen.getByRole('button', { name: 'Go' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows on a disabled control too', () => {
    render(<Tooltip wrap content="why it is off"><button type="button" disabled>Go</button></Tooltip>)
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Go' }).parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('why it is off')
  })

  it('shows nothing while the content is null', async () => {
    render(<Tooltip wrap holdOnPress content={null}><button type="button">Go</button></Tooltip>)
    await userEvent.click(screen.getByRole('button', { name: 'Go' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('Tooltip — holdOnPress, a tip with a link in it', () => {
  function renderHeld() {
    render(
      <div>
        <Tooltip wrap holdOnPress content={<>Set it up first. <a href="/setup">Open setup</a></>}>
          <button type="button" aria-disabled>Import</button>
        </Tooltip>
        <button type="button">Elsewhere</button>
        <p>Plain text outside</p>
      </div>,
    )
    return screen.getByRole('button', { name: 'Import' })
  }

  it('shows as a plain tip on hover, whose link cannot be reached', async () => {
    const control = renderHeld()
    await userEvent.hover(control)
    const tip = screen.getByRole('tooltip')
    expect(tip).toHaveTextContent('Set it up first. Open setup')
    expect(tip).toHaveClass('pointer-events-none')
    // The link is shown as text only: inert, so Tab and a screen reader
    // skip it. Its working copy is in the popover a press opens. (jsdom
    // doesn't apply inert itself, so the attribute is what is checked.)
    expect(tip.querySelector('a')!.closest('[inert]')).not.toBeNull()
    // A screen reader still hears the tip's text with the control.
    expect(control).toHaveAccessibleDescription('Set it up first. Open setup')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens in a popover on a press, where the link can be clicked, until a click outside', async () => {
    const control = renderHeld()
    await userEvent.click(control)
    const popover = screen.getByRole('dialog')
    expect(popover).toHaveTextContent('Set it up first. Open setup')
    expect(popover.querySelector('a')!.closest('[inert]')).toBeNull()
    // The plain tip gives way to the popover.
    expect(screen.queryByRole('tooltip')).toBeNull()
    await userEvent.click(screen.getByRole('link', { name: 'Open setup' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await userEvent.click(screen.getByText('Plain text outside'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens from the keyboard too: Tab reaches the link, and Esc closes it', async () => {
    const control = renderHeld()
    act(() => control.focus())
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await userEvent.keyboard('{Enter}')
    // The popover takes focus as it opens.
    await waitFor(() => expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true))
    await userEvent.tab()
    expect(screen.getByRole('link', { name: 'Open setup' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
