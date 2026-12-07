/**
 * Hint-efficacy detail report — one row per hint,
 * carrying the injected / adopted / effective counters and the
 * smoothed efficacy rate, above a corpus rollup.
 *
 * A read-only sibling of the Plan / Test / Heal quality detail
 * reports. It deliberately reuses their structural pieces —
 * the generic `QualityReportTable`, the `ScopeBreadcrumb`, the count
 * formatter — so it reads as the same kind of surface. It does NOT
 * carry a CSV export: it is scoped as a read-only
 * dashboard view, and the efficacy counters have no time dimension
 * to slice, so the export ergonomics of the quality reports don't
 * apply here.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { biAPI, type BiFilter, type EfficacyBucket, type HintEfficacyRow } from '@/lib/api'
import { Select } from '@/components/ui'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate, formatLocalDateTime } from '@/lib/utils'
import { useAnalyticsScopeKey } from '../scope'
import { QualityReportTable, type QualityReportFeatures } from '../qualityReport/QualityReportTable'
import { ScopeBreadcrumb, formatCount } from '../qualityReport/shared'
import { EfficacyRollup } from './EfficacyRollup'

const BUCKET_LABEL: Record<EfficacyBucket, string> = {
  effective: 'Effective',
  deadWeight: 'Dead weight',
  unrated: 'Unrated',
}

const BUCKET_CLASSES: Record<EfficacyBucket, string> = {
  effective: 'bg-green-100 text-green-700',
  deadWeight: 'bg-red-100 text-red-700',
  unrated: 'bg-muted text-muted-foreground',
}

/** Colored pill for a hint's rollup bucket. */
function BucketBadge({ bucket }: { bucket: EfficacyBucket }) {
  return (
    <span
      className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${BUCKET_CLASSES[bucket]}`}
    >
      {BUCKET_LABEL[bucket]}
    </span>
  )
}

/** Smoothed efficacy rate as a percentage pill, colored by the same
 * three-way classification the bucket uses. */
function EfficacyCell({ row }: { row: HintEfficacyRow }) {
  const pct = Math.round(row.efficacyRate * 100)
  return (
    <span
      className={`inline-flex items-center rounded px-1.5 py-0.5 text-xs font-bold tabular-nums ${BUCKET_CLASSES[row.bucket]}`}
    >
      {pct}%
    </span>
  )
}

/** adopted / injected as a percentage, or a dash when never injected. */
function formatRate(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`
}

function renderHintExpanded(row: HintEfficacyRow, tz: string) {
  return (
    <dl className="grid grid-cols-[170px_1fr] gap-x-3 gap-y-1">
      <dt className="text-xs text-muted-foreground">Hint id</dt>
      <dd className="font-mono text-xs break-all">{row.hintId}</dd>
      <dt className="text-xs text-muted-foreground">Summary</dt>
      <dd className="text-xs whitespace-pre-wrap break-words">{row.summary}</dd>
      <dt className="text-xs text-muted-foreground">Status</dt>
      <dd className="text-xs">{row.active ? 'Active' : 'Inactive (no longer injected)'}</dd>
      <dt className="text-xs text-muted-foreground">Created</dt>
      <dd className="text-xs">{formatLocalDateTime(row.createdAt, tz)}</dd>
    </dl>
  )
}

export function HintEfficacyReport({ filter }: { filter: BiFilter }) {
  const scopeKey = useAnalyticsScopeKey()
  const tz = useUserTimezone()
  const query = useQuery({
    queryKey: ['bi', 'hint-efficacy-report', scopeKey, filter],
    queryFn: () => biAPI.hintEfficacyReport(filter),
  })
  const [bucket, setBucket] = useState('')

  const rows = useMemo(() => query.data?.rows ?? [], [query.data])
  const filtered = useMemo(
    () => (bucket ? rows.filter(r => r.bucket === bucket) : rows),
    [rows, bucket],
  )

  const columns = useMemo<ColumnDef<QualityReportFeatures, HintEfficacyRow>[]>(
    () => [
      {
        id: 'summary',
        accessorKey: 'summary',
        header: 'Hint / Scope',
        cell: ({ row }) => (
          <div className="min-w-[240px]">
            <div className="font-semibold">{row.original.summary}</div>
            <div className="mt-0.5">
              <ScopeBreadcrumb scope={row.original.scope} />
            </div>
          </div>
        ),
      },
      {
        id: 'category',
        accessorKey: 'category',
        header: 'Category',
        cell: ({ row }) => (
          <span className="font-mono text-[11px]">{row.original.category}</span>
        ),
      },
      {
        id: 'injectedCount',
        accessorKey: 'injectedCount',
        header: 'Injected',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatCount(row.original.injectedCount)}</span>
        ),
      },
      {
        id: 'adoptedCount',
        accessorKey: 'adoptedCount',
        header: 'Adopted',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatCount(row.original.adoptedCount)}</span>
        ),
      },
      {
        id: 'effectiveCount',
        accessorKey: 'effectiveCount',
        header: 'Effective',
        cell: ({ row }) => (
          <span className="tabular-nums">{formatCount(row.original.effectiveCount)}</span>
        ),
      },
      {
        // Honest heal-scoped adoption: adopted-during-heal /
        // injected-during-heal, not heal adoptions over all-phase
        // injections. "—" = never injected during a heal.
        id: 'healAdoptionRate',
        accessorFn: r => r.healAdoptionRate ?? -1,
        header: 'Adoption (heal)',
        cell: ({ row }) => (
          <span className="tabular-nums text-xs">{formatRate(row.original.healAdoptionRate)}</span>
        ),
      },
      {
        // Generator-scoped adoption: does the GENERATED test
        // reflect the hint. "—" = never injected during generation.
        id: 'generatorAdoptionRate',
        accessorFn: r => r.generatorAdoptionRate ?? -1,
        header: 'Adoption (gen)',
        cell: ({ row }) => (
          <span className="tabular-nums text-xs">{formatRate(row.original.generatorAdoptionRate)}</span>
        ),
      },
      {
        id: 'efficacyRate',
        accessorKey: 'efficacyRate',
        header: 'Efficacy',
        cell: ({ row }) => <EfficacyCell row={row.original} />,
      },
      {
        id: 'bucket',
        accessorKey: 'bucket',
        header: 'Rating',
        cell: ({ row }) => <BucketBadge bucket={row.original.bucket} />,
      },
      {
        id: 'createdAt',
        accessorKey: 'createdAt',
        header: 'Created',
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {formatDate(row.original.createdAt, tz)}
          </span>
        ),
      },
    ],
    [tz],
  )

  return (
    <div>
      {query.data && <EfficacyRollup rollup={query.data.rollup} />}
      <QualityReportTable
        columns={columns}
        data={filtered}
        getRowId={r => r.hintId}
        renderExpanded={(r) => renderHintExpanded(r, tz)}
        isLoading={query.isLoading}
        isError={query.isError}
        errorMessage={query.error instanceof Error ? query.error.message : 'Failed to load report.'}
        truncated={query.data?.truncated ?? false}
        rowCap={query.data?.rowCap ?? 0}
        truncationMessage={
          <>
            Showing the {(query.data?.rowCap ?? 0).toLocaleString()} most-adopted hints —
            the corpus rollup above still reflects every hint in scope.
          </>
        }
        totalLoaded={rows.length}
        emptyMessage="No hints match these filters — the efficacy loop populates as heals run."
        toolbar={
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Rating</label>
            <Select
              aria-label="Rating"
              value={bucket}
              onChange={v => setBucket(v)}
              options={[
                { value: '', label: 'All hints' },
                { value: 'effective', label: 'Effective' },
                { value: 'deadWeight', label: 'Dead weight' },
                { value: 'unrated', label: 'Unrated' },
              ]}
            />
          </div>
        }
      />
    </div>
  )
}
