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
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'
import { KebabMenu } from '../kebabMenu'

const ITEMS = [
  { key: 'safe', label: 'Export tests', onAction: vi.fn() },
  { key: 'danger', label: 'Delete all tests', danger: true, separator: true, onAction: vi.fn() },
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

  // Keys and clicks as a person makes them: Escape where focus is (the open
  // menu takes it), and a real click on the page outside.
  it('closes on Escape, and gives focus back to its button', async () => {
    render(<KebabMenu items={ITEMS} ariaLabel="More actions" />)
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await waitFor(() => expect(screen.getByRole('menu').contains(document.activeElement)).toBe(true))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: 'More actions' })).toHaveFocus())
  })

  it('closes on a click outside', async () => {
    render(<div><KebabMenu items={ITEMS} ariaLabel="More actions" /><span data-testid="elsewhere">elsewhere</span></div>)
    open()
    await userEvent.click(screen.getByTestId('elsewhere'))
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('runs the item and closes', () => {
    const onClick = vi.fn()
    render(<KebabMenu items={[{ key: 'a', label: 'Export tests', onAction: onClick }]} ariaLabel="More actions" />)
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
    render(<KebabMenu items={[{ key: 'a', label: 'Export tests', onAction: onClick, disabled: true }]} ariaLabel="More actions" />)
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

describe('KebabMenu — in a scrolling container', () => {
  function renderInScroller(onPick = vi.fn()) {
    render(
      <div data-testid="scroller" style={{ overflow: 'auto', height: 40 }}>
        <KebabMenu
          triggerLabel="Assign to"
          ariaLabel="Assign"
          heading="Use it for…"
          footer="Nothing saves yet."
          items={[{ key: 'gen', label: 'Generator', detail: 'now: a:b', trailing: '✓ fits', onAction: onPick }]}
        />
      </div>,
    )
    return onPick
  }

  it('renders the open menu outside the scrolling container, so it is not cut off', () => {
    renderInScroller()
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    const menu = screen.getByRole('menu')
    // Drawn at the page level, next to the button.
    expect(screen.getByTestId('scroller').contains(menu)).toBe(false)
    expect(menu.textContent).toMatch(/Use it for…/)
    expect(menu.textContent).toMatch(/now: a:b/)
    // The note sits under the menu, in the same popover.
    expect(screen.getByTestId('scroller').contains(screen.getByText('Nothing saves yet.'))).toBe(false)
  })

  it('treats a click inside the menu as inside, and runs the item', () => {
    const onPick = renderInScroller()
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    const item = screen.getByRole('menuitem', { name: /Generator/ })
    fireEvent.mouseDown(item)
    fireEvent.click(item)
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on an outside click', async () => {
    renderInScroller()
    fireEvent.click(screen.getByRole('button', { name: 'Assign' }))
    await userEvent.click(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
