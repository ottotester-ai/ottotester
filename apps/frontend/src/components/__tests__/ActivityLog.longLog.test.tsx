/**
 * A long Run Log draws only its latest lines at first, so it opens fast.
 * "Show earlier lines" adds more, and the filter counts cover every line.
 */
import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { TestLog } from '@/types'
import { ActivityLog, RUN_LOG_ROWS } from '../ActivityLog'

const plain = (i: number): TestLog => ({
  timestamp: new Date(Date.UTC(2026, 11, 8, 10, 0, i)),
  level: 'info',
  message: `Line ${i}`,
  agent: 'system',
})
const failed = (i: number): TestLog => ({
  timestamp: new Date(Date.UTC(2026, 11, 8, 11, 0, i)),
  level: 'warn',
  agent: 'executor',
  message: `run · failed · test: Test ${i} · the page didn't load`,
  words: { stage: 'run', result: 'failed', test: `Test ${i}` },
})

/** Body rows of the Run Log table, leaving out its header row. */
const bodyRows = () => within(screen.getByRole('grid', { name: 'Run log' })).getAllByRole('row').slice(1)

describe('a long Run Log', () => {
  const total = RUN_LOG_ROWS * 2 + 50
  // Three failures early in the log, so none is among the latest lines.
  const logs = [failed(1), failed(2), failed(3), ...Array.from({ length: total - 3 }, (_, i) => plain(i + 4))]

  it('draws the latest lines, and adds earlier ones on each press', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={logs} />)

    expect(bodyRows()).toHaveLength(RUN_LOG_ROWS)
    expect(screen.getByText(`Line ${total}`)).toBeInTheDocument()
    expect(screen.queryByText('Line 4')).not.toBeInTheDocument()
    expect(screen.getByText(`${total - RUN_LOG_ROWS} earlier lines not shown`)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show earlier lines' }))
    expect(bodyRows()).toHaveLength(RUN_LOG_ROWS * 2)
    expect(screen.getByText('50 earlier lines not shown')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show earlier lines' }))
    expect(bodyRows()).toHaveLength(total)
    expect(screen.getByText('Line 4')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show earlier lines' })).not.toBeInTheDocument()
  })

  it('counts every line under each filter, not only the drawn ones', () => {
    render(<ActivityLog logs={logs} />)
    const filters = screen.getByRole('radiogroup', { name: 'Show' })
    expect(within(filters).getByRole('radio', { name: new RegExp(`All lines\\s*${total}$`) })).toBeInTheDocument()
    expect(within(filters).getByRole('radio', { name: /Failed tests\s*3$/ })).toBeInTheDocument()
  })

  it('starts again from the latest lines when another filter is picked', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={logs} />)
    await user.click(screen.getByRole('button', { name: 'Show earlier lines' }))
    expect(bodyRows()).toHaveLength(RUN_LOG_ROWS * 2)

    const filters = screen.getByRole('radiogroup', { name: 'Show' })
    await user.click(within(filters).getByRole('radio', { name: /Failed tests/ }))
    expect(bodyRows()).toHaveLength(3)
    expect(screen.queryByRole('button', { name: 'Show earlier lines' })).not.toBeInTheDocument()

    await user.click(within(filters).getByRole('radio', { name: /All lines/ }))
    expect(bodyRows()).toHaveLength(RUN_LOG_ROWS)
  })

  it('says how many lines are drawn, not how many match', async () => {
    const user = userEvent.setup()
    render(<ActivityLog logs={logs} />)
    expect(screen.getByText(`Showing ${RUN_LOG_ROWS} of ${total} lines.`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Show earlier lines' }))
    expect(screen.getByText(`Showing ${RUN_LOG_ROWS * 2} of ${total} lines.`)).toBeInTheDocument()
  })

  it('starts a live run that replaces another from its latest lines', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<ActivityLog logs={logs} runId="live-1" isRunning />)
    await user.click(screen.getByRole('button', { name: 'Show earlier lines' }))
    expect(bodyRows()).toHaveLength(RUN_LOG_ROWS * 2)

    rerender(<ActivityLog logs={[...logs]} runId="live-2" isRunning />)
    expect(bodyRows()).toHaveLength(RUN_LOG_ROWS)
  })

  it('shows no button for a log shorter than the limit', () => {
    render(<ActivityLog logs={logs.slice(0, 20)} />)
    expect(bodyRows()).toHaveLength(20)
    expect(screen.queryByRole('button', { name: 'Show earlier lines' })).not.toBeInTheDocument()
  })
})
