/**
 * ResizablePanels: the bar is a focusable separator that says the left
 * panel's width, and the arrow keys, Home and End move it within its limits.
 */
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ResizablePanels } from '../ResizablePanels'

const panels = () => render(<ResizablePanels left={<p>list</p>} right={<p>detail</p>} defaultWidth={280} minWidth={200} maxWidth={500} />)
const bar = () => screen.getByRole('separator', { name: 'Resize the left panel' })
const leftPanel = () => screen.getByText('list').parentElement!

describe('ResizablePanels', () => {
  it('is a focusable separator that says the width and its limits', async () => {
    const user = userEvent.setup()
    panels()
    expect(bar()).toHaveAttribute('aria-orientation', 'vertical')
    expect(bar()).toHaveAttribute('aria-valuenow', '280')
    expect(bar()).toHaveAttribute('aria-valuemin', '200')
    expect(bar()).toHaveAttribute('aria-valuemax', '500')
    await user.tab()
    expect(bar()).toHaveFocus()
  })

  it('moves 16 pixels for each arrow key press', async () => {
    const user = userEvent.setup()
    panels()
    bar().focus()
    await user.keyboard('{ArrowRight}{ArrowRight}')
    expect(bar()).toHaveAttribute('aria-valuenow', '312')
    expect(leftPanel()).toHaveStyle({ width: '312px' })
    await user.keyboard('{ArrowLeft}')
    expect(bar()).toHaveAttribute('aria-valuenow', '296')
  })

  it('jumps to the narrowest with Home and the widest with End, and goes no further', async () => {
    const user = userEvent.setup()
    panels()
    bar().focus()
    await user.keyboard('{Home}')
    expect(bar()).toHaveAttribute('aria-valuenow', '200')
    await user.keyboard('{ArrowLeft}')
    expect(bar()).toHaveAttribute('aria-valuenow', '200')
    await user.keyboard('{End}')
    expect(bar()).toHaveAttribute('aria-valuenow', '500')
    await user.keyboard('{ArrowRight}')
    expect(bar()).toHaveAttribute('aria-valuenow', '500')
  })

  // React Aria's useMove listens on the bar for the press and on the window
  // for the moves, as a drag past the bar's edge needs, and reads pageX,
  // which jsdom doesn't fill from the event's options.
  const pointer = (target: Element | Window, type: string, pointerType: string, x: number) => {
    const event = new PointerEvent(type, { bubbles: true, pointerId: pointerType === 'touch' ? 2 : 1, pointerType, button: 0, clientX: x, clientY: 10 })
    Object.defineProperty(event, 'pageX', { value: x })
    Object.defineProperty(event, 'pageY', { value: 10 })
    fireEvent(target, event)
  }
  const drag = (pointerType: string, from: number, to: number) => {
    pointer(bar(), 'pointerdown', pointerType, from)
    pointer(window, 'pointermove', pointerType, to)
    pointer(window, 'pointerup', pointerType, to)
  }

  it('follows a mouse drag, within its limits', () => {
    panels()
    drag('mouse', 100, 160)
    expect(bar()).toHaveAttribute('aria-valuenow', '340')
    expect(leftPanel()).toHaveStyle({ width: '340px' })
    drag('mouse', 100, 900)
    expect(bar()).toHaveAttribute('aria-valuenow', '500')
  })

  it('keeps its place when the pointer passes a limit and comes back', () => {
    panels()
    pointer(bar(), 'pointerdown', 'mouse', 280)
    pointer(window, 'pointermove', 'mouse', 600)
    expect(bar()).toHaveAttribute('aria-valuenow', '500')
    // Still past the widest (280 + 310 = 590 > 500): it stays at the limit.
    pointer(window, 'pointermove', 'mouse', 590)
    expect(bar()).toHaveAttribute('aria-valuenow', '500')
    // Back inside: it follows the pointer from where the drag started.
    pointer(window, 'pointermove', 'mouse', 400)
    pointer(window, 'pointerup', 'mouse', 400)
    expect(bar()).toHaveAttribute('aria-valuenow', '400')
  })

  it('follows a touch drag', () => {
    panels()
    drag('touch', 100, 60)
    expect(bar()).toHaveAttribute('aria-valuenow', '240')
  })
})
