/**
 * Select: a drop-down the app draws. What a screen gets (`onChange` with
 * the picked value), how it is named, and how a person picks.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Select, type SelectOption } from '@/components/ui'
import { chooseOptionAsUser, selectedValue } from '@/__tests__/chooseOption'
import { waitForLayerFocus } from '@/__tests__/popupLayer'

const ROLES: SelectOption[] = [
  { value: '', label: 'Any role' },
  { value: 'member', label: 'Member' },
  { value: 'admin', label: 'Admin' },
  { value: 'owner', label: 'Owner', disabled: true },
]

function Held({ initial = '', onChange = vi.fn(), options = ROLES }: { initial?: string; onChange?: (v: string) => void; options?: SelectOption[] }) {
  const [value, setValue] = useState(initial)
  return <Select label="Role" value={value} onChange={(v) => { onChange(v); setValue(v) }} options={options} />
}

const button = () => screen.getByRole('button', { name: /Role/ })

describe('Select', () => {
  it('is named by its label, and shows the picked option', () => {
    render(<Held initial="admin" />)
    expect(screen.getByText('Role')).toBeVisible()
    expect(button()).toHaveAccessibleName(/Role/)
    expect(button()).toHaveTextContent('Admin')
  })

  it('focuses the drop-down when its label is clicked', async () => {
    const user = userEvent.setup()
    render(<Held />)
    await user.click(screen.getByText('Role'))
    expect(button()).toHaveFocus()
  })

  it('names each copy apart when a screen shows two', () => {
    render(
      <>
        <Select label="Source" value="a" onChange={() => {}} options={[{ value: 'a', label: 'Alpha' }]} />
        <Select label="Target" value="a" onChange={() => {}} options={[{ value: 'a', label: 'Alpha' }]} />
      </>,
    )
    expect(screen.getByRole('button', { name: /Source/ })).not.toBe(screen.getByRole('button', { name: /Target/ }))
    expect(screen.getByRole('button', { name: /Source/ })).not.toHaveAccessibleName(/Target/)
  })

  it('sends the picked value on a click', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held onChange={onChange} />)
    await chooseOptionAsUser(user, button(), 'member')
    expect(onChange).toHaveBeenLastCalledWith('member')
    expect(button()).toHaveTextContent('Member')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('sends an empty value for an option whose value is empty', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held initial="admin" onChange={onChange} />)
    await chooseOptionAsUser(user, button(), '')
    expect(onChange).toHaveBeenLastCalledWith('')
    expect(selectedValue(button())).toBe('')
    expect(button()).toHaveTextContent('Any role')
  })

  it('keeps every value apart, even ones that look like the keys it uses', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const tricky: SelectOption[] = [
      { value: '', label: 'Empty' },
      { value: 'v:', label: 'Looks like a key' },
      { value: '__empty-option__', label: 'Old marker' },
    ]
    render(<Held initial="v:" onChange={onChange} options={tricky} />)
    expect(button()).toHaveTextContent('Looks like a key')
    for (const value of ['', '__empty-option__', 'v:']) {
      await chooseOptionAsUser(user, button(), value)
      expect(onChange).toHaveBeenLastCalledWith(value)
      expect(selectedValue(button())).toBe(value)
    }
  })

  it('picks with the keyboard: Enter opens, arrows move, Enter picks', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held initial="member" onChange={onChange} />)
    await user.tab()
    expect(button()).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitForLayerFocus(() => screen.queryByRole('listbox'))
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onChange).toHaveBeenLastCalledWith('admin')
  })

  it('does not pick a disabled option', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held onChange={onChange} />)
    await user.click(button())
    const owner = screen.getByRole('option', { name: 'Owner' })
    expect(owner).toHaveAttribute('aria-disabled', 'true')
    await user.click(owner)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('draws options with a group under that group\'s header', async () => {
    const user = userEvent.setup()
    render(<Held options={[
      { value: 'form', label: 'Your own form', group: 'Your own login form' },
      { value: 'google', label: 'Google', group: 'Pre-built sign-in flows' },
      { value: 'none', label: 'No sign-in', group: 'Or' },
    ]} />)
    await user.click(button())
    const listbox = await screen.findByRole('listbox')
    const order = Array.from(listbox.querySelectorAll('header, [role=option]')).map((el) => el.textContent)
    expect(order).toEqual(['Your own login form', 'Your own form', 'Pre-built sign-in flows', 'Google', 'Or', 'No sign-in'])
  })
})
