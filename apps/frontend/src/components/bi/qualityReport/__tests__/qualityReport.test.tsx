/**
 * Tests for the quality detail report building blocks — the
 * shared formatting / badge helpers and the generic
 * `QualityReportTable` (sorting, expansion, empty + truncation
 * states).
 */
import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ColumnDef } from '@tanstack/react-table'
import {
  ScoreBadge,
  DimensionCell,
  formatCount,
  formatEfficiency,
  formatCostCents,
} from '../shared'
import { QualityReportTable, type QualityReportFeatures } from '../QualityReportTable'

describe('formatting helpers', () => {
  it('formatCount renders a thousands-separated integer, dash when absent', () => {
    expect(formatCount(1500)).toBe((1500).toLocaleString())
    expect(formatCount(0)).toBe('0')
    expect(formatCount(null)).toBe('—')
    expect(formatCount(undefined)).toBe('—')
  })

  it('formatEfficiency rounds to one decimal, dash when absent', () => {
    expect(formatEfficiency(40)).toBe('40')
    expect(formatEfficiency(53.333)).toBe('53.3')
    expect(formatEfficiency(null)).toBe('—')
  })

  it('formatCostCents renders dollars to 4 dp, dash when absent', () => {
    expect(formatCostCents(200)).toBe('$2.0000')
    expect(formatCostCents(null)).toBe('—')
  })
})

describe('ScoreBadge', () => {
  it('shows the composite score and its band label', () => {
    render(<ScoreBadge score={88} band="excellent" />)
    expect(screen.getByText('88')).toBeInTheDocument()
    expect(screen.getByText('Excellent')).toBeInTheDocument()
  })
})

describe('DimensionCell', () => {
  it('renders the 0-4 value', () => {
    render(<DimensionCell value={3} />)
    expect(screen.getByText('3')).toBeInTheDocument()
  })

  it('renders N/A for a null value', () => {
    render(<DimensionCell value={null} />)
    expect(screen.getByText('N/A')).toBeInTheDocument()
  })
})

interface DemoRow {
  name: string
  score: number
}

const demoColumns: ColumnDef<QualityReportFeatures, DemoRow>[] = [
  {
    id: 'name',
    accessorKey: 'name',
    header: 'Name',
    cell: ({ row }) => <span>{row.original.name}</span>,
  },
  {
    id: 'auditedAt',
    accessorKey: 'score',
    header: 'Score',
    cell: ({ row }) => <span>{row.original.score}</span>,
  },
]

type TableProps = Parameters<typeof QualityReportTable<DemoRow>>[0]

function renderTable(over: Partial<TableProps> = {}) {
  return render(tableElement(over))
}

function tableElement(over: Partial<TableProps> = {}) {
  return (
    <QualityReportTable<DemoRow>
      columns={demoColumns}
      data={[{ name: 'alpha', score: 1 }]}
      getRowId={r => r.name}
      renderExpanded={r => <div>evidence-for-{r.name}</div>}
      isLoading={false}
      isError={false}
      errorMessage=""
      truncated={false}
      rowCap={3000}
      totalLoaded={1}
      emptyMessage="nothing here"
      toolbar={null}
      {...over}
    />
  )
}

describe('QualityReportTable', () => {
  it("names each row by its first data column, not the arrow's", () => {
    renderTable({
      data: [{ name: 'alpha', score: 1 }, { name: 'beta', score: 2 }],
      totalLoaded: 2,
    })
    expect(screen.getAllByRole('rowheader').map((c) => c.textContent)).toEqual(['beta', 'alpha'])
  })

  it('renders data rows', () => {
    renderTable()
    expect(screen.getByText('alpha')).toBeInTheDocument()
    // Sortable column header is present.
    expect(screen.getByText('Name')).toBeInTheDocument()
  })

  it('expands a row to reveal its evidence on click', () => {
    renderTable()
    expect(screen.queryByText('evidence-for-alpha')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('evidence-for-alpha')).toBeInTheDocument()
  })

  it("the row's arrow is a button: a press opens its details once, and a click elsewhere on the row still does", async () => {
    const user = userEvent.setup()
    renderTable()
    const arrow = screen.getByRole('button', { name: 'Details' })
    expect(arrow).toHaveAttribute('aria-expanded', 'false')
    // Closed, it names no panel, so it never points at something missing.
    expect(arrow).not.toHaveAttribute('aria-controls')
    // The arrow sits inside the clickable row. A press stays with it, so
    // the row's own action doesn't toggle the details straight back.
    await user.click(arrow)
    expect(screen.getByText('evidence-for-alpha')).toBeInTheDocument()
    expect(arrow).toHaveAttribute('aria-expanded', 'true')
    // Open, it names the panel holding the details, inside the detail cell.
    const panel = document.getElementById(arrow.getAttribute('aria-controls')!)
    expect(panel).not.toBeNull()
    expect(panel).toHaveTextContent('evidence-for-alpha')
    // The keyboard closes it.
    arrow.focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByText('evidence-for-alpha')).not.toBeInTheDocument()
    // A click on another cell of the row still opens it.
    await user.click(screen.getByText('alpha'))
    expect(screen.getByText('evidence-for-alpha')).toBeInTheDocument()
  })

  it('keeps rows distinct when their semantic key collides', () => {
    // The reports can carry duplicate (runId, testName) pairs, so
    // `getRowId` must fold in the row index — a semantic key alone
    // would collide and corrupt react-table's expansion state.
    renderTable({
      data: [
        { name: 'dup', score: 1 },
        { name: 'dup', score: 2 },
      ],
      totalLoaded: 2,
      getRowId: (r, i) => `${r.name}::${i}`,
      renderExpanded: r => <div>evidence-{r.score}</div>,
    })
    // Both colliding-name rows render.
    expect(screen.getAllByText('dup')).toHaveLength(2)
    // Expanding one row reveals exactly one evidence block — with a
    // colliding row id react-table would expand both at once.
    fireEvent.click(screen.getAllByText('dup')[0])
    expect(screen.queryAllByText(/^evidence-/)).toHaveLength(1)
  })

  it('sorts by a column when its header is clicked', () => {
    renderTable({
      data: [
        { name: 'item 10', score: 1 },
        { name: 'item 9', score: 2 },
        { name: 'item 100', score: 3 },
      ],
      totalLoaded: 3,
    })
    const names = () => screen.getAllByText(/^item /).map(el => el.textContent)
    // Default sort: the `auditedAt` column (the score here), highest first.
    expect(names()).toEqual(['item 100', 'item 9', 'item 10'])
    // Text with numbers in it sorts by the number, so 9 comes before 10.
    fireEvent.click(screen.getByText('Name'))
    expect(names()).toEqual(['item 9', 'item 10', 'item 100'])
    fireEvent.click(screen.getByText('Name'))
    expect(names()).toEqual(['item 100', 'item 10', 'item 9'])
  })

  it('a sortable header is a button the keyboard sorts with, and the column says how it is sorted', async () => {
    const user = userEvent.setup()
    renderTable({
      data: [
        { name: 'item 10', score: 1 },
        { name: 'item 9', score: 2 },
      ],
      totalLoaded: 2,
    })
    const names = () => screen.getAllByText(/^item /).map(el => el.textContent)
    const nameHeader = screen.getByRole('columnheader', { name: /Name/ })
    expect(nameHeader).toHaveAttribute('aria-sort', 'none')
    // The head itself takes focus and sorts, so a click anywhere in it
    // sorts too.
    nameHeader.focus()
    await user.keyboard('{Enter}')
    expect(names()).toEqual(['item 9', 'item 10'])
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending')
    await user.keyboard(' ')
    expect(names()).toEqual(['item 10', 'item 9'])
    expect(nameHeader).toHaveAttribute('aria-sort', 'descending')
  })

  it('Shift adds a second sort column, as before', async () => {
    const user = userEvent.setup()
    renderTable({
      data: [
        { name: 'b', score: 1 },
        { name: 'a', score: 1 },
        { name: 'c', score: 2 },
      ],
      totalLoaded: 3,
    })
    const names = () => screen.getAllByText(/^[abc]$/).map(el => el.textContent)
    // Default: by score, highest first; the two 1s stay in their order.
    expect(names()).toEqual(['c', 'b', 'a'])
    await user.keyboard('{Shift>}')
    await user.click(screen.getByRole('columnheader', { name: /Name/ }))
    await user.keyboard('{/Shift}')
    // Still by score first, then by name within the same score.
    expect(names()).toEqual(['c', 'a', 'b'])
  })

  it('pages through the rows 50 at a time', async () => {
    const data = Array.from({ length: 120 }, (_, i) => ({ name: `row-${i}`, score: i }))
    renderTable({ data, totalLoaded: 120 })
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument()
    expect(screen.getAllByText(/^row-/)).toHaveLength(50)
    expect(screen.getByText('Previous')).toBeDisabled()
    fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText('Page 3 of 3')).toBeInTheDocument()
    expect(screen.getAllByText(/^row-/)).toHaveLength(20)
    expect(screen.getByText('Next')).toBeDisabled()
    fireEvent.click(screen.getByText('Previous'))
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument()
    // A new sort order starts again from the first page. The table makes
    // that change just after the click, so wait for it.
    fireEvent.click(screen.getByText('Name'))
    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument()
  })

  it('goes back to the first page when a filter leaves fewer rows', async () => {
    const data = Array.from({ length: 120 }, (_, i) => ({ name: `row-${i}`, score: i }))
    const { rerender } = renderTable({ data, totalLoaded: 120 })
    fireEvent.click(screen.getByText('Next'))
    fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText('Page 3 of 3')).toBeInTheDocument()
    // A report's filter hands the table a smaller set of rows. Page 3 no
    // longer exists, so the table moves back to page 1 just after.
    rerender(tableElement({ data: data.slice(0, 30), totalLoaded: 120 }))
    expect(await screen.findAllByText(/^row-/)).toHaveLength(30)
    expect(screen.queryByText(/^Page /)).not.toBeInTheDocument()
    expect(screen.getByText('30')).toBeInTheDocument()
    expect(screen.getByText(/of 120 loaded/)).toBeInTheDocument()
  })

  it('shows the empty message when there are no rows', () => {
    renderTable({ data: [], totalLoaded: 0 })
    expect(screen.getByText('nothing here')).toBeInTheDocument()
  })

  it('shows a truncation banner when the row cap was hit', () => {
    renderTable({ truncated: true })
    expect(screen.getByText(/narrow the/i)).toBeInTheDocument()
  })

  it('surfaces the error message on a failed load', () => {
    renderTable({ isError: true, errorMessage: 'boom' })
    expect(screen.getByText('boom')).toBeInTheDocument()
  })
})
