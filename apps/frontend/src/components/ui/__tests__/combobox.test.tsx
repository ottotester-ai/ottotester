/**
 * Combobox: a text box with suggestions. Typed text that isn't a
 * suggestion is kept; the arrow keys and Enter pick a suggestion; Escape
 * closes the list; a click on the box opens it again.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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

describe('Combobox as a picker (onPick)', () => {
  const PEOPLE = [
    { value: 'u-1', label: 'Ada Lovelace' },
    { value: 'u-2', label: 'Grace Hopper' },
  ]

  /** A screen that adds picks as chips and clears the box itself. */
  function Picker({ onPickSpy, onTypeSpy, loading = false }: { onPickSpy: (v: string) => void; onTypeSpy?: (v: string) => void; loading?: boolean }) {
    const [query, setQuery] = useState('')
    const [picked, setPicked] = useState<string[]>([])
    return (
      <>
        <ul aria-label="Picked">{picked.map((p) => <li key={p}>{p}</li>)}</ul>
        <Combobox
          aria-label="Add a person"
          value={query}
          onChange={(v) => { setQuery(v); onTypeSpy?.(v) }}
          options={query ? PEOPLE : []}
          filter={false}
          loading={loading}
          onPick={(v) => { setPicked((p) => [...p, v]); setQuery(''); onPickSpy(v) }}
        />
      </>
    )
  }

  it('hands a pick its value, not its label, and leaves the box to the screen', async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    const onType = vi.fn()
    render(<Picker onPickSpy={onPick} onTypeSpy={onType} />)
    const box = screen.getByRole('combobox', { name: 'Add a person' })
    await user.type(box, 'gr')
    await user.click(await screen.findByRole('option', { name: 'Grace Hopper' }))
    expect(onPick).toHaveBeenCalledWith('u-2')
    // The label never reached the screen as typing.
    expect(onType).not.toHaveBeenCalledWith('Grace Hopper')
    expect(box).toHaveValue('')
    expect(within(screen.getByRole('list', { name: 'Picked' })).getByText('u-2')).toBeInTheDocument()
  })

  it('picks with the keyboard too', async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    render(<Picker onPickSpy={onPick} />)
    await user.type(screen.getByRole('combobox', { name: 'Add a person' }), 'a')
    await screen.findByRole('option', { name: 'Ada Lovelace' })
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onPick).toHaveBeenCalledWith('u-1')
  })

  it('says Searching… while it waits', async () => {
    const user = userEvent.setup()
    render(<Picker onPickSpy={vi.fn()} loading />)
    await user.type(screen.getByRole('combobox', { name: 'Add a person' }), 'z')
    expect(await screen.findByText('Searching…')).toBeInTheDocument()
  })
})
