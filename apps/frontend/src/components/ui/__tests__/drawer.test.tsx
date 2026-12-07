/**
 * Drawer: how it closes. A click on the page beside it closes it, as
 * Escape does; a dialog, by contrast, stays open on an outside click.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Drawer, DrawerBody, DrawerContent, DrawerHeader } from '../drawer'

function OpenDrawer({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  return (
    <Drawer open onOpenChange={onOpenChange}>
      <DrawerContent ariaLabel="Trigger rules for Staging">
        <DrawerHeader eyebrow="Trigger rules" title="Staging" />
        <DrawerBody>Rules</DrawerBody>
      </DrawerContent>
    </Drawer>
  )
}

describe('Drawer', () => {
  it('closes on a click beside it', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<OpenDrawer onOpenChange={onOpenChange} />)
    const drawer = screen.getByRole('dialog', { name: 'Trigger rules for Staging' })
    await user.click(drawer.closest('.fixed.inset-0') as HTMLElement)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('closes on Escape, with focus on the drawer when it opens', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<OpenDrawer onOpenChange={onOpenChange} />)
    expect(screen.getByRole('dialog', { name: 'Trigger rules for Staging' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('Drawer scrolling', () => {
  it('scrolls only its body, even when a screen asks the panel to scroll', () => {
    render(
      <Drawer open onOpenChange={() => {}}>
        <DrawerContent ariaLabel="Rules" className="overflow-y-auto">
          <DrawerHeader title="Rules" />
          <DrawerBody>Long content</DrawerBody>
        </DrawerContent>
      </Drawer>,
    )
    const panel = screen.getByRole('dialog', { name: 'Rules' }).parentElement as HTMLElement
    expect(panel.style.overflow).toBe('hidden')
    const areas = [panel, ...panel.querySelectorAll<HTMLElement>('*')].filter(
      (el) => /\boverflow(-y)?-(auto|scroll)\b/.test(el.className) && el.style.overflow !== 'hidden',
    )
    expect(areas).toHaveLength(1)
    expect(areas[0]).toHaveTextContent('Long content')
  })
})
