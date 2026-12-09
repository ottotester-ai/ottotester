/**
 * A saved run's Run Log reads every page of its lines, so a line past the
 * first page is counted under its filter and shown.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const getLogs = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  testRunsAPI: { getLogs },
}))

const { ActivityLog } = await import('../ActivityLog')

const plain = (i: number) => ({ timestamp: '2026-12-08T10:00:00Z', level: 'info', message: `Line ${i}`, agent: 'system' })
const failed = {
  timestamp: '2026-12-08T10:09:00Z', level: 'warn', agent: 'executor',
  message: "run · failed · test: Filter loans by date · step 2: open the loans page · the page didn't load",
  words: { stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 2, stepWords: 'open the loans page' },
}

describe('ActivityLog for a saved run', () => {
  it('reads past the first page, so a failure after it is counted and shown', async () => {
    // A first page shorter than the total: the server says there's more.
    const firstPage = Array.from({ length: 3 }, (_, i) => plain(i + 1))
    getLogs.mockImplementation(async (_id: string, opts: { offset: number; limit: number }) =>
      opts.offset === 0 ? { logs: firstPage, total: 4, offset: 0, limit: opts.limit } : { logs: [failed], total: 4, offset: opts.offset, limit: opts.limit })
    const user = userEvent.setup()
    render(<ActivityLog runId="run-1" />)

    const filters = await screen.findByRole('radiogroup', { name: 'Show' })
    await waitFor(() => expect(within(filters).getByRole('radio', { name: /Failed tests\s*1/ })).toBeInTheDocument())
    expect(getLogs.mock.calls.map(c => c[1])).toEqual([{ offset: 0, limit: 5000 }, { offset: 3, limit: 5000 }])
    await user.click(within(filters).getByRole('radio', { name: /Failed tests/ }))
    expect(screen.getByText("the page didn't load")).toBeInTheDocument()
  })

  it("hides the last run's lines while another run's lines load, so its button can't raise the new run's limit", async () => {
    const lines = (run: string) => Array.from({ length: 650 }, (_, i) => ({ ...plain(i + 1), message: `${run} line ${i + 1}` }))
    let finishB: (v: unknown) => void = () => {}
    getLogs.mockReset().mockImplementation(async (id: string, opts: { offset: number; limit: number }) =>
      id === 'run-a'
        ? { logs: lines('A'), total: 650, offset: opts.offset, limit: opts.limit }
        : new Promise((resolve) => { finishB = resolve }))
    const user = userEvent.setup()
    const { rerender } = render(<ActivityLog runId="run-a" />)
    await screen.findByText('A line 650')

    // Run B is picked; its lines haven't come back yet.
    rerender(<ActivityLog runId="run-b" />)
    expect(screen.queryByText('A line 650')).not.toBeInTheDocument()
    const early = screen.queryByRole('button', { name: 'Show earlier lines' })
    if (early) await user.click(early)
    expect(early).toBeNull()

    finishB({ logs: lines('B'), total: 650, offset: 0, limit: 5000 })
    await screen.findByText('B line 650')
    const rows = within(screen.getByRole('grid', { name: 'Run log' })).getAllByRole('row').slice(1)
    expect(rows).toHaveLength(300)
  })

  it('stops at a page that comes back empty', async () => {
    getLogs.mockReset().mockResolvedValueOnce({ logs: [plain(1)], total: 3, offset: 0, limit: 5000 }).mockResolvedValueOnce({ logs: [], total: 3, offset: 1, limit: 5000 })
    render(<ActivityLog runId="run-2" />)
    await screen.findByText('Line 1')
    expect(getLogs).toHaveBeenCalledTimes(2)
  })
})
