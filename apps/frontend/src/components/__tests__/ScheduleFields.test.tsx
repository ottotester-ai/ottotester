/**
 * ScheduleFields with the shared date and time fields: what the schedule
 * gets when a start date or time is typed, and that a part-typed one
 * reports no schedule, so the dialog can't save it.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ScheduleFields } from '../ScheduleFields'

vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

const group = (name: string) => screen.getAllByRole('group', { name })[0]!

describe('ScheduleFields', () => {
  it('reports the typed start date and time', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<ScheduleFields onChange={onChange} initial={{ frequency: 'daily', startDate: '2026-12-01T00:00:00.000Z' }} />)

    await user.click(within(group('Start date')).getByRole('spinbutton', { name: /^month/ }))
    await user.keyboard('12082026')
    await user.click(within(group('Time')).getByRole('spinbutton', { name: /^hour/ }))
    await user.keyboard('0930')

    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      startDate: '2026-12-08',
      cronExpression: '30 09 * * *',
    }))
  })

  it('reports no schedule while the start date is part-typed, and says why', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<ScheduleFields onChange={onChange} initial={{ frequency: 'daily', startDate: '2026-12-01T00:00:00.000Z' }} />)
    await user.click(within(group('Start date')).getByRole('spinbutton', { name: /^year/ }))
    await user.keyboard('{Backspace}')
    expect(onChange).toHaveBeenLastCalledWith(null)
    expect(screen.getByText('Type every part of the start date to see when it runs.')).toBeInTheDocument()
  })

  it('reports no schedule while the end date is part-typed, and allows an empty one', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<ScheduleFields onChange={onChange} initial={{ frequency: 'daily', startDate: '2026-12-01T00:00:00.000Z' }} />)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ endDate: undefined }))

    await user.click(within(group('End date')).getByRole('spinbutton', { name: /^month/ }))
    await user.keyboard('1231')
    expect(onChange).toHaveBeenLastCalledWith(null)
    expect(screen.getByText('Type every part of the end date to see when it runs.')).toBeInTheDocument()

    await user.keyboard('2026')
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ endDate: '2026-12-31' }))

    // Cleared back to empty: no end date, and the schedule can be saved.
    await user.keyboard('{Backspace}'.repeat(12))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ endDate: undefined }))
  })
})

describe('ScheduleFields — frequency and days', () => {
  it('picks the frequency from a row of radio buttons named Frequency', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<ScheduleFields onChange={onChange} initial={{ frequency: 'daily', startDate: '2026-12-01T00:00:00.000Z' }} />)
    const row = screen.getByRole('radiogroup', { name: 'Frequency' })
    expect(within(row).getByRole('radio', { name: 'Daily' })).toBeChecked()
    await user.click(within(row).getByRole('radio', { name: 'Weekly' }))
    expect(within(row).getByRole('radio', { name: 'Weekly' })).toBeChecked()
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ frequency: 'weekly' }))
    // The arrow keys move the choice, as in any radio group.
    await user.keyboard('{ArrowRight}')
    expect(within(row).getByRole('radio', { name: 'Custom' })).toBeChecked()
  })

  it('presses any number of days, each saying whether it is pressed, and reports them in order', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<ScheduleFields onChange={onChange} initial={{ frequency: 'weekly', daysOfWeek: [1, 3], startDate: '2026-12-01T00:00:00.000Z' }} />)
    // React Aria draws a row of toggle buttons as a toolbar.
    const days = screen.getByRole('toolbar', { name: 'Days' })
    expect(within(days).getByRole('button', { name: 'Mon' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(days).getByRole('button', { name: 'Tue' })).toHaveAttribute('aria-pressed', 'false')
    await user.click(within(days).getByRole('button', { name: 'Sun' }))
    await user.click(within(days).getByRole('button', { name: 'Wed' }))
    expect(within(days).getByRole('button', { name: 'Sun' })).toHaveAttribute('aria-pressed', 'true')
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ daysOfWeek: [0, 1] }))
  })
})
