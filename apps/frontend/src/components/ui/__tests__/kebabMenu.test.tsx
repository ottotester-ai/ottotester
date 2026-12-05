/**
 * `KebabMenu`.
 *
 * Lifted out of `ProviderBlock` when three more callers appeared. What is
 * worth pinning is the part that would drift if it were four copies:
 * dismissal, and that a destructive item is separated from a safe one.
 *
 * The dismiss paths are the fiddly ones. A menu that closes on an outside
 * click but not on Escape traps a keyboard user with no way out but to
 * activate something; one that never removes its listeners leaks one per
 * open, which nothing on screen would show.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { KebabMenu } from '../kebabMenu'

const ITEMS = [
  { key: 'safe', label: 'Export tests', onClick: vi.fn() },
  { key: 'danger', label: 'Delete all tests', danger: true, separator: true, onClick: vi.fn() },
]

function open(label = 'More actions') {
  fireEvent.click(screen.getByRole('button', { name: label }))
}

describe('KebabMenu', () => {
  it('says what it acts on', () => {
    render(<KebabMenu items={ITEMS} ariaLabel="More actions for all tests" />)
    // Three of these on one screen; "More actions" three times names none
    // of them to someone listening rather than looking.
    expect(screen.getByRole('button', { name: 'More actions for all tests' })).toBeInTheDocument()
  })

  it('shows nothing until opened', () => {
    render(<KebabMenu items={ITEMS} ariaLabel="More actions" />)
    expect(screen.queryByRole('menu')).toBeNull()
    open()
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })

  it('closes on Escape', () => {
    render(<KebabMenu items={ITEMS} ariaLabel="More actions" />)
    open()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on a click outside', () => {
    render(<div><KebabMenu items={ITEMS} ariaLabel="More actions" /><span data-testid="elsewhere" /></div>)
    open()
    fireEvent.mouseDown(screen.getByTestId('elsewhere'))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('runs the item and closes', () => {
    const onClick = vi.fn()
    render(<KebabMenu items={[{ key: 'a', label: 'Export tests', onClick }]} ariaLabel="More actions" />)
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export tests' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    // Closing FIRST matters: the handler may open a dialog, and a menu
    // still on screen behind it reads as two things at once.
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('separates a destructive item from the safe one above it', () => {
    render(<KebabMenu items={ITEMS} ariaLabel="More actions" />)
    open()
    expect(screen.getByRole('separator')).toBeInTheDocument()
  })

  it('does not run a disabled item', () => {
    const onClick = vi.fn()
    render(<KebabMenu items={[{ key: 'a', label: 'Export tests', onClick, disabled: true }]} ariaLabel="More actions" />)
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export tests' }))
    expect(onClick).not.toHaveBeenCalled()
  })

  it('renders no trigger at all when there is nothing to offer', () => {
    render(<KebabMenu items={[]} ariaLabel="More actions" />)
    // A kebab that opens an empty menu is worse than no kebab.
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('KebabMenu — page-level mode', () => {
  function renderInScroller(onPick = vi.fn()) {
    render(
      <div data-testid="scroller" style={{ overflow: 'auto', height: 40 }}>
        <KebabMenu
          portal
          triggerLabel="Assign to"
          ariaLabel="Assign"
          heading="Use it for…"
          footer="Nothing saves yet."
          items={[{ key: 'gen', label: 'Generator', detail: 'now: a:b', trailing: '✓ fits', onClick: onPick }]}
        />
      </div>,
    )
    return onPick
  }

  it('renders the open menu outside the scrolling container, so it is not cut off', () => {
    renderInScroller()
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    const menu = screen.getByRole('menu')
    expect(screen.getByTestId('scroller').contains(menu)).toBe(false)
    expect(menu.style.position).toBe('fixed')
    expect(menu.textContent).toMatch(/Use it for…/)
    expect(menu.textContent).toMatch(/now: a:b/)
    expect(menu.textContent).toMatch(/Nothing saves yet\./)
  })

  it('treats a click inside the page-level menu as inside, and runs the item', () => {
    const onPick = renderInScroller()
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    const item = screen.getByRole('menuitem', { name: /Generator/ })
    fireEvent.mouseDown(item)
    fireEvent.click(item)
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on an outside click and on scroll', () => {
    renderInScroller()
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    fireEvent.scroll(window)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
