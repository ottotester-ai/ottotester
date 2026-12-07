/**
 * Model Comparison section — `/bi/charts/model-comparison` payload for
 * a chosen pipeline agent (generator / planner / healer), rendered as
 * four sibling views off one fetch:
 *
 *   - Quality-per-dollar leaderboard — per model: mean composite
 *     quality (TQI / PQI / HQI), the agent's own cost / tokens /
 *     duration / iterations per run, and quality-per-dollar.
 *   - Cost-per-test trend (echarts line) — daily mean cost-per-test
 *     per model, the agent's actual spend over time.
 *   - Mean-quality trend (echarts line) — daily mean composite per
 *     model.
 *   - Per-(model, dimension) box plot — distribution of one quality
 *     dimension per model; the dimension picker is agent-scoped.
 *
 * The agent selector at the top drives its OWN `?modelAgent=` query
 * param — deliberately NOT `?agent=`, which the Analytics dashboard
 * already owns as a run/agent/model FILTER. Sharing that one
 * param made the dashboard filter strip this selector's value on the
 * Models tab, so switching agent never changed the query key and no
 * refetch fired. `unattributedScoreCount` is surfaced as a footnote so
 * users understand why coverage may differ from the run drill-down —
 * a score whose run has no resolvable agent model is excluded.
 */
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { leftYAxisName } from './chartAxis'
import { escapeForTooltip } from './chartTooltip'
import {
  biAPI,
  type BiFilter,
  type ModelComparisonAgent,
  type ModelComparisonPayload,
  type ModelComparisonDimension,
  type ModelDimensionDistribution,
  type ModelLeaderboardRow,
  type ModelTrendSeries,
} from '@/lib/api'
import { useAnalyticsScopeKey } from './scope'
import { ChartShell } from './ChartShell'
import { getDimensionDefinition } from './qualityCharts/dimensionDefinitions'
import { Button, Select, ToggleButton, ToggleButtonGroup } from '@/components/ui'

interface Props { filter: BiFilter }

// Pipeline order: propose → plan → generate → heal.
const AGENTS: readonly ModelComparisonAgent[] = ['candidate', 'planner', 'generator', 'healer']

const AGENT_LABEL: Record<ModelComparisonAgent, string> = {
  candidate: 'Proposer / Refiner',
  generator: 'Generator',
  planner: 'Planner',
  healer: 'Healer',
}

/** The 0–100 composite dimension per agent — drives the box-plot
 * y-axis scale and the leaderboard's quality-column label. */
const COMPOSITE_BY_AGENT: Record<ModelComparisonAgent, ModelComparisonDimension> = {
  candidate: 'cqi',
  generator: 'tqi',
  planner: 'pqi',
  healer: 'hqi',
}

/** Composite (0–100) dimensions — the rest are 0–4 sub-dimensions. */
const COMPOSITE_DIMENSIONS = new Set<ModelComparisonDimension>(['cqi', 'tqi', 'pqi', 'hqi'])

/** The composites keep their short names here until the acronyms get
 * plain names of their own. Every other dimension is labeled from the
 * shared definitions, the same name the charts and reports show. */
const COMPOSITE_LABELS: Partial<Record<ModelComparisonDimension, string>> = {
  tqi: 'TQI',
  pqi: 'PQI',
  hqi: 'HQI',
  cqi: 'CQI',
}

function dimensionLabel(d: ModelComparisonDimension): string {
  return COMPOSITE_LABELS[d] ?? getDimensionDefinition(d)?.label ?? d
}

/** Bubble colors for the candidate scatter's two passes —
 * proposer purple, refiner cyan, matching the mockup. */
const PASS_STYLE: Record<'proposer' | 'refiner', { fill: string; border: string; label: string }> = {
  proposer: { fill: 'rgba(124, 58, 237, 0.38)', border: '#7c3aed', label: 'Proposer' },
  refiner: { fill: 'rgba(8, 145, 178, 0.38)', border: '#0891b2', label: 'Refiner' },
}

type LeaderboardSortKey =
  | 'scoreCount'
  | 'meanQuality'
  | 'tokensPerRun'
  | 'durationMsPerRun'
  | 'itersPerRun'
  | 'costCentsPerTest'
  | 'qualityPerDollar'

export function ModelComparisonSection({ filter }: Props) {
  const scopeKey = useAnalyticsScopeKey()
  // Agent selection lives in the URL as `?modelAgent=` so refresh and
  // shareable links preserve it (changes use `replace: true`, so they
  // don't stack Back/Forward history entries). Intentionally DISTINCT
  // from the dashboard's `?agent=` filter — they shared one param
  // and the filter kept stripping this value, firing no refetch. `candidate`
  // (Proposer / Refiner) is the default — the first stage of the pipeline,
  // and the leftmost pill — so it drops from the URL.
  const [searchParams, setSearchParams] = useSearchParams()
  const rawAgent = searchParams.get('modelAgent')
  const agent: ModelComparisonAgent =
    rawAgent && (AGENTS as readonly string[]).includes(rawAgent)
      ? (rawAgent as ModelComparisonAgent)
      : 'candidate'
  const [boxDimension, setBoxDimension] = useState<ModelComparisonDimension>(
    COMPOSITE_BY_AGENT[agent],
  )

  function selectAgent(next: ModelComparisonAgent) {
    setSearchParams(
      prev => {
        const out = new URLSearchParams(prev)
        // Default (candidate) drops from the URL to keep it clean.
        if (next === 'candidate') out.delete('modelAgent')
        else out.set('modelAgent', next)
        return out
      },
      { replace: true },
    )
  }

  // Keep the box-plot dimension valid for the selected agent — reset it
  // to the agent's composite whenever the agent changes (selector click
  // or browser back/forward). The dimension sets don't overlap.
  useEffect(() => {
    setBoxDimension(COMPOSITE_BY_AGENT[agent])
  }, [agent])

  // Strip any dashboard `agent` filter before it reaches the request.
  // The Models tab drops the `agent` filter dim, but a stray `?agent=`
  // left over from another tab would still be on `filter` — and BOTH
  // `biFilterQuery(filter)` and the explicit `agent` arg serialize it,
  // producing a DUPLICATE `agent` query param (wrong agent / no refetch).
  // Only the selector's `modelAgent` should choose the compared agent.
  const mcFilter = useMemo(() => ({ ...filter, agent: undefined }), [filter])
  const query = useQuery<ModelComparisonPayload>({
    queryKey: ['bi', 'modelComparison', scopeKey, agent, mcFilter],
    queryFn: () => biAPI.modelComparison(mcFilter, agent),
  })
  const payload = query.data
  const compositeLabel = dimensionLabel(COMPOSITE_BY_AGENT[agent])
  // The candidate agent counts proposals / candidates, not runs / tests —
  // relabel the chart titles + tooltips accordingly.
  const isCandidate = agent === 'candidate'
  const unitNoun = isCandidate ? 'candidate' : 'test'
  const groupNoun = isCandidate ? 'proposals' : 'runs'

  const boxOption = useMemo(() => {
    if (!payload) return null
    const forDim = payload.distributions.filter(d => d.dimension === boxDimension)
    if (forDim.length === 0) return null
    return buildBoxOption(forDim, boxDimension)
  }, [payload, boxDimension])

  const qualityTrendOption = useMemo(
    () =>
      payload && payload.qualityTrends.length > 0
        ? buildTrendOption(payload.qualityTrends, compositeLabel, 100)
        : null,
    [payload, compositeLabel],
  )
  const costTrendOption = useMemo(
    () =>
      payload && payload.costTrends.length > 0
        ? buildTrendOption(payload.costTrends, payload.agent === 'candidate' ? '¢ / candidate' : '¢ / test')
        : null,
    [payload],
  )

  // Quality vs cost, the first thing on the tab. Reads the same
  // leaderboard rows the table below already renders, so it costs no extra
  // fetch and needs no new endpoint.
  const efficiencyOption = useMemo(
    () => (payload ? buildEfficiencyOption(payload.leaderboard, compositeLabel) : null),
    [payload, compositeLabel],
  )
  // Models with no cost to plot cannot be placed on the axis. That covers a
  // missing cost AND a recorded zero — a log axis has no position for zero.
  // The wording says "no cost to show" rather than "no cost recorded" because
  // a recorded zero IS recorded, just unplottable.
  // Counted so the chart states what it left out instead of quietly showing
  // fewer dots than the table has rows.
  const unpricedCount = useMemo(
    () =>
      payload
        ? payload.leaderboard.filter(r => !(typeof r.costCentsPerTest === 'number' && r.costCentsPerTest > 0)).length
        : 0,
    [payload],
  )

  function renderBody() {
    if (query.isLoading) {
      return <SectionGrid><ChartShell title="Model comparison" body="Loading…" /></SectionGrid>
    }
    if (query.isError) {
      return (
        <SectionGrid>
          <ChartShell
            title="Model comparison"
            body={`Failed: ${query.error instanceof Error ? query.error.message : 'unknown error'}`}
          />
        </SectionGrid>
      )
    }
    if (!payload || payload.leaderboard.length === 0) {
      return (
        <SectionGrid>
          <ChartShell title="Model comparison">
            <EmptyBody msg={
              payload && payload.unattributedScoreCount > 0
                ? `No model-attributed ${AGENT_LABEL[agent].toLowerCase()} scores in this window. ${payload.unattributedScoreCount} unattributed score(s) hidden.`
                : `No scored ${AGENT_LABEL[agent].toLowerCase()} ${groupNoun} with model attribution in this window.`
            } />
          </ChartShell>
        </SectionGrid>
      )
    }
    return (
      <>
        <ChartShell
          title={`${compositeLabel} vs cost`}
          tooltip={`Each circle is a model. Up is better quality, left is cheaper — so the top-left quadrant is where the most efficient models sit. Circle size shows how many ${groupNoun} the numbers come from; hover a circle for the exact count. Dashed lines are the medians of the models shown.`}
          footer={unpricedCount > 0
            ? `${unpricedCount} model${unpricedCount === 1 ? '' : 's'} not shown — no cost to plot in this window.`
            : undefined}
        >
          {efficiencyOption ? (
            // Taller than the sibling charts on purpose: every circle carries a
            // label, and `shiftY` needs vertical room to pull colliding ones
            // apart. At 420px the dense mid-range was still overprinting.
            <ReactECharts style={{ height: 520, width: '100%' }} notMerge option={efficiencyOption} />
          ) : (
            <EmptyBody msg="No model has both a quality score and a cost in this window." />
          )}
        </ChartShell>
        <ChartShell
          title={`${compositeLabel}-per-dollar leaderboard`}
          tooltip={`Per model: mean ${compositeLabel}, the ${AGENT_LABEL[agent].toLowerCase()}'s own cost / tokens / duration / iterations per ${isCandidate ? 'candidate' : 'run'}, and ${compositeLabel} per dollar. Higher ${compositeLabel}/$ = better quality per dollar.`}
        >
          <LeaderboardTable rows={payload.leaderboard} compositeLabel={compositeLabel} />
        </ChartShell>
        <SectionGrid>
          <ChartShell
            title={`Cost per ${unitNoun} by model over time`}
            tooltip={`Daily mean cost-per-${unitNoun} for the ${AGENT_LABEL[agent].toLowerCase()}, per model — catches a model getting more expensive over time.`}
          >
            {costTrendOption ? (
              <ReactECharts style={{ height: 360, width: '100%' }} notMerge option={costTrendOption} />
            ) : (
              <EmptyBody msg="No cost data in this window." />
            )}
          </ChartShell>
          <ChartShell
            title={`Mean ${compositeLabel} by model over time`}
            tooltip={`Daily mean ${compositeLabel} per model — catches a model's quality drifting over time.`}
          >
            {qualityTrendOption ? (
              <ReactECharts style={{ height: 360, width: '100%' }} notMerge option={qualityTrendOption} />
            ) : (
              <EmptyBody msg="No attributed scores in this window." />
            )}
          </ChartShell>
        </SectionGrid>
        <ChartShell
          title="Score distribution by model"
          tooltip="Box plot of one quality dimension per model: min / Q1 / median / Q3 / max. Switch dimension with the picker above. Wide boxes = inconsistent model output; tight boxes = predictable quality."
        >
          <div className="flex justify-end mb-2">
            <DimensionPicker
              value={boxDimension}
              dimensions={payload.dimensions}
              onChange={setBoxDimension}
            />
          </div>
          {boxOption ? (
            <ReactECharts style={{ height: 320, width: '100%' }} notMerge option={boxOption} />
          ) : (
            <EmptyBody msg="No distribution data for this dimension." />
          )}
        </ChartShell>
        {payload.unattributedScoreCount > 0 && (
          <div className="text-xs text-muted-foreground">
            {payload.unattributedScoreCount} score(s) hidden — their run has no
            resolvable {AGENT_LABEL[agent].toLowerCase()} model (predates agent-model
            tracking). Re-run those variants to backfill.
          </div>
        )}
      </>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">Agent</span>
        <AgentPicker value={agent} onChange={selectAgent} />
      </div>
      {renderBody()}
    </div>
  )
}

function AgentPicker({
  value,
  onChange,
}: {
  value: ModelComparisonAgent
  onChange: (next: ModelComparisonAgent) => void
}) {
  return (
    <ToggleButtonGroup
      selectionMode="single"
      aria-label="Agent"
      value={value}
      onChange={(v) => onChange(v as ModelComparisonAgent)}
      insetFocus
      className="inline-flex overflow-hidden rounded-md border text-xs"
    >
      {AGENTS.map((a, i) => (
        <ToggleButton
          key={a}
          value={a}
          className={`px-3 py-1.5 transition-colors ${i > 0 ? 'border-l' : ''} bg-background hover:bg-muted data-[selected]:bg-primary data-[selected]:text-primary-foreground`}
        >
          {AGENT_LABEL[a]}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  )
}

function LeaderboardTable({
  rows,
  compositeLabel,
}: {
  rows: ModelLeaderboardRow[]
  compositeLabel: string
}) {
  const [sortKey, setSortKey] = useState<LeaderboardSortKey>('qualityPerDollar')
  const [direction, setDirection] = useState<'asc' | 'desc'>('desc')
  // The candidate agent grains per (model, pass) and counts proposals /
  // candidates, not runs / tests — relabel those columns.
  const hasPass = rows.some(r => r.pass)

  const sorted = useMemo(() => {
    const arr = [...rows]
    arr.sort((a, b) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      const an = av === null || av === undefined
      const bn = bv === null || bv === undefined
      if (an && bn) return 0
      if (an) return 1
      if (bn) return -1
      const cmp = (av as number) - (bv as number)
      return direction === 'asc' ? cmp : -cmp
    })
    return arr
  }, [rows, sortKey, direction])

  function toggleSort(next: LeaderboardSortKey) {
    if (next === sortKey) {
      setDirection(d => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(next)
      // Default direction by column intent: less-is-better efficiency
      // columns (cost, tokens, duration, iterations) ascend; quality
      // columns descend.
      const lessIsBetter =
        next === 'costCentsPerTest' ||
        next === 'tokensPerRun' ||
        next === 'durationMsPerRun' ||
        next === 'itersPerRun'
      setDirection(lessIsBetter ? 'asc' : 'desc')
    }
  }

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-2 pr-4 font-medium">Model</th>
              <Sortable label="Scores" active={sortKey === 'scoreCount'} direction={direction} onPress={() => toggleSort('scoreCount')} className="text-right" />
              <th className="py-2 px-2 font-medium text-right">{hasPass ? 'Proposals' : 'Runs'}</th>
              <Sortable label={`Mean ${compositeLabel}`} active={sortKey === 'meanQuality'} direction={direction} onPress={() => toggleSort('meanQuality')} className="text-right" />
              <Sortable label={hasPass ? 'Tokens / cand.' : 'Tokens / run'} active={sortKey === 'tokensPerRun'} direction={direction} onPress={() => toggleSort('tokensPerRun')} className="text-right" />
              <Sortable label="Time / run" active={sortKey === 'durationMsPerRun'} direction={direction} onPress={() => toggleSort('durationMsPerRun')} className="text-right" />
              <Sortable label="Iters / run" active={sortKey === 'itersPerRun'} direction={direction} onPress={() => toggleSort('itersPerRun')} className="text-right" />
              <Sortable label={hasPass ? '¢ / cand.' : '¢ / test'} active={sortKey === 'costCentsPerTest'} direction={direction} onPress={() => toggleSort('costCentsPerTest')} className="text-right" />
              <Sortable label={`${compositeLabel} / $`} active={sortKey === 'qualityPerDollar'} direction={direction} onPress={() => toggleSort('qualityPerDollar')} className="text-right" />
            </tr>
          </thead>
          <tbody>
            {sorted.map(r => (
              // Key includes the pass: the candidate agent lists a model once
              // per pass, so `r.model` alone would collide.
              <tr key={r.pass ? `${r.pass}::${r.model}` : r.model} className="border-b last:border-b-0">
                <td className="py-2 pr-4 align-top">
                  {r.pass && (
                    <span className="mr-1.5 rounded bg-muted px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {r.pass}
                    </span>
                  )}
                  <code className="text-xs">{r.model}</code>
                </td>
                <td className="py-2 px-2 text-right tabular-nums">{r.scoreCount}</td>
                <td className="py-2 px-2 text-right tabular-nums text-muted-foreground">{r.runCount}</td>
                <td className="py-2 px-2 text-right tabular-nums">{r.meanQuality.toFixed(1)}</td>
                <td className="py-2 px-2 text-right tabular-nums text-muted-foreground">{formatTokens(r.tokensPerRun)}</td>
                <td className="py-2 px-2 text-right tabular-nums text-muted-foreground">{formatDurationMs(r.durationMsPerRun)}</td>
                <td className="py-2 px-2 text-right tabular-nums text-muted-foreground">{formatNum1(r.itersPerRun)}</td>
                <td className="py-2 px-2 text-right tabular-nums text-muted-foreground">{formatCents(r.costCentsPerTest)}</td>
                <td className="py-2 px-2 text-right tabular-nums font-medium">{formatNum2(r.qualityPerDollar)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="text-xs text-muted-foreground mt-2">
        {compositeLabel}/$ = mean {compositeLabel} ÷ (¢ per test ÷ 100). Cost,
        tokens, and time are the selected agent's own spend per run, joined from
        its execution record — not a run-total heuristic.
      </div>
    </div>
  )
}

function DimensionPicker({
  value,
  dimensions,
  onChange,
}: {
  value: ModelComparisonDimension
  dimensions: readonly ModelComparisonDimension[]
  onChange: (next: ModelComparisonDimension) => void
}) {
  return (
    <Select
      aria-label="Quality dimension"
      value={value}
      onChange={v => onChange(v as ModelComparisonDimension)}
      options={dimensions.map(d => ({ value: d, label: dimensionLabel(d) }))}
      className="h-7 w-auto px-2 text-xs shadow-none"
    />
  )
}

/**
 * Quality-vs-cost scatter — the "which model is worth it" chart.
 *
 * Cost ascending on X, quality ascending on Y, so **top-left is the
 * desirable quadrant**: better quality for less money. That orientation is
 * the whole point of the chart and is why cost is not simply another column
 * in the leaderboard table — a table makes you hold two numbers in your head
 * per row, the scatter puts the trade-off in one glance.
 *
 * Reference lines are the MEDIANS of what is actually plotted, not fixed
 * thresholds. "Good" here means good relative to the field in this window; a
 * hardcoded line would go stale the moment the model roster changed.
 *
 * X is logarithmic because model prices span orders of magnitude — on a
 * linear axis the cheap models pile up against the Y axis and the whole
 * comparison happens in the leftmost tenth of the chart.
 *
 * Bubble AREA is proportional to run count, so a model scored on 200 runs
 * reads as heavier than one scored on 3 — the eye compares areas, so radius
 * goes as the square root. Radii are normalized against the largest count in
 * the current payload rather than a fixed constant: production counts are
 * unbounded, and a constant that looks right at 20 runs produces overlapping
 * blobs at 20,000.
 *
 * Exported for its own tests: the axis orientation IS the feature, and a
 * render test cannot see which measure landed on which axis.
 */
export function buildEfficiencyOption(
  rows: readonly ModelLeaderboardRow[],
  compositeLabel: string,
): Record<string, unknown> | null {
  // A model with no cost attributed cannot be placed on a cost axis. Dropping
  // it silently would overstate coverage, so the caller reports the count.
  const plotted = rows.filter(
    r => typeof r.costCentsPerTest === 'number' && r.costCentsPerTest > 0,
  )
  if (plotted.length === 0) return null

  const median = (xs: number[]): number => {
    const a = [...xs].sort((p, q) => p - q)
    const mid = Math.floor(a.length / 2)
    return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2
  }
  const medCost = median(plotted.map(r => r.costCentsPerTest as number))
  const medQuality = median(plotted.map(r => r.meanQuality))
  const maxRuns = Math.max(...plotted.map(r => r.runCount), 1)

  const MIN_R = 6
  const MAX_R = 26
  const radius = (runCount: number): number =>
    MIN_R + (MAX_R - MIN_R) * Math.sqrt(Math.max(runCount, 0) / maxRuns)

  const points = plotted.map(r => {
    // Two names per point. `vendorModel` (anthropic/claude-sonnet-4.5) is what
    // the tooltip shows, because the vendor disambiguates. `name` drops the
    // vendor for the ON-CHART label: at 21 models the full ids are wide enough
    // that they collide no matter how they are laid out, and the short form is
    // what a reader is scanning for anyway.
    const vendorModel = r.model.split(':').pop() ?? r.model
    return {
      // [x, y] first so echarts reads the coordinates; the rest rides along
      // for the tooltip and the label.
      value: [r.costCentsPerTest as number, r.meanQuality],
      name: vendorModel.split('/').pop() ?? vendorModel,
      vendorModel,
      symbolSize: radius(r.runCount) * 2,
      runCount: r.runCount,
      scoreCount: r.scoreCount,
      // Carried so the candidate scatter can split proposer
      // and refiner into two colored series. Undefined for the run agents.
      pass: r.pass,
    }
  })
  // Draw the big bubbles first so the small ones land on top — otherwise a
  // high-volume model swallows the low-volume ones it overlaps.
  points.sort((a, b) => b.symbolSize - a.symbolSize)

  // Fit the axis to the data instead of letting the log scale pick decade
  // bounds. Real costs here span roughly one decade, and 1–1000 defaults
  // squeeze every point into the middle third of the plot.
  //
  // Bounds snap DOWN/UP to the nearest 1-2-5 step of a decade rather than
  // using the padded values directly: echarts prints an explicit min/max as
  // its own boundary label without running it through `axisLabel.formatter`,
  // so a raw 4.375 / 310.128 shows up on the axis exactly like that.
  const costs = plotted.map(r => r.costCentsPerTest as number)
  const niceLog = (v: number, dir: 'down' | 'up'): number => {
    const decade = Math.pow(10, Math.floor(Math.log10(v)))
    const steps = [1, 2, 5, 10]
    const scaled = v / decade
    const step = dir === 'down'
      ? [...steps].reverse().find(x => x <= scaled) ?? 1
      : steps.find(x => x >= scaled) ?? 10
    return step * decade
  }
  const xMin = niceLog(Math.min(...costs), 'down')
  const xMax = niceLog(Math.max(...costs), 'up')

  // The candidate scatter carries a `pass` on each row, so it
  // splits into two colored series (proposer / refiner); the run agents keep
  // one series. `costUnit` labels the axis + tooltip accordingly.
  const hasPass = plotted.some(r => r.pass)
  const costUnit = hasPass ? 'candidate' : 'test'
  const seriesLabel = {
    show: true,
    position: 'top' as const,
    fontSize: 10,
    formatter: (p: { data: { name: string } }) => p.data.name,
  }
  const seriesLabelLayout = { moveOverlap: 'shiftY' as const, hideOverlap: false }
  const markLine = {
    silent: true,
    symbol: 'none' as const,
    label: { fontSize: 10, color: '#898781' },
    lineStyle: { type: 'dashed' as const, color: '#898781', opacity: 0.7 },
    data: [
      { xAxis: medCost, label: { formatter: 'median cost', position: 'insideEndBottom' } },
      { yAxis: medQuality, label: { formatter: 'median quality', position: 'insideStartTop' } },
    ],
  }
  const series = hasPass
    ? (['proposer', 'refiner'] as const).map((pass, i) => ({
        type: 'scatter' as const,
        name: PASS_STYLE[pass].label,
        data: points.filter(p => p.pass === pass),
        itemStyle: { color: PASS_STYLE[pass].fill, borderColor: PASS_STYLE[pass].border, borderWidth: 1 },
        label: seriesLabel,
        labelLayout: seriesLabelLayout,
        // Median lines once, on the first series, so they don't double-draw.
        ...(i === 0 ? { markLine } : {}),
      }))
    : [
        {
          type: 'scatter' as const,
          data: points,
          itemStyle: { color: 'rgba(42, 120, 214, 0.38)', borderColor: '#2a78d6', borderWidth: 1 },
          label: seriesLabel,
          labelLayout: seriesLabelLayout,
          markLine,
        },
      ]

  return {
    tooltip: {
      trigger: 'item',
      formatter: (p: { data: { vendorModel: string; runCount: number; scoreCount: number; value: [number, number]; pass?: string } }) => {
        const d = p.data
        return [
          `<strong>${escapeForTooltip(d.vendorModel)}</strong>`,
          ...(d.pass ? [`Pass: ${d.pass === 'proposer' ? 'Proposer' : 'Refiner'}`] : []),
          `${compositeLabel}: ${d.value[1].toFixed(1)}`,
          `Cost: ${d.value[0].toFixed(2)}¢ / ${costUnit}`,
          d.pass
            ? `Based on ${d.runCount} proposal${d.runCount === 1 ? '' : 's'} (${d.scoreCount} candidate${d.scoreCount === 1 ? '' : 's'})`
            : `Based on ${d.runCount} run${d.runCount === 1 ? '' : 's'} (${d.scoreCount} scored)`,
        ].join('<br/>')
      },
    },
    // Generous right padding: the rightmost point is the most expensive model,
    // and its label extends past it. At the sibling charts' 28px the label was
    // clipped mid-word ("claude-sonnet-4"). Top padding likewise leaves room
    // for a label above the highest-quality point.
    ...(hasPass
      ? { legend: { data: [PASS_STYLE.proposer.label, PASS_STYLE.refiner.label], top: 4, textStyle: { fontSize: 11 } } }
      : {}),
    grid: { left: 64, right: 96, top: hasPass ? 50 : 34, bottom: 48 },
    xAxis: {
      type: 'log',
      name: `Cost (¢ / ${costUnit}) — cheaper is left`,
      nameLocation: 'middle',
      nameGap: 30,
      nameTextStyle: { fontSize: 11 },
      min: xMin,
      max: xMax,
      axisLabel: {
        fontSize: 10,
        // Whole cents once the values are big enough to make decimals noise,
        // two significant figures below that. Rounding everything would print
        // a genuinely sub-cent model's ticks as "0¢" — and a log axis puts
        // ticks at 0.2 and 0.5, not just at the decades.
        // `Number(...)` drops the trailing zeros `toPrecision` leaves behind.
        formatter: (v: number) => `${v >= 10 ? Math.round(v) : Number(v.toPrecision(2))}¢`,
      },
    },
    yAxis: {
      type: 'value',
      ...leftYAxisName(`${compositeLabel} — higher is better`),
      min: 0,
      max: 100,
    },
    // One series for the run agents, two (proposer / refiner, colored) for the
    // candidate agent — built above. Every circle stays labeled; `shiftY`
    // nudges colliding labels apart rather than dropping them.
    series,
  }
}

function buildBoxOption(
  rows: readonly ModelDimensionDistribution[],
  dimension: ModelComparisonDimension,
): Record<string, unknown> {
  // Echarts boxplot data shape: [min, q1, median, q3, max] per item.
  // Categories axis = model.
  const sorted = [...rows].sort((a, b) => a.model.localeCompare(b.model))
  return {
    tooltip: { trigger: 'item' },
    grid: { left: 60, right: 20, top: 20, bottom: 80 },
    xAxis: {
      type: 'category',
      data: sorted.map(r => r.model),
      axisLabel: {
        fontSize: 10,
        rotate: 25,
        formatter: (v: string) => v.split(':').pop() ?? v,
      },
    },
    yAxis: {
      type: 'value',
      // Rotated beside the axis: the full dimension labels are too long
      // for ECharts' default horizontal placement in a 60px margin.
      ...leftYAxisName(dimensionLabel(dimension)),
      min: 0,
      // The composite (TQI/PQI/HQI) is 0–100; sub-dimensions are 0–4.
      max: COMPOSITE_DIMENSIONS.has(dimension) ? 100 : 4,
    },
    series: [{
      type: 'boxplot',
      data: sorted.map(r => [r.min, r.q1, r.median, r.q3, r.max]),
    }],
  }
}

function buildTrendOption(
  series: readonly ModelTrendSeries[],
  yName: string,
  yMax?: number,
): Record<string, unknown> {
  // Series arrive pre-sorted by model from the server — one line per
  // model.
  const lines = series.map(s => ({
    name: s.model.split(':').pop() ?? s.model,
    type: 'line',
    showSymbol: s.points.length <= 30,
    data: s.points.map(p => [p.date, Number(p.value.toFixed(2))]),
  }))
  return {
    tooltip: { trigger: 'axis' },
    legend: { type: 'scroll', top: 0, textStyle: { fontSize: 10 } },
    grid: { left: 58, right: 20, top: 40, bottom: 30 },
    xAxis: { type: 'time' },
    yAxis: {
      type: 'value',
      // Unit rotated onto the left — the axis top is where the (paginated,
      // long-named) model legend renders (shared helper).
      ...leftYAxisName(yName),
      min: 0,
      max: yMax,
    },
    series: lines,
  }
}

function Sortable({ label, active, direction, onPress, className }: { label: string; active: boolean; direction: 'asc' | 'desc'; onPress: () => void; className?: string }) {
  // `aria-sort` on the <th> follows the WAI-ARIA data-table pattern so
  // screen readers announce sort state alongside the column label —
  // the visible ▲/▼ glyphs are decorative for sighted users only.
  const ariaSort: 'ascending' | 'descending' | 'none' = active
    ? direction === 'asc'
      ? 'ascending'
      : 'descending'
    : 'none'
  return (
    <th aria-sort={ariaSort} className={`py-2 px-2 font-medium ${className ?? ''}`}>
      <Button
        variant="bare"
        type="button"
        onPress={onPress}
        className={`hover:text-foreground transition-colors ${active ? 'text-foreground' : ''}`}
      >
        {label}{active ? (direction === 'asc' ? ' ▲' : ' ▼') : ''}
      </Button>
    </th>
  )
}

function SectionGrid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">{children}</div>
}

function EmptyBody({ msg }: { msg: string }) {
  return <div className="flex items-center justify-center h-[280px] text-muted-foreground text-sm">{msg}</div>
}

function formatCents(n: number | null): string {
  if (n === null) return '—'
  return `${n.toFixed(2)}¢`
}

/** One-decimal number, or em-dash for null. Used for iterations/run. */
function formatNum1(n: number | null): string {
  if (n === null) return '—'
  return n.toFixed(1)
}

/** Two-decimal number, or em-dash for null. Used for quality-per-dollar. */
function formatNum2(n: number | null): string {
  if (n === null) return '—'
  return n.toFixed(2)
}

/** Compact token count — `1.2k` past a thousand, or em-dash for null. */
function formatTokens(n: number | null): string {
  if (n === null) return '—'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n))
}

/** Agent wall-time per run — seconds, or `Xm Ys` past a minute. */
function formatDurationMs(n: number | null): string {
  if (n === null) return '—'
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`
  return `${Math.floor(n / 60_000)}m ${Math.round((n % 60_000) / 1000)}s`
}
