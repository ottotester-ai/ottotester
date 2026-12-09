/**
 * The Run Log's header, its "All lines" count and the note under the table
 * count the same lines: the ones the search and the agent buttons keep.
 * Debug lines never count.
 */
import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TestLog } from '@/types'
import { ActivityLog } from '../ActivityLog'

const at = (i: number) => new Date(Date.UTC(2026, 11, 8, 10, 0, i))
const logs: TestLog[] = [
  { timestamp: at(1), level: 'info', message: 'Run started', agent: undefined },
  { timestamp: at(2), level: 'debug', message: 'Raw tool output', agent: 'rag' },
  { timestamp: at(3), level: 'info', message: 'Retrieved 1 hint from memory', agent: 'rag' },
  { timestamp: at(4), level: 'info', message: 'Planning tests', agent: 'planner' },
  { timestamp: at(5), level: 'debug', message: 'Planner step detail', agent: 'planner' },
  { timestamp: at(6), level: 'info', message: 'Saving the results', agent: undefined },
]

/** The number beside "Run Log" in the header. */
const headerCount = () => screen.getByText('Run Log').closest('button')?.textContent?.replace(/\D/g, '')
const allLinesCount = () =>
  within(screen.getByRole('radiogroup', { name: 'Show' })).getByRole('radio', { name: /All lines/ }).closest('label')?.textContent?.replace(/\D/g, '')

describe('the Run Log counts', () => {
  it('counts the lines a tester can see, debug lines left out', () => {
    render(<ActivityLog logs={logs} />)
    expect(headerCount()).toBe('4')
    expect(allLinesCount()).toBe('4')
    expect(screen.getByText('Showing all 4 lines.')).toBeInTheDocument()
  })

  it('counts only what an agent button keeps, in all three places', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={logs} />)
    const pills = screen.getByText('Agents').parentElement as HTMLElement
    await user.click(within(pills).getByRole('button', { name: /Agent Memory/ }))

    expect(headerCount()).toBe('1')
    expect(allLinesCount()).toBe('1')
    expect(screen.getByText('Showing all 1 line.')).toBeInTheDocument()
  })

  it('keeps System lines with their own button while another agent is filtered', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={logs} />)
    const pills = screen.getByText('Agents').parentElement as HTMLElement
    await user.click(within(pills).getByRole('button', { name: /Agent Memory/ }))
    await user.click(within(pills).getByRole('button', { name: /System/ }))

    expect(headerCount()).toBe('3')
    expect(screen.getByText('Run started')).toBeInTheDocument()
    expect(screen.getByText('Saving the results')).toBeInTheDocument()
    expect(screen.queryByText('Planning tests')).not.toBeInTheDocument()
  })

  it('keeps the note, under the reason, when a filter matches none of the kept lines', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={logs} />)
    await user.click(within(screen.getByRole('radiogroup', { name: 'Show' })).getByRole('radio', { name: /Errors/ }))
    expect(screen.queryByRole('grid', { name: 'Run log' })).not.toBeInTheDocument()
    expect(screen.getByText('No errors in this run.')).toBeInTheDocument()
    expect(screen.getByText('Showing 0 of 4 lines.')).toBeInTheDocument()
    expect(headerCount()).toBe('4')
  })

  it('says how many lines of the kept ones a narrower filter shows', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={[...logs, { timestamp: at(7), level: 'error', message: 'Browser closed', agent: 'executor' }]} />)
    await user.click(within(screen.getByRole('radiogroup', { name: 'Show' })).getByRole('radio', { name: /Errors/ }))
    expect(screen.getByText('Showing 1 of 5 lines.')).toBeInTheDocument()
  })
})
