/**
 * Renderer for the `schedule.dispatch_failed` event (ADR 0012).
 * Different from `run.failed` — this fires when the
 * scheduler tried to KICK OFF a run and the dispatch itself errored
 * (template not found, variant gone, etc.), not when the dispatched
 * run executed and produced failures.
 */
import type { EventRenderer } from './types.js'

interface DispatchFailedPayload {
  scheduleName?: string
  errorMessage?: string
}

export const renderScheduleDispatchFailed: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as DispatchFailedPayload
  const name = p.scheduleName ? ` "${p.scheduleName}"` : ''

  const title = `Scheduled run${name} couldn't start`
  const body = p.errorMessage
    ? (p.errorMessage.length > 120 ? p.errorMessage.slice(0, 117) + '…' : p.errorMessage)
    : 'The dispatcher couldn\'t kick off the scheduled run.'

  // No standalone schedules route exists in the frontend — schedules
  // surface under the workspace's
  // Results page. Link there until a dedicated schedules route lands.
  const deepLinkPath = row.workspaceId
    ? `/workspaces/${row.workspaceId}/results`
    : undefined

  return { title, body, deepLinkPath }
}
