/**
 * Agent Memory effectiveness section — `/bi/charts/agent-memory`
 * payload rendered as:
 *
 *   - hint appearance frequency bar (top 30 by shownCount, echarts)
 *   - dead hints list (shown ≤1 time in window)
 *   - per-hint effectiveness table with sortable columns
 *
 * All three slices share the single `hints` array from the payload —
 * the section makes one fetch and decomposes locally for the views.
 *
 * The effectiveness table's baseline columns are explicitly captioned
 * "heuristic" (the payload tags `baselineKind`) — the comparison is
 * filter-matched runs that did NOT see the hint, not a controlled
 * experiment. Surface this honestly so users don't over-interpret.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { biAPI, type BiFilter, type AgentMemoryChartsPayload, type AgentMemoryHintRow } from '@/lib/api'
import { useAnalyticsScopeKey } from './scope'
import { ChartShell } from './ChartShell'
import { Button } from '@/components/ui'

/** Display label for a hint row in the analytics views.
 *
 * The backend sets `summary` to an empty string when the Hint document
 * could not be hydrated — see `summarizeHint` in `dashboardService`.
 * Going forward this is rare (the "Delete Agent Memory" action now
 * tombstones rather than hard-deletes — see `deleteAllForVariant`),
 * but HintRetrieval rows that predate the tombstone fix still
 * reference hard-deleted hints. For those we render an explicit
 * "(deleted hint)" marker rather than leaking the UUID into chart
 * labels, the dead-hints list, and the effectiveness table. */
function hintDisplayLabel(h: AgentMemoryHintRow): string {
  return h.summary || '(deleted hint)'
}

interface Props { filter: BiFilter }

type SortKey = 'shownCount' | 'meanTqiWhenShown' | 'meanTqiBaseline' | 'passRateWhenShown'

export function AgentMemorySection({ filter }: Props) {
  const scopeKey = useAnalyticsScopeKey()
  const query = useQuery<AgentMemoryChartsPayload>({
    queryKey: ['bi', 'agentMemory', scopeKey, filter],
    queryFn: () => biAPI.agentMemory(filter),
  })

  const hints = query.data?.hints ?? []

  const frequencyOption = useMemo(() => {
    if (hints.length === 0) return null
    const top = hints.slice(0, 30)
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 220, right: 30, top: 20, bottom: 30 },
      xAxis: { type: 'value', name: 'shown' },
      yAxis: {
        type: 'category',
        data: [...top].reverse().map(h => truncate(hintDisplayLabel(h), 38)),
        axisLabel: { fontSize: 11 },
      },
      series: [{
        type: 'bar',
        data: [...top].reverse().map(h => h.shownCount),
      }],
    }
  }, [hints])

  const deadHints = useMemo(
    () => hints.filter(h => h.shownCount <= 1),
    [hints],
  )

  if (query.isLoading) {
    return <SectionGrid><ChartShell title="Agent Memory" body="Loading…" /></SectionGrid>
  }
  if (query.isError) {
    return <SectionGrid><ChartShell title="Agent Memory" body={`Failed: ${query.error instanceof Error ? query.error.message : 'unknown error'}`} /></SectionGrid>
  }

  return (
    <div className="space-y-4">
      <SectionGrid>
        <ChartShell
          title="Top hints by appearance"
          tooltip="Which hints were retrieved and injected into the agent's prompt most often. A hint that surfaces frequently is influencing many runs; one that surfaces rarely may be stale or too narrow."
        >
          {frequencyOption ? (
            <ReactECharts style={{ height: 360, width: '100%' }} notMerge option={frequencyOption} />
          ) : (
            <EmptyBody msg="No hint retrievals in this window." />
          )}
        </ChartShell>
        <ChartShell
          title={`Dead hints (shown ≤ 1) — ${deadHints.length}`}
          tooltip="Hints retrieved at most once in the window — either too narrow, stale, or competing with a stronger sibling. Candidates for review or removal from the corpus."
        >
          <DeadHintList
            rows={deadHints}
            retrievalCount={query.data?.retrievalCount ?? 0}
            hintCount={hints.length}
          />
        </ChartShell>
      </SectionGrid>
      <ChartShell
        title="Per-hint effectiveness"
        tooltip="Per-hint comparison: mean TQI and pass rate on runs that saw the hint vs filter-matched runs that did NOT. Heuristic baseline — not a controlled experiment — so use to spot direction, not magnitude."
      >
        <EffectivenessTable hints={hints} baselineKind={query.data?.baselineKind ?? 'none'} />
      </ChartShell>
    </div>
  )
}

/** An empty dead-hints list means three different things, and only one of
 * them is "every hint surfaced at least twice". With no hint-shown rows in
 * the window there is nothing to judge. A row can also hold zero notes,
 * because a lookup that finds nothing is still recorded, so rows can exist
 * while no note was ever shown. */
function DeadHintList({ rows, retrievalCount, hintCount }: {
  rows: AgentMemoryHintRow[]
  retrievalCount: number
  hintCount: number
}) {
  if (retrievalCount === 0) {
    return <EmptyBody msg="No hint retrievals in this window." />
  }
  if (hintCount === 0) {
    return <EmptyBody msg="Agents looked for hints in this window but none were found." />
  }
  if (rows.length === 0) {
    return <EmptyBody msg="No dead hints — every hint surfaced at least twice." />
  }
  return (
    <div className="max-h-[340px] overflow-auto text-sm space-y-1">
      {rows.slice(0, 50).map(h => (
        <div key={h.hintId} className="flex items-baseline gap-2">
          <span className="text-muted-foreground tabular-nums w-6 text-right flex-shrink-0">{h.shownCount}</span>
          <span className="truncate">{hintDisplayLabel(h)}</span>
        </div>
      ))}
      {rows.length > 50 && (
        <div className="text-xs text-muted-foreground pt-1">+ {rows.length - 50} more</div>
      )}
    </div>
  )
}

function EffectivenessTable({
  hints,
  baselineKind,
}: {
  hints: AgentMemoryHintRow[]
  baselineKind: 'heuristic' | 'none'
}) {
  const [sortKey, setSortKey] = useState<SortKey>('shownCount')
  const [direction, setDirection] = useState<'asc' | 'desc'>('desc')

  const sorted = useMemo(() => {
    const arr = [...hints]
    arr.sort((a, b) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      // Null-aware sort — nulls always fall to the bottom regardless
      // of direction, since "no data" isn't a meaningful comparison.
      const an = av === null || av === undefined
      const bn = bv === null || bv === undefined
      if (an && bn) return 0
      if (an) return 1
      if (bn) return -1
      const cmp = (av as number) - (bv as number)
      return direction === 'asc' ? cmp : -cmp
    })
    return arr
  }, [hints, sortKey, direction])

  if (hints.length === 0) {
    return <EmptyBody msg="No hint retrievals in this window." />
  }

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-2 pr-4 font-medium">Hint</th>
              <Sortable label="Shown" active={sortKey === 'shownCount'} direction={direction} onPress={() => toggleSort('shownCount')} className="text-right" />
              <Sortable label="Mean TQI shown" active={sortKey === 'meanTqiWhenShown'} direction={direction} onPress={() => toggleSort('meanTqiWhenShown')} className="text-right" />
              <Sortable label="Mean TQI baseline" active={sortKey === 'meanTqiBaseline'} direction={direction} onPress={() => toggleSort('meanTqiBaseline')} className="text-right" />
              <Sortable label="Pass rate shown" active={sortKey === 'passRateWhenShown'} direction={direction} onPress={() => toggleSort('passRateWhenShown')} className="text-right" />
              <th className="py-2 pl-4 font-medium text-right">Pass rate baseline</th>
            </tr>
          </thead>
          <tbody>
            {sorted.slice(0, 100).map(h => (
              <tr key={h.hintId} className="border-b last:border-b-0">
                <td className="py-2 pr-4 align-top">
                  <div className="truncate max-w-[420px]" title={hintDisplayLabel(h)}>
                    {hintDisplayLabel(h)}
                  </div>
                </td>
                <td className="py-2 px-2 text-right tabular-nums">{h.shownCount}</td>
                <td className="py-2 px-2 text-right tabular-nums">{formatTqi(h.meanTqiWhenShown)}</td>
                <td className="py-2 px-2 text-right tabular-nums text-muted-foreground">{formatTqi(h.meanTqiBaseline)}</td>
                <td className="py-2 px-2 text-right tabular-nums">{formatRate(h.passRateWhenShown)}</td>
                <td className="py-2 pl-4 text-right tabular-nums text-muted-foreground">{formatRate(h.passRateBaseline)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="text-xs text-muted-foreground mt-2">
        {baselineKind === 'heuristic'
          ? 'Baseline = filter-matched runs that did NOT see this hint (heuristic, not a controlled comparison).'
          : 'Baseline unavailable — no comparable runs in window.'}
      </div>
    </div>
  )

  function toggleSort(next: SortKey) {
    if (next === sortKey) {
      setDirection(d => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(next)
      setDirection('desc')
    }
  }
}

function Sortable({ label, active, direction, onPress, className }: { label: string; active: boolean; direction: 'asc' | 'desc'; onPress: () => void; className?: string }) {
  return (
    <th
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`py-2 px-2 font-medium ${className ?? ''}`}
    >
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

function formatTqi(n: number | null): string {
  if (n === null) return '—'
  return n.toFixed(1)
}

function formatRate(n: number | null): string {
  if (n === null) return '—'
  return `${Math.round(n * 100)}%`
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}
