/**
 * Test quality detail report — one row per audited test
 * script. A thin wrapper over the generic `QualityReportTable`: it
 * fetches the report, owns the client-side model / score-band
 * facets, and supplies the column definitions + evidence panel.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { biAPI, type BiFilter, type TestQualityReportRow } from '@/lib/api'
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

function TestFlags({ row }: { row: TestQualityReportRow }) {
  const flags = [
    row.antiPatterns.emptyAssertion && 'emptyAssertion',
    row.antiPatterns.urlRegexOr && 'urlRegexOr',
    row.antiPatterns.silentSkipGuard && 'silentSkip',
    // Plain words, the same label the CSV export uses.
    row.antiPatterns.wholePageVisible && 'whole page visible',
    row.antiPatterns.cantFail && "check that can't fail",
    row.antiPatterns.caughtCheck && 'failure caught',
    row.antiPatterns.signInPageCheck && 'sign-in page check',
    row.antiPatterns.yesNoCheck && 'yes-or-no check',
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

function renderTestExpanded(row: TestQualityReportRow) {
  return (
    <EvidenceSection
      heading="Evidence"
      items={[
        { label: 'Action performed', value: row.evidence.actionPerformed },
        { label: 'Strongest assertion', value: row.evidence.strongestAssertion },
        { label: 'Behavior', value: row.evidence.behaviorEvidence },
        { label: 'Reliable on re-runs', value: row.evidence.flakeEvidence },
        { label: 'Finds elements reliably', value: row.evidence.locatorEvidence },
        { label: 'Easy to maintain', value: row.evidence.maintainabilityEvidence },
      ]}
    />
  )
}

export function TestQualityReport({ filter }: { filter: BiFilter }) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery({
    queryKey: ['bi', 'test-quality-report', scopeKey, filter],
    queryFn: () => biAPI.testQualityReport(filter),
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

  const columns = useMemo<ColumnDef<QualityReportFeatures, TestQualityReportRow>[]>(
    () => [
      {
        id: 'testName',
        accessorKey: 'testName',
        header: 'Test script / Scope',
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
        header: 'Generator model',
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
        // Beside Tokens, so cost and time for one artifact read
        // together. Named for the artifact rather than a bare "Time":
        // this app also shows per-test EXECUTION time, and an operator
        // must not have to guess which one this is.
        // `-1` for a missing value sorts unmeasured rows below real ones,
        // matching how the Tokens column above handles the same case.
        id: 'generationTime',
        accessorFn: r => r.durationMs ?? -1,
        header: 'Generation time',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatArtifactDuration(row.original.durationMs)}</span>
        ),
      },
      {
        id: 'tqi',
        accessorKey: 'tqi',
        header: 'TQI',
        cell: ({ row }) => <ScoreBadge score={row.original.tqi} band={row.original.band} />,
      },
      {
        id: 'behaviorCorrectness',
        accessorKey: 'behaviorCorrectness',
        header: () => <DimensionHeader id="behaviorCorrectness" />,
        cell: ({ row }) => <DimensionCell value={row.original.behaviorCorrectness} />,
      },
      {
        id: 'assertionQuality',
        accessorKey: 'assertionQuality',
        header: () => <DimensionHeader id="assertionQuality" />,
        cell: ({ row }) => <DimensionCell value={row.original.assertionQuality} />,
      },
      {
        id: 'flakeResistance',
        accessorKey: 'flakeResistance',
        header: () => <DimensionHeader id="flakeResistance" />,
        cell: ({ row }) => <DimensionCell value={row.original.flakeResistance} />,
      },
      {
        id: 'locatorStrategy',
        accessorKey: 'locatorStrategy',
        header: () => <DimensionHeader id="locatorStrategy" />,
        cell: ({ row }) => <DimensionCell value={row.original.locatorStrategy} />,
      },
      {
        id: 'maintainability',
        accessorKey: 'maintainability',
        header: () => <DimensionHeader id="maintainability" />,
        cell: ({ row }) => <DimensionCell value={row.original.maintainability} />,
      },
      {
        id: 'flags',
        accessorFn: r =>
          Number(r.antiPatterns.emptyAssertion) +
          Number(r.antiPatterns.urlRegexOr) +
          Number(r.antiPatterns.silentSkipGuard) +
          Number(r.antiPatterns.wholePageVisible) +
          Number(r.antiPatterns.cantFail) +
          Number(r.antiPatterns.caughtCheck) +
          Number(r.antiPatterns.signInPageCheck) +
          Number(r.antiPatterns.yesNoCheck),
        header: 'Flags',
        cell: ({ row }) => <TestFlags row={row.original} />,
      },
      {
        id: 'qiPerDollar',
        accessorFn: r => r.efficiency.qiPerDollar ?? -1,
        header: 'TQI / $',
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
      renderExpanded={renderTestExpanded}
      isLoading={query.isLoading}
      isError={query.isError}
      errorMessage={query.error instanceof Error ? query.error.message : 'Failed to load report.'}
      truncated={query.data?.truncated ?? false}
      rowCap={query.data?.rowCap ?? 0}
      totalLoaded={rows.length}
      emptyMessage="No audited test scripts match these filters."
      toolbar={
        <div className="flex flex-wrap items-end gap-3">
          <ReportFacets band={band} onBandChange={setBand} />
          <CsvExportButton
            fetchCsv={mode => biAPI.reportCsv('test-quality', mode, filter, { band })}
            filenameBase="test-quality"
          />
        </div>
      }
    />
  )
}
