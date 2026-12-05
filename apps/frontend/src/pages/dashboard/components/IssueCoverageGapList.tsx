/**
 * Coverage gap list for requirements or defects on the variant dashboard.
 * ONE component, dimension-selected by a `labels` set, so the two gap
 * lists are the same code.
 *
 * The actionable half of coverage: every requirement (or defect) that
 * lacks a passing test, worst gaps first (the server sorts no-test →
 * failing → has-candidate). A row is either a part of a document marked
 * Requirements (or Defects) or an issue from the connected tracker, and
 * names its source: the document's file name, or the issue key. Each
 * row says how many of its proposed tests have a script, or that none
 * is proposed yet.
 *
 * A part a re-read no longer found, kept because proposed tests still
 * point at it, carries a "No longer in the document" marker.
 *
 * Clicking a row opens the Proposed tab filtered to that row's proposed
 * tests, for document parts and issues alike.
 *
 * Covered rows are left out: the header names the gap. When everything is
 * covered, a success line stands in. When there is nothing of this kind
 * yet, the tile carries that message and this list renders nothing.
 */
import { Link } from 'react-router-dom'
import { badgeVariants } from '@/components/ui'
import { cn } from '@/lib/utils'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import {
  gapRowCountLabel,
  gapRowStateLabel,
  gapRowStateTone,
  isUncovered,
  type IssueGapLabels,
} from '@/lib/issueCoverage'
import type { IssueCoverageResult, IssueCoverageRow } from '@/types'

interface Props {
  coverage: IssueCoverageResult | undefined
  isLoading: boolean
  isError: boolean
  /** Dimension-specific wording (requirements vs defects). */
  labels: IssueGapLabels
  /** Where a row's click goes: the Proposed tab filtered to its test
   * ideas. Rows are not links without it. */
  ideasHref?: (row: IssueCoverageRow) => string
}

const ROW_GRID =
  'grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,200px)_minmax(0,1fr)_auto_auto] gap-x-3 gap-y-1 items-center px-3.5 py-2 border-b last:border-b-0 text-sm'

export function IssueCoverageGapList({ coverage, isLoading, isError, labels, ideasHref }: Props) {
  if (isLoading) {
    return <p className="text-sm text-muted-foreground">{labels.loading}</p>
  }
  if (isError || !coverage) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
        {labels.loadError}
      </div>
    )
  }
  // Nothing of this kind yet: the tile already says so.
  if (coverage.total === 0) return null

  const uncovered = coverage.byIssue.filter((i) => isUncovered(i.state))

  return (
    <div className="rounded-lg border overflow-hidden">
      <div className="flex items-center gap-2 px-3.5 py-2.5 bg-muted/40 border-b text-xs font-semibold">
        <span>{labels.title}</span>
        <span className="ml-auto font-normal text-muted-foreground tabular-nums">
          {uncovered.length} of {coverage.total} uncovered
        </span>
      </div>

      {uncovered.length === 0 ? (
        <div className="px-3.5 py-3 text-sm text-muted-foreground">{labels.allCovered}</div>
      ) : (
        <div className="max-h-[420px] overflow-y-auto">
          {uncovered.map((row) => {
            const content = <GapRowContent row={row} />
            const key = row.source === 'document' ? `doc:${row.documentId}:${row.partId}` : `issue:${row.externalId}`
            return ideasHref ? (
              <Link
                key={key}
                to={ideasHref(row)}
                className={cn(ROW_GRID, 'hover:bg-muted/50 focus-visible:bg-muted/50 outline-none')}
                title="Open its proposed tests"
              >
                {content}
              </Link>
            ) : (
              <div key={key} className={ROW_GRID}>{content}</div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** "Oct 12" for the missing-part tooltip, the day in `tz`. */
function shortDate(iso: string, tz: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: tz })
}

function GapRowContent({ row }: { row: IssueCoverageRow }) {
  const tz = useUserTimezone()
  const isDoc = row.source === 'document'
  const title = isDoc ? row.partTitle : row.summary
  const missingAt = isDoc ? row.missingFromSourceAt : undefined
  return (
    <>
      <span className="col-span-2 sm:col-span-1 inline-flex items-center gap-1.5 min-w-0 text-[11.5px] text-muted-foreground">
        <span
          className={cn(
            'flex-none rounded-[3px] px-1 text-[8px] font-bold leading-4 text-white',
            isDoc ? 'bg-blue-600 dark:bg-blue-400' : 'bg-[#0052cc] dark:bg-[#4c9aff]',
          )}
        >
          {/* The tracker's own name is data from the row, never spelled
              here, so another tracker needs no change to this screen. */}
          {isDoc ? 'DOC' : (row.provider || 'issue').toUpperCase()}
        </span>
        {isDoc ? (
          <span className="truncate" title={row.documentFilename}>{row.documentFilename}</span>
        ) : (
          <span className="truncate font-mono font-bold text-[#0052cc] dark:text-[#4c9aff]" title={row.displayKey}>
            {row.displayKey}
          </span>
        )}
      </span>
      <span className="min-w-0 truncate" title={title}>
        {title}
        {missingAt !== undefined && (
          <span
            className={cn(badgeVariants({ variant: 'statusOff' }), 'ml-1.5 text-[10px]')}
            title={`Reading the document again on ${shortDate(missingAt, tz)} didn't produce this part. Its tests still count.`}
          >
            No longer in the document
          </span>
        )}
      </span>
      <span className="hidden sm:inline text-[11.5px] text-muted-foreground whitespace-nowrap tabular-nums">
        {gapRowCountLabel(row)}
      </span>
      <span className={cn(badgeVariants({ variant: gapRowStateTone(row) }), 'justify-self-start text-[10px]')}>
        {gapRowStateLabel(row)}
      </span>
    </>
  )
}
