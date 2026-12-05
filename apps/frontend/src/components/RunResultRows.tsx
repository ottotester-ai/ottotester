/**
 * RunResultRows — the per-test outcome list for a run.
 *
 * One row per test: status icon, name, duration. A failed test also shows
 * why, the first two lines of its error, with the whole text on hover, so a
 * data row's failure can be read without opening its report. Extracted so the
 * live-run card and the past-run detail pane render the SAME rows from one
 * place — the card gained these rows later, and a second copy of the markup
 * would drift from the pane's. Presentational only; the caller owns where it
 * sits and what heading (if any) precedes it. Renders nothing when the run has
 * no results yet, so it is safe to drop into a card while a run is still going.
 *
 * A test whose cleanup of what it created couldn't be confirmed gets a note
 * under its line naming what to check, in amber. Its icon and result don't
 * change.
 *
 * A test that ran in an own copy of a chain (ADR 0041) gets one small label
 * per run under its line, such as "Shared: passed" and "For “Terminate an
 * employee”: failed", in the order the server saved them. The row's icon
 * and result are still the server's aggregate, so the test counts once.
 */
import { AlertTriangle, CheckCircle2, XCircle, Clock } from 'lucide-react'
import { formatDuration } from '@/lib/utils'
import { checkRemovedHover, checkRemovedNote, unconfirmedRecords } from '@/lib/cleanupWarning'
import type { TestCopyOutcome, TestExecutionStatus, TestRun } from '@/types'

/** A run/test status → its icon. Exported so the Runs page's run-list and the
 * rows here read a status the same way, from one definition. Unknown/other
 * statuses fall through to a muted clock. */
export function statusIcon(status: string) {
  switch (status) {
    case 'passed': return <CheckCircle2 className="h-4 w-4 text-success" />
    case 'failed': return <XCircle className="h-4 w-4 text-destructive" />
    case 'running': return <Clock className="h-4 w-4 text-primary animate-pulse" />
    default: return <Clock className="h-4 w-4 text-muted-foreground" />
  }
}

/** A copy's result in a label's words. Every skipped copy reads "didn't
 * run": the server saves a copy that never started and one that waited on
 * a failed test alike, as skipped, and the reason is in the detailed
 * results. */
const COPY_RESULT_WORDS: Record<TestExecutionStatus, string> = {
  passed: 'passed',
  failed: 'failed',
  skipped: "didn't run",
  timedOut: 'timed out',
  interrupted: 'interrupted',
}

/** A label's colors: green for passed, red for any failure, muted for a
 * run that didn't happen. */
function copyLabelClass(status: TestExecutionStatus): string {
  if (status === 'passed') return 'bg-success/10 text-success border-success/25'
  if (status === 'skipped') return 'bg-muted text-muted-foreground border-border'
  return 'bg-destructive/10 text-destructive border-destructive/25'
}

/** One run's label: which run, then its result. The run is named as the
 * server's `copyLabel` names it: "Shared", "Its own copy" for the test the
 * copy is for, or "For “<test>”" for a copy made for another test. */
export function copyRunLabel(outcome: TestCopyOutcome, testName: string): string {
  const forName = outcome.copyFor || outcome.copy
  const run = outcome.copy === undefined ? 'Shared' : forName === testName ? 'Its own copy' : `For “${forName}”`
  return `${run}: ${COPY_RESULT_WORDS[outcome.status] ?? outcome.status}`
}

export function RunResultRows({ results }: { results: TestRun['results'] }) {
  if (!results || results.length === 0) return null
  return (
    <div className="space-y-1">
      {results.map((result) => {
        const records = unconfirmedRecords(result)
        const error = result.status === 'failed' ? result.error?.trim() : undefined
        // Playwright puts a blank line after an error's first line, so the
        // two lines shown skip blank ones: "…failed" and then "Locator: …".
        const shown = error?.split('\n').filter(line => line.trim()).join('\n')
        return (
          <div key={result.id} className="border rounded-lg p-2.5 min-w-0" title={error || undefined}>
            <div className="flex items-center gap-2">
              {statusIcon(result.status)}
              <span className="flex-1 text-left text-sm">{result.name}</span>
              <span className="text-xs text-muted-foreground">{formatDuration(result.duration)}</span>
            </div>
            {shown && (
              <p className="mt-1.5 ml-6 font-mono text-[11.5px] leading-[1.45] text-destructive whitespace-pre-line line-clamp-2 [overflow-wrap:anywhere] cursor-help">
                {shown}
              </p>
            )}
            {result.copies && result.copies.length > 0 && (
              <div className="mt-1.5 ml-6 flex flex-wrap gap-1.5">
                {result.copies.map((outcome) => {
                  const label = copyRunLabel(outcome, result.name)
                  return (
                    <span
                      key={outcome.copy ?? ''}
                      title={label}
                      className={`max-w-full truncate rounded-md border px-2 py-px text-[11.5px] ${copyLabelClass(outcome.status)}`}
                    >
                      {label}
                    </span>
                  )
                })}
              </div>
            )}
            {records.length > 0 && (
              <p className="mt-1.5 ml-6 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-1.5" title={checkRemovedHover(records)}>
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{checkRemovedNote(records)}</span>
              </p>
            )}
          </div>
        )
      })}
    </div>
  )
}
