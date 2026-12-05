/**
 * Grouped bar chart — aggregate MCP tool-call counts across the
 * filter window, grouped by agent and tool. Answers "which tools
 * does each phase rely on most?".
 *
 * Echarts setup: tools become the x-axis categories; agents become
 * the series (one bar per tool, color-coded by agent). The backend
 * returns rows pre-sorted by (agent, tool); we preserve that order
 * for the legend rather than re-sorting, so the canonical pipeline
 * agent order (planner → generator → healer → ...) survives to the
 * UI when present.
 *
 * Empty data renders a "no runs in this window" placeholder rather
 * than an empty canvas — operators can tell "feature works, no
 * data yet" apart from "feature broken."
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { leftYAxisName } from './chartAxis'
import { biAPI, type BiFilter, type ToolCallsByAgentPayload } from '@/lib/api'
import { useAnalyticsScopeKey } from './scope'
import { ChartShell } from './ChartShell'

interface Props {
  filter: BiFilter
}

export function ToolCallsByAgentChart({ filter }: Props) {
  // Cache key includes the analytics scope key (workspace
  // context isn't available on the admin mount). Switching
  // between admin/global and a future single-org scope blows the
  // cache; otherwise data from the prior scope would render for a
  // frame.
  const scopeKey = useAnalyticsScopeKey()
  const query = useQuery<ToolCallsByAgentPayload>({
    queryKey: ['bi', 'toolCallsByAgent', scopeKey, filter],
    queryFn: () => biAPI.toolCallsByAgent(filter),
  })

  // Build the echarts option once per data fetch. Memoizing avoids
  // recomputing on filter-prop reference changes that don't actually
  // change the data (react-query already deduplicates by queryKey).
  const option = useMemo(() => {
    const payload = query.data
    if (!payload || payload.rows.length === 0) return null

    // Preserve the backend's row order to keep legend stable. Use
    // insertion-order sets (no `.sort()`) so the canonical pipeline
    // sequence the backend provides flows through.
    const tools: string[] = []
    const toolSet = new Set<string>()
    const agents: string[] = []
    const agentSet = new Set<string>()
    // Index `count` lookups so the per-cell read is O(1) instead of
    // O(rows) inside the agents × tools loop.
    const countByKey = new Map<string, number>()
    for (const r of payload.rows) {
      if (!agentSet.has(r.agent)) {
        agentSet.add(r.agent)
        agents.push(r.agent)
      }
      if (!toolSet.has(r.tool)) {
        toolSet.add(r.tool)
        tools.push(r.tool)
      }
      countByKey.set(`${r.agent}|${r.tool}`, r.count)
    }

    const series = agents.map(agent => ({
      name: agent,
      type: 'bar' as const,
      emphasis: { focus: 'series' as const },
      data: tools.map(tool => countByKey.get(`${agent}|${tool}`) ?? 0),
    }))

    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: { type: 'scroll', top: 0 },
      grid: { left: 56, right: 20, top: 40, bottom: 60 },
      xAxis: { type: 'category', data: tools, axisLabel: { rotate: 30 } },
      yAxis: { type: 'value', ...leftYAxisName('calls') },
      series,
    }
  }, [query.data])

  if (query.isLoading) return <ChartShell title="Tool calls per agent" body="Loading…" />
  if (query.isError) {
    return (
      <ChartShell
        title="Tool calls per agent"
        body={`Failed to load: ${query.error instanceof Error ? query.error.message : 'unknown error'}`}
      />
    )
  }
  const runCount = query.data?.runCount ?? 0
  if (!option || runCount === 0) {
    return <ChartShell title="Tool calls per agent" body="No runs in this window." />
  }

  return (
    <ChartShell
      title={`Tool calls per agent (${runCount} run${runCount === 1 ? '' : 's'})`}
      tooltip="How many times each agent called each MCP tool (browser_click, browser_navigate, ...). Summed across every run in the filter window. Identifies which tools dominate each agent's work."
    >
      <ReactECharts style={{ height: 360, width: '100%' }} notMerge option={option} />
    </ChartShell>
  )
}
