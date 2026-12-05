/**
 * TanStack Query wrapper for `GET /api/runs/:runId/issues`.
 *
 * The per-test console/network event lists behind the run-report Issues
 * count. Unlike `useDetailedRun` (workflow-only), this runs for every
 * run-detail view — it's the data source for both the Issues card and
 * the run-header Issues tile, so a non-workflow run with issues surfaces
 * them too. The endpoint returns only tests that captured an event, so
 * a clean run resolves to an empty list cheaply.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI, type RunIssuesResponse } from '@/lib/api'

export function useRunIssues(
  runId: string | undefined,
): UseQueryResult<RunIssuesResponse> {
  return useQuery({
    queryKey: ['run-issues', runId],
    queryFn: () => {
      if (!runId) throw new Error('useRunIssues: runId required')
      return reportingAPI.getRunIssues(runId)
    },
    enabled: !!runId,
    // A completed run's captured events don't change after finalize —
    // same Infinity staleTime the sibling report hooks use.
    staleTime: Infinity,
  })
}
