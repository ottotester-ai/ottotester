/**
 * Test cost table — the Cost tab's "By test" lens. One row per
 * test: what it cost across proposal, plan, generation, and heal, plus a
 * total with a mini stacked bar showing where the money went.
 *
 * A thin wrapper over the generic `QualityReportTable` (reused flat: no
 * per-row expansion, initial sort by total cost). Every figure is in
 * cents, fractional because shared stages are divided; a dash means that
 * stage had no priced work on record for the test in the window.
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { biAPI, type BiFilter, type TestCostRow } from '@/lib/api'
import { useAnalyticsScopeKey } from '../scope'
import { QualityReportTable, type QualityReportFeatures } from './QualityReportTable'
import { CsvExportButton } from './CsvExportButton'
import { ScopeBreadcrumb, formatCostCents } from './shared'

/** One stage → its bar / header-dot color. Distinct, and aligned with
 * the proposer purple used on the Model Leaderboard scatter. */
const STAGE_BAR: Record<'proposal' | 'plan' | 'generation' | 'heal', string> = {
  proposal: 'bg-violet-600',
  plan: 'bg-blue-600',
  generation: 'bg-green-600',
  heal: 'bg-amber-600',
}

/** Small color dot beside a stage header, matching its bar segment. */
function StageDot({ stage }: { stage: keyof typeof STAGE_BAR }) {
  return <span className={`mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle ${STAGE_BAR[stage]}`} />
}

/** A right-aligned cost cell: the amount, with an optional "÷ N" hint
 * beneath explaining a shared stage's divisor. */
function CostCell({ cents, hint }: { cents: number | null; hint?: string }) {
  return (
    <div className="text-right tabular-nums">
      <div>{formatCostCents(cents)}</div>
      {hint && <div className="text-[10px] text-muted-foreground">{hint}</div>}
    </div>
  )
}

/** The total, bold, over a mini stacked bar showing each stage's share. */
function TotalCell({ row }: { row: TestCostRow }) {
  const segs: Array<{ key: keyof typeof STAGE_BAR; v: number | null }> = [
    { key: 'proposal', v: row.proposalCents },
    { key: 'plan', v: row.planCents },
    { key: 'generation', v: row.generationCents },
    { key: 'heal', v: row.healCents },
  ]
  const total = segs.reduce((s, x) => s + (x.v ?? 0), 0)
  return (
    <div className="text-right">
      <div className="font-bold tabular-nums">{formatCostCents(row.totalCents)}</div>
      {total > 0 && (
        <div className="ml-auto mt-1 flex h-1.5 w-24 overflow-hidden rounded-full bg-muted">
          {segs.map(s =>
            s.v && s.v > 0 ? (
              <span key={s.key} className={STAGE_BAR[s.key]} style={{ width: `${(s.v / total) * 100}%` }} />
            ) : null,
          )}
        </div>
      )}
    </div>
  )
}

export function TestCostTable({ filter }: { filter: BiFilter }) {
  const scopeKey = useAnalyticsScopeKey()
  const query = useQuery({
    queryKey: ['bi', 'test-cost-report', scopeKey, filter],
    queryFn: () => biAPI.testCostReport(filter),
  })

  const rows = useMemo(() => query.data?.rows ?? [], [query.data])

  const columns = useMemo<ColumnDef<QualityReportFeatures, TestCostRow>[]>(
    () => [
      {
        id: 'testName',
        accessorKey: 'testName',
        header: 'Test / Scope',
        cell: ({ row }) => (
          <div className="min-w-[220px]">
            <div className="font-semibold">{row.original.testName}</div>
            <div className="mt-0.5">
              <ScopeBreadcrumb scope={row.original.scope} />
            </div>
          </div>
        ),
      },
      {
        id: 'proposal',
        accessorFn: r => r.proposalCents ?? -1,
        header: () => (
          <span>
            <StageDot stage="proposal" />
            Proposal
          </span>
        ),
        cell: ({ row }) => (
          <CostCell
            cents={row.original.proposalCents}
            hint={
              row.original.proposalCandidateCount
                ? `÷ ${row.original.proposalCandidateCount} cand.`
                : undefined
            }
          />
        ),
      },
      {
        id: 'plan',
        accessorFn: r => r.planCents ?? -1,
        header: () => (
          <span>
            <StageDot stage="plan" />
            Plan
          </span>
        ),
        cell: ({ row }) => (
          <CostCell
            cents={row.original.planCents}
            hint={row.original.planTestCount ? `÷ ${row.original.planTestCount} tests` : undefined}
          />
        ),
      },
      {
        id: 'generation',
        accessorFn: r => r.generationCents ?? -1,
        header: () => (
          <span>
            <StageDot stage="generation" />
            Generation
          </span>
        ),
        cell: ({ row }) => <CostCell cents={row.original.generationCents} />,
      },
      {
        id: 'heal',
        accessorFn: r => r.healCents ?? -1,
        header: () => (
          <span>
            <StageDot stage="heal" />
            Heal
          </span>
        ),
        cell: ({ row }) => (
          <CostCell
            cents={row.original.healCents}
            hint={row.original.healCount > 0 ? `${row.original.healCount} heals` : undefined}
          />
        ),
      },
      {
        id: 'total',
        accessorFn: r => r.totalCents ?? -1,
        header: () => <span className="block text-right">Total</span>,
        cell: ({ row }) => <TotalCell row={row.original} />,
      },
    ],
    [],
  )

  return (
    <div className="space-y-2">
      {/* A screen-level answer rather than a per-row one.
          A row here is one test's SHARE of four stages across several
          runs, so an honest per-row marker would need provenance carried
          on each stage's own score row and folded back weighted. That is
          named in the issue as the part not built.

          How the figures are produced is said once, by the cost-estimate
          note under the page's summary cards. This only points at where
          the per-agent answer lives, so the two do not repeat. */}
      <p className="text-xs text-muted-foreground">
        A run's drill-down shows, per agent, which figures the supplier reported.
      </p>
      <QualityReportTable
      columns={columns}
      data={rows}
      getRowId={r => r.testCaseId}
      initialSort={[{ id: 'total', desc: true }]}
      isLoading={query.isLoading}
      isError={query.isError}
      errorMessage={query.error instanceof Error ? query.error.message : 'Failed to load report.'}
      truncated={query.data?.truncated ?? false}
      rowCap={query.data?.rowCap ?? 0}
      truncationMessage={
        <>
          Showing the most recent {(query.data?.rowCap ?? 0).toLocaleString()} scored tests — narrow
          the filters (organization, date range) to see the rest.
        </>
      }
      totalLoaded={rows.length}
      emptyMessage="No tests have any cost on record for these filters."
      toolbar={
        <CsvExportButton
          fetchCsv={mode => biAPI.reportCsv('test-cost', mode, filter)}
          filenameBase="test-cost"
          singleAction
        />
      }
      />
    </div>
  )
}
