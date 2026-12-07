/**
 * The number and date cells of a Test Data Set: they keep their value as
 * text, save when the person is done, and never save a half-finished edit.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { CellEditor } from '../TestDataSetEditor'

describe('a number cell', () => {
  it('saves the typed number as text on Enter', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<CellEditor type="number" value="3" onSave={onSave} label="count, row 1" />)
    const box = screen.getByRole('textbox', { name: 'count, row 1' })
    await user.clear(box)
    await user.type(box, '42{Enter}')
    expect(onSave).toHaveBeenLastCalledWith('42')
  })

  it('saves nothing on Escape, and shows the saved value again', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<CellEditor type="number" value="3" onSave={onSave} label="count, row 1" />)
    const box = screen.getByRole('textbox', { name: 'count, row 1' })
    await user.clear(box)
    await user.type(box, '42{Escape}')
    expect(onSave).not.toHaveBeenCalled()
    expect(box).toHaveValue('3')
  })

  it('saves an emptied cell as empty text', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<CellEditor type="number" value="3" onSave={onSave} label="count, row 1" />)
    const box = screen.getByRole('textbox', { name: 'count, row 1' })
    await user.clear(box)
    await user.tab()
    expect(onSave).toHaveBeenLastCalledWith('')
  })
})

describe('a date cell', () => {
  const part = (type: string) =>
    within(screen.getByRole('group', { name: 'due, row 1' })).getByRole('spinbutton', { name: new RegExp(`^${type}`) })

  it('saves a whole date when focus leaves the cell', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<><CellEditor type="date" value="2026-01-05" onSave={onSave} label="due, row 1" /><button>next</button></>)
    await user.click(part('day'))
    await user.keyboard('07')
    await user.click(screen.getByRole('button', { name: 'next' }))
    expect(onSave).toHaveBeenLastCalledWith('2026-01-07')
  })

  it('never saves a part-typed date', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<><CellEditor type="date" value="" onSave={onSave} label="due, row 1" /><button>next</button></>)
    await user.click(part('month'))
    await user.keyboard('03')
    await user.click(screen.getByRole('button', { name: 'next' }))
    expect(onSave).not.toHaveBeenCalled()
  })
})
