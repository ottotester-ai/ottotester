/**
 * Corpus-rollup strip for the hint-efficacy report.
 *
 * The headline numbers above the per-hint table: how big the hint
 * corpus is, and how it splits into proven-effective / dead-weight /
 * unrated. The bucket thresholds (the n>=15 adoption floor and the
 * neutral prior the rate is compared against) are computed server-
 * side and echoed in the payload — this component only renders them,
 * it never re-derives a cut point.
 */
import { Info } from 'lucide-react'
import { Tooltip } from '@/components/ui'
import type { EfficacyCorpusRollup } from '@/lib/api'

/** One labeled stat card. `accent` tints the count for the three
 * efficacy buckets; the corpus-size card stays neutral. */
function StatCard({
  label,
  value,
  hint,
  accent,
  tooltip,
}: {
  label: string
  value: number
  hint?: string
  accent?: 'green' | 'red' | 'muted'
  /** Fuller plain-language explanation, shown via the shared keyboard-
   * accessible `(i)` Tooltip next to the label (matches `ChartShell`). */
  tooltip?: string
}) {
  const valueClass =
    accent === 'green'
      ? 'text-green-600'
      : accent === 'red'
        ? 'text-red-600'
        : accent === 'muted'
          ? 'text-muted-foreground'
          : 'text-foreground'
  return (
    <div className="rounded-lg border border-input bg-card px-3.5 py-2.5">
      <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
        {tooltip && (
          // Same info-icon Tooltip the chart cards use — a focusable
          // <button> (keyboard + touch), not a mouse-only native title.
          <Tooltip content={tooltip} triggerLabel={`About ${label}`}>
            <Info aria-hidden="true" className="h-3 w-3 text-muted-foreground/70 cursor-help" />
          </Tooltip>
        )}
      </div>
      <div className={`mt-0.5 text-xl font-bold tabular-nums ${valueClass}`}>
        {value.toLocaleString()}
      </div>
      {hint && <div className="mt-0.5 text-[10px] text-muted-foreground">{hint}</div>}
    </div>
  )
}

export function EfficacyRollup({ rollup }: { rollup: EfficacyCorpusRollup }) {
  const { thresholds } = rollup
  // Prior mean rendered as a percentage for the bucket explainer.
  const priorPct = Math.round(thresholds.priorMean * 100)
  return (
    <div className="mb-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatCard
          label="Hint corpus"
          value={rollup.corpusSize}
          hint={`${rollup.totalAdoptions.toLocaleString()} total adoptions`}
        />
        <StatCard
          label="Proven effective"
          value={rollup.effectiveCount}
          accent="green"
          hint={`rated, efficacy ≥ ${priorPct}%`}
          tooltip={`A Bayesian-average success rate that marks a hint "proven effective" only after enough real evidence (${thresholds.ratedMinAdoptions}+ uses) shows it helps more often than not — short of that, it stays unrated.`}
        />
        <StatCard
          label="Dead weight"
          value={rollup.deadWeightCount}
          accent="red"
          hint={`rated, efficacy < ${priorPct}%`}
        />
        <StatCard
          label="Unrated"
          value={rollup.unratedCount}
          accent="muted"
          hint={`< ${thresholds.ratedMinAdoptions} adoptions`}
        />
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">
        A hint is <b>rated</b> only after {thresholds.ratedMinAdoptions} adoptions — below that
        its smoothed efficacy rate carries too little evidence to trust. A rated hint scoring at
        or above the neutral {priorPct}% prior is proven effective; below it, proven dead weight.
      </p>
    </div>
  )
}
