/**
 * Combobox: a text box with suggestions. Typed text that isn't a
 * suggestion is kept; the arrow keys and Enter pick a suggestion; Escape
 * closes the list; a click on the box opens it again.
 */
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Combobox } from '../combobox'

const OPTIONS = ['member.invited', 'member.removed', 'credential.read', 'credential.written']

function Holder() {
  const [value, setValue] = useState('')
  return (
    <>
      <label htmlFor="action">Action</label>
      <Combobox id="action" value={value} onChange={setValue} options={OPTIONS} />
      <output data-testid="value">{value}</output>
    </>
  )
}

const box = () => screen.getByRole('combobox', { name: 'Action' })
const options = () => screen.getAllByRole('option').map((o) => o.textContent)

describe('Combobox', () => {
  it('opens with every suggestion on focus, and narrows as you type', async () => {
    const user = userEvent.setup()
    render(<Holder />)
    await user.click(box())
    expect(options()).toEqual(OPTIONS)
    await user.keyboard('CRED')
    expect(options()).toEqual(['credential.read', 'credential.written'])
  })

  it('picks with ArrowDown, ArrowUp and Enter', async () => {
    const user = userEvent.setup()
    render(<Holder />)
    await user.click(box())
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowUp}{Enter}')
    expect(screen.getByTestId('value')).toHaveTextContent('member.removed')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  })

  it('keeps typed text that is not a suggestion', async () => {
    const user = userEvent.setup()
    render(<Holder />)
    await user.click(box())
    await user.keyboard('custom.key')
    expect(screen.getByTestId('value')).toHaveTextContent('custom.key')
  })

  it('closes on Escape, keeps the text, and opens again on a click', async () => {
    const user = userEvent.setup()
    render(<Holder />)
    await user.click(box())
    await user.keyboard('member')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByTestId('value')).toHaveTextContent('member')
    await user.click(box())
    expect(options()).toEqual(['member.invited', 'member.removed'])
  })
})
