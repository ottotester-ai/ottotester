/**
 * Renderer for the `run.regressed` event (ADR 0012).
 *
 * Payload shape:
 *   - `regressedCount: number` — tests that were green on the prior
 *     run and failed on this one
 *   - `applicationName?: string` — surfaced for context
 */
import type { EventRenderer } from './types.js'

interface RunRegressedPayload {
  regressedCount?: number
  applicationName?: string
}

export const renderRunRegressed: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as RunRegressedPayload
  const n = typeof p.regressedCount === 'number' ? p.regressedCount : 0
  const appName = p.applicationName ? ` in ${p.applicationName}` : ''

  const title = `Regression detected${appName}`
  const body = `${n} test${n === 1 ? '' : 's'} that passed last run failed this run`

  // See run.failed.ts for the route shape rationale.
  const deepLinkPath = row.workspaceId
    ? row.variantId && row.runId
      ? `/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `/workspaces/${row.workspaceId}/results`
    : undefined

  return { title, body, deepLinkPath }
}
