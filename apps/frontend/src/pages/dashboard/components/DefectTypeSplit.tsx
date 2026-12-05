/**
 * Headline product-vs-broken split above the per-run failure
 * breakdown — inspired by Allure's Failed/Broken distinction, built
 * natively on data OttoTester already records.
 *
 * Re-groups the failure-summary's per-`errorType` categories into the
 * dichotomy that actually drives a triage decision:
 *   - Product defect — an assertion caught a real app discrepancy.
 *   - Broken — the test couldn't complete (selector gone, timeout,
 *     navigation / network) — a test-maintenance signal, not an app bug.
 *   - Uncategorized — the categorizer couldn't tell.
 *
 * Purely derived from `FailureSummaryResponse.byCategory` — no extra
 * request, no schema change. "8 product / 14 broken" tells a very
 * different story than "22 failed": the first says the app has 8 bugs,
 * the second says the suite mostly rotted.
 */
import { cn } from '@/lib/utils'
import type { FailureSummaryResponse } from '@/types'

type DefectClass = 'product' | 'broken' | 'uncategorized'

/**
 * `errorType` values that mean the test couldn't complete. `timeout`
 * is classed as broken: a Playwright timeout is almost always the test
 * waiting on something that no longer happens (a rotted selector, an
 * action that can't land), not the app failing an assertion.
 */
const BROKEN_ERROR_TYPES: ReadonlySet<string> = new Set([
  'selector-not-found',
  'timeout',
  'navigation-error',
  'network-error',
])

/**
 * Classify one `errorType` into the product / broken / uncategorized
 * dichotomy. Exported for unit testing.
 */
export function classifyDefect(errorType: string): DefectClass {
  if (errorType === 'assertion-failure') return 'product'
  if (BROKEN_ERROR_TYPES.has(errorType)) return 'broken'
  // `unknown`, the synthesized `uncategorized`, and any error type the
  // categorizer grows later all land here until explicitly classified.
  return 'uncategorized'
}

/**
 * Sum a failure summary's per-category counts into the three classes.
 * Exported for unit testing.
 */
export function defectCounts(
  summary: FailureSummaryResponse,
): Record<DefectClass, number> {
  const counts: Record<DefectClass, number> = {
    product: 0,
    broken: 0,
    uncategorized: 0,
  }
  for (const cat of summary.byCategory) {
    counts[classifyDefect(cat.errorType)] += cat.count
  }
  return counts
}

interface DefectTypeSplitProps {
  summary: FailureSummaryResponse
}

export function DefectTypeSplit({ summary }: DefectTypeSplitProps) {
  // Nothing to split when the run had no failures — FailureCategoryBars
  // renders its own "No failures" state.
  if (summary.totalFailures === 0) return null
  const counts = defectCounts(summary)
  return (
    <div className="rounded-lg border bg-muted/20 p-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
        <Figure
          count={counts.product}
          label={counts.product === 1 ? 'product defect' : 'product defects'}
          dotClass="bg-destructive"
          countClass={counts.product > 0 ? 'text-destructive' : undefined}
        />
        <Figure
          count={counts.broken}
          label="broken"
          dotClass="bg-amber-500"
          countClass={
            counts.broken > 0 ? 'text-amber-600 dark:text-amber-400' : undefined
          }
        />
        {counts.uncategorized > 0 && (
          <Figure
            count={counts.uncategorized}
            label="uncategorized"
            dotClass="bg-muted-foreground/50"
          />
        )}
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">
        Product defects are real app failures an assertion caught; broken
        tests couldn't complete (selector, timeout, navigation, network) —
        usually a test-maintenance signal, not an app bug.
      </p>
    </div>
  )
}

function Figure({
  count,
  label,
  dotClass,
  countClass,
}: {
  count: number
  label: string
  dotClass: string
  countClass?: string
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span aria-hidden className={cn('h-2 w-2 rounded-sm shrink-0', dotClass)} />
      <span className={cn('text-lg font-bold tabular-nums leading-none', countClass)}>
        {count}
      </span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  )
}
