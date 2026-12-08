/**
 * QualityReportTable — the generic, sortable, paginated table both
 * quality detail reports render.
 *
 * Built on `@tanstack/react-table` in client-side mode: the whole
 * (capped) row set is held in memory, so sorting / pagination / row
 * expansion all run in the browser with no extra round-trips. The two
 * report wrappers supply the column definitions and the
 * `renderExpanded` evidence panel; everything structural — sortable
 * headers, the expand caret, the pager, the truncation banner, the
 * loading / error / empty states — lives here once.
 */
import { useId, useState, type ReactNode } from 'react'
import {
  useTable,
  tableFeatures,
  rowSortingFeature,
  rowPaginationFeature,
  rowExpandingFeature,
  createSortedRowModel,
  createPaginatedRowModel,
  createExpandedRowModel,
  sortFn_alphanumeric,
  sortFn_datetime,
  sortFn_text,
  flexRender,
  type ColumnDef,
  type RowData,
  type SortingState,
} from '@tanstack/react-table'
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui'

/** The table features every report uses: sorting, paging and row
 * expansion. The library only turns on what is listed here. The three sort
 * functions are the ones a column's automatic sort picks from (dates, text,
 * and text with numbers in it). A column holding numbers needs none. Kept at
 * module scope so it is one stable object across renders. */
const qualityReportFeatures = tableFeatures({
  rowSortingFeature,
  rowPaginationFeature,
  rowExpandingFeature,
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  expandedRowModel: createExpandedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, datetime: sortFn_datetime, text: sortFn_text },
})

/** The feature set the reports' column definitions are typed against:
 * `ColumnDef<QualityReportFeatures, Row>`. */
export type QualityReportFeatures = typeof qualityReportFeatures

interface QualityReportTableProps<TRow extends RowData> {
  columns: ColumnDef<QualityReportFeatures, TRow, unknown>[]
  data: TRow[]
  /** Stable, unique row key. The `index` argument (the row's
   * position in `data`) MUST be folded in — the reports can carry
   * duplicate `(runId, testName)` pairs, so a semantic key alone is
   * not unique and would corrupt react-table's expansion / sorting. */
  getRowId: (row: TRow, index: number) => string
  /** Per-row expansion panel. Omit for a flat table with no expander
   * column and no row-click (the Cost report has no per-row
   * detail to reveal). */
  renderExpanded?: (row: TRow) => ReactNode
  /** Initial sort. Defaults to newest-audited-first for the quality
   * reports; a report with no `auditedAt` column (the Cost report) passes
   * its own, e.g. total cost descending. */
  initialSort?: SortingState
  isLoading: boolean
  isError: boolean
  errorMessage: string
  truncated: boolean
  rowCap: number
  /** Custom truncation-banner copy. When omitted, the default
   * quality-report wording is used — a consumer whose rows aren't
   * audited artifacts (e.g. the hint-efficacy report) passes its own. */
  truncationMessage?: ReactNode
  /** Rows loaded from the server before the client-side facet
   * filters narrowed `data` — drives the "X of Y" count. */
  totalLoaded: number
  emptyMessage: string
  /** Facets + CSV button, rendered in the report header strip. */
  toolbar: ReactNode
  /** What the table holds, for a screen reader. */
  ariaLabel?: string
}

const PAGE_SIZE = 50

export function QualityReportTable<TRow extends RowData>({
  columns,
  data,
  getRowId,
  renderExpanded,
  initialSort,
  isLoading,
  isError,
  errorMessage,
  truncated,
  rowCap,
  truncationMessage,
  totalLoaded,
  emptyMessage,
  toolbar,
  ariaLabel = 'Quality report',
}: QualityReportTableProps<TRow>) {
  const expandable = Boolean(renderExpanded)
  // Newest-audited first by default — the quality reports' date column is
  // declared with `id: 'auditedAt'`. A report without that column supplies
  // its own initial sort.
  const [sorting, setSorting] = useState<SortingState>(
    initialSort ?? [{ id: 'auditedAt', desc: true }],
  )

  const table = useTable({
    features: qualityReportFeatures,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getRowId,
    getRowCanExpand: () => expandable,
    initialState: { pagination: { pageIndex: 0, pageSize: PAGE_SIZE } },
    autoResetPageIndex: true,
  })

  const leafCount = table.getAllLeafColumns().length
  const colSpan = leafCount + (expandable ? 1 : 0) // + the leading expander column when present
  const pageRows = table.getRowModel().rows
  // The first sorted column, which the shared header announces.
  const primarySort = sorting[0]
    ? { column: sorting[0].id, direction: sorting[0].desc ? 'descending' as const : 'ascending' as const }
    : undefined
  // The table does no filtering of its own (the facet filters narrow `data`
  // before it arrives), so every row it holds counts.
  const filteredCount = table.getCoreRowModel().rows.length
  const { pageIndex } = table.state.pagination
  const pageCount = table.getPageCount()

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
        <div className="text-xs text-muted-foreground">
          <b className="text-foreground">{filteredCount.toLocaleString()}</b> row
          {filteredCount === 1 ? '' : 's'}
          {filteredCount !== totalLoaded && (
            <> of {totalLoaded.toLocaleString()} loaded</>
          )}
        </div>
        <div>{toolbar}</div>
      </div>

      {truncated && (
        <div className="mb-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800">
          {truncationMessage ?? (
            <>
              Showing the most recent {rowCap.toLocaleString()} audited artifacts — narrow the
              filters (organization, date range) to see the rest.
            </>
          )}
        </div>
      )}

      <Table
        aria-label={ariaLabel}
        containerClassName="overflow-x-auto rounded-lg border border-input"
        className="border-collapse"
        // The shared header shows the sort and asks the table to change it;
        // TanStack keeps the rules, so Shift still adds a second column.
        sort={primarySort}
        onSort={(column, { shiftKey }) => table.getColumn(column)?.getToggleSortingHandler()?.({ shiftKey })}
      >
        <TableHeader className="bg-muted/50 border-b-0">
          <TableRow>
            {expandable && <TableHead aria-label="Details" className="w-8 h-auto border-b border-input p-0" />}
            {table.getHeaderGroups()[0]?.headers.map((header, index) => {
              const sorted = header.column.getIsSorted()
              const canSort = header.column.getCanSort()
              return (
                <TableHead
                  key={header.id}
                  id={header.column.id}
                  sortable={canSort}
                  // The first data column names each row, not the arrow's
                  // column before it.
                  isRowHeader={index === 0}
                  className="h-auto border-b border-input px-2.5 py-2 text-[10px] font-semibold uppercase tracking-wide"
                >
                  {flexRender(header.column.columnDef.header, header.getContext())}
                  {canSort && (
                    <span className="ml-1 text-primary">
                      {sorted === 'asc' ? '▲' : sorted === 'desc' ? '▼' : <span className="opacity-30">↕</span>}
                    </span>
                  )}
                </TableHead>
              )
            })}
          </TableRow>
        </TableHeader>
        {/* The last data row keeps its line, as it did here before; a
            message row alone doesn't. */}
        <TableBody className={!isLoading && !isError && pageRows.length > 0 ? '[&>tr:last-child]:border-b' : undefined}>
          {isLoading && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={colSpan} className="px-3 py-10 text-center text-sm text-muted-foreground">
                Loading…
              </TableCell>
            </TableRow>
          )}
          {isError && !isLoading && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={colSpan} className="px-3 py-10 text-center text-sm text-red-600">
                {errorMessage}
              </TableCell>
            </TableRow>
          )}
          {!isLoading && !isError && pageRows.length === 0 && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={colSpan} className="px-3 py-10 text-center text-sm text-muted-foreground">
                {emptyMessage}
              </TableCell>
            </TableRow>
          )}
          {!isLoading &&
            !isError &&
            pageRows.map(row => (
              <FragmentRow
                key={row.id}
                expandable={expandable}
                expanded={row.getIsExpanded()}
                onToggle={() => row.toggleExpanded()}
                colSpan={colSpan}
                expandedContent={expandable ? renderExpanded!(row.original) : null}
                cells={row.getAllCells().map(cell => (
                  <TableCell key={cell.id} className="px-2.5 py-2 align-top">
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              />
            ))}
        </TableBody>
      </Table>

      {pageCount > 1 && (
        <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
          <span>
            Page {pageIndex + 1} of {pageCount}
          </span>
          <div className="flex gap-1">
            <Button
              variant="bare"
              type="button"
              onPress={() => table.previousPage()}
              disabled={!table.getCanPreviousPage()}
              className="rounded-md border border-input px-2.5 py-1 data-[disabled]:opacity-40"
            >
              Previous
            </Button>
            <Button
              variant="bare"
              type="button"
              onPress={() => table.nextPage()}
              disabled={!table.getCanNextPage()}
              className="rounded-md border border-input px-2.5 py-1 data-[disabled]:opacity-40"
            >
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** One logical row — the data row plus, when expanded, a full-width
 * evidence row beneath it. A non-expandable table (`expandable=false`)
 * renders a plain row: no expander cell, no row-click, no detail row. */
function FragmentRow({
  expandable,
  expanded,
  onToggle,
  colSpan,
  cells,
  expandedContent,
}: {
  expandable: boolean
  expanded: boolean
  onToggle: () => void
  colSpan: number
  cells: ReactNode
  expandedContent: ReactNode
}) {
  const panelId = useId()
  if (!expandable) {
    return <TableRow className="border-input hover:bg-muted/40">{cells}</TableRow>
  }
  return (
    <>
      {/* A click anywhere on the row, or Enter on it, opens its details;
          the arrow is a button too, and says whether they're open. It
          names the details panel only while it's there. */}
      <TableRow onAction={onToggle} className="border-input hover:bg-muted/40">
        <TableCell className="px-2 py-2 align-top text-xs text-muted-foreground">
          <Button
            variant="bare"
            type="button"
            aria-label="Details"
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            onPress={onToggle}
            className="rounded-sm"
          >
            <span className={`inline-block transition-transform ${expanded ? 'rotate-90' : ''}`} aria-hidden="true">▶</span>
          </Button>
        </TableCell>
        {cells}
      </TableRow>
      {expanded && (
        <TableRow className="border-input bg-muted/20 hover:bg-muted/20">
          <TableCell className="p-0" />
          <TableCell colSpan={colSpan - 1} className="px-3 pb-4 pt-1">
            <div id={panelId}>{expandedContent}</div>
          </TableCell>
        </TableRow>
      )}
    </>
  )
}
