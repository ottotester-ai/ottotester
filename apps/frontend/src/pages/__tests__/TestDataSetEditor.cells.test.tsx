/**
 * The number and date cells of a Test Data Set: they keep their value as
 * text, save when the person is done, and never save a half-finished edit.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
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
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('42'))
  })

  it('saves nothing on Escape, and shows the saved value again', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<CellEditor type="number" value="3" onSave={onSave} label="count, row 1" />)
    const box = screen.getByRole('textbox', { name: 'count, row 1' })
    await user.clear(box)
    await user.type(box, '42{Escape}')
    await new Promise((r) => setTimeout(r, 10))
    expect(onSave).not.toHaveBeenCalled()
    expect(box).toHaveValue('3')
  })

  it('saves an arrow-key step only when the cell is left, and Escape cancels it', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<CellEditor type="number" value="3" onSave={onSave} label="count, row 1" />)
    const box = screen.getByRole('textbox', { name: 'count, row 1' })
    await user.click(box)
    await user.keyboard('{ArrowUp}{ArrowUp}')
    expect(box).toHaveValue('5')
    expect(onSave).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(box).toHaveValue('3'))
    await new Promise((r) => setTimeout(r, 10))
    expect(onSave).not.toHaveBeenCalled()

    await user.click(box)
    await user.keyboard('{ArrowUp}')
    await user.tab()
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('4'))
  })

  it('saves an emptied cell as empty text', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<CellEditor type="number" value="3" onSave={onSave} label="count, row 1" />)
    const box = screen.getByRole('textbox', { name: 'count, row 1' })
    await user.clear(box)
    await user.tab()
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(''))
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
