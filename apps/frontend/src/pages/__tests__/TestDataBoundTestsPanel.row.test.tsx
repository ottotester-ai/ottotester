/**
 * A bound test's row: its name is the link to the binding page, and the
 * row opens it too, on a click anywhere else on it or Enter on it. The Open button does the same. Each opens the page once, not
 * once for the link or button and again for the row.
 */
import { useEffect } from 'react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { describe, it, expect } from 'vitest'

import { Table, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui'
import { BoundTestRow } from '../TestDataBoundTestsPanel'

const LIST = '/test-data/set-1'
const HREF = '/test-data/set-1/bindings/s-1'

const binding = {
  _id: 'b-1',
  scriptId: 's-1',
  scriptName: 'Search patents',
  setId: 'set-1',
  fieldMappings: { query: 'term' },
  consumption: 'reusable',
  updatedAt: '2026-12-01T00:00:00.000Z',
} as never

/** Steps back one entry in the history, as the browser's Back does. */
let goBack: () => void = () => {}

/** Records each move to a new page, and opens the row as the panel does. */
function Harness({ log }: { log: string[] }) {
  const location = useLocation()
  const navigate = useNavigate()
  goBack = () => navigate(-1)
  useEffect(() => {
    log.push(location.pathname)
  }, [location.key, location.pathname, log])
  return (
    <Table aria-label="Tests using this Set">
      <TableHeader>
        <TableRow>
          {['Test', 'Consumption', 'Status', 'Updated', 'Open'].map((h) => <TableHead key={h}>{h}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        <BoundTestRow binding={binding} href={HREF} onOpen={() => navigate(HREF)} />
      </TableBody>
    </Table>
  )
}

function renderRow() {
  const log: string[] = []
  render(
    <MemoryRouter initialEntries={[LIST]}>
      <Harness log={log} />
    </MemoryRouter>,
  )
  return log
}

describe('BoundTestRow', () => {
  it("makes the test's name a link to its binding page, and names the row by it", () => {
    renderRow()
    const link = screen.getByRole('link', { name: 'Open Search patents' })
    expect(link).toHaveAttribute('href', HREF)
    expect(screen.getByRole('rowheader')).toHaveTextContent('Search patents')
  })

  it('opens the binding page once when the name link is pressed', async () => {
    const user = userEvent.setup()
    const log = renderRow()
    await user.click(screen.getByRole('link', { name: 'Open Search patents' }))
    expect(log).toEqual([LIST, HREF])
    // One Back must land on the list: a second history entry from the
    // row's own click would leave it on the binding page.
    act(() => goBack())
    expect(log.at(-1)).toBe(LIST)
  })

  it('opens the binding page once when its Open button is pressed', async () => {
    const user = userEvent.setup()
    const log = renderRow()
    await user.click(screen.getByRole('link', { name: 'Open this test' }))
    expect(log).toEqual([LIST, HREF])
    act(() => goBack())
    expect(log.at(-1)).toBe(LIST)
  })

  it('opens the binding page on a click anywhere else in the row', async () => {
    const user = userEvent.setup()
    const log = renderRow()
    await user.click(screen.getByText('Reusable'))
    expect(log).toEqual([LIST, HREF])
  })

  it('opens the binding page once on Enter on its row', async () => {
    const user = userEvent.setup()
    const log = renderRow()
    ;(screen.getByRole('rowheader').closest('[role="row"]') as HTMLElement).focus()
    await user.keyboard('{Enter}')
    expect(log).toEqual([LIST, HREF])
  })
})
