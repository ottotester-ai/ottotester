/**
 * Coverage tile for requirements or defects on the variant dashboard. ONE
 * component, dimension-selected by props (label / labels / tooltip), so
 * the Requirements covered and Defects covered tiles are the same code.
 *
 * Answers "of the requirements (or defects), how many have a passing
 * test". A requirement is a part of a document marked Requirements or a
 * story from the connected issue tracker; the server counts both in one
 * rollup, so this tile never knows which source a number came from.
 *
 * The Requirements covered tile also carries a second line, "N of M
 * proposed tests scripted": every proposed test with a script, whatever document it
 * came from. That line replaced the separate Test Coverage tile, which
 * users read as a second measure of the same thing. It shows even when
 * there are no requirements yet, so an app built from guides still sees
 * its work on proposed tests.
 *
 * The empty state points to Sources, where a document can be marked
 * Requirements or Defects. The per-row breakdown lives in the gap list
 * below the row (`IssueCoverageGapList`).
 */
import { Info } from 'lucide-react'
import { Link } from 'react-router-dom'
import { badgeVariants, Card, CardContent, Tooltip } from '@/components/ui'
import { cn } from '@/lib/utils'
import { coverageTone } from '@/lib/testCoverage'
import {
  REQUIREMENTS_COVERAGE_TOOLTIP,
  REQUIREMENTS_GAP_LABELS,
  type IssueGapLabels,
} from '@/lib/issueCoverage'
import { LineSparkline, hasSparklineData } from './LineSparkline'
import type { IssueCoverageResult, IssueCoverageTrendPoint } from '@/types'

/** Under the trend line: past points use today's settings. */
const TREND_CAPTION = "Counted using today's document settings."

interface Props {
  coverage: IssueCoverageResult | undefined
  isLoading: boolean
  isError: boolean
  /** Per-finalized-run snapshots, oldest→newest — folded into the tile as
   * a one-line sparkline. Empty / single-point series render nothing. */
  trendPoints?: IssueCoverageTrendPoint[]
  /** Tile label; defaults to the requirements wording. */
  label?: string
  /** Dimension wording, used here for the empty state. */
  labels?: IssueGapLabels
  /** Tooltip copy; defaults to the requirements wording. */
  tooltip?: string
  /** Where the empty state's link goes: Sources on the Proposed tab. No
   * link is drawn without it. */
  sourcesHref?: string
  /** Proposed tests with a script, out of all active ones, for the second
   * line. Omit for a tile without that line (Defects covered). */
  ideas?: { scripted: number; total: number }
}

export function IssueCoverageCard({
  coverage,
  isLoading,
  isError,
  trendPoints,
  label = 'Requirements covered',
  labels = REQUIREMENTS_GAP_LABELS,
  tooltip = REQUIREMENTS_COVERAGE_TOOLTIP,
  sourcesHref,
  ideas,
}: Props) {
  // Shown even at "0 of 0": the line is the card's promise that work on
  // proposed tests is visible whatever else the card says.
  const ideasLine = ideas ? (
    <div className="text-xs text-muted-foreground tabular-nums">
      {ideas.scripted} of {ideas.total} proposed tests scripted
    </div>
  ) : null

  // Documents whose requirements nobody has confirmed count nowhere yet;
  // say so, or a card can read "0 of 0" over a document full of them.
  const waiting = !isLoading && !isError ? coverage?.documentsAwaitingReview ?? 0 : 0
  const waitingLine = waiting > 0 ? (
    <div className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">
      {waiting} {waiting === 1 ? 'document' : 'documents'} waiting for review.{' '}
      {sourcesHref && (
        <Link to={sourcesHref} className="font-semibold text-primary hover:underline">Review</Link>
      )}
    </div>
  ) : null

  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
            {label}
          </span>
          <Tooltip content={tooltip} triggerLabel={`About ${label}`} align="start">
            <Info className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          </Tooltip>
        </div>

        {isLoading ? (
          <div className="mt-1 text-xs text-muted-foreground">Loading…</div>
        ) : isError || !coverage ? (
          <div className="mt-1 text-xs text-muted-foreground">Couldn&apos;t load coverage.</div>
        ) : coverage.total === 0 ? (
          <div className="mt-1 space-y-2">
            <div className="text-xs text-muted-foreground">
              {labels.emptyLead}{' '}
              {sourcesHref ? (
                <Link to={sourcesHref} className="font-semibold text-primary hover:underline">
                  {labels.emptyLink}
                </Link>
              ) : labels.emptyLink}{' '}
              {labels.emptyTail}
            </div>
            {ideasLine}
          </div>
        ) : (
          <div className="mt-1.5 space-y-1">
            <div className="flex items-center gap-2">
              <span className={cn(badgeVariants({ variant: coverageTone(coverage.coveredPct) }), 'text-sm font-bold')}>
                {coverage.coveredPct}%
              </span>
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                {coverage.coveredCount} of {coverage.total}
              </span>
            </div>
            {ideasLine}
            <CoverageSparkline points={trendPoints} now={coverage.coveredPct} label={label} />
          </div>
        )}
        {waitingLine}
      </CardContent>
    </Card>
  )
}

/** The trend folded into the tile: a one-line sparkline (green) of covered
 * percent over the run snapshots, ending with a "Now" point.
 *
 * The run points are saved when a run finishes, but the headline above
 * is worked out live, so the line used to stop short of the number over
 * it. "Now" is that live number, added after the run points and never
 * written over the last one, which would credit today's coverage to an
 * earlier run. It needs at least one run point: "Now" alone is not a
 * trend. As before, a line where every point is equal is not drawn.
 *
 * The server recounts every run point with today's document kinds and
 * issue type mapping, so past points can move after a relabel. The
 * caption under the line says so. */
function CoverageSparkline({ points, now, label }: {
  points?: IssueCoverageTrendPoint[]
  now: number
  label: string
}) {
  const runs = points ?? []
  if (runs.length === 0) return null
  const values = [...runs.map((p) => p.coveredPct), now]
  const lines = [{
    values,
    className: 'stroke-green-600 dark:stroke-green-500',
    liveLast: true,
    dotClassName: 'bg-green-600 dark:bg-green-500',
  }]
  if (!hasSparklineData(lines)) return null
  const first = runs[0]
  const last = runs[runs.length - 1]
  const range = runs.length === 1
    ? `Covered over 1 run: ${first.coveredPct}%`
    : `Covered over ${runs.length} runs: ${first.coveredPct}% to ${last.coveredPct}%`
  return (
    <div className="pt-1" title={`${range}. Now: ${now}%`}>
      <LineSparkline lines={lines} ariaLabel={`${label} trend`} />
      <div className="flex justify-between gap-2 pt-0.5 text-[11px] text-muted-foreground">
        <span>{TREND_CAPTION}</span>
        <span className="font-semibold text-foreground">Now</span>
      </div>
    </div>
  )
}
