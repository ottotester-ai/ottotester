/**
 * Stacked bar chart — per-run cost in dollars, stacked by agent.
 * X axis is run completedAt; series are agent names. Answers
 * "which agents contribute most to per-run spend?".
 *
 * Costs come from `runMetrics.byAgent[*].costCents`; converted
 * to dollars (×0.01) at render time. Agents that contributed zero
 * cost in a run are omitted by the backend.
 *
 * X-axis labels include a short suffix (`#1`, `#2`, …) when
 * multiple runs share the same calendar day, so a viewer can
 * distinguish bars without checking the tooltip. The full
 * timestamp is in the tooltip.
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { leftYAxisName } from './chartAxis'
import { escapeForTooltip } from './chartTooltip'
import { biAPI, type BiFilter, type CostByAgentPayload } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate, formatLocalDateTime } from '@/lib/utils'
import { useAnalyticsScopeKey } from './scope'
import { ChartShell } from './ChartShell'

interface Props {
  filter: BiFilter
}

export function CostByAgentChart({ filter }: Props) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery<CostByAgentPayload>({
    queryKey: ['bi', 'costByAgent', scopeKey, filter],
    queryFn: () => biAPI.costByAgent(filter),
  })

  const option = useMemo(() => {
    const payload = query.data
    if (!payload || payload.runs.length === 0) return null

    // Preserve backend run order (oldest → newest from the service);
    // unique x-axis labels for same-day runs (#1, #2, …) so echarts'
    // category de-dup doesn't merge bars and viewers can tell
    // identical-date entries apart.
    //
    // Single pass: capture each run's calendar day + its per-day
    // ordinal in the same map. After the loop, `dayCounts.get(day)`
    // holds the per-day TOTAL — because we incremented on every
    // occurrence — so the second pass can reuse it directly to apply
    // `#1` retroactively to the first occurrence ONLY when there are
    // duplicates. Without this a first-of-three would show as bare
    // `Sep 14`, leaving the viewer wondering why #2 and #3 have
    // suffixes but #1 doesn't.
    const dayCounts = new Map<string, number>()
    const xLabels: string[] = []
    const xTooltips: string[] = []
    const perRunDay: string[] = []
    for (const r of payload.runs) {
      const day = formatDate(r.completedAt, tz)
      const n = (dayCounts.get(day) ?? 0) + 1
      dayCounts.set(day, n)
      perRunDay.push(day)
      xLabels.push(n === 1 ? day : `${day} #${n}`)
      xTooltips.push(formatLocalDateTime(r.completedAt, tz))
    }
    for (let i = 0; i < payload.runs.length; i++) {
      const day = perRunDay[i]
      if ((dayCounts.get(day) ?? 0) > 1 && !xLabels[i].includes('#')) {
        xLabels[i] = `${day} #1`
      }
    }

    // Collect the union of agent names across all runs, preserving
    // first-seen order so the legend stays stable.
    const allAgents: string[] = []
    const seen = new Set<string>()
    for (const r of payload.runs) {
      for (const a of Object.keys(r.byAgent)) {
        if (!seen.has(a)) {
          seen.add(a)
          allAgents.push(a)
        }
      }
    }
    const series = allAgents.map(agent => ({
      name: agent,
      type: 'bar' as const,
      stack: 'cost',
      emphasis: { focus: 'series' as const },
      // cents → dollars; missing agents in a run contribute 0
      data: payload.runs.map(r => (r.byAgent[agent] ?? 0) / 100),
    }))

    return {
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        valueFormatter: (v: number) => `$${v.toFixed(2)}`,
        formatter: (params: Array<{ name: string; dataIndex: number; seriesName: string; value: number }>) => {
          if (!params.length) return ''
          const idx = params[0].dataIndex
          // The run's time and the agent name come from stored data, and
          // ECharts renders this string as HTML, so both are escaped.
          const head = `<div><strong>${escapeForTooltip(xTooltips[idx] ?? '')}</strong></div>`
          const rows = params
            .filter(p => p.value > 0)
            .map(p => `<div>${escapeForTooltip(p.seriesName)}: $${p.value.toFixed(2)}</div>`)
            .join('')
          return head + rows
        },
      },
      legend: { type: 'scroll', top: 0 },
      grid: { left: 62, right: 20, top: 40, bottom: 60 },
      xAxis: {
        type: 'category',
        data: xLabels,
        axisLabel: { rotate: 30 },
      },
      yAxis: {
        type: 'value',
        ...leftYAxisName('USD'),
        axisLabel: { formatter: (v: number) => `$${v.toFixed(2)}` },
      },
      series,
    }
  }, [query.data, tz])

  if (query.isLoading) return <ChartShell title="Cost per run, by agent" body="Loading…" />
  if (query.isError) {
    return (
      <ChartShell
        title="Cost per run, by agent"
        body={`Failed to load: ${query.error instanceof Error ? query.error.message : 'unknown error'}`}
      />
    )
  }
  const runCount = query.data?.runs.length ?? 0
  if (!option || runCount === 0) {
    return <ChartShell title="Cost per run, by agent" body="No runs in this window." />
  }

  return (
    <ChartShell
      title={`Cost per run, by agent (${runCount} run${runCount === 1 ? '' : 's'})`}
      tooltip="Stacked bar showing dollar cost contributed by each agent per run, oldest run on the left. Spikes flag expensive runs; tall stacks indicate which agents drove cost on that day."
    >
      <ReactECharts style={{ height: 360, width: '100%' }} notMerge option={option} />
    </ChartShell>
  )
}
