/**
 * Renderer for the `schedule.job_failed` event. Fires when a
 * platform background job errors or runs past its time limit. Replaces
 * the log-only failure stub the scheduled-jobs runner shipped with:
 * the runner now routes a real notification through the
 * pipeline, honoring each job's `onFailure` preference.
 *
 * Platform-tier (superadmin-scoped): the deep link lands on the job's
 * detail page where its recent run rows + error excerpts live. No
 * workspace context — admin-tier scheduled jobs have no workspace.
 */
import type { EventRenderer } from './types.js'

interface ScheduleJobFailedPayload {
  /** Stable job identifier, e.g. "verifyAllModels". Drives the deep link. */
  jobId?: string
  /** Operator-readable job label, e.g. "Model health check". */
  jobName?: string
  /** Outcome that triggered the alert. */
  status?: 'failed' | 'timed-out' | string
  /** One-line error summary captured from the run. */
  errorSummary?: string
}

export const renderScheduleJobFailed: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as ScheduleJobFailedPayload
  const name = p.jobName ?? p.jobId ?? 'A scheduled job'
  const timedOut = p.status === 'timed-out'

  const title = timedOut
    ? `${name} ran out of time`
    : `${name} failed`
  const body = p.errorSummary
    ? p.errorSummary
    : timedOut
      ? 'The job ran longer than its time limit and was stopped.'
      : 'The job stopped with an error.'

  const deepLinkPath = p.jobId
    ? `/admin/scheduled-jobs/${p.jobId}`
    : '/admin/scheduled-jobs'

  return { title, body, deepLinkPath }
}
