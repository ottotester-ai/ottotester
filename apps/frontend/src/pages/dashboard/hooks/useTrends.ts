/**
 * TanStack Query wrapper for `GET /api/runs/:variantId/trends`.
 *
 * Single source of truth for the run-trend feed that powers the
 * summary cards, grid-of-dots chart, and prior/next-run navigation
 * on the dashboard. Caller picks the window + runType filter.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI, type GetTrendsOptions } from '@/lib/api'
import type { TrendsResponse } from '@/types'

export function useTrends(
  variantId: string | undefined,
  opts: GetTrendsOptions = {},
): UseQueryResult<TrendsResponse> {
  return useQuery({
    queryKey: ['trends', variantId, opts.window ?? '30d', opts.runType ?? 'replay', opts.limit ?? 50, opts.suite ?? null],
    queryFn: () => {
      if (!variantId) throw new Error('useTrends: variantId required')
      return reportingAPI.getTrends(variantId, opts)
    },
    enabled: !!variantId,
  })
}
