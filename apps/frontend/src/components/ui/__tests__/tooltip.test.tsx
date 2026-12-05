/**
 * Tooltip horizontal clamp. jsdom returns 0-size rects, so the
 * clamp's layout effect normally no-ops in tests. Here we stub
 * `getBoundingClientRect` (transform-aware, so the clamp converges to a
 * stable shift instead of oscillating, mirroring a real browser) and
 * `getComputedStyle` (to mark a clipping container) to pin the behavior:
 * a popover that would spill past its nearest clipping ancestor is shifted
 * back inside it, even when it's well within the viewport.
 *
 * Also pins the opt-in options: `wrap` (a tip on a real control), and
 * `holdOnPress` (a tip with a link: the pointer can reach it, and a press
 * holds it open),
 * plus Esc closing any tip.
 */
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { Tooltip } from '../tooltip'

function translateX(el: HTMLElement): number {
  const m = el.style.transform.match(/translateX\((-?\d+(?:\.\d+)?)px\)/)
  return m ? Number(m[1]) : 0
}

/** Make `role="tooltip"` report `[naturalLeft, naturalLeft+width]` shifted
 * by its own applied transform; mark `[data-clip]` as a fixed box; zeros
 * otherwise. */
function stubRects(naturalLeft: number, width: number, clip: { left: number; right: number }) {
  const z = { top: 0, bottom: 0, height: 0, y: 0, toJSON: () => ({}) }
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const el = this as HTMLElement
    if (el.getAttribute('role') === 'tooltip') {
      const s = translateX(el)
      return { left: naturalLeft + s, right: naturalLeft + width + s, width, x: naturalLeft + s, ...z } as DOMRect
    }
    if (el.dataset?.clip === 'yes') {
      return { left: clip.left, right: clip.right, width: clip.right - clip.left, x: clip.left, ...z } as DOMRect
    }
    return { left: 0, right: 0, width: 0, x: 0, ...z } as DOMRect
  })
}

function stubClipAncestor() {
  const real = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation(((el: Element) =>
    (el as HTMLElement).dataset?.clip === 'yes'
      ? ({ overflowX: 'auto', overflowY: 'visible' } as CSSStyleDeclaration)
      : real(el as Element)) as typeof window.getComputedStyle)
}

afterEach(() => vi.restoreAllMocks())

describe('Tooltip — clamp within the nearest clipping ancestor', () => {
  it('shifts a popover left to stay inside an overflow ancestor, even when it fits the viewport', () => {
    // Wide viewport → the viewport-only clamp would NOT move it.
    Object.defineProperty(window, 'innerWidth', { value: 2000, configurable: true })
    // Popover naturally [120, 240]; container [0, 200] (usable [8, 192]).
    // It overflows the container's right edge by 240 - 192 = 48.
    stubClipAncestor()
    stubRects(120, 120, { left: 0, right: 200 })

    render(
      <div data-clip="yes">
        <Tooltip content="long help" triggerLabel="info" align="start"><span>i</span></Tooltip>
      </div>,
    )
    fireEvent.focus(screen.getByLabelText('info'))
    expect(translateX(screen.getByRole('tooltip'))).toBe(-48)
  })

  it('does not shift a popover that already fits inside the container', () => {
    Object.defineProperty(window, 'innerWidth', { value: 2000, configurable: true })
    // Popover [20, 140] sits fully within the container's usable [8, 192].
    stubClipAncestor()
    stubRects(20, 120, { left: 0, right: 200 })

    render(
      <div data-clip="yes">
        <Tooltip content="x" triggerLabel="info" align="start"><span>i</span></Tooltip>
      </div>,
    )
    fireEvent.focus(screen.getByLabelText('info'))
    expect(translateX(screen.getByRole('tooltip'))).toBe(0)
  })
})

describe('Tooltip — portal, for a trigger inside a scrolling container', () => {
  /** The trigger at a given box; the tooltip 200 wide and 40 tall. */
  function stubBoxes(trigger: { top: number; bottom: number; left: number; right: number }) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const el = this as HTMLElement
      if (el.getAttribute('role') === 'tooltip') {
        return { top: 0, bottom: 40, left: 0, right: 200, width: 200, height: 40, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (el.tagName === 'BUTTON') {
        const { top, bottom, left, right } = trigger
        return { top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) } as DOMRect
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
  }

  it('renders outside the container, pinned below the trigger and aligned to its end', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
    stubBoxes({ top: 100, bottom: 120, left: 600, right: 700 })
    render(
      <div data-testid="scroller" style={{ overflow: 'auto' }}>
        <Tooltip content="help" triggerLabel="info" align="end" portal><span>i</span></Tooltip>
      </div>,
    )
    fireEvent.focus(screen.getByLabelText('info'))
    const tip = screen.getByRole('tooltip')
    expect(screen.getByTestId('scroller').contains(tip)).toBe(false)
    expect(tip.style.position).toBe('fixed')
    expect(tip.style.top).toBe('126px')
    expect(tip.style.left).toBe('500px')
  })

  it('opens above the trigger when there is no room below', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
    stubBoxes({ top: 770, bottom: 790, left: 600, right: 700 })
    render(<Tooltip content="help" triggerLabel="info" align="end" portal><span>i</span></Tooltip>)
    fireEvent.focus(screen.getByLabelText('info'))
    expect(screen.getByRole('tooltip').style.top).toBe('724px')
  })

  /** A wrapped control at a given box, measured through the tip's wrapper;
   * the tooltip 200 wide and 40 tall. */
  function stubWrapper(box: { top: number; bottom: number; left: number; right: number }) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const el = this as HTMLElement
      if (el.getAttribute('role') === 'tooltip') {
        return { top: 0, bottom: 40, left: 0, right: 200, width: 200, height: 40, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
      }
      if (el.tagName === 'SPAN' && el.querySelector('[data-testid="badge"]')) {
        const { top, bottom, left, right } = box
        return { top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) } as DOMRect
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
  }

  it('places a wrapped control\'s tip outside the container, kept inside the viewport', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
    // A badge near the left edge: centered, the tip would start off screen.
    stubWrapper({ top: 100, bottom: 120, left: 4, right: 64 })
    render(
      <div data-testid="scroller" style={{ overflow: 'auto' }}>
        <Tooltip wrap portal content="Script scored 3 out of 4."><span data-testid="badge" tabIndex={0}>● Script</span></Tooltip>
      </div>,
    )
    fireEvent.mouseEnter(screen.getByTestId('badge'))
    const tip = screen.getByRole('tooltip')
    expect(screen.getByTestId('scroller').contains(tip)).toBe(false)
    expect(tip.style.position).toBe('fixed')
    expect(tip.style.top).toBe('126px')
    expect(tip.style.left).toBe('8px')
  })

  it('keeps a wrapped tip with a link in place, so Tab can reach the link', () => {
    render(
      <div data-testid="scroller" style={{ overflow: 'auto' }}>
        <Tooltip wrap portal holdOnPress content={<a href="/setup">Set it up</a>}><button type="button">Import</button></Tooltip>
      </div>,
    )
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Import' }))
    expect(screen.getByTestId('scroller').contains(screen.getByRole('tooltip'))).toBe(true)
  })

  it('stays in place without the option', () => {
    render(
      <div data-testid="box">
        <Tooltip content="help" triggerLabel="info"><span>i</span></Tooltip>
      </div>,
    )
    fireEvent.focus(screen.getByLabelText('info'))
    expect(screen.getByTestId('box').contains(screen.getByRole('tooltip'))).toBe(true)
  })
})

describe('Tooltip — wrap, a tip on a real control', () => {
  it('opens on the control itself, describes it, and adds no button of its own', async () => {
    render(<Tooltip wrap content="what it does"><button type="button">Go</button></Tooltip>)
    expect(screen.getAllByRole('button')).toHaveLength(1)
    await userEvent.hover(screen.getByRole('button', { name: 'Go' }))
    expect(screen.getByRole('button', { name: 'Go' })).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id)
    // A tip with no link never takes clicks, and closes the moment the
    // pointer leaves.
    expect(screen.getByRole('tooltip')).toHaveClass('pointer-events-none')
    await userEvent.unhover(screen.getByRole('button', { name: 'Go' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows nothing while the content is null', async () => {
    render(<Tooltip wrap holdOnPress content={null}><button type="button">Go</button></Tooltip>)
    await userEvent.click(screen.getByRole('button', { name: 'Go' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('closes on Esc', async () => {
    render(<Tooltip content="help" triggerLabel="info"><span>i</span></Tooltip>)
    fireEvent.focus(screen.getByLabelText('info'))
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).toBeNull()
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

  it('stays open after the pointer leaves, and takes clicks, until a press outside', async () => {
    const control = renderHeld()
    await userEvent.click(control)
    await userEvent.unhover(control)
    expect(screen.getByRole('tooltip')).toHaveClass('pointer-events-auto')
    await userEvent.click(screen.getByRole('link', { name: 'Open setup' }))
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    // Plain text takes no focus, so only the outside-press check can close it.
    await userEvent.click(screen.getByText('Plain text outside'))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('stays open the moment focus leaves the control for the tip, before it lands there', () => {
    // A real browser can redraw between focus leaving one element and
    // reaching the next, so the tip must not close on the way out.
    const control = renderHeld()
    fireEvent.focus(control)
    fireEvent.blur(control, { relatedTarget: screen.getByRole('link', { name: 'Open setup' }) })
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
  })

  it('stays open while the pointer moves from the control onto the link, and the link takes clicks', async () => {
    const control = renderHeld()
    await userEvent.hover(control)
    expect(screen.getByRole('tooltip')).toHaveClass('pointer-events-auto')
    // Leaving the control and arriving on the tip, which sits inside the
    // wrapper, is what a real pointer does crossing to the link.
    await userEvent.unhover(control)
    await userEvent.hover(screen.getByRole('link', { name: 'Open setup' }))
    await act(() => new Promise((r) => setTimeout(r, 300)))
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('link', { name: 'Open setup' }))
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
  })

  it('closes a moment after the pointer leaves for somewhere else', async () => {
    const control = renderHeld()
    await userEvent.hover(control)
    await userEvent.unhover(control)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  })

  it('keeps the tip open as Tab moves into it, and closes when focus leaves it', async () => {
    const control = renderHeld()
    act(() => control.focus())
    await userEvent.tab()
    expect(screen.getByRole('link', { name: 'Open setup' })).toHaveFocus()
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus()
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('lets go when the control is pressed again', async () => {
    const control = renderHeld()
    await userEvent.click(control)
    await userEvent.click(control)
    await userEvent.unhover(control)
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  })
})
