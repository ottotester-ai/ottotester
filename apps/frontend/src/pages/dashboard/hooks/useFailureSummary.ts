/**
 * TanStack Query wrapper for `GET /api/runs/:runId/failure-summary`.
 *
 * Categorized failure list for the run-detail page's "Failures by
 * category" stacked bar.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI } from '@/lib/api'
import type { FailureSummaryResponse } from '@/types'

export function useFailureSummary(
  runId: string | undefined,
): UseQueryResult<FailureSummaryResponse> {
  return useQuery({
    queryKey: ['failure-summary', runId],
    queryFn: () => {
      if (!runId) throw new Error('useFailureSummary: runId required')
      return reportingAPI.getFailureSummary(runId)
    },
    enabled: !!runId,
  })
}
