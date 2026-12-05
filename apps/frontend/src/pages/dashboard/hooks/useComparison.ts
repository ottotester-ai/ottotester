/**
 * TanStack Query wrapper for `GET /api/runs/:variantId/comparison`.
 *
 * Disabled until the caller has a complete selection (`opts` non-null)
 * — an incomplete picker shouldn't fire a request. A 400 (empty
 * bucket, or a malformed request) surfaces as the query `error` with
 * the server's human-readable message; `retry: false` because retrying
 * a deterministic 400 only burns round-trips.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI, type GetComparisonOptions } from '@/lib/api'
import type { ComparisonResponse } from '@/types'

export function useComparison(
  variantId: string | undefined,
  opts: GetComparisonOptions | null,
): UseQueryResult<ComparisonResponse> {
  return useQuery({
    queryKey: ['comparison', variantId, opts],
    queryFn: () => {
      if (!variantId) throw new Error('useComparison: variantId required')
      if (!opts) throw new Error('useComparison: options required')
      return reportingAPI.getComparison(variantId, opts)
    },
    enabled: !!variantId && !!opts,
    retry: false,
  })
}
