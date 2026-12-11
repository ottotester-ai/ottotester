/**
 * Heal quality detail report — one row per audited healed
 * test. Thin wrapper over the generic `QualityReportTable`, sibling
 * to `TestQualityReport` / `PlanQualityReport`; the three share every
 * structural piece. It fetches the report, owns the client-side
 * model / score-band facets, and supplies the column definitions +
 * evidence panel.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { biAPI, type BiFilter, type HealQualityReportRow } from '@/lib/api'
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

/** The deterministic delta-scan flags worth surfacing as a negative
 * signal — the four anti-patterns the heal newly introduced, a test
 * the heal removed/skipped, and a heal whose re-run still failed. */
function HealFlags({ row }: { row: HealQualityReportRow }) {
  const { deltaFlags } = row
  const flags = [
    deltaFlags.introducedEmptyAssertion && 'emptyAssertion',
    deltaFlags.introducedUrlRegexOr && 'urlRegexOr',
    deltaFlags.introducedSilentSkipGuard && 'silentSkip',
    // Plain words, matching the CSV's "introduced whole page visible".
    deltaFlags.introducedWholePageVisible && 'introduced whole page visible',
    deltaFlags.introducedCantFail && "introduced check that can't fail",
    deltaFlags.introducedCaughtCheck && 'introduced failure caught',
    deltaFlags.introducedSignInPageCheck && 'introduced sign-in page check',
    deltaFlags.introducedYesNoCheck && 'introduced yes-or-no check',
    deltaFlags.testRemovedOrSkipped && 'removed/skipped',
    !deltaFlags.healedTestPassed && 'reRunFailed',
  ].filter((f): f is string => !!f)
  if (flags.length === 0) {
    return <span className="text-[10px] text-muted-foreground">none</span>
  }
  return (
    <div className="flex flex-col gap-0.5">
      {flags.map(f => (
        <span
          key={f}
          className="rounded bg-red-100 px-1 py-0.5 text-[9px] font-bold uppercase text-red-700"
        >
          {f}
        </span>
      ))}
    </div>
  )
}

function renderHealExpanded(row: HealQualityReportRow) {
  const delta = row.deltaFlags.assertionCountDelta
  const deltaText =
    delta === 0
      ? 'no change'
      : delta > 0
        ? `+${delta} assertion${delta === 1 ? '' : 's'}`
        : `${delta} assertion${delta === -1 ? '' : 's'}`
  return (
    <EvidenceSection
      heading="Evidence"
      items={[
        { label: 'Failure context', value: row.evidence.failureContext },
        { label: 'Fixes the real cause', value: row.evidence.repairEvidence },
        { label: 'Covers test objective', value: row.evidence.intentEvidence },
        { label: 'Checks not weakened', value: row.evidence.oracleEvidence },
        { label: 'Makes the smallest needed change', value: row.evidence.patchEvidence },
        {
          label: 'Re-run result',
          value: row.deltaFlags.healedTestPassed ? 'passed' : 'failed',
        },
        { label: 'Assertion count delta', value: deltaText },
      ]}
    />
  )
}

export function HealQualityReport({ filter }: { filter: BiFilter }) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery({
    queryKey: ['bi', 'heal-quality-report', scopeKey, filter],
    queryFn: () => biAPI.healQualityReport(filter),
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

  const columns = useMemo<ColumnDef<QualityReportFeatures, HealQualityReportRow>[]>(
    () => [
      {
        id: 'testName',
        accessorKey: 'testName',
        header: 'Healed test / Scope',
        cell: ({ row }) => (
          <div className="min-w-[220px]">
            <div className="font-semibold">{row.original.testName}</div>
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
        header: 'Healer model',
        cell: ({ row }) => (
          <span className="font-mono text-[11px]">{row.original.model ?? '—'}</span>
        ),
      },
      {
        id: 'tokens',
        accessorFn: r => r.tokens?.totalTokens ?? -1,
        header: 'Tokens',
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
        id: 'healTime',
        accessorFn: r => r.durationMs ?? -1,
        header: 'Heal time',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatArtifactDuration(row.original.durationMs)}</span>
        ),
      },
      {
        id: 'hqi',
        accessorKey: 'hqi',
        header: 'HQI',
        cell: ({ row }) => <ScoreBadge score={row.original.hqi} band={row.original.band} />,
      },
      {
        id: 'intentPreservation',
        accessorKey: 'intentPreservation',
        header: () => <DimensionHeader id="intentPreservation" />,
        cell: ({ row }) => <DimensionCell value={row.original.intentPreservation} />,
      },
      {
        id: 'repairCorrectness',
        accessorKey: 'repairCorrectness',
        header: () => <DimensionHeader id="repairCorrectness" />,
        cell: ({ row }) => <DimensionCell value={row.original.repairCorrectness} />,
      },
      {
        id: 'oraclePreservation',
        accessorKey: 'oraclePreservation',
        header: () => <DimensionHeader id="oraclePreservation" />,
        cell: ({ row }) => <DimensionCell value={row.original.oraclePreservation} />,
      },
      {
        id: 'patchMinimality',
        accessorKey: 'patchMinimality',
        header: () => <DimensionHeader id="patchMinimality" />,
        cell: ({ row }) => <DimensionCell value={row.original.patchMinimality} />,
      },
      {
        id: 'flags',
        accessorFn: r =>
          Number(r.deltaFlags.introducedEmptyAssertion) +
          Number(r.deltaFlags.introducedUrlRegexOr) +
          Number(r.deltaFlags.introducedSilentSkipGuard) +
          Number(r.deltaFlags.introducedWholePageVisible) +
          Number(r.deltaFlags.introducedCantFail) +
          Number(r.deltaFlags.introducedCaughtCheck) +
          Number(r.deltaFlags.introducedSignInPageCheck) +
          Number(r.deltaFlags.introducedYesNoCheck) +
          Number(r.deltaFlags.testRemovedOrSkipped) +
          Number(!r.deltaFlags.healedTestPassed),
        header: 'Flags',
        cell: ({ row }) => <HealFlags row={row.original} />,
      },
      {
        id: 'qiPerDollar',
        accessorFn: r => r.efficiency.qiPerDollar ?? -1,
        header: 'HQI / $',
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
      getRowId={(r, i) => `${r.runId}::${r.testName}::${i}`}
      renderExpanded={renderHealExpanded}
      isLoading={query.isLoading}
      isError={query.isError}
      errorMessage={query.error instanceof Error ? query.error.message : 'Failed to load report.'}
      truncated={query.data?.truncated ?? false}
      rowCap={query.data?.rowCap ?? 0}
      totalLoaded={rows.length}
      emptyMessage="No audited healed tests match these filters."
      toolbar={
        <div className="flex flex-wrap items-end gap-3">
          <ReportFacets band={band} onBandChange={setBand} />
          <CsvExportButton
            fetchCsv={mode => biAPI.reportCsv('heal-quality', mode, filter, { band })}
            filenameBase="heal-quality"
          />
        </div>
      }
    />
  )
}
