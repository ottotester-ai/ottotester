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
