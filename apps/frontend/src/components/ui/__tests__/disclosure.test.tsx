/**
 * Disclosure: the button shows and hides its panel by click, Enter and
 * Space; it says whether it is open and which panel it controls; a closed
 * panel renders nothing; the state can be held outside.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Disclosure, DisclosurePanel, DisclosureTrigger } from '@/components/ui'

function Own() {
  return (
    <Disclosure>
      <DisclosureTrigger>3 changes</DisclosureTrigger>
      <DisclosurePanel>
        <p>New: a thing</p>
      </DisclosurePanel>
    </Disclosure>
  )
}

describe('Disclosure', () => {
  it('opens and closes on a click, and says so', async () => {
    const user = userEvent.setup()
    render(<Own />)
    const button = screen.getByRole('button', { name: '3 changes' })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('New: a thing')).toBeNull()
    await user.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('New: a thing')).toBeVisible()
    expect(button.getAttribute('aria-controls')).toBe(screen.getByText('New: a thing').closest('[id]')!.id)
    await user.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('New: a thing')).toBeNull()
  })

  it('opens with Enter and closes with Space', async () => {
    const user = userEvent.setup()
    render(<Own />)
    await user.tab()
    await user.keyboard('{Enter}')
    expect(screen.getByText('New: a thing')).toBeVisible()
    await user.keyboard(' ')
    expect(screen.queryByText('New: a thing')).toBeNull()
  })

  it('can hold its state outside', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    function Held() {
      const [open, setOpen] = useState(true)
      return (
        <Disclosure expanded={open} onExpandedChange={(v) => { onChange(v); setOpen(v) }}>
          <DisclosureTrigger>Details</DisclosureTrigger>
          <DisclosurePanel>Body</DisclosurePanel>
        </Disclosure>
      )
    }
    render(<Held />)
    expect(screen.getByText('Body')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Details' }))
    expect(onChange).toHaveBeenLastCalledWith(false)
    expect(screen.queryByText('Body')).toBeNull()
  })

  it('puts its hover text on the button', () => {
    render(
      <Disclosure>
        <DisclosureTrigger title="Add, remove or edit sources">Manage</DisclosureTrigger>
        <DisclosurePanel>x</DisclosurePanel>
      </Disclosure>,
    )
    expect(screen.getByRole('button', { name: 'Manage' })).toHaveAttribute('title', 'Add, remove or edit sources')
  })
})
