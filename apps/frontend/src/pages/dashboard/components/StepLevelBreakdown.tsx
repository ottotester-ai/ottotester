/**
 * Step-level test breakdown stub.
 *
 * The /failure-summary endpoint doesn't return TestExecution.steps,
 * so the full nested-step rendering (parentStepIndex tree, durations,
 * pass/fail icons, error message + call log on the failing step) is
 * deferred to a follow-up. This stub renders a clear placeholder.
 *
 * Implementation plan for the follow-up:
 *   1. Add `GET /api/runs/:runId/executions/:execId/steps` to the
 *      reporting API.
 *   2. Add `useExecutionSteps` here.
 *   3. Render the nested step list using parentStepIndex, with
 *      links to trace + screenshot artifacts (TestExecution.artifacts).
 */
import { Card, CardContent } from '@/components/ui'
import { Layers } from 'lucide-react'
import type { FailureSummaryCategory, FailureSummaryTest } from '@/types'

interface StepLevelBreakdownProps {
  /** When set, restrict to this category's tests. */
  categoryFilter?: FailureSummaryCategory | null
  /** Sample failing tests already surfaced in the category panel. */
  tests: FailureSummaryTest[]
}

export function StepLevelBreakdown({
  categoryFilter,
  tests,
}: StepLevelBreakdownProps) {
  if (tests.length === 0) {
    return null
  }
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex items-start gap-2">
          <Layers className="h-4 w-4 text-muted-foreground mt-0.5" />
          <div className="flex-1 min-w-0">
            <h3 className="text-sm font-semibold">
              Worst-failing tests
              {categoryFilter && (
                <span className="text-muted-foreground ml-2 font-normal">
                  · filtered by {categoryFilter.errorType}
                </span>
              )}
            </h3>
            <p className="text-xs text-muted-foreground italic mt-0.5">
              Error message previews for the tests that fail most in this category.
            </p>
          </div>
        </div>
        <ul className="space-y-1.5">
          {tests.map((t, i) => (
            <li key={i} className="rounded-md bg-muted/40 p-2.5">
              <div className="font-mono text-xs truncate" title={t.testName}>
                {t.testName}
              </div>
              <pre className="text-[11px] text-destructive/90 whitespace-pre-wrap mt-1 max-h-24 overflow-auto">
                {t.errorMessage}
              </pre>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}
