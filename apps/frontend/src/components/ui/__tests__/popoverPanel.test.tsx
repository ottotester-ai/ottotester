/**
 * PopoverPanel: a button opens a named panel beside it; focus moves in and
 * Tab stays inside; Escape or a press outside closes it with focus back on
 * the button.
 */
import { describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { PopoverPanel } from '@/components/ui'
import { closeLayerWithEscape, waitForLayerFocus } from '@/__tests__/popupLayer'

const panel = () => screen.queryByRole('dialog', { name: 'Notifications' })

function renderPanel() {
  render(
    <>
      <PopoverPanel ariaLabel="Notifications" trigger="Bell" triggerTitle="Notifications">
        <button type="button">Mark all read</button>
        <button type="button">Clear all</button>
      </PopoverPanel>
      <button type="button">outside</button>
    </>,
  )
  return screen.getByRole('button', { name: 'Bell' })
}

describe('PopoverPanel', () => {
  it('opens a named panel, says it is open, and carries its hover text', async () => {
    const user = userEvent.setup()
    const button = renderPanel()
    expect(button).toHaveAttribute('title', 'Notifications')
    await user.click(button)
    await waitForLayerFocus(panel)
    expect(button).toHaveAttribute('aria-expanded', 'true')
  })

  it('keeps Tab inside the panel', async () => {
    const user = userEvent.setup()
    await user.click(renderPanel())
    await waitForLayerFocus(panel)
    await user.tab()
    await user.tab()
    await user.tab()
    expect(panel()!.contains(document.activeElement)).toBe(true)
  })

  it('closes on Escape, with focus back on the button', async () => {
    const user = userEvent.setup()
    const button = renderPanel()
    await user.click(button)
    await closeLayerWithEscape(panel)
    await waitFor(() => expect(button).toHaveFocus())
  })

  it('closes on a press outside', async () => {
    const user = userEvent.setup()
    await user.click(renderPanel())
    await waitForLayerFocus(panel)
    await user.click(document.body)
    await waitFor(() => expect(panel()).toBeNull())
  })
})
