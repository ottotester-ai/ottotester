/**
 * SkippedDuplicatesCard — the run-detail surface for tests the semantic
 * dedup dropped as near-duplicates.
 *
 * A sibling of `IssuesCard` in the run-detail card stack. Read-only this
 * round: it makes every suppression visible + explainable (both test names,
 * the similarity score, whether it was decided by score alone or the judge,
 * and the judge's reason) so "why wasn't test X generated?" always has an
 * answer. One-click recovery + a Tests-page breadcrumb are a deferred
 * follow-up (the record is captured now, so no backfill later).
 *
 * Renders nothing when the run has no dedup activity — so a clean run
 * carries no empty card (same null-return contract as IssuesCard). Reads
 * straight from `run.semanticDedup`; no extra fetch.
 */
import { badgeVariants, Card, CardContent, CardHeader, CardTitle, Chip } from '@/components/ui'
import { cn } from '@/lib/utils'
import type { TestRun } from '@/types'

/** The card's DOM id — a run-header tile could scroll-link here later. */
export const SKIPPED_DUPLICATES_CARD_ID = 'run-skipped-duplicates-card'

export function SkippedDuplicatesCard({ run }: { run: TestRun | null | undefined }) {
  const sd = run?.semanticDedup
  // No dedup activity → no card (matches IssuesCard's clean-run contract).
  if (!sd || sd.suppressions.length === 0) return null

  return (
    <Card id={SKIPPED_DUPLICATES_CARD_ID}>
      <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
        <div>
          <CardTitle>Skipped as duplicates</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            {sd.suppressions.length}{' '}
            {sd.suppressions.length === 1 ? 'planned test wasn’t' : 'planned tests weren’t'} created
            because {sd.suppressions.length === 1 ? 'it' : 'they'} matched a test that already exists.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
          <Counter label="reviewed" n={sd.escalated} />
          <Counter label="kept" n={sd.rescued} tone="green" />
          <Counter label="skipped" n={sd.suppressed} tone="amber" />
          {sd.judgeFailures > 0 && <Counter label="judge errors" n={sd.judgeFailures} />}
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {sd.suppressions.map((s, i) => (
          <div key={i} className="border-t px-4 py-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold">{s.suppressedName}</span>
              <span className="text-muted-foreground">↔ matched</span>
              <span className="font-medium">{s.matchedName}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <span className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                similarity {s.score.toFixed(2)}
              </span>
              <ModeBadge mode={s.mode} />
            </div>
            {s.mode === 'judge' && s.rationale && (
              <p className="mt-2 rounded border-l-2 border-violet-300 bg-muted px-3 py-2 text-xs text-foreground">
                <span className="mb-0.5 block text-[10px] font-bold uppercase tracking-wide text-violet-700">
                  Why it was skipped
                </span>
                {s.rationale}
              </p>
            )}
          </div>
        ))}
      </CardContent>

      <div className="border-t bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
        The full decision is saved with this run for later review.
      </div>
    </Card>
  )
}

/** A count with an optional tone: the shared soft status look, green or
 * amber when the number means something went well or needs a look, gray
 * otherwise. */
function Counter({ label, n, tone }: { label: string; n: number; tone?: 'green' | 'amber' }) {
  const variant = tone === 'green' ? 'statusOk' : tone === 'amber' ? 'statusWarn' : 'statusOff'
  return (
    <span className={cn(badgeVariants({ variant }), 'text-[10px]')}>
      {n} {label}
    </span>
  )
}

/** How the suppression was decided — the judge (LLM confirmed same) or a
 * score match alone (judge off). Plain labels, no "cosine" jargon. A tag,
 * so the shared Chip on a plain span; the judge keeps its violet tint. */
function ModeBadge({ mode }: { mode: 'cosine' | 'judge' }) {
  return mode === 'judge' ? (
    <Chip asChild className="border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-violet-700 hover:bg-violet-50 dark:border-violet-900 dark:bg-violet-950 dark:text-violet-300">
      <span>judge</span>
    </Chip>
  ) : (
    <Chip asChild className="bg-muted px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-muted-foreground hover:bg-muted">
      <span>score only</span>
    </Chip>
  )
}
