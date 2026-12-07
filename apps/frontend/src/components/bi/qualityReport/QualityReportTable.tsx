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
import { useState, type ReactNode } from 'react'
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
import { Button, SPLIT_PANEL_CLASS, useSplitDisclosure } from '@/components/ui'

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

      <div className="overflow-x-auto rounded-lg border border-input">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-muted/50">
            <tr>
              {expandable && <th className="w-8 border-b border-input" />}
              {table.getHeaderGroups()[0]?.headers.map(header => {
                const sorted = header.column.getIsSorted()
                const canSort = header.column.getCanSort()
                return (
                  <th
                    key={header.id}
                    aria-sort={canSort ? (sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none') : undefined}
                    className={`border-b border-input text-left text-[10px] font-semibold uppercase tracking-wide text-muted-foreground ${canSort ? 'p-0' : 'px-2.5 py-2'}`}
                  >
                    {canSort ? (
                      // A real button filling the cell, padding and all, so
                      // the whole header sorts and the keyboard does too.
                      // Shift still adds a column to the sort, as it did.
                      <Button
                        variant="bare"
                        type="button"
                        onPress={(e) => header.column.getToggleSortingHandler()?.(e)}
                        className="block w-full cursor-pointer select-none px-2.5 py-2 text-left uppercase hover:text-foreground"
                      >
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        <span className="ml-1 text-primary">
                          {sorted === 'asc' ? '▲' : sorted === 'desc' ? '▼' : <span className="opacity-30">↕</span>}
                        </span>
                      </Button>
                    ) : (
                      flexRender(header.column.columnDef.header, header.getContext())
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {isLoading && (
              <tr>
                <td colSpan={colSpan} className="px-3 py-10 text-center text-sm text-muted-foreground">
                  Loading…
                </td>
              </tr>
            )}
            {isError && !isLoading && (
              <tr>
                <td colSpan={colSpan} className="px-3 py-10 text-center text-sm text-red-600">
                  {errorMessage}
                </td>
              </tr>
            )}
            {!isLoading && !isError && pageRows.length === 0 && (
              <tr>
                <td colSpan={colSpan} className="px-3 py-10 text-center text-sm text-muted-foreground">
                  {emptyMessage}
                </td>
              </tr>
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
                    <td key={cell.id} className="px-2.5 py-2 align-top">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                />
              ))}
          </tbody>
        </table>
      </div>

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
  // The details are a second table row, which nothing can wrap together
  // with the arrow, so the two are linked through useSplitDisclosure.
  const details = useSplitDisclosure<HTMLTableRowElement>({
    expanded,
    onExpandedChange: (open) => { if (open !== expanded) onToggle() },
  })
  if (!expandable) {
    return <tr className="border-b border-input hover:bg-muted/40">{cells}</tr>
  }
  return (
    <>
      {/* A click anywhere on the row opens its details, as before; the
          arrow is the button the keyboard reaches, and says whether the
          details are open. A press on it stays with it. */}
      <tr onClick={onToggle} className="cursor-pointer border-b border-input hover:bg-muted/40">
        <td className="px-2 py-2 align-top text-xs text-muted-foreground">
          <Button
            ref={details.triggerRef}
            {...details.triggerProps}
            variant="bare"
            aria-label="Details"
            className="rounded-sm"
          >
            <span className={`inline-block transition-transform ${expanded ? 'rotate-90' : ''}`} aria-hidden="true">▶</span>
          </Button>
        </td>
        {cells}
      </tr>
      {/* Always in the table, empty and hidden while closed; a table row
          keeps its row role. */}
      <tr
        ref={details.panelRef}
        {...details.panelProps}
        role="row"
        className={`border-b border-input bg-muted/20 ${SPLIT_PANEL_CLASS}`}
      >
        {expanded && (
          <>
            <td />
            <td colSpan={colSpan - 1} className="px-3 pb-4 pt-1">
              {expandedContent}
            </td>
          </>
        )}
      </tr>
    </>
  )
}
