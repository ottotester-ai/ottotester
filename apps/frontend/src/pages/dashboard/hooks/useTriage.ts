/**
 * TanStack Query wrapper for `GET /api/runs/:variantId/triage`.
 *
 * Two flavors:
 *  - `useTriageOverview` fetches every bucket's first page so the
 *    dashboard can render badge counts + the active tab's first
 *    page in a single round-trip.
 *  - `useTriageBucket` is the per-bucket pagination state: seeded
 *    from `useTriageOverview` and grown via cursor on "Load more".
 *
 * The pagination is deliberately a thin imperative helper rather
 * than `useInfiniteQuery`. The endpoint paginates per *bucket*, and
 * the parent's "which tab is active" state is the natural identity
 * for the pagination cursor. Keeping it imperative also means the
 * hook can re-seed cleanly when the parent passes a different
 * `initial` snapshot (e.g., overview refetch landed) without
 * fighting the query cache.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import {
  reportingAPI,
  type GetTriageOptions,
} from '@/lib/api'
import type {
  TriageResponse,
  TriageBucketKey,
  TriageEntry,
  TriageBucketMeta,
} from '@/types'

/** Overview fetch — no `bucket` filter; server returns first page of
 * every bucket plus per-bucket meta for badges. Used on initial
 * render and any time a top-level filter (window / runType) changes. */
export function useTriageOverview(
  variantId: string | undefined,
  opts: Omit<GetTriageOptions, 'bucket' | 'cursor'> = {},
): UseQueryResult<TriageResponse> {
  return useQuery({
    queryKey: ['triage-overview', variantId, opts.window ?? '30d', opts.runType ?? 'replay', opts.limit ?? 200, opts.bucketLimit ?? 100, opts.suite ?? null],
    queryFn: () => {
      if (!variantId) throw new Error('useTriageOverview: variantId required')
      return reportingAPI.getTriage(variantId, opts)
    },
    enabled: !!variantId,
  })
}

/**
 * Per-bucket pagination state. Initial entries + meta seed from the
 * overview payload (no extra round-trip). Subsequent "Load more"
 * calls round-trip with the cursor and append the next page.
 *
 * When `initial` changes by identity (e.g., the parent re-mounts the
 * hook after a filter change, or the overview query refetches with
 * a different timestamp), the local accumulator resets to the new
 * snapshot.
 */
export interface BucketPagination {
  entries: TriageEntry[]
  meta: TriageBucketMeta
  isLoading: boolean
  error: Error | null
  /** No-op when `meta.nextCursor` is missing. */
  loadMore: () => Promise<void>
}

export function useTriageBucket(
  variantId: string | undefined,
  bucket: TriageBucketKey,
  initial: { entries: TriageEntry[]; meta: TriageBucketMeta } | null,
  opts: Omit<GetTriageOptions, 'bucket' | 'cursor'> = {},
): BucketPagination {
  const [entries, setEntries] = useState<TriageEntry[]>(initial?.entries ?? [])
  const [meta, setMeta] = useState<TriageBucketMeta>(
    initial?.meta ?? { total: 0, returned: 0 },
  )
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)

  // Re-seed when the overview payload (passed in via `initial`)
  // changes by identity. Comparing by reference equality is enough
  // because the parent uses TanStack's query result object which is
  // stable across renders unless the query result genuinely changed.
  const lastSeen = useRef(initial)
  useEffect(() => {
    if (lastSeen.current === initial) return
    lastSeen.current = initial
    setEntries(initial?.entries ?? [])
    setMeta(initial?.meta ?? { total: 0, returned: 0 })
    setError(null)
  }, [initial])

  const loadMore = useCallback(async () => {
    if (!variantId || !meta.nextCursor) return
    setIsLoading(true)
    setError(null)
    try {
      const response = await reportingAPI.getTriage(variantId, {
        ...opts,
        bucket,
        cursor: meta.nextCursor,
      })
      const nextEntries = response.buckets[bucket] ?? []
      const nextMeta = response.bucketMeta[bucket]
      setEntries((prev) => [...prev, ...nextEntries])
      setMeta(nextMeta)
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)))
    } finally {
      setIsLoading(false)
    }
  }, [variantId, bucket, meta.nextCursor, opts])

  return { entries, meta, isLoading, error, loadMore }
}
