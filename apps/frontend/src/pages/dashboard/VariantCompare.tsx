/**
 * `/workspaces/:wid/variants/:variantId/compare` — the Compare screen.
 *
 * Diffs test outcomes between two buckets of runs — two releases, or
 * two date windows — optionally filtered to one suite. The committed
 * selection lives in the URL search params, so a comparison is a
 * shareable link; `ComparisonControls` holds the draft and commits it
 * via `onApply`. `variantId` comes from the URL (the deep-link
 * identity), mirroring `VariantDashboard`.
 */
import { useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { Badge } from '@/components/ui'
import { useAppContext } from '@/hooks/useAppContext'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { testSuitesAPI, type GetComparisonOptions } from '@/lib/api'
import { useReleases } from './hooks/useReleases'
import { useComparison } from './hooks/useComparison'
import { compareBlocker, type CompareDraft } from './compareBlocker'
import {
  ComparisonControls,
  type CompareSelection,
} from './components/ComparisonControls'
import { ComparisonClassTiles } from './components/ComparisonClassTiles'
import { ComparisonTable } from './components/ComparisonTable'
import type { ComparisonBucketMeta, ComparisonClass } from '@/types'

export default function VariantCompare() {
  const params = useParams<{ workspaceId: string; variantId: string }>()
  const variantId = params.variantId
  const wp = useWorkspacePath()
  const { allVariants } = useAppContext()
  const [searchParams, setSearchParams] = useSearchParams()

  // Which diff class the table shows. Regressions is the default —
  // it's the headline a release sign-off cares about.
  const [activeClass, setActiveClass] = useState<ComparisonClass>('regressions')

  // Resolve the variant's app id from context so the suite list can
  // use the variant-scoped API (server-side filtering) instead of
  // fetching every workspace suite and filtering on the client.
  const variant = allVariants.find((v) => v.id === variantId)
  const applicationId = variant?.applicationId

  const releasesQuery = useReleases(variantId)
  const suitesQuery = useQuery({
    queryKey: ['compare-suites', applicationId, variantId],
    queryFn: () => {
      if (!applicationId || !variantId) {
        throw new Error('compare-suites: applicationId and variantId required')
      }
      return testSuitesAPI.getByAppAndVariant(applicationId, variantId)
    },
    enabled: !!applicationId && !!variantId,
  })
  const suites = (suitesQuery.data ?? []).map((s) => ({ id: s.id, name: s.name }))

  const committed = parseSelection(searchParams)
  const comparison = useComparison(
    variantId,
    committed ? toApiOptions(committed) : null,
  )

  if (!variantId) {
    return (
      <div className="p-8 text-sm text-muted-foreground">
        Missing variant id in URL.
      </div>
    )
  }
  const variantName = variant?.name

  function handleApply(selection: CompareSelection) {
    setSearchParams(selectionToParams(selection))
  }

  return (
    <div className="space-y-6">
      <div>
        <Link
          to={wp(`/variants/${variantId}/dashboard`)}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to dashboard
        </Link>
        <h1 className="text-2xl font-bold mt-1">Compare runs</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Diff test outcomes between two releases or date ranges
          {variantName ? ` for ${variantName}` : ''}.
        </p>
      </div>

      <ComparisonControls
        // Re-key on the committed selection so the draft re-seeds
        // after every Apply and on back/forward navigation.
        key={committed ? JSON.stringify(committed) : 'none'}
        releases={releasesQuery.data ?? []}
        releasesLoading={releasesQuery.isLoading}
        suites={suites}
        committed={committed}
        onApply={handleApply}
      />

      {!committed && (
        <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          Pick a baseline and a comparison above, then select{' '}
          <strong className="text-foreground">Compare</strong>.
        </div>
      )}

      {committed && comparison.isLoading && (
        <p className="text-sm text-muted-foreground">Comparing…</p>
      )}

      {committed && comparison.error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {comparison.error instanceof Error
            ? comparison.error.message
            : 'Failed to run the comparison.'}
        </div>
      )}

      {committed && comparison.data && (
        <div className="space-y-4">
          <BucketMetaStrip a={comparison.data.a} b={comparison.data.b} />
          <ComparisonClassTiles
            counts={comparison.data.counts}
            active={activeClass}
            onSelect={setActiveClass}
          />
          <ComparisonTable
            cls={activeClass}
            rows={comparison.data.rows[activeClass]}
            count={comparison.data.counts[activeClass]}
            aLabel={bucketLabel(comparison.data.a)}
            bLabel={bucketLabel(comparison.data.b)}
          />
        </div>
      )}
    </div>
  )
}

// ── Bucket metadata strip ───────────────────────────────────────────

function BucketMetaStrip({
  a,
  b,
}: {
  a: ComparisonBucketMeta
  b: ComparisonBucketMeta
}) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <BucketCard side="A" meta={a} />
      <BucketCard side="B" meta={b} />
    </div>
  )
}

function BucketCard({
  side,
  meta,
}: {
  side: 'A' | 'B'
  meta: ComparisonBucketMeta
}) {
  return (
    <div className="rounded-lg border p-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">
          Bucket {side}
        </span>
        {meta.capped && (
          <Badge variant="statusWarn" className="text-[10px] px-1.5 py-0">
            capped at {meta.limit} runs
          </Badge>
        )}
      </div>
      <div className="mt-0.5 text-sm font-semibold">{bucketLabel(meta)}</div>
      <div className="mt-1 text-xs text-muted-foreground">
        {meta.runCount} {meta.runCount === 1 ? 'run' : 'runs'} ·{' '}
        {meta.testCount} {meta.testCount === 1 ? 'test' : 'tests'} ·{' '}
        {fmtDate(meta.oldestIncludedAt)} – {fmtDate(meta.newestIncludedAt)}
      </div>
    </div>
  )
}

// ── URL <-> selection helpers ───────────────────────────────────────

/** An empty draft, filled in per axis by `parseSelection`. */
const NO_DRAFT: CompareDraft = { axis: 'release', relA: '', relB: '', aFrom: '', aTo: '', bFrom: '', bTo: '' }

/** Parse the committed comparison selection from the URL search
 * params. Returns `null` when the selection is absent or can't be
 * compared, by the same rules as the Compare button (`compareBlocker`)
 * — the page then shows the empty hint and skips the query.
 * Exported for direct unit testing. */
export function parseSelection(sp: URLSearchParams): CompareSelection | null {
  const axis = sp.get('axis')
  const suiteId = sp.get('suite')?.trim() || undefined
  if (axis === 'release') {
    const a = sp.get('a')?.trim() ?? ''
    const b = sp.get('b')?.trim() ?? ''
    if (compareBlocker({ ...NO_DRAFT, axis, relA: a, relB: b })) return null
    return { axis: 'release', a, b, ...(suiteId ? { suiteId } : {}) }
  }
  if (axis === 'date') {
    const aFrom = sp.get('aFrom') ?? ''
    const aTo = sp.get('aTo') ?? ''
    const bFrom = sp.get('bFrom') ?? ''
    const bTo = sp.get('bTo') ?? ''
    if (compareBlocker({ ...NO_DRAFT, axis, aFrom, aTo, bFrom, bTo })) return null
    return { axis: 'date', aFrom, aTo, bFrom, bTo, ...(suiteId ? { suiteId } : {}) }
  }
  return null
}

/** Serialize a selection back into URL search params. Exported for
 * direct unit testing. */
export function selectionToParams(sel: CompareSelection): URLSearchParams {
  const p = new URLSearchParams()
  p.set('axis', sel.axis)
  if (sel.axis === 'release') {
    p.set('a', sel.a)
    p.set('b', sel.b)
  } else {
    p.set('aFrom', sel.aFrom)
    p.set('aTo', sel.aTo)
    p.set('bFrom', sel.bFrom)
    p.set('bTo', sel.bTo)
  }
  if (sel.suiteId) p.set('suite', sel.suiteId)
  return p
}

/** Convert the URL/draft selection into API options. For the date
 * axis, expand each `YYYY-MM-DD` to a full-day ISO instant — the API
 * takes ISO datetimes, and an unexpanded `aTo` would exclude runs
 * later that same day. Exported for direct unit testing. */
export function toApiOptions(sel: CompareSelection): GetComparisonOptions {
  if (sel.axis === 'release') return sel
  return {
    axis: 'date',
    aFrom: `${sel.aFrom}T00:00:00.000Z`,
    aTo: `${sel.aTo}T23:59:59.999Z`,
    bFrom: `${sel.bFrom}T00:00:00.000Z`,
    bTo: `${sel.bTo}T23:59:59.999Z`,
    ...(sel.suiteId ? { suiteId: sel.suiteId } : {}),
  }
}

function bucketLabel(m: ComparisonBucketMeta): string {
  if (m.release) return m.release
  if (m.windowFrom && m.windowTo) {
    return `${fmtDate(m.windowFrom)} – ${fmtDate(m.windowTo)}`
  }
  return '—'
}

function fmtDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  // Format in UTC. The date-axis window boundaries are UTC-midnight
  // instants (`<YYYY-MM-DD>T00:00:00.000Z`); rendering them in the
  // viewer's local zone would shift the calendar date by a day in
  // negative-offset timezones. UTC keeps every displayed date — window
  // bounds and run timestamps alike — consistent and unambiguous.
  return d.toLocaleDateString(undefined, {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}
