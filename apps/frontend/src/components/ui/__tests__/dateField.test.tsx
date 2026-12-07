/**
 * DateField and TimeField: what a person types or picks, and what the
 * screen gets. Every value here is typed with the keyboard or picked
 * with it, never set straight on the field, so a test only passes when
 * a person could do the same.
 */
import { describe, it, expect, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { closeLayerWithEscape } from '@/__tests__/popupLayer'
import { DateField, TimeField, Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody } from '@/components/ui'

/** A DateField that holds its value like a screen does. */
function Holder({ initial = '', onChange }: { initial?: string; onChange: (v: string) => void }) {
  const [value, setValue] = useState(initial)
  return <DateField aria-label="Start" value={value} onChange={(v) => { onChange(v); setValue(v) }} />
}

const group = (name: string) => screen.getAllByRole('group', { name })[0]!
const part = (name: string, type: 'month' | 'day' | 'year' | 'hour' | 'minute') =>
  within(group(name)).getByRole('spinbutton', { name: new RegExp(`^${type}`) })

describe('DateField', () => {
  it('sends the date once every part is typed, and nothing before', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Holder onChange={onChange} />)
    await user.click(part('Start', 'month'))
    await user.keyboard('1204')
    await user.keyboard('202')
    // Month, day and three year digits: not a date yet. React Aria offers
    // years such as 0202 on the way; the field holds them back.
    expect(onChange).not.toHaveBeenCalled()
    await user.keyboard('6')
    expect(onChange).toHaveBeenLastCalledWith('2026-12-04')
    expect(group('Start')).toHaveTextContent('12/04/2026')
  })

  it('shows mm, dd and yyyy for untyped parts, never today', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Holder onChange={onChange} />)
    expect(group('Start')).toHaveTextContent('mm/dd/yyyy')
    await user.click(part('Start', 'month'))
    await user.keyboard('12')
    expect(group('Start')).toHaveTextContent('12/dd/yyyy')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('sends an empty value when a full date is cleared', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Holder initial="2026-12-04" onChange={onChange} />)
    await user.click(part('Start', 'year'))
    await user.keyboard('{Backspace}')
    expect(onChange).toHaveBeenLastCalledWith('')
  })

  it('marks a day the month does not have, and sends an empty value', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Holder initial="2026-12-04" onChange={onChange} />)
    await user.click(part('Start', 'month'))
    await user.keyboard('0231')
    expect(screen.getByText('February 2026 has 28 days.')).toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith('')
  })

  it('refuses to turn February 31 into the 28th when focus leaves', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const onUnfinished = vi.fn()
    function Leave() {
      const [value, setValue] = useState('2026-12-04')
      return <DateField aria-label="Start" value={value} onChange={(v) => { onChange(v); setValue(v) }} onUnfinishedChange={onUnfinished} />
    }
    render(<><Leave /><button type="button">Next</button></>)
    await user.click(part('Start', 'month'))
    await user.keyboard('0231')
    await user.tab()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus()
    // The field empties and says why, rather than quietly sending Feb 28.
    expect(onChange).not.toHaveBeenCalledWith('2026-02-28')
    expect(onChange).toHaveBeenLastCalledWith('')
    expect(group('Start')).toHaveTextContent('mm/dd/yyyy')
    expect(screen.getByText('February 2026 has 28 days. Type the date again.')).toBeInTheDocument()
    expect(onUnfinished).toHaveBeenLastCalledWith(true)
  })

  it('says when some parts are typed but the date is not whole', async () => {
    const user = userEvent.setup()
    const onUnfinished = vi.fn()
    render(<DateField aria-label="Start" value="" onChange={() => {}} onUnfinishedChange={onUnfinished} />)
    await user.click(part('Start', 'month'))
    await user.keyboard('12')
    expect(onUnfinished).toHaveBeenLastCalledWith(true)
    await user.keyboard('04202')
    expect(onUnfinished).toHaveBeenLastCalledWith(true)
    await user.keyboard('6')
    expect(onUnfinished).toHaveBeenLastCalledWith(false)
  })

  it('drops the warning when a real day is then picked from the calendar', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Holder initial="2026-12-04" onChange={onChange} />)
    await user.click(part('Start', 'month'))
    await user.keyboard('0231')
    expect(screen.getByText('February 2026 has 28 days.')).toBeInTheDocument()
    await user.tab()
    expect(screen.getByRole('button', { name: /Open calendar/ })).toHaveFocus()
    await user.keyboard('{Enter}')
    await screen.findByRole('grid')
    // The calendar opens on today; Enter picks it.
    await user.keyboard('{Enter}')
    expect(onChange).toHaveBeenLastCalledWith(expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/))
    expect(screen.queryByText(/February 2026 has 28 days/)).toBeNull()
    expect(group('Start')).not.toHaveAttribute('data-invalid')
  })

  it('drops the warning when the screen sets a new date', async () => {
    const user = userEvent.setup()
    function Reset() {
      const [value, setValue] = useState('2026-12-04')
      return (
        <>
          <DateField aria-label="Start" value={value} onChange={setValue} />
          <button type="button" onClick={() => setValue('2026-03-01')}>Reset</button>
        </>
      )
    }
    render(<Reset />)
    await user.click(part('Start', 'month'))
    await user.keyboard('0231')
    expect(screen.getByText('February 2026 has 28 days.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(screen.queryByText('February 2026 has 28 days.')).toBeNull()
    expect(group('Start')).toHaveTextContent('03/01/2026')
  })

  it('picks a day from the calendar with the keyboard', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Holder initial="2026-12-04" onChange={onChange} />)
    await user.click(part('Start', 'year'))
    await user.tab()
    expect(screen.getByRole('button', { name: /Open calendar/ })).toHaveFocus()
    await user.keyboard('{Enter}')
    const grid = await screen.findByRole('grid')
    expect(within(grid).getByRole('button', { name: /December 4, 2026/ })).toHaveFocus()
    await user.keyboard('{ArrowRight}{Enter}')
    expect(onChange).toHaveBeenLastCalledWith('2026-12-05')
    expect(screen.queryByRole('grid')).toBeNull()
  })

  it('inside a dialog, Escape closes the calendar first and keeps the dialog open', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <Dialog open onOpenChange={onClose}>
        <DialogContent>
          <DialogHeader><DialogTitle>Run Suite</DialogTitle></DialogHeader>
          <DialogBody><DateField aria-label="Start" value="2026-12-08" onChange={() => {}} /></DialogBody>
        </DialogContent>
      </Dialog>,
    )
    const button = screen.getByRole('button', { name: /Open calendar/ })
    button.focus()
    await user.keyboard('{Enter}')
    // Escape only reaches the calendar once focus has moved into it.
    await closeLayerWithEscape(() => screen.queryByRole('grid'), button)
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(button).toHaveFocus())
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledWith(false)
  })
})

describe('TimeField', () => {
  it('sends nothing from an empty field until the minute is typed too', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    function Empty() {
      const [value, setValue] = useState('')
      return <TimeField aria-label="Time" value={value} onChange={(v) => { onChange(v); setValue(v) }} />
    }
    render(<Empty />)
    await user.click(part('Time', 'hour'))
    await user.keyboard('09')
    expect(onChange).not.toHaveBeenCalled()
    expect(group('Time')).toHaveTextContent(/9:––/)
    await user.keyboard('30')
    expect(onChange).toHaveBeenLastCalledWith('09:30')
  })

  it('sends HH:mm on a 24-hour clock once hour and minute are typed', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    function TimeHolder() {
      const [value, setValue] = useState('09:00')
      return <TimeField aria-label="Time" value={value} onChange={(v) => { onChange(v); setValue(v) }} />
    }
    render(<TimeHolder />)
    await user.click(part('Time', 'hour'))
    await user.keyboard('0930')
    expect(onChange).toHaveBeenLastCalledWith('09:30')
    await user.keyboard('P')
    expect(onChange).toHaveBeenLastCalledWith('21:30')
  })
})
