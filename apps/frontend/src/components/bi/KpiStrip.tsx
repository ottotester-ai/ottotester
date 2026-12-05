/**
 * KPI strip — at-a-glance totals across the filter window.
 * Four cards: cost, runs, tokens, Playwright
 * runtime. Renders mid-density numbers so the page doesn't look
 * thin when run history is light.
 *
 * No quality card. The strip sits above the tab strip, so every
 * card also shows on the Cost, Activity and Model Leaderboard
 * tabs, where a 0-100 quality score beside four spend-and-volume
 * totals reads as out of place. TQI keeps its own home on the
 * Generation quality tab: the trend chart and the per-test table.
 * The payload still carries `meanTqi`; nothing renders it here.
 *
 * The cost-estimate note sits under the cards, so it shows once above
 * the tabs and covers every cost figure on every tab, Total spend
 * included, without each chart repeating it.
 */
import { useQuery } from '@tanstack/react-query'
import { DollarSign, ListChecks, Hash, Timer } from 'lucide-react'
import { biAPI, type BiFilter, type KpiSummaryPayload } from '@/lib/api'
import { CostEstimateNote } from './CostEstimateNote'
import { useAnalyticsScopeKey } from './scope'

interface Props { filter: BiFilter }

export function KpiStrip({ filter }: Props) {
  // Scope-key discriminator instead of workspaceId — the admin
  // mount has no workspace context, and `useAppContext()` would
  // throw outside its provider.
  const scopeKey = useAnalyticsScopeKey()
  const query = useQuery<KpiSummaryPayload>({
    queryKey: ['bi', 'kpiSummary', scopeKey, filter],
    queryFn: () => biAPI.kpiSummary(filter),
  })

  const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`
  const data = query.data
  const loading = query.isLoading
  return (
    <>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
        <Card icon={DollarSign} label="Total spend" value={loading || !data ? '—' : dollars(data.totalCostCents)} />
        <Card icon={ListChecks} label="Runs" value={loading || !data ? '—' : String(data.runCount)} />
        <Card icon={Hash} label="Tokens" value={loading || !data ? '—' : data.totalTokens.toLocaleString()} />
        <Card icon={Timer} label="Playwright time" value={loading || !data ? '—' : formatMs(data.totalPlaywrightRuntimeMs)} />
      </div>
      <CostEstimateNote className="-mt-1 mb-4" />
    </>
  )
}

function Card({ icon: Icon, label, value }: { icon: React.ComponentType<{ className?: string }>; label: string; value: string | number }) {
  return (
    <div className="rounded-lg border bg-card p-3 flex items-center gap-3">
      <Icon className="h-5 w-5 text-muted-foreground flex-shrink-0" />
      <div className="min-w-0">
        <div className="text-xs text-muted-foreground truncate">{label}</div>
        <div className="text-lg font-semibold truncate">{value}</div>
      </div>
    </div>
  )
}

function formatMs(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = ms / 60_000
  if (minutes < 60) return `${minutes.toFixed(1)}m`
  return `${(minutes / 60).toFixed(1)}h`
}
