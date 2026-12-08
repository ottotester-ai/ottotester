/**
 * Table — the one table. Built on React Aria Components (`Table`,
 * `TableHeader`, `Column`, `TableBody`, `Row`, `Cell`), so a table is a
 * grid: Tab reaches it, the arrow keys move between cells and column
 * heads, and a screen reader hears its rows, columns and sort.
 *
 * Screens write it as before: `Table` > `TableHeader` > `TableRow` >
 * `TableHead`, and `TableBody` > `TableRow` > `TableCell`. Inside
 * `TableHeader`, `TableRow` only groups the heads.
 *
 * - **Name it.** `aria-label` (or `aria-labelledby`) says what the table
 *   holds.
 * - **Sorting** stays the screen's own: the header shows it and calls the
 *   screen's sort code, so a server-side sort or a second column added
 *   with Shift keep working. Give `Table` `sort` (the sorted column's `id`
 *   and its direction) and `onSort`, and each sortable `TableHead` an `id`
 *   and `sortable`. A head reports its direction to a screen reader
 *   (`aria-sort`), and Enter, Space or a click sorts it. A head's children
 *   may be a function of its direction, to draw the screen's own arrow.
 *   Leave a column unsortable when its values don't order (actions, free
 *   text).
 * - **A row's own action** is `onAction` on `TableRow`: a click anywhere on
 *   it, or Enter on it, runs it. A button or link inside the row keeps its
 *   press to itself.
 * - **A cell's or head's hover text** is `title`, set on the element
 *   itself, since React Aria drops it.
 * - **A checkbox in a head** (select all) is the screen's own, not React
 *   Aria's row selection.
 * - **Details under a row:** `useRowDetails` gives the Show/Hide button and
 *   the details panel their links; the details go in a row shown while open.
 * - **One column is the row's name** (`isRowHeader` on its `TableHead`);
 *   without one, the first column is.
 */
import * as React from 'react'
import {
  Cell as AriaCell,
  CheckboxContext,
  Column as AriaColumn,
  Row as AriaRow,
  Table as AriaTable,
  TableBody as AriaTableBody,
  TableHeader as AriaTableHeader,
  type ColumnRenderProps,
  type SortDescriptor,
} from 'react-aria-components'
import { cn } from '@/lib/utils'

/** The sorted column, by its `TableHead` `id`, and which way. */
export interface TableSort {
  column: string
  direction: 'ascending' | 'descending'
}

export interface TableProps {
  children: React.ReactNode
  className?: string
  /** Classes for the scrolling box around the table. */
  containerClassName?: string
  'aria-label'?: string
  'aria-labelledby'?: string
  'data-testid'?: string
  /** The sorted column, if any. */
  sort?: TableSort
  /** A sortable head was pressed. `shiftKey` says whether Shift was held,
   * for a screen that adds a second sort column with it. */
  onSort?: (column: string, options: { shiftKey: boolean }) => void
}

/** Whether a `TableRow` is in the header, where it only groups heads. */
const InHeader = React.createContext(false)

function Table({ children, className, containerClassName, sort, onSort, ...rest }: TableProps) {
  // React Aria reports a sort without the event, so Shift is read here,
  // from the press that led to it.
  const shift = React.useRef(false)
  const note = (e: { shiftKey: boolean }) => { shift.current = e.shiftKey }
  const descriptor: SortDescriptor | undefined = sort ? { column: sort.column, direction: sort.direction } : undefined
  const keep = useKeepSidewaysScroll()
  return (
    <div
      ref={keep.boxRef}
      className={cn('relative w-full overflow-auto', containerClassName)}
      onPointerDownCapture={note}
      onKeyDownCapture={note}
      onFocusCapture={keep.onFocusCapture}
    >
      <AriaTable
        aria-label={rest['aria-label']}
        aria-labelledby={rest['aria-labelledby']}
        data-testid={rest['data-testid']}
        className={cn('w-full caption-bottom text-sm', className)}
        sortDescriptor={descriptor}
        onSortChange={onSort ? (d) => onSort(String(d.column), { shiftKey: shift.current }) : undefined}
      >
        {children}
      </AriaTable>
    </div>
  )
}

/**
 * Keeps a table from scrolling sideways when focus lands on a cell or head
 * that was already in view. React Aria, when a focus moves the page at all
 * (Tab into a table below the window, or an arrow key down a long one),
 * centers the whole table sideways before showing the cell or row, which
 * can hide the start of a wide table's first column. So the box's sideways
 * scroll from before the focus is noted, and once React Aria has scrolled,
 * put back for a row, or for a cell or head that shows fully there too.
 *
 * Not dead code. The centering is React Aria's `scrollIntoViewport`: when
 * its own scroll moves the focused element at all, it calls
 * `scrollIntoView({ block: 'center', inline: 'center' })` on the whole
 * table first. Without this, tabbing into a 14-column table that starts
 * below the window shifted it 997px sideways in Chromium; with it, 0.
 * Main's plain `<table>` never scrolled sideways. jsdom does no layout, so
 * only a browser shows it.
 */
function useKeepSidewaysScroll() {
  const boxRef = React.useRef<HTMLDivElement>(null)
  const pending = React.useRef<{ left: number } | null>(null)
  // The frame and the timer the check waits on, so a table that goes away
  // first can cancel them: one that ran after its page was gone would read
  // a page that no longer exists.
  const frame = React.useRef<number | null>(null)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  React.useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    if (timer.current !== null) clearTimeout(timer.current)
    frame.current = null
    timer.current = null
    pending.current = null
  }, [])
  const onFocusCapture = React.useCallback(() => {
    const box = boxRef.current
    if (!box || pending.current) return
    pending.current = { left: box.scrollLeft }
    const restore = () => {
      const p = pending.current
      if (!p || !box.isConnected) return
      const found = box.ownerDocument.activeElement
      // An element, checked through the box rather than the window's
      // `HTMLElement`, which a page that is going away may no longer have.
      if (!found || found.nodeType !== box.ELEMENT_NODE || !box.contains(found)) return
      const el = found as HTMLElement
      const shift = box.scrollLeft - p.left
      if (shift === 0) return
      // A whole row is wider than the box anyway; scrolling sideways
      // doesn't show it any better.
      if (el.getAttribute('role') === 'row') {
        box.scrollLeft = p.left
        return
      }
      const b = box.getBoundingClientRect()
      const r = el.getBoundingClientRect()
      // Where the element would be with the old scroll put back.
      if (r.left + shift >= b.left && r.right + shift <= b.right) box.scrollLeft = p.left
    }
    // React Aria scrolls in an effect after the focus; check after it.
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      restore()
      timer.current = setTimeout(() => {
        timer.current = null
        restore()
        pending.current = null
      }, 50)
    })
  }, [])
  return { boxRef, onFocusCapture }
}

function TableHeader({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <InHeader.Provider value={true}>
      <AriaTableHeader className={cn('border-b', className)}>{withRowHeader(children)}</AriaTableHeader>
    </InHeader.Provider>
  )
}

/** The heads, out of the `TableRow` that groups them, with the first one
 * marked as the row's name when the screen marked none. */
function withRowHeader(children: React.ReactNode): React.ReactNode {
  const heads: React.ReactNode[] = []
  const collect = (node: React.ReactNode) => {
    // toArray gives each head a key, as the list React Aria gets needs.
    React.Children.toArray(node).forEach((child) => {
      if (!React.isValidElement(child)) return
      if (child.type === TableRow || child.type === React.Fragment) {
        collect((child.props as { children?: React.ReactNode }).children)
      } else heads.push(child)
    })
  }
  collect(children)
  const marked = heads.some((h) => React.isValidElement(h) && (h.props as TableHeadProps).isRowHeader)
  if (marked) return heads
  let done = false
  return heads.map((h) => {
    if (done || !React.isValidElement(h) || h.type !== TableHead) return h
    done = true
    return React.cloneElement(h as React.ReactElement<TableHeadProps>, { isRowHeader: true })
  })
}

function TableBody({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <InHeader.Provider value={false}>
      <AriaTableBody className={cn('[&>tr:last-child]:border-0', className)}>{children}</AriaTableBody>
    </InHeader.Provider>
  )
}

export interface TableRowProps {
  children: React.ReactNode
  className?: string
  id?: string
  /** The row's own action: a click on it, or Enter on it. */
  onAction?: () => void
  'data-testid'?: string
}

function TableRow({ children, className, id, onAction, ...rest }: TableRowProps) {
  const inHeader = React.useContext(InHeader)
  if (inHeader) return <>{children}</>
  return (
    <AriaRow
      id={id}
      onAction={onAction}
      data-testid={rest['data-testid']}
      className={cn(
        'border-b transition-colors hover:bg-muted/50 outline-hidden data-[focus-visible]:outline-2 data-[focus-visible]:-outline-offset-2 data-[focus-visible]:outline-ring',
        onAction && 'cursor-pointer',
        className,
      )}
    >
      {children}
    </AriaRow>
  )
}

export interface TableHeadProps {
  children?: React.ReactNode | ((state: { sortDirection?: 'ascending' | 'descending' }) => React.ReactNode)
  className?: string
  /** The column's id: what `sort.column` and `onSort` name. */
  id?: string
  /** Pressing the head sorts by it. Needs `id`. */
  sortable?: boolean
  /** This column names its row for a screen reader. */
  isRowHeader?: boolean
  /** A name for a head that shows none (an actions column). */
  'aria-label'?: string
  /** Hover text, set on the head itself. */
  title?: string
  colSpan?: number
}

function TableHead({ children, className, id, sortable, isRowHeader, title, ...rest }: TableHeadProps) {
  const ref = useTitle<HTMLTableCellElement>(title)
  return (
    <AriaColumn
      ref={ref}
      id={id}
      allowsSorting={sortable}
      isRowHeader={isRowHeader}
      aria-label={rest['aria-label']}
      className={({ allowsSorting }: ColumnRenderProps) => cn(
        'h-10 px-2 text-left align-middle font-medium text-muted-foreground outline-hidden',
        'data-[focus-visible]:outline-2 data-[focus-visible]:-outline-offset-2 data-[focus-visible]:outline-ring',
        allowsSorting && 'cursor-pointer select-none hover:text-foreground',
        className,
      )}
    >
      {({ sortDirection }: ColumnRenderProps) => (
        // React Aria's header offers a checkbox the job of selecting every
        // row, and a checkbox without that job throws. These tables do their
        // own selecting, so a head's checkbox keeps its own job.
        <CheckboxContext.Provider value={null}>
          {typeof children === 'function' ? children({ sortDirection }) : children}
        </CheckboxContext.Provider>
      )}
    </AriaColumn>
  )
}

export interface TableCellProps {
  children?: React.ReactNode
  className?: string
  colSpan?: number
  /** Hover text, set on the cell itself. */
  title?: string
  id?: string
}

function TableCell({ children, className, colSpan, title, id }: TableCellProps) {
  const ref = useTitle<HTMLTableCellElement>(title)
  return (
    <AriaCell
      ref={ref}
      id={id}
      colSpan={colSpan}
      className={cn(
        'p-2 align-middle outline-hidden data-[focus-visible]:outline-2 data-[focus-visible]:-outline-offset-2 data-[focus-visible]:outline-ring',
        className,
      )}
    >
      {children}
    </AriaCell>
  )
}

/** A ref that sets `title` on the element once React Aria attaches it,
 * and again when the text changes; React Aria drops a `title` prop. */
function useTitle<T extends HTMLElement>(title: string | undefined) {
  return React.useCallback((el: T | null) => {
    if (!el) return
    if (title) el.setAttribute('title', title)
    else el.removeAttribute('title')
  }, [title])
}

/**
 * A row's Show/Hide button and the details shown under it, in a row that
 * exists only while open. Spread `triggerProps` on the shared `Button` and
 * `panelProps` on the element holding the details. The button says whether
 * the details are open (`aria-expanded`) and, while they're there, names
 * them (`aria-controls`), so it never points at something missing.
 */
function useRowDetails({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const panelId = React.useId()
  return {
    triggerProps: {
      type: 'button' as const,
      'aria-expanded': expanded,
      'aria-controls': expanded ? panelId : undefined,
      onPress: onToggle,
    },
    panelProps: { id: panelId },
  }
}

/** A sortable head's label with ` ▲` or ` ▼` after it while it's the
 * sorted column: pass as the `TableHead`'s children. */
function withSortArrow(label: string) {
  return ({ sortDirection }: { sortDirection?: 'ascending' | 'descending' }) =>
    `${label}${sortDirection ? (sortDirection === 'ascending' ? ' ▲' : ' ▼') : ''}`
}

export { Table, TableHeader, TableBody, TableHead, TableRow, TableCell, useRowDetails, withSortArrow }
