/**
 * Generic quality charts section — the shared engine behind the Test /
 * Plan / Heal / CQI "Charts" tabs.
 *
 * Each tab supplies a `QualityChartsConfig<TPayload>` describing its
 * fetcher + how to map the payload into the ECharts option shapes; this
 * component owns the query plumbing, the 2-column grid, loading/error
 * fallthroughs, and per-card empty states. Adding a quality dimension is a
 * new config file, not a new component. A config renders three to four
 * cards: `trend` + `distribution` always, `radar` OR `dimensionBar` for the
 * per-dimension mean, and `flagRate` only when the rubric has deterministic
 * flags (radar and flagRate are optional).
 *
 * The layout is intentionally not configurable — see `types.ts`
 * "No layout knobs" — so all three tabs stay aligned. A per-tab
 * override would be sprawl in service of a flexibility nobody is
 * asking for.
 */
import { useMemo, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate } from '@/lib/utils'
import { useAnalyticsScopeKey } from '../scope'
import { ChartShell } from '../ChartShell'
import { DimensionLegend } from './DimensionLegend'
import { wrapAxisName } from '../DimensionRadar'
import type { QualityChartsConfig } from './types'

interface Props<TPayload> {
  config: QualityChartsConfig<TPayload>
}

export function QualityChartsSection<TPayload>({ config }: Props<TPayload>) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery<TPayload>({
    // Prepend the scope key so an admin → org scope switch
    // invalidates these queries automatically.
    queryKey: [scopeKey, ...config.queryKey],
    queryFn: config.fetcher,
  })

  const data = query.data
  // Materialize radar / dimension-bar data once so the footer (rendered
  // below) and the option builder share one invocation of the per-tab
  // lambda. Both are optional (a config supplies radar OR dimensionBar, or
  // neither), so guard on presence.
  const radarData = useMemo(
    () => (data && config.radar ? config.radar.data(data) : null),
    [data, config],
  )
  const dimensionBarData = useMemo(
    () => (data && config.dimensionBar ? config.dimensionBar.data(data) : null),
    [data, config],
  )
  const trendOption = useMemo(() => buildTrendOption(data, config, tz), [data, config, tz])
  const radarOption = useMemo(() => buildRadarOption(radarData), [radarData])
  const dimensionBarOption = useMemo(
    () => buildDimensionBarOption(dimensionBarData, config),
    [dimensionBarData, config],
  )
  const distOption = useMemo(() => buildDistributionOption(data, config), [data, config])
  const flagOption = useMemo(() => buildFlagRateOption(data, config), [data, config])

  if (query.isLoading) {
    return (
      <SectionGrid>
        <ChartShell title={config.trend.title} body="Loading…" />
      </SectionGrid>
    )
  }
  if (query.isError) {
    const msg = query.error instanceof Error ? query.error.message : 'unknown error'
    return (
      <SectionGrid>
        <ChartShell title={config.trend.title} body={`Failed: ${msg}`} />
      </SectionGrid>
    )
  }

  const radarFooter = radarData?.footer ?? null
  // Dimension ids on the radar axes drive the meaning legend;
  // collect them once so the legend renders below the radar chart.
  const radarDimensionIds = (radarData?.axes ?? [])
    .map(a => a.id)
    .filter((id): id is string => Boolean(id))
  // Same meaning-legend treatment for the dimension-bar alternative.
  const barFooter = dimensionBarData?.footer ?? null
  const barDimensionIds = (dimensionBarData?.bars ?? [])
    .map(b => b.id)
    .filter((id): id is string => Boolean(id))

  return (
    <SectionGrid>
      <ChartShell title={config.trend.title} tooltip={config.trend.tooltip}>
        {trendOption ? <Chart option={trendOption} /> : <EmptyBody msg={config.trend.emptyMessage} />}
      </ChartShell>
      {config.radar && (
        <ChartShell title={config.radar.title} tooltip={config.radar.tooltip} footer={radarFooter}>
          {radarOption ? <Chart option={radarOption} /> : <EmptyBody msg={config.radar.emptyMessage} />}
          {/* Meaning legend — rendered whenever the radar has
              data, so a reader sees what each axis measures, its
              validation/verification tag, and its weight without leaving
              the page. Suppressed on the empty state (nothing to explain). */}
          {radarOption && radarDimensionIds.length > 0 && (
            <DimensionLegend dimensionIds={radarDimensionIds} />
          )}
        </ChartShell>
      )}
      {/* A config supplies radar OR dimensionBar, never both (see types.ts).
          Guard structurally so a misconfigured config that sets both renders
          only the radar rather than two per-dimension cards. */}
      {!config.radar && config.dimensionBar && (
        <ChartShell title={config.dimensionBar.title} tooltip={config.dimensionBar.tooltip} footer={barFooter}>
          {dimensionBarOption ? (
            <Chart option={dimensionBarOption} />
          ) : (
            <EmptyBody msg={config.dimensionBar.emptyMessage} />
          )}
          {dimensionBarOption && barDimensionIds.length > 0 && (
            <DimensionLegend dimensionIds={barDimensionIds} />
          )}
        </ChartShell>
      )}
      <ChartShell title={config.distribution.title} tooltip={config.distribution.tooltip}>
        {distOption ? <Chart option={distOption} /> : <EmptyBody msg={config.distribution.emptyMessage} />}
      </ChartShell>
      {config.flagRate && (
        <ChartShell title={config.flagRate.title} tooltip={config.flagRate.tooltip}>
          {flagOption ? <Chart option={flagOption} /> : <EmptyBody msg={config.flagRate.emptyMessage} />}
        </ChartShell>
      )}
    </SectionGrid>
  )
}

function Chart({ option }: { option: object }): ReactNode {
  return <ReactECharts style={{ height: 300, width: '100%' }} notMerge option={option} />
}

function SectionGrid({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">{children}</div>
}

function EmptyBody({ msg }: { msg: string }) {
  return (
    <div className="flex items-center justify-center h-[280px] text-muted-foreground text-sm">
      {msg}
    </div>
  )
}

// ── ECharts option builders ─────────────────────────────────────
//
// All four return `null` when the payload has nothing to show so
// the caller can render the per-card empty state instead. They're
// pure of any DOM / hooks so unit-testable in isolation if a future
// regression makes that worth doing; for now they're file-local
// since QualityChartsSection is their only consumer.

function buildTrendOption<TPayload>(
  data: TPayload | undefined,
  config: QualityChartsConfig<TPayload>,
  tz: string,
): object | null {
  if (!data) return null
  const points = config.trend.points(data)
  if (points.length === 0) return null
  return {
    tooltip: { trigger: 'axis' },
    grid: { left: 50, right: 20, top: 30, bottom: 60 },
    xAxis: {
      type: 'category',
      data: points.map(p => formatDate(p.completedAt, tz)),
      axisLabel: { rotate: 30 },
    },
    yAxis: { type: 'value', name: config.trend.yAxisName, max: 100, min: 0 },
    series: [
      {
        name: config.trend.seriesName,
        type: 'line',
        smooth: true,
        data: points.map(p => p.value),
      },
    ],
  }
}

function buildRadarOption(
  radar: ReturnType<NonNullable<QualityChartsConfig<unknown>['radar']>['data']> | null,
): object | null {
  if (!radar || radar.axes.length === 0) return null
  return {
    tooltip: {},
    radar: {
      indicator: radar.axes.map(a => ({ name: a.name, max: a.max ?? 4 })),
      radius: 90,
      // Same wrapping as the drill-down radars, so the full labels fit
      // a half-width card.
      axisName: { formatter: wrapAxisName },
    },
    series: [
      {
        type: 'radar',
        data: [
          {
            value: radar.axes.map(a => a.value),
            name: 'Mean per-dimension (0–4)',
            areaStyle: { opacity: 0.25 },
          },
        ],
      },
    ],
  }
}

function buildDimensionBarOption<TPayload>(
  bars: { bars: Array<{ name: string; value: number; max?: number; id?: string }>; footer?: string | null } | null,
  config: QualityChartsConfig<TPayload>,
): object | null {
  if (!bars || bars.bars.length === 0 || !config.dimensionBar) return null
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 50, right: 20, top: 30, bottom: 40 },
    xAxis: { type: 'category', data: bars.bars.map(b => b.name) },
    yAxis: { type: 'value', name: config.dimensionBar.yAxisName, min: 0, max: 4 },
    series: [{ type: 'bar', data: bars.bars.map(b => b.value), barMaxWidth: 60 }],
  }
}

function buildDistributionOption<TPayload>(
  data: TPayload | undefined,
  config: QualityChartsConfig<TPayload>,
): object | null {
  if (!data) return null
  const dist = config.distribution.buckets(data)
  if (dist.length === 0 || dist.every(d => d.count === 0)) return null
  return {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 40, right: 20, top: 30, bottom: 40 },
    xAxis: {
      type: 'category',
      data: dist.map(d => `${d.bucket}–${d.bucket + 9}`),
      name: config.distribution.xAxisName,
    },
    yAxis: { type: 'value', name: config.distribution.yAxisName },
    series: [{ type: 'bar', data: dist.map(d => d.count) }],
  }
}

function buildFlagRateOption<TPayload>(
  data: TPayload | undefined,
  config: QualityChartsConfig<TPayload>,
): object | null {
  if (!data || !config.flagRate) return null
  const rows = config.flagRate.points(data)
  if (rows.length === 0) return null
  const dates = rows.map(r => r.date)
  return {
    tooltip: { trigger: 'axis' },
    legend: { type: 'scroll', top: 0 },
    grid: { left: 40, right: 20, top: 40, bottom: 50 },
    xAxis: { type: 'category', data: dates, axisLabel: { rotate: 30 } },
    yAxis: { type: 'value', name: config.flagRate.yAxisName },
    // The per-series fields aren't on the public FlagRateRow type
    // (it advertises only `date` so each payload row type satisfies
    // it without an index signature) — widen to a string-indexed
    // record locally to read them by key.
    series: config.flagRate.series.map(s => ({
      name: s.name,
      type: 'line',
      stack: 'flags',
      areaStyle: {},
      data: rows.map(r => ((r as unknown as Record<string, number>)[s.key]) ?? 0),
    })),
  }
}
