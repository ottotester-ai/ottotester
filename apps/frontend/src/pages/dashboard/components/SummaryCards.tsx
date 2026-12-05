/**
 * Four-card summary row at the top of the variant dashboard.
 *
 * Pass rate · Runs · Flaky · Newly failing.
 *
 * Pass rate gets a "Δ vs prior window" line (the most informative
 * direction signal of the four); the rest show counts only — a
 * synthetic delta would either be undefined (Runs is just the
 * window size) or noisy (Flaky / Newly failing don't have a stable
 * split-the-window baseline to compare against).
 *
 * "Newly failing" and "Flaky" read their counts directly from the
 * triage overview's bucket metadata, the same data feeding the tabs of
 * those names below, so each tile is the heading number for its tab and
 * the two can't disagree. Flaky once had its own count, over the last
 * ten runs by a looser rule, which counted a test that failed once and
 * had passed since while its tab, where that test is Resolved, didn't.
 *
 * Mean duration was the fourth card previously. Operators rarely act
 * on a mean run duration: it tracks suite size and infra parallelism,
 * not quality, and pairs awkwardly with the other three quality-and-
 * stability metrics. Newly failing carries the regression signal the
 * page is built around and pairs naturally with Pass rate (aggregate)
 * + Flaky (inconsistent) for a coherent quality picture.
 */
import { Fragment, type ReactNode } from 'react'
import { Card, CardContent } from '@/components/ui'
import { cn } from '@/lib/utils'
import { LineSparkline, hasSparklineData } from './LineSparkline'
import type { TrendsResponse, TriageResponse } from '@/types'

interface SummaryCardsProps {
  trends: TrendsResponse | undefined
  triage: TriageResponse | undefined
  /** Optional extra tiles rendered inside the same grid, immediately
   * after the Pass rate tile — the coverage tiles (Requirements covered,
   * then Defects covered) so they sit right next to Pass rate rather
   * than trailing the row. The grid widens by one column per
   * extra tile on md+. */
  extraTiles?: ReactNode[]
}

/** Grid column count → static Tailwind class (Tailwind can't see a
 * computed `md:grid-cols-${n}`, so the literals live here). Four base
 * tiles plus up to three coverage tiles (Test Coverage + Requirements +
 * Defects). */
const MD_GRID_COLS: Record<number, string> = {
  4: 'md:grid-cols-4',
  5: 'md:grid-cols-5',
  6: 'md:grid-cols-6',
  7: 'md:grid-cols-7',
}

interface CardData {
  label: string
  value: string
  delta?: { direction: 'up' | 'down' | 'flat'; text: string }
  /** Per-card "data isn't statistically meaningful yet" hint. When
   * set, rendered in italics in place of the delta line. Distinct
   * from the value being unknown (which uses `'—'`) — `pendingHint`
   * means a real number is shown but with the disclaimer that more
   * runs are needed before it's trustworthy. Today only the Flaky
   * tile uses this (statistical floor for flakiness inference; see
   * `FLAKY_DETECTION_MIN_RUNS` below). The field exists so each
   * tile can opt in independently — historically a single
   * dashboard-level `coldStart` boolean fronted every tile, which
   * blocked the run-outcome grid and the pass-rate delta from
   * showing for the first 4 runs even though they only needed 1
   * and 2 runs respectively to be meaningful. */
  pendingHint?: string
  /** Optional trend series (oldest→newest) rendered as a line
   * sparkline under the value. Only the Pass rate tile carries
   * one today — it's the one KPI with ready per-run history; the count
   * tiles (Runs / Flaky / Newly failing) have no time series. */
  sparkline?: number[]
}

export function SummaryCards({ trends, triage, extraTiles }: SummaryCardsProps) {
  const cards: CardData[] = computeCards(trends, triage)
  const extras = extraTiles ?? []
  const mdCols = MD_GRID_COLS[4 + extras.length] ?? 'md:grid-cols-7'
  return (
    <div className={cn('grid grid-cols-2 gap-3', mdCols)}>
      {cards.map((c, i) => (
        <Fragment key={c.label}>
          <Card className={cn(c.pendingHint && 'opacity-60')}>
            <CardContent className="p-4">
              <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                {c.label}
              </div>
              <div className="mt-1 text-2xl font-bold leading-tight">{c.value}</div>
              {c.pendingHint ? (
                <div className="mt-1 text-[10px] text-muted-foreground italic">
                  {c.pendingHint}
                </div>
              ) : c.delta ? (
                <div
                  className={cn(
                    'mt-1 text-xs',
                    c.delta.direction === 'up' && 'text-success',
                    c.delta.direction === 'down' && 'text-destructive',
                    c.delta.direction === 'flat' && 'text-muted-foreground',
                  )}
                >
                  {c.delta.text}
                </div>
              ) : (
                <div className="mt-1 text-xs text-muted-foreground">&nbsp;</div>
              )}
              {c.sparkline && hasSparklineData([{ values: c.sparkline, className: 'stroke-primary' }]) && (
                <div className="mt-1.5">
                  <LineSparkline
                    lines={[{ values: c.sparkline, className: 'stroke-primary' }]}
                    ariaLabel={`${c.label} trend`}
                  />
                </div>
              )}
            </CardContent>
          </Card>
          {/* Coverage tiles ride right next to Pass rate (the first
              tile), not at the end of the row. Rendered as the array the
              caller passed — each tile carries its own stable key, so no
              index-keyed wrapper (which would remount on reorder). */}
          {i === 0 && extras}
        </Fragment>
      ))}
    </div>
  )
}

/** Minimum runs needed before the Flaky tile's count is
 * statistically meaningful. A test that's been seen once and failed
 * once isn't "flaky" — it's just failing. The floor is set at the
 * tile that needs it; the rest of the dashboard (grid, pass rate,
 * pass-rate delta, newly-failing count) is meaningful from 1 or 2
 * runs and does not gate on this constant. */
const FLAKY_DETECTION_MIN_RUNS = 5

function computeCards(
  trends: TrendsResponse | undefined,
  triage: TriageResponse | undefined,
): CardData[] {
  // Count-tile values use '—' until their underlying query lands, so a
  // brief in-flight render doesn't show a confident '0' that would
  // misread as "no flaky / no regressions" when the data is just
  // unknown. Mirrors the Pass rate tile's '—' fallback. Once the data
  // is in hand, '0' renders as itself (a genuinely empty bucket).
  const flakyValue =
    triage === undefined ? '—' : String(triage.bucketMeta?.flaky?.total ?? 0)
  const newlyFailingValue =
    triage === undefined ? '—' : String(triage.bucketMeta?.newFailures?.total ?? 0)
  // Flaky tile's count is grayed + footnoted with a "needs ≥N runs"
  // hint until the run window crosses the statistical floor — the
  // count itself is still shown (so the user sees motion as runs
  // accumulate), it's just visually de-emphasized. Other tiles use
  // run-count gates that are met by 1–2 runs (Pass rate works from
  // run 1; its delta works from run 2 via the midpoint split) so
  // they don't need their own hint surface today.
  //
  // Gated on `triage !== undefined` so the hint only attaches once
  // the underlying query has resolved. During in-flight state the
  // card shows `'—'` (set above) and a hint would conflict with the
  // `pendingHint` docstring contract — "a real number is shown but
  // needs more runs," not "data unknown."
  const runCount = trends?.runs.length ?? 0
  const flakyPendingHint =
    triage !== undefined && runCount < FLAKY_DETECTION_MIN_RUNS
      ? `needs ≥${FLAKY_DETECTION_MIN_RUNS} runs`
      : undefined
  if (!trends || trends.runs.length === 0) {
    return [
      { label: 'Pass rate', value: '—' },
      { label: 'Runs', value: '0' },
      { label: 'Flaky', value: flakyValue, pendingHint: flakyPendingHint },
      { label: 'Newly failing', value: newlyFailingValue },
    ]
  }
  const runs = trends.runs
  const midpoint = Math.floor(runs.length / 2)
  const recent = runs.slice(0, midpoint > 0 ? midpoint : runs.length)
  const prior = runs.slice(midpoint > 0 ? midpoint : runs.length)

  const passRate = avgPassRate(recent)
  const priorPassRate = prior.length > 0 ? avgPassRate(prior) : null

  // Pass-rate sparkline series — `runs` is newest-first, so reverse to
  // oldest→newest (left→right) and render as whole-percent points.
  const passRateSeries = runs.map(r => Math.round(r.passRate * 100)).reverse()

  return [
    {
      label: 'Pass rate',
      value: `${Math.round(passRate * 100)}%`,
      delta: deltaPercent(passRate, priorPassRate),
      sparkline: passRateSeries,
    },
    {
      label: 'Runs',
      value: String(runs.length),
      // No paired prior count — the trends window itself defines the
      // bucket, splitting it in half doesn't make sense for "how many
      // runs are in the window."
    },
    {
      label: 'Flaky',
      value: flakyValue,
      pendingHint: flakyPendingHint,
    },
    {
      label: 'Newly failing',
      value: newlyFailingValue,
      // No delta — `bucketMeta.newFailures.total` is already a
      // window-scoped count (the triage query's `window` matches the
      // trends query's). A split-the-window comparison wouldn't be
      // meaningful since we'd be comparing the same count against
      // itself.
    },
  ]
}

function avgPassRate(runs: { passRate: number }[]): number {
  if (runs.length === 0) return 0
  return runs.reduce((a, r) => a + r.passRate, 0) / runs.length
}

function deltaPercent(
  current: number,
  prior: number | null,
): CardData['delta'] {
  if (prior === null || !isFinite(prior)) return undefined
  const diff = (current - prior) * 100
  if (Math.abs(diff) < 0.5) return { direction: 'flat', text: 'no change' }
  const arrow = diff > 0 ? '▲' : '▼'
  const direction = diff > 0 ? 'up' : 'down'
  // "pts" = percentage points. e.g. pass rate going from 91.7% → 100%
  // is +8.3 pts, NOT +8.3% (that would be a ratio, ~9.05% in this case).
  // Spelled "pts" rather than the stricter "pp" because non-stats
  // readers ask what "pp" means; "pts" reads as plain English.
  return { direction, text: `${arrow} ${Math.abs(diff).toFixed(1)} pts` }
}
