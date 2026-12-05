/**
 * TanStack Query wrapper for the requirements/defect coverage trend
 * (`GET /api/runs/:variantId/issue-coverage-trend?dimension=&window=`),
 * powering the tiny trend sparkline on the Requirements covered tile.
 *
 * Same shape as `useTrends` — caller passes the window;
 * the series is one point per finalized run, oldest-first. Enabled only
 * when the variant id resolves.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI } from '@/lib/api'
import { ISSUE_COVERAGE_TREND_QUERY_KEY } from '@/lib/issueCoverage'
import type { IssueCoverageTrendResponse, IssueCoverageDimension } from '@/types'

export function useIssueCoverageTrend(
  variantId: string | undefined,
  opts: { window?: string; dimension?: IssueCoverageDimension } = {},
): UseQueryResult<IssueCoverageTrendResponse> {
  const dimension = opts.dimension ?? 'requirement'
  return useQuery({
    queryKey: [ISSUE_COVERAGE_TREND_QUERY_KEY, variantId, dimension, opts.window ?? '30d'],
    queryFn: () => {
      if (!variantId) throw new Error('useIssueCoverageTrend: variantId required')
      return reportingAPI.getIssueCoverageTrend(variantId, { window: opts.window, dimension })
    },
    enabled: !!variantId,
  })
}
