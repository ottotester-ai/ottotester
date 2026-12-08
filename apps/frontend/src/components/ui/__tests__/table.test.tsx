/**
 * Table: the shared table on React Aria's table. A grid the keyboard
 * moves through, a sortable head that calls the screen's own sort code,
 * a row's own action beside a button inside it, and a cell's hover text.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Button, Checkbox, useRowDetails, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, type TableSort } from '@/components/ui'

const ROWS = [
  { id: 'b', name: 'Beta', size: 2 },
  { id: 'a', name: 'Alpha', size: 3 },
  { id: 'c', name: 'Gamma', size: 1 },
]

function Sorted({ onSortSpy }: { onSortSpy?: (column: string, shiftKey: boolean) => void }) {
  const [sort, setSort] = useState<TableSort>({ column: 'name', direction: 'ascending' })
  const rows = [...ROWS].sort((x, y) => {
    const k = sort.column as 'name' | 'size'
    const d = x[k] < y[k] ? -1 : x[k] > y[k] ? 1 : 0
    return sort.direction === 'ascending' ? d : -d
  })
  return (
    <Table
      aria-label="Things"
      sort={sort}
      onSort={(column, { shiftKey }) => {
        onSortSpy?.(column, shiftKey)
        setSort((s) => ({ column, direction: s.column === column && s.direction === 'ascending' ? 'descending' : 'ascending' }))
      }}
    >
      <TableHeader>
        <TableRow>
          <TableHead id="name" sortable>Name</TableHead>
          <TableHead id="size" sortable>{({ sortDirection }) => <>Size{sortDirection === 'descending' ? ' ▼' : sortDirection === 'ascending' ? ' ▲' : ''}</>}</TableHead>
          <TableHead title="Free text about the row">Note</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.id} id={r.id}>
            <TableCell>{r.name}</TableCell>
            <TableCell>{r.size}</TableCell>
            <TableCell title={`A long note about ${r.name}`} className="max-w-10 truncate">A long note about {r.name}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

const names = () => screen.getAllByRole('rowheader').map((c) => c.textContent)

describe('Table', () => {
  it('is a named grid whose first column names each row', () => {
    render(<Sorted />)
    expect(screen.getByRole('grid', { name: 'Things' })).toBeInTheDocument()
    expect(screen.getAllByRole('rowheader').map((c) => c.textContent)).toEqual(['Alpha', 'Beta', 'Gamma'])
  })

  it('sorts from a head by click, Enter or Space, and says which way', async () => {
    const user = userEvent.setup()
    render(<Sorted />)
    const name = screen.getByRole('columnheader', { name: 'Name' })
    const size = screen.getByRole('columnheader', { name: /^Size/ })
    expect(name).toHaveAttribute('aria-sort', 'ascending')
    expect(size).toHaveAttribute('aria-sort', 'none')
    await user.click(size)
    expect(names()).toEqual(['Gamma', 'Beta', 'Alpha'])
    expect(size).toHaveAttribute('aria-sort', 'ascending')
    expect(size).toHaveTextContent('Size ▲')
    size.focus()
    await user.keyboard('{Enter}')
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(size).toHaveAttribute('aria-sort', 'descending')
    name.focus()
    await user.keyboard(' ')
    expect(names()).toEqual(['Alpha', 'Beta', 'Gamma'])
    expect(name).toHaveAttribute('aria-sort', 'ascending')
    // An unsortable head doesn't sort.
    expect(screen.getByRole('columnheader', { name: 'Note' })).not.toHaveAttribute('aria-sort')
  })

  it("tells the screen's sort code whether Shift was held", async () => {
    const user = userEvent.setup()
    const spy = vi.fn()
    render(<Sorted onSortSpy={spy} />)
    await user.click(screen.getByRole('columnheader', { name: /^Size/ }))
    await user.keyboard('{Shift>}')
    await user.click(screen.getByRole('columnheader', { name: 'Name' }))
    await user.keyboard('{/Shift}')
    expect(spy.mock.calls).toEqual([['size', false], ['name', true]])
  })

  it("keeps a cell's and a head's hover text", () => {
    render(<Sorted />)
    expect(screen.getByText('A long note about Alpha')).toHaveAttribute('title', 'A long note about Alpha')
    expect(screen.getByRole('columnheader', { name: 'Note' })).toHaveAttribute('title', 'Free text about the row')
  })

  it("runs a row's action once on a click or Enter, and a button in it runs only its own", async () => {
    const user = userEvent.setup()
    const onRow = vi.fn()
    const onButton = vi.fn()
    render(
      <Table aria-label="People">
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow onAction={onRow}>
            <TableCell>Ada</TableCell>
            <TableCell><Button type="button" onPress={onButton}>Remove</Button></TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    )
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onButton).toHaveBeenCalledTimes(1)
    expect(onRow).not.toHaveBeenCalled()
    await user.click(screen.getByText('Ada'))
    expect(onRow).toHaveBeenCalledTimes(1)
    screen.getAllByRole('row')[1]!.focus()
    await user.keyboard('{Enter}')
    expect(onRow).toHaveBeenCalledTimes(2)
    expect(onButton).toHaveBeenCalledTimes(1)
  })

  it('keeps a checkbox in a head as the screen\'s own', async () => {
    const user = userEvent.setup()
    const onAll = vi.fn()
    render(
      <Table aria-label="Picks">
        <TableHeader>
          <TableRow>
            <TableHead aria-label="Select"><Checkbox aria-label="Select all" checked={false} onCheckedChange={onAll} /></TableHead>
            <TableHead>Name</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>-</TableCell>
            <TableCell>Ada</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(onAll).toHaveBeenCalledTimes(1)
  })

  it("links a row's Show button to its details only while they're shown", async () => {
    const user = userEvent.setup()
    function Rows() {
      const [open, setOpen] = useState(false)
      const details = useRowDetails({ expanded: open, onToggle: () => setOpen((v) => !v) })
      return (
        <Table aria-label="Events">
          <TableHeader>
            <TableRow>
              <TableHead>Event</TableHead>
              <TableHead>Details</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow id="e1">
              <TableCell>Signed in</TableCell>
              <TableCell><Button variant="outline" {...details.triggerProps}>{open ? 'Hide' : 'Show'}</Button></TableCell>
            </TableRow>
            {open ? (
              <TableRow id="e1-details">
                <TableCell colSpan={2}><div {...details.panelProps}>From 10.0.0.1</div></TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      )
    }
    render(<Rows />)
    const show = screen.getByRole('button', { name: 'Show' })
    expect(show).toHaveAttribute('aria-expanded', 'false')
    expect(show).not.toHaveAttribute('aria-controls')
    await user.click(show)
    const hide = screen.getByRole('button', { name: 'Hide' })
    expect(hide).toHaveAttribute('aria-expanded', 'true')
    const panel = document.getElementById(hide.getAttribute('aria-controls')!)
    expect(panel).toHaveTextContent('From 10.0.0.1')
    await user.click(hide)
    expect(screen.queryByText('From 10.0.0.1')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show' })).not.toHaveAttribute('aria-controls')
  })
})

describe('Table — a focus just before the table goes away', () => {
  it('cancels its scroll check, so nothing runs after the page is gone', () => {
    vi.useFakeTimers()
    try {
      const { unmount } = render(<Sorted />)
      const cell = screen.getAllByRole('gridcell')[0]!
      const later = vi.spyOn(globalThis, 'setTimeout')
      const clear = vi.spyOn(globalThis, 'clearTimeout')
      act(() => cell.focus())
      // The check waits a frame, then a 50 ms timer.
      act(() => vi.advanceTimersToNextFrame())
      const check = later.mock.calls.findIndex((call) => call[1] === 50)
      expect(check, 'the check started its timer').toBeGreaterThanOrEqual(0)
      unmount()
      expect(clear).toHaveBeenCalledWith(later.mock.results[check]!.value)
      // A page torn down after its test has no HTMLElement left.
      vi.stubGlobal('HTMLElement', undefined)
      expect(() => vi.runAllTimers()).not.toThrow()
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('also cancels the frame when the table goes away before it', () => {
    vi.useFakeTimers()
    try {
      const { unmount } = render(<Sorted />)
      const frame = vi.spyOn(globalThis, 'requestAnimationFrame')
      const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame')
      act(() => screen.getAllByRole('gridcell')[0]!.focus())
      expect(frame, 'the check asked for a frame').toHaveBeenCalled()
      const ids = frame.mock.results.map((r) => r.value)
      unmount()
      expect(ids).toContain(cancel.mock.calls.at(-1)?.[0])
      vi.stubGlobal('HTMLElement', undefined)
      expect(() => vi.runAllTimers()).not.toThrow()
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
