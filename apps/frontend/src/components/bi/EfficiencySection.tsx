/**
 * Efficiency section — three new charts off the
 * `/bi/charts/efficiency` endpoint, alongside the two existing
 * charts (CostByAgent + TokensByModel) which the page composes
 * around this component:
 *
 *   - Cache hit ratio per agent (bar)
 *   - Wall-clock breakdown per run (stacked bar: agent vs Playwright)
 *   - Pass rate vs cost scatter (one dot per run)
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { leftYAxisName } from './chartAxis'
import { escapeForTooltip } from './chartTooltip'
import { biAPI, type BiFilter, type EfficiencyChartsPayload } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate } from '@/lib/utils'
import { useAnalyticsScopeKey } from './scope'
import { ChartShell } from './ChartShell'

interface Props { filter: BiFilter }

export function EfficiencySection({ filter }: Props) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery<EfficiencyChartsPayload>({
    queryKey: ['bi', 'efficiency', scopeKey, filter],
    queryFn: () => biAPI.efficiency(filter),
  })

  const cacheOption = useMemo(() => {
    const rows = query.data?.cacheHitRatio ?? []
    const usable = rows.filter(r => r.ratio !== null)
    if (usable.length === 0) return null
    return {
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        valueFormatter: (v: number) => `${(v * 100).toFixed(1)}%`,
      },
      grid: { left: 80, right: 20, top: 20, bottom: 30 },
      xAxis: { type: 'value', max: 1, axisLabel: { formatter: (v: number) => `${(v * 100).toFixed(0)}%` } },
      yAxis: { type: 'category', data: usable.map(r => r.agent) },
      series: [{ type: 'bar', data: usable.map(r => r.ratio ?? 0) }],
    }
  }, [query.data])

  const wallOption = useMemo(() => {
    const rows = query.data?.wallClock ?? []
    if (rows.length === 0) return null
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (v: number) => `${(v / 1000).toFixed(1)}s` },
      legend: { top: 0 },
      grid: { left: 60, right: 20, top: 40, bottom: 50 },
      xAxis: { type: 'category', data: rows.map(r => formatDate(r.completedAt, tz)), axisLabel: { rotate: 30 } },
      yAxis: { type: 'value', ...leftYAxisName('seconds'), axisLabel: { formatter: (v: number) => `${(v / 1000).toFixed(0)}s` } },
      series: [
        { name: 'Agent thinking', type: 'bar', stack: 'wall', data: rows.map(r => r.agentMs) },
        { name: 'Playwright', type: 'bar', stack: 'wall', data: rows.map(r => r.playwrightMs) },
      ],
    }
  }, [query.data, tz])

  const scatterOption = useMemo(() => {
    const pts = query.data?.passRateVsCost ?? []
    if (pts.length === 0) return null
    return {
      tooltip: {
        trigger: 'item',
        // The run id is stored data and ECharts renders this string as
        // HTML, so it is escaped; the numbers are formatted here.
        formatter: (p: { data: [number, number, string, number] }) =>
          `Run: ${escapeForTooltip(String(p.data[2]))}<br/>Pass rate: ${(p.data[0] * 100).toFixed(0)}%<br/>Cost: $${(p.data[1] / 100).toFixed(2)}<br/>Tests: ${p.data[3]}`,
      },
      grid: { left: 60, right: 20, top: 20, bottom: 50 },
      xAxis: { type: 'value', name: 'Pass rate', max: 1, axisLabel: { formatter: (v: number) => `${(v * 100).toFixed(0)}%` } },
      yAxis: { type: 'value', name: 'Cost', axisLabel: { formatter: (v: number) => `$${(v / 100).toFixed(2)}` } },
      series: [{
        type: 'scatter',
        symbolSize: 10,
        data: pts.map(p => [p.passRate, p.costCents, p.runId, p.testCount]),
      }],
    }
  }, [query.data])

  if (query.isError) {
    return <SectionGrid><ChartShell title="Efficiency" body={`Failed: ${query.error instanceof Error ? query.error.message : 'unknown error'}`} /></SectionGrid>
  }
  const loading = query.isLoading

  return (
    <SectionGrid>
      <ChartShell
        title="Cache hit ratio by agent"
        tooltip="Fraction of each agent's prompt tokens that hit the LLM provider's prompt cache. Higher is better — less repeat work, lower cost per iteration. A drop here often signals a prompt change that invalidated the cache."
      >
        {loading ? <Body msg="Loading…" /> : cacheOption ? <ReactECharts style={{ height: 260, width: '100%' }} notMerge option={cacheOption} /> : <Body msg="No agent activity in this window." />}
      </ChartShell>
      <ChartShell
        title="Wall-clock breakdown (agent vs Playwright)"
        tooltip="Where each run's wall-clock time went: agent reasoning (planner/generator/healer/auditor) vs Playwright execution. Helps decide whether to optimize prompts or the test suite."
      >
        {loading ? <Body msg="Loading…" /> : wallOption ? <ReactECharts style={{ height: 260, width: '100%' }} notMerge option={wallOption} /> : <Body msg="No runs in this window." />}
      </ChartShell>
      <ChartShell
        title="Pass rate vs cost"
        tooltip="Scatter plot: each run's test pass rate against its total cost in dollars. Top-left points (high pass rate, low cost) are the goal; bottom-right points are expensive flaky runs that deserve attention."
      >
        {loading ? <Body msg="Loading…" /> : scatterOption ? <ReactECharts style={{ height: 260, width: '100%' }} notMerge option={scatterOption} /> : <Body msg="No runs with executed tests in this window." />}
      </ChartShell>
    </SectionGrid>
  )
}

function SectionGrid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">{children}</div>
}
function Body({ msg }: { msg: string }) {
  return <div className="flex items-center justify-center h-[240px] text-muted-foreground text-sm">{msg}</div>
}
