/**
 * Plan quality detail report — one row per (plan, test) pair.
 * Thin wrapper over `QualityReportTable`, sibling to
 * `TestQualityReport`; the two share every structural piece.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { biAPI, type BiFilter, type PlanQualityReportRow } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate } from '@/lib/utils'
import { useAnalyticsScopeKey } from '../scope'
import { QualityReportTable, type QualityReportFeatures } from './QualityReportTable'
import { CsvExportButton } from './CsvExportButton'
import { DimensionHeader } from '../qualityCharts/DimensionLegend'
import {
  ScoreBadge,
  DimensionCell,
  ScopeBreadcrumb,
  ReportFacets,
  EvidenceSection,
  formatCount,
  formatArtifactDuration,
  formatEfficiency,
} from './shared'

const FLAG_LABELS: Record<string, string> = {
  testWithNoExpects: 'noExpects',
  outcomeStepMissingExpect: 'outcomeNoExpect',
  weakExpect: 'Weak expectation',
  duplicateTestNames: 'dupNames',
  missingFixtureForRole: 'noFixture',
}

function PlanFlags({ flags }: { flags: PlanQualityReportRow['flags'] }) {
  const active = Object.entries(flags).filter(([, n]) => n > 0)
  if (active.length === 0) {
    return <span className="text-[10px] text-muted-foreground">none</span>
  }
  return (
    <div className="flex flex-col gap-0.5">
      {active.map(([key, n]) => (
        <span
          key={key}
          className="rounded bg-amber-100 px-1 py-0.5 text-[9px] font-bold uppercase text-amber-700"
        >
          {FLAG_LABELS[key] ?? key}×{n}
        </span>
      ))}
    </div>
  )
}

function renderPlanExpanded(row: PlanQualityReportRow) {
  return (
    <div>
      <EvidenceSection
        heading="Plan evidence"
        items={[
          { label: 'Request summary', value: row.planEvidence.requestSummary },
          // An older plan's objective words are the plan's, so they sit
          // here; a newer plan's test row shows its own below.
          ...(row.objectivePlanWide && row.objectiveEvidence ? [{ label: 'Objective evidence', value: row.objectiveEvidence }] : []),
        ]}
      />
      {row.testEvidence && (
        <EvidenceSection
          heading={`Per-test evidence — ${row.testName ?? ''}`}
          items={[
            ...(!row.objectivePlanWide && row.objectiveEvidence ? [{ label: 'Objective evidence', value: row.objectiveEvidence }] : []),
            { label: 'Representative step', value: row.testEvidence.representativeStep },
            { label: 'Strongest expect', value: row.testEvidence.strongestExpect },
          ]}
        />
      )}
    </div>
  )
}

export function PlanQualityReport({ filter }: { filter: BiFilter }) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery({
    queryKey: ['bi', 'plan-quality-report', scopeKey, filter],
    queryFn: () => biAPI.planQualityReport(filter),
  })
  const [band, setBand] = useState('')

  const rows = useMemo(() => query.data?.rows ?? [], [query.data])
  // Model filtering is server-side now — the report is fetched already
  // narrowed to the top FilterBar's Model selection. Only the
  // Score-band facet stays client-side here.
  const filtered = useMemo(
    () => rows.filter(r => !band || r.band === band),
    [rows, band],
  )

  const columns = useMemo<ColumnDef<QualityReportFeatures, PlanQualityReportRow>[]>(
    () => [
      {
        id: 'testName',
        accessorFn: r => r.testName ?? '',
        header: 'Test / Plan / Scope',
        cell: ({ row }) => (
          <div className="min-w-[220px]">
            <div className="font-semibold">
              {row.original.testName ?? <span className="italic text-muted-foreground">(no tests)</span>}
            </div>
            <div className="mt-0.5">
              <ScopeBreadcrumb scope={row.original.scope} />
              <span className="ml-1 font-mono text-[10px] text-muted-foreground">
                · run {row.original.runId.slice(0, 8)}
              </span>
            </div>
          </div>
        ),
      },
      {
        id: 'model',
        accessorFn: r => r.model ?? '',
        header: 'Planner model',
        cell: ({ row }) => (
          <span className="font-mono text-[11px]">{row.original.model ?? '—'}</span>
        ),
      },
      {
        id: 'tokens',
        accessorFn: r => r.tokens?.totalTokens ?? -1,
        header: 'Plan tok',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatCount(row.original.tokens?.totalTokens)}</span>
        ),
      },
      {
        // Beside the tokens, so cost and time for one artifact
        // read together. Named for the artifact rather than a bare
        // "Time": this app also shows per-test EXECUTION time, and an
        // operator must not have to guess which one this is.
        // `-1` for a missing value sorts unmeasured rows below real ones,
        // matching how the tokens column above handles the same case.
        id: 'planTime',
        accessorFn: r => r.durationMs ?? -1,
        header: 'Plan time',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatArtifactDuration(row.original.durationMs)}</span>
        ),
      },
      {
        id: 'pqi',
        accessorKey: 'pqi',
        header: 'PQI',
        cell: ({ row }) => <ScoreBadge score={row.original.pqi} band={row.original.band} />,
      },
      {
        id: 'objectiveCompletion',
        // Null on a zero-test placeholder row; sorts lowest, like its neighbors.
        accessorFn: (r) => r.objectiveCompletion ?? -1,
        header: () => <DimensionHeader id="objectiveCompletion" />,
        cell: ({ row }) => <DimensionCell value={row.original.objectiveCompletion} />,
      },
      {
        id: 'oracleQuality',
        accessorFn: r => r.oracleQuality ?? -1,
        header: () => <DimensionHeader id="oracleQuality" />,
        cell: ({ row }) => <DimensionCell value={row.original.oracleQuality} />,
      },
      {
        id: 'stepExecutability',
        accessorFn: r => r.stepExecutability ?? -1,
        header: () => <DimensionHeader id="stepExecutability" />,
        cell: ({ row }) => <DimensionCell value={row.original.stepExecutability} />,
      },
      {
        id: 'flags',
        accessorFn: r =>
          r.flags.testWithNoExpects +
          r.flags.outcomeStepMissingExpect +
          r.flags.weakExpect +
          r.flags.duplicateTestNames +
          r.flags.missingFixtureForRole,
        header: 'Flags',
        cell: ({ row }) => <PlanFlags flags={row.original.flags} />,
      },
      {
        id: 'qiPerDollar',
        accessorFn: r => r.efficiency.qiPerDollar ?? -1,
        header: 'PQI / $',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatEfficiency(row.original.efficiency.qiPerDollar)}</span>
        ),
      },
      {
        id: 'auditedAt',
        accessorKey: 'auditedAt',
        header: 'Audited',
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {formatDate(row.original.auditedAt, tz)}
          </span>
        ),
      },
    ],
    [tz],
  )

  return (
    <QualityReportTable
      columns={columns}
      data={filtered}
      getRowId={(r, i) => `${r.runId}::${r.testName ?? '∅'}::${i}`}
      renderExpanded={renderPlanExpanded}
      isLoading={query.isLoading}
      isError={query.isError}
      errorMessage={query.error instanceof Error ? query.error.message : 'Failed to load report.'}
      truncated={query.data?.truncated ?? false}
      rowCap={query.data?.rowCap ?? 0}
      totalLoaded={rows.length}
      emptyMessage="No audited plans match these filters."
      toolbar={
        <div className="flex flex-wrap items-end gap-3">
          <ReportFacets band={band} onBandChange={setBand} />
          <CsvExportButton
            fetchCsv={mode => biAPI.reportCsv('plan-quality', mode, filter, { band })}
            filenameBase="plan-quality"
          />
        </div>
      }
    />
  )
}
