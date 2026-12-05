/**
 * A run's outcome as four numbers, and a fifth when tests were not written.
 *
 * Extracted because two places on the Runs page now show it: the live card,
 * counting as tests land, and the detail pane for the selected run. Those are
 * the same four figures about the same run, a few hundred pixels apart, so
 * they cannot be allowed to disagree about what "skipped" means or which
 * color "failed" is.
 *
 * The figures count tests only. A sign-in or setup step that failed is
 * counted apart, so on its own the grid would show "0 failed" for a run
 * whose sign-in failed. A line under the grid says so, in the same words
 * the run alerts use (`setupFailedSentence`).
 *
 * Tests the generator was asked for and could not write never ran, so the
 * four numbers leave them out, and a run that lost one would read "4 of 4
 * passed". A fifth tile, Not written, counts them. It is shown only when
 * above 0, and it is not a failure (`runSummaryHasFailure` leaves it out).
 *
 * When a test's cleanup of what it created couldn't be confirmed, a line
 * in amber says how many tests may have left data. The numbers above it
 * don't change: a passed test whose cleanup wasn't confirmed is passed.
 *
 * Deliberately NOT shared with the print layout or the detailed-results view,
 * which render the same numbers under print constraints. One component across
 * both would need branching that neither call site wants.
 */
import { AlertTriangle } from 'lucide-react'
import { generationFailedSentence, setupFailedSentence } from '@ottotester/shared-types'
import { leftDataLine, leftDataLineHover, testsThatMayHaveLeftData } from '@/lib/cleanupWarning'
import type { TestRun } from '@/types'

export interface RunSummaryStatsProps {
  summary: NonNullable<TestRun['summary']>
  /** The run's results, for the line about data a test may have left. */
  results?: TestRun['results']
  /** Tests that left a record but have no result row, named in the line. */
  withoutResult?: TestRun['cleanupWithoutResult']
}

export function RunSummaryStats({ summary, results, withoutResult }: RunSummaryStatsProps) {
  const setup = setupFailedSentence(summary.setupFailed)
  const leftData = testsThatMayHaveLeftData(results, withoutResult)
  const notWritten = summary.generationFailed ?? 0
  return (
    <div className="space-y-2">
      <div className={`grid ${notWritten > 0 ? 'grid-cols-5' : 'grid-cols-4'} gap-3`}>
        <div className="text-center p-2.5 rounded-lg bg-muted">
          <div className="text-xl font-bold">{summary.total}</div>
          <div className="text-[10px] text-muted-foreground">Total</div>
        </div>
        <div className="text-center p-2.5 rounded-lg bg-success/10">
          <div className="text-xl font-bold text-success">{summary.passed}</div>
          <div className="text-[10px] text-success">Passed</div>
        </div>
        <div className="text-center p-2.5 rounded-lg bg-destructive/10">
          <div className="text-xl font-bold text-destructive">{summary.failed}</div>
          <div className="text-[10px] text-destructive">Failed</div>
        </div>
        <div className="text-center p-2.5 rounded-lg bg-muted">
          <div className="text-xl font-bold">{summary.skipped}</div>
          <div className="text-[10px] text-muted-foreground">Skipped</div>
        </div>
        {notWritten > 0 && (
          <div className="text-center p-2.5 rounded-lg bg-amber-500/10" title={generationFailedSentence(notWritten) ?? undefined}>
            <div className="text-xl font-bold text-amber-600 dark:text-amber-400">{notWritten}</div>
            <div className="text-[10px] text-amber-600 dark:text-amber-400">Not written</div>
          </div>
        )}
      </div>
      {setup && <p className="text-xs text-destructive">{setup}</p>}
      {leftData > 0 && (
        <p className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1.5" title={leftDataLineHover(leftData, results, withoutResult)}>
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {leftDataLine(leftData)}
        </p>
      )}
    </div>
  )
}
