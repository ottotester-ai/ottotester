/**
 * The number and date cells of a Test Data Set: they keep their value as
 * text, save when the person is done, and never save a half-finished edit.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { AddColumnModal, CellEditor } from '../TestDataSetEditor'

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
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('2026-01-07'))
  })

  it('never saves a part-typed date', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<><CellEditor type="date" value="" onSave={onSave} label="due, row 1" /><button>next</button></>)
    await user.click(part('month'))
    await user.keyboard('03')
    await user.click(screen.getByRole('button', { name: 'next' }))
    await new Promise((r) => setTimeout(r, 10))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('does not save while the calendar is open, and saves the picked day once the cell is left', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(<><CellEditor type="date" value="2026-01-05" onSave={onSave} label="due, row 1" /><button>next</button></>)
    await user.click(part('day'))
    await user.keyboard('07')
    // Open the calendar: focus moves into its pop-up, outside the cell's box.
    await user.click(screen.getByRole('button', { name: /calendar/i }))
    const dialog = await screen.findByRole('dialog')
    await new Promise((r) => setTimeout(r, 10))
    expect(onSave).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: /January 9/ }))
    await user.click(screen.getByRole('button', { name: 'next' }))
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('2026-01-09'))
    expect(onSave).toHaveBeenCalledTimes(1)
  })
})

describe('the Add column dialog', () => {
  it('picks a type from a row of radio buttons named Type', async () => {
    const user = userEvent.setup()
    render(<AddColumnModal open setId="set-1" onClose={() => {}} onAdd={async () => {}} existingNames={[]} />)
    const types = await screen.findByRole('radiogroup', { name: 'Type' })
    expect(within(types).getByRole('radio', { name: 'string' })).toBeChecked()
    await user.click(within(types).getByRole('radio', { name: 'number' }))
    expect(within(types).getByRole('radio', { name: 'number' })).toBeChecked()
    await user.keyboard('{ArrowRight}')
    expect(within(types).getByRole('radio', { name: 'boolean' })).toBeChecked()
  })
})
