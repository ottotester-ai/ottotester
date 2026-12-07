/**
 * TestCasePicker's health filter: one choice at a time, read as radio
 * buttons, narrowing the list.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { TestCasePicker } from '../TestCasePicker'

const CASES = [
  { id: 'a', name: 'Sign in', healthStatus: 'passing' },
  { id: 'b', name: 'Search patents', healthStatus: 'failing' },
  { id: 'c', name: 'Export CSV' },
] as never

describe('TestCasePicker health filter', () => {
  it('picks one health at a time, and the list follows', async () => {
    const user = userEvent.setup()
    render(<TestCasePicker open onOpenChange={() => {}} testCases={CASES} onSelect={vi.fn()} />)
    const filter = await screen.findByRole('radiogroup', { name: 'Show tests by health' })
    expect(within(filter).getByRole('radio', { name: 'All (3)' })).toBeChecked()

    await user.click(within(filter).getByRole('radio', { name: 'Failing (1)' }))
    expect(within(filter).getByRole('radio', { name: 'Failing (1)' })).toBeChecked()
    expect(screen.getByText('Search patents')).toBeInTheDocument()
    expect(screen.queryByText('Sign in')).toBeNull()

    // The arrow keys move the choice, as in any radio group.
    await user.keyboard('{ArrowRight}')
    expect(within(filter).getByRole('radio', { name: 'Unknown (1)' })).toBeChecked()
    expect(screen.getByText('Export CSV')).toBeInTheDocument()
  })
})
