/**
 * Activity section — three new charts off the
 * `/bi/charts/activity` endpoint, alongside the existing
 * `ToolCallsByAgentChart` which the page composes around this:
 *
 *   - Iterations per agent per run (grouped bar)
 *   - Top tools by call count (horizontal bar)
 *   - Run schedule heatmap (day-of-week × hour-of-day, UTC)
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { leftYAxisName } from './chartAxis'
import { biAPI, type BiFilter, type ActivityChartsPayload } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate } from '@/lib/utils'
import { useAnalyticsScopeKey } from './scope'
import { ChartShell } from './ChartShell'

interface Props { filter: BiFilter }

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function ActivitySection({ filter }: Props) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery<ActivityChartsPayload>({
    queryKey: ['bi', 'activity', scopeKey, filter],
    queryFn: () => biAPI.activity(filter),
  })

  const itersOption = useMemo(() => {
    const rows = query.data?.iterationsByAgent ?? []
    if (rows.length === 0) return null
    const agents: string[] = []
    const seen = new Set<string>()
    for (const r of rows) for (const a of Object.keys(r.byAgent)) if (!seen.has(a)) { seen.add(a); agents.push(a) }
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: { type: 'scroll', top: 0 },
      grid: { left: 56, right: 20, top: 40, bottom: 60 },
      xAxis: { type: 'category', data: rows.map(r => formatDate(r.completedAt, tz)), axisLabel: { rotate: 30 } },
      yAxis: { type: 'value', ...leftYAxisName('iterations') },
      series: agents.map(a => ({
        name: a,
        type: 'bar',
        emphasis: { focus: 'series' },
        data: rows.map(r => r.byAgent[a] ?? 0),
      })),
    }
  }, [query.data, tz])

  const toolsOption = useMemo(() => {
    const rows = query.data?.topTools ?? []
    if (rows.length === 0) return null
    // Reverse so highest count appears at top of the horizontal bar.
    const reversed = [...rows].reverse()
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 130, right: 20, top: 10, bottom: 30 },
      xAxis: { type: 'value', name: 'calls' },
      yAxis: { type: 'category', data: reversed.map(r => r.tool), axisLabel: { fontSize: 11 } },
      series: [{ type: 'bar', data: reversed.map(r => r.count) }],
    }
  }, [query.data])

  const heatOption = useMemo(() => {
    const cells = query.data?.scheduleHeatmap ?? []
    if (cells.length === 0) return null
    const maxCount = cells.reduce((m, c) => Math.max(m, c.count), 0)
    return {
      tooltip: {
        position: 'top',
        formatter: (p: { data: [number, number, number] }) =>
          `${DAY_LABELS[p.data[1]]} ${p.data[0]}:00 UTC — ${p.data[2]} run${p.data[2] === 1 ? '' : 's'}`,
      },
      grid: { left: 50, right: 20, top: 10, bottom: 30 },
      xAxis: { type: 'category', data: Array.from({ length: 24 }, (_, i) => String(i)), splitArea: { show: true } },
      yAxis: { type: 'category', data: DAY_LABELS, splitArea: { show: true } },
      visualMap: {
        min: 0,
        max: Math.max(1, maxCount),
        calculable: false,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        inRange: { color: ['#eee', '#f59e0b'] },
      },
      series: [{
        type: 'heatmap',
        data: cells.map(c => [c.hour, c.dayOfWeek, c.count]),
        label: { show: false },
        emphasis: { itemStyle: { shadowBlur: 8 } },
      }],
    }
  }, [query.data])

  if (query.isError) {
    return <SectionGrid><ChartShell title="Activity" body={`Failed: ${query.error instanceof Error ? query.error.message : 'unknown error'}`} /></SectionGrid>
  }
  const loading = query.isLoading

  return (
    <SectionGrid>
      <ChartShell
        title="Iterations per agent per run"
        tooltip="How many LLM iterations each agent went through, per run. Sudden spikes flag a prompt that's confusing the model into looping, or a tool whose responses don't fit the agent's expected shape."
      >
        {loading ? <Body msg="Loading…" /> : itersOption ? <ReactECharts style={{ height: 280, width: '100%' }} notMerge option={itersOption} /> : <Body msg="No agent activity in this window." />}
      </ChartShell>
      <ChartShell
        title="Top tools by call count"
        tooltip="Most-called MCP tools across the window. Identifies which tools dominate runtime cost and surfaces dead / underutilized tools that may not be worth maintaining in the catalog."
      >
        {loading ? <Body msg="Loading…" /> : toolsOption ? <ReactECharts style={{ height: 280, width: '100%' }} notMerge option={toolsOption} /> : <Body msg="No tool calls in this window." />}
      </ChartShell>
      <div className="lg:col-span-2">
        <ChartShell
          title="Run schedule (UTC)"
          tooltip="Heatmap of when runs occurred — UTC day-of-week × hour-of-day. Reveals scheduled cadence and surprises (off-hours runs, weekend activity, missing days)."
        >
          {loading ? <Body msg="Loading…" /> : heatOption ? <ReactECharts style={{ height: 240, width: '100%' }} notMerge option={heatOption} /> : <Body msg="No runs in this window." />}
        </ChartShell>
      </div>
    </SectionGrid>
  )
}

function SectionGrid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">{children}</div>
}
function Body({ msg }: { msg: string }) {
  return <div className="flex items-center justify-center h-[260px] text-muted-foreground text-sm">{msg}</div>
}
