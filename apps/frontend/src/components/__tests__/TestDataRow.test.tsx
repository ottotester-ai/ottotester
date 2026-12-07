/**
 * TestDataRow — the Test data choice the three run-settings dialogs share.
 *
 * Two choices over three stored values: `off` and `single-row` both run
 * one row, so both open as One row. Each dialog's own tests check that it
 * starts from `toTestDataChoice` and saves One row as `off`.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { TestDataRow, toTestDataChoice } from '../TestDataRow'
import { chooseOptionAsUser, optionPairs } from '@/__tests__/chooseOption'

const HINT = 'One row: each test runs once, with one row from its Set. All rows: each test runs once for every row.'

describe('TestDataRow', () => {
  it('offers One row and All rows, and nothing else', () => {
    render(<TestDataRow value="off" onChange={vi.fn()} />)
    const select = screen.getByLabelText('Test data')
    expect(optionPairs(select)).toEqual([
      ['off', 'One row'],
      ['all-rows', 'All rows'],
    ])
  })

  it('says what each choice does when the info icon is hovered', async () => {
    const user = userEvent.setup()
    render(<TestDataRow value="off" onChange={vi.fn()} />)
    expect(screen.queryByText(HINT)).toBeNull()
    await user.hover(screen.getByRole('button', { name: 'What do the test data choices mean?' }))
    expect(await screen.findByText(HINT)).toBeInTheDocument()
  })

  it('reports the choice picked', async () => {
    const onChange = vi.fn()
    render(<TestDataRow value="off" onChange={onChange} />)
    await chooseOptionAsUser(userEvent, screen.getByLabelText('Test data'), 'all-rows')
    expect(onChange).toHaveBeenCalledWith('all-rows')
  })
})

describe('toTestDataChoice', () => {
  it('opens every saved value except All rows as One row', () => {
    expect(toTestDataChoice('all-rows')).toBe('all-rows')
    expect(toTestDataChoice('off')).toBe('off')
    expect(toTestDataChoice('single-row')).toBe('off')
    expect(toTestDataChoice(undefined)).toBe('off')
  })
})

describe('TestDataRow — its label', () => {
  it('names the drop-down, and a click on it focuses the drop-down', async () => {
    render(<TestDataRow value="off" onChange={vi.fn()} />)
    await userEvent.click(screen.getByText('Test data'))
    expect(screen.getByRole('button', { name: /Test data/ })).toHaveFocus()
  })
})
