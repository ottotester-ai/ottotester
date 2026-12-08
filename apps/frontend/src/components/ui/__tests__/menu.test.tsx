/**
 * Menu: a button with the screen's own content opens a list of actions;
 * `selectedKey` checks the choice in effect; an item's spoken name keeps
 * the spaces between its label, detail and note.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Menu } from '@/components/ui'
import { closeLayerWithEscape } from '@/__tests__/popupLayer'

const items = (onPick: (k: string) => void) => [
  { key: 'scores', label: 'Scores only', detail: 'Identity and scores', onAction: () => onPick('scores') },
  { key: 'full', label: 'Full', detail: 'Adds evidence', trailing: 'large', onAction: () => onPick('full') },
]

describe('Menu', () => {
  it('opens from a button with its own content and hover text, and runs the picked item', async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    render(<Menu ariaLabel="Export" trigger={<span>CSV</span>} triggerTitle="Export as CSV" items={items(onPick)} />)
    const button = screen.getByRole('button', { name: 'CSV' })
    expect(button).toHaveAttribute('title', 'Export as CSV')
    await user.click(button)
    // React Aria names the open menu after its button.
    const menu = await screen.findByRole('menu', { name: 'CSV' })
    await user.click(within(menu).getByRole('menuitem', { name: /^Full/ }))
    expect(onPick).toHaveBeenCalledWith('full')
  })

  it('picks an item with Enter, and with Space, running it once each time', async () => {
    const user = userEvent.setup()
    for (const key of ['{Enter}', ' ']) {
      const onPick = vi.fn()
      const { unmount } = render(<Menu ariaLabel="Export" trigger="CSV" items={items(onPick)} />)
      screen.getByRole('button', { name: 'CSV' }).focus()
      // The keyboard opens it on its first item; ArrowDown moves to Full.
      await user.keyboard('{ArrowDown}')
      const menu = await screen.findByRole('menu')
      await user.keyboard('{ArrowDown}')
      expect(within(menu).getByRole('menuitem', { name: /^Full/ })).toHaveFocus()
      await user.keyboard(key)
      expect(onPick).toHaveBeenCalledTimes(1)
      expect(onPick).toHaveBeenCalledWith('full')
      unmount()
    }
  })

  it('names each item with its parts apart', async () => {
    const user = userEvent.setup()
    render(<Menu ariaLabel="Export" trigger="CSV" items={items(vi.fn())} />)
    await user.click(screen.getByRole('button', { name: 'CSV' }))
    const [scores, full] = within(await screen.findByRole('menu')).getAllByRole('menuitem')
    expect(scores).toHaveAccessibleName('Scores only Identity and scores')
    expect(full).toHaveAccessibleName('Full Adds evidence large')
  })

  it('checks the choice in effect', async () => {
    const user = userEvent.setup()
    render(<Menu ariaLabel="App" trigger="OrangeHRM" selectedKey="full" items={items(vi.fn())} />)
    await user.click(screen.getByRole('button', { name: 'OrangeHRM' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitemradio', { name: /^Full/ })).toHaveAttribute('aria-checked', 'true')
    expect(within(menu).getByRole('menuitemradio', { name: /^Scores only/ })).toHaveAttribute('aria-checked', 'false')
  })

  it('closes on Escape and gives focus back to its button', async () => {
    const user = userEvent.setup()
    render(<Menu ariaLabel="Export" trigger="CSV" items={items(vi.fn())} />)
    const button = screen.getByRole('button', { name: 'CSV' })
    await user.click(button)
    await closeLayerWithEscape(() => screen.queryByRole('menu'))
    await waitFor(() => expect(button).toHaveFocus())
  })
})
