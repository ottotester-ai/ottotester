/**
 * Grid-of-dots trend chart — one cell per run, color by outcome,
 * time on x-axis (newest-last so the latest run is rightmost,
 * matching the customer's natural reading order).
 *
 * Hand-rolled HTML+CSS rather than ECharts. For 30–200 cells this
 * is cheaper and gives us pixel-precise control over the click
 * target and selected-state outline. Each cell is a button that
 * navigates to the run-detail route.
 *
 * Color semantics:
 *   - "pass" (no failures): success green
 *   - "partial fail": destructive red — at least one failure
 *   - "partial flaky": warning yellow — some passed-after-retry
 *   - "skip": muted gray — only skipped (rare; usually means the
 *     run was canceled mid-execution or the suite was empty)
 */
import { Link } from 'react-router-dom'
import { cn } from '@/lib/utils'
import { formatRelativeTime, formatDuration } from '@/lib/utils'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import type { TrendsRunEntry } from '@/types'

interface RunOutcomeGridProps {
  /** API contract: newest-first. The component reverses for display. */
  runs: TrendsRunEntry[]
  /** Currently-selected run gets an outline + ring. */
  selectedRunId?: string
  /** Build the link target — caller supplies the workspace+variant. */
  buildRunHref: (runId: string) => string
  className?: string
}

type Outcome = 'pass' | 'fail' | 'flaky' | 'skip'

function outcomeFor(run: TrendsRunEntry): Outcome {
  if (run.failed > 0) return 'fail'
  if (run.flaky > 0) return 'flaky'
  if (run.totalTests === 0 || run.passed === 0) return 'skip'
  return 'pass'
}

function outcomeClass(o: Outcome): string {
  switch (o) {
    case 'pass':
      return 'bg-success hover:bg-success/80'
    case 'fail':
      return 'bg-destructive hover:bg-destructive/80'
    case 'flaky':
      return 'bg-warning hover:bg-warning/80'
    case 'skip':
      return 'bg-muted-foreground/30 hover:bg-muted-foreground/40'
  }
}

export function RunOutcomeGrid({
  runs,
  selectedRunId,
  buildRunHref,
  className,
}: RunOutcomeGridProps) {
  const tz = useUserTimezone()
  if (runs.length === 0) {
    return (
      <div
        className={cn(
          'rounded-lg border border-dashed bg-muted/20 p-6 text-center text-sm text-muted-foreground',
          className,
        )}
      >
        No runs in this window yet.
      </div>
    )
  }
  // API: newest-first. UI: time flows left → right (oldest left).
  const oldestFirst = [...runs].reverse()
  return (
    <div
      className={cn(
        'flex flex-wrap gap-1 p-3 rounded-lg border bg-card',
        className,
      )}
      role="list"
      aria-label="Run outcomes over time"
    >
      {oldestFirst.map((run) => {
        const o = outcomeFor(run)
        const isSelected = run.runId === selectedRunId
        const tooltip = `${o.toUpperCase()} · ${run.passed}/${run.totalTests} passed · ${formatDuration(run.durationMs)} · ${formatRelativeTime(new Date(run.createdAt), tz)}`
        return (
          <Link
            key={run.runId}
            to={buildRunHref(run.runId)}
            role="listitem"
            aria-label={tooltip}
            title={tooltip}
            data-run-id={run.runId}
            data-selected={isSelected || undefined}
            className={cn(
              'h-5 w-5 rounded-sm transition-colors',
              outcomeClass(o),
              isSelected && 'ring-2 ring-primary ring-offset-2 ring-offset-card',
            )}
          />
        )
      })}
    </div>
  )
}
