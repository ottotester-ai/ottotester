/**
 * TanStack Query wrapper for `GET /api/runs/:variantId/releases`
 *  — the distinct `tags.release` values that feed the
 * Compare screen's release picker.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { reportingAPI } from '@/lib/api'

export function useReleases(
  variantId: string | undefined,
): UseQueryResult<string[]> {
  return useQuery({
    queryKey: ['releases', variantId],
    queryFn: () => {
      if (!variantId) throw new Error('useReleases: variantId required')
      return reportingAPI.getReleases(variantId)
    },
    enabled: !!variantId,
  })
}
