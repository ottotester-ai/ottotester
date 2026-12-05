/**
 * TanStack Query wrapper for `GET /api/runs/:runId/detail`.
 *
 * Returns the per-test detail list with `testCaseId` resolved via the
 * backend's TestScript join. The run-detail page consumes this for
 * the workflow card; the same payload is what the PDF orchestrator
 * uses in-process, so this hook is just exposing the same data over
 * HTTP for the screen view.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI, type DetailedRunResponse } from '@/lib/api'

export function useDetailedRun(
  runId: string | undefined,
): UseQueryResult<DetailedRunResponse> {
  return useQuery({
    queryKey: ['detailed-run', runId],
    queryFn: () => {
      if (!runId) throw new Error('useDetailedRun: runId required')
      return reportingAPI.getDetailedRun(runId)
    },
    enabled: !!runId,
    // Identity of the detail response is stable for a completed run
    // (no late-arriving rows once the run finalizes). The trends +
    // suite hooks both use `Infinity`; same pattern here.
    staleTime: Infinity,
  })
}
