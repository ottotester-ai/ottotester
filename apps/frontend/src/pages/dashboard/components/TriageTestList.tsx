/**
 * Per-test rows for the active triage bucket.
 *
 * Each row: test name (monospace), 1-line error preview, last-12
 * sparkline, "first failed N runs ago" hint, error-type badge, and
 * a chevron. Clicking the row navigates to the run-detail where the
 * test first failed (or the latest run if no first-failure index).
 */
import { Link, useNavigate } from 'react-router-dom'
import { ChevronRight } from 'lucide-react'
import { Button, Chip } from '@/components/ui'
import { Sparkline } from './Sparkline'
import { cn } from '@/lib/utils'
import type {
  TriageEntry,
  TriageBucketMeta,
  TriageBucketKey,
} from '@/types'

interface TriageTestListProps {
  entries: TriageEntry[]
  meta: TriageBucketMeta
  bucket: TriageBucketKey
  isLoading: boolean
  error: Error | null
  onLoadMore: () => void
  /** Build the link target for a test's first-failed run. Returns
   * null when there's no anchor run to link to (test currently
   * passing + never failed in window). */
  buildTestHref: (entry: TriageEntry) => string | null
  /** Build the run-detail link target for any run, used by the
   * Sparkline to make per-run cells clickable. */
  buildRunHref: (runId: string) => string
  /** Case-insensitive substring filter on the test name. Filters the
   * loaded rows only — "Load more" pulls in more of the bucket to
   * search across. */
  nameFilter?: string
}

function emptyMessage(bucket: TriageBucketKey): string {
  switch (bucket) {
    case 'newFailures':
      return 'No new failures in this window.'
    case 'persistentFailures':
      return 'No persistent failures — tests would land here after failing in ≥2 consecutive runs.'
    case 'flaky':
      return 'No flaky tests detected over the trailing window.'
    case 'skipped':
      return 'No tests skipped in the latest run.'
    case 'resolved':
      return 'No tests have transitioned to Resolved yet (needs 3 consecutive passes after Persistent).'
    case 'all':
      return 'No tests in window.'
  }
}

export function TriageTestList({
  entries,
  meta,
  bucket,
  isLoading,
  error,
  onLoadMore,
  buildTestHref,
  buildRunHref,
  nameFilter,
}: TriageTestListProps) {
  const navigate = useNavigate()

  // The name filter narrows the *loaded* rows only — "Load more" pulls
  // in more of the bucket, which then also get filtered.
  const filter = nameFilter?.trim().toLowerCase() ?? ''
  const displayed = filter
    ? entries.filter((e) => e.testName.toLowerCase().includes(filter))
    : entries
  // The filter excluded every loaded row, but the bucket itself isn't
  // empty — render a notice AND keep "Load more" available below, so
  // the user can act on the notice's own advice.
  const filterExcludedAll =
    filter !== '' && entries.length > 0 && displayed.length === 0
  const filterSummary =
    filter !== '' && displayed.length > 0
      ? `${displayed.length} of ${entries.length} loaded ${
          entries.length === 1 ? 'test' : 'tests'
        } match "${nameFilter}"`
      : null

  // Truly-empty bucket — nothing loaded at all (not a filter artifact).
  if (entries.length === 0 && !isLoading) {
    return (
      <div className="rounded-lg border border-dashed bg-muted/20 p-6 text-center text-sm text-muted-foreground">
        {emptyMessage(bucket)}
      </div>
    )
  }
  return (
    <div className="space-y-1">
      {filterSummary && (
        <p className="px-1 text-xs text-muted-foreground">{filterSummary}</p>
      )}
      {filterExcludedAll && (
        <div className="rounded-lg border border-dashed bg-muted/20 p-6 text-center text-sm text-muted-foreground">
          {meta.nextCursor
            ? `No loaded tests match "${nameFilter}" — Load more to widen the search.`
            : `No tests match "${nameFilter}".`}
        </div>
      )}
      {displayed.map((entry, i) => {
        const href = buildTestHref(entry)
        return (
          <TriageRow
            key={`${entry.testCaseId ?? entry.testName}-${i}`}
            entry={entry}
            href={href}
            onCellSelect={(runId) => navigate(buildRunHref(runId))}
          />
        )
      })}
      {error && (
        <div className="text-xs text-destructive py-2">
          Failed to load more: {error.message}
        </div>
      )}
      {meta.nextCursor && (
        <div className="flex justify-center pt-2">
          <Button
            variant="outline"
            size="sm"
            onPress={onLoadMore}
            disabled={isLoading}
          >
            {isLoading ? 'Loading…' : `Load more (${meta.total - entries.length} remaining)`}
          </Button>
        </div>
      )}
    </div>
  )
}

interface TriageRowProps {
  entry: TriageEntry
  href: string | null
  onCellSelect: (runId: string) => void
}

function TriageRow({ entry, href, onCellSelect }: TriageRowProps) {
  // The test's name is the row's link, stretched over the whole row by
  // its ::after, so a click anywhere opens the test. The sparkline's
  // cells sit above it: a link can't hold buttons, and a cell's press
  // opens its own run.
  return (
    <div
      className={cn(
        'relative flex items-center gap-3 px-3 py-2.5 rounded-lg border bg-card transition-colors',
        href && 'hover:bg-muted/50 hover:border-primary/40 cursor-pointer',
      )}
    >
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          {href ? (
            <Link
              to={href}
              className="font-mono text-sm truncate rounded-sm outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
              title={entry.testName}
            >
              {entry.testName}
            </Link>
          ) : (
            <span className="font-mono text-sm truncate" title={entry.testName}>
              {entry.testName}
            </span>
          )}
          {entry.errorType && (
            <Chip className="text-[10px] px-1.5 py-0 shrink-0 hover:bg-transparent">
              {entry.errorType}
            </Chip>
          )}
          {entry.scriptRewrites && entry.scriptRewrites > 1 && (
            <Chip className="text-[10px] px-1.5 py-0 shrink-0 hover:bg-transparent" title="Healer rewrote the script">
              {entry.scriptRewrites}× rewrites
            </Chip>
          )}
        </div>
        {entry.errorPreview && (
          <p
            className="text-xs text-muted-foreground truncate mt-0.5"
            title={entry.errorPreview}
          >
            {entry.errorPreview}
          </p>
        )}
        <div className="flex items-center gap-3 mt-1 text-[11px] text-muted-foreground">
          {entry.firstFailedRunIndex !== undefined && (
            <span>
              first failed {entry.firstFailedRunIndex === 0
                ? 'this run'
                : `${entry.firstFailedRunIndex} run${entry.firstFailedRunIndex === 1 ? '' : 's'} ago`}
            </span>
          )}
          {entry.streakLength > 0 && (
            <span>{entry.streakLength}× streak</span>
          )}
          {entry.flakeRate !== undefined && (
            <span>{Math.round(entry.flakeRate * 100)}% flake rate</span>
          )}
        </div>
      </div>
      <Sparkline
        outcomes={entry.last12Outcomes}
        runIds={entry.last12RunIds}
        onCellSelect={onCellSelect}
        // Above the row's link, but only the run cells take a click; an
        // empty slot lets it through to the link.
        className="relative z-10 shrink-0 pointer-events-none"
      />
      <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
    </div>
  )
}
