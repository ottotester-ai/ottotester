/**
 * TanStack Query wrapper for `GET /api/runs/:runId/regression-delta`.
 *
 * The server returns HTTP 400 for discovery runs — that's
 * by design, regression delta is ill-defined when the test set
 * changes per run. `reportingAPI.getRegressionDelta` converts the
 * 400 into a `{ notApplicable: true }` typed value, and
 * the hook surfaces it as `data` (NOT as an error) so consumers
 * can branch on `data.notApplicable` without try/catch noise.
 *
 * Discriminator: callers should narrow on `'notApplicable' in data`.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI } from '@/lib/api'
import type {
  RegressionDeltaResponse,
  RegressionDeltaNotApplicable,
} from '@/types'

export type RegressionDeltaResult =
  | RegressionDeltaResponse
  | RegressionDeltaNotApplicable

export function useRegressionDelta(
  runId: string | undefined,
): UseQueryResult<RegressionDeltaResult> {
  return useQuery({
    queryKey: ['regression-delta', runId],
    queryFn: () => {
      if (!runId) throw new Error('useRegressionDelta: runId required')
      return reportingAPI.getRegressionDelta(runId)
    },
    enabled: !!runId,
  })
}

/** Type guard. Tightens the union for downstream consumers. */
export function isRegressionDeltaNotApplicable(
  data: RegressionDeltaResult | undefined,
): data is RegressionDeltaNotApplicable {
  return !!data && 'notApplicable' in data && data.notApplicable === true
}
