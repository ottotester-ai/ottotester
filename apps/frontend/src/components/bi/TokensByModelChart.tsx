/**
 * Line chart — total tokens consumed per model per UTC day across
 * the filter window. One series per model, sorted by total tokens
 * descending so dominant models appear first in the legend
 * (sort order set by the backend). Answers "which models are
 * doing the most work over time?".
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { leftYAxisName } from './chartAxis'
import { biAPI, type BiFilter, type TokensByModelPayload } from '@/lib/api'
import { useAnalyticsScopeKey } from './scope'
import { ChartShell } from './ChartShell'

interface Props {
  filter: BiFilter
}

export function TokensByModelChart({ filter }: Props) {
  const scopeKey = useAnalyticsScopeKey()
  const query = useQuery<TokensByModelPayload>({
    queryKey: ['bi', 'tokensByModel', scopeKey, filter],
    queryFn: () => biAPI.tokensByModel(filter),
  })

  const option = useMemo(() => {
    const payload = query.data
    if (!payload || payload.series.length === 0) return null

    // Union of all dates across all series so the x axis is dense
    // and lines align vertically. Missing series-points render as
    // 0 rather than gaps.
    const allDates = Array.from(
      new Set(payload.series.flatMap(s => s.points.map(p => p.date))),
    ).sort()

    // Index per-series points by date once so the per-cell lookup
    // is O(1). Prior to this the per-cell `find` was O(points)
    // inside the dates × series loop.
    const series = payload.series.map(s => {
      const tokenByDate = new Map<string, number>()
      for (const p of s.points) tokenByDate.set(p.date, p.tokens)
      return {
        name: s.modelSpec,
        type: 'line' as const,
        smooth: true,
        showSymbol: s.points.length < 20, // hide dots on dense series
        emphasis: { focus: 'series' as const },
        data: allDates.map(date => tokenByDate.get(date) ?? 0),
      }
    })

    return {
      tooltip: {
        trigger: 'axis',
        valueFormatter: (v: number) => v.toLocaleString(),
      },
      legend: { type: 'scroll', top: 0 },
      grid: { left: 60, right: 20, top: 40, bottom: 60 },
      xAxis: {
        type: 'category',
        data: allDates,
        axisLabel: { rotate: 30 },
      },
      yAxis: {
        type: 'value',
        ...leftYAxisName('tokens'),
        axisLabel: { formatter: (v: number) => `${(v / 1000).toFixed(0)}k` },
      },
      series,
    }
  }, [query.data])

  if (query.isLoading) return <ChartShell title="Tokens by model over time" body="Loading…" />
  if (query.isError) {
    return (
      <ChartShell
        title="Tokens by model over time"
        body={`Failed to load: ${query.error instanceof Error ? query.error.message : 'unknown error'}`}
      />
    )
  }
  if (!option) {
    return <ChartShell title="Tokens by model over time" body="No runs in this window." />
  }

  return (
    <ChartShell
      title="Tokens by model over time"
      tooltip="Total prompt + completion tokens consumed per LLM model, bucketed by UTC day. Used to track adoption of new models and cost shifts when prompts change."
    >
      <ReactECharts style={{ height: 360, width: '100%' }} notMerge option={option} />
    </ChartShell>
  )
}
