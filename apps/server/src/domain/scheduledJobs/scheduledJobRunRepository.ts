/**
 * scheduledJobRunRepository — sole reader/writer of the
 * `ScheduledJobRun` collection.
 *
 * The runner writes one row per invocation. The admin detail page
 * reads recent rows for the run-history strip + the most-recent log
 * excerpt. The route GET endpoint also lists rows for a job.
 *
 * **Log-excerpt cap.** `recordCompletion` truncates `logExcerpt` to
 * `MAX_LOG_EXCERPT_BYTES` defensively — the runner SHOULD trim too,
 * but the repo enforces the cap so a misbehaving job can't bloat the
 * collection.
 */
import {
  ScheduledJobRun,
  type IScheduledJobRun,
  type ScheduledJobRunStatus,
} from '@server/db/models/ScheduledJobRun.js'

export type { IScheduledJobRun, ScheduledJobRunStatus }

/** Defensive truncation cap. The runner SHOULD already trim; this is
 * the secondary belt-and-braces. ~4 KB matches the issue body. */
export const MAX_LOG_EXCERPT_BYTES = 4 * 1024

/** Create a new run row in `running` state. The runner pre-generates
 * the `_id` and stamps it on the catalog row's `currentRunId` as part
 * of the claim — passing the same id here keeps the two correlated
 * without a join. Idempotent via upsert: if the runner crashes
 * between claim and start and a future tick re-claims, the start
 * call is safe to repeat.
 *
 * The `_id` is optional; when omitted (test fixtures, ad-hoc usage),
 * a fresh UUID is generated. */
export async function startRun(input: {
  _id?: string
  jobId: string
  scheduledJobId: string
  trigger: 'scheduled' | 'run-now' | 'boot-claim-release'
  runnerId: string
  startedAt: Date
}): Promise<void> {
  if (input._id) {
    await ScheduledJobRun.updateOne(
      { _id: input._id },
      {
        $setOnInsert: {
          _id: input._id,
          jobId: input.jobId,
          scheduledJobId: input.scheduledJobId,
          trigger: input.trigger,
          runnerId: input.runnerId,
          startedAt: input.startedAt,
          status: 'running' as ScheduledJobRunStatus,
        },
      },
      { upsert: true },
    )
    return
  }
  await ScheduledJobRun.create({
    jobId: input.jobId,
    scheduledJobId: input.scheduledJobId,
    trigger: input.trigger,
    runnerId: input.runnerId,
    startedAt: input.startedAt,
    status: 'running' as ScheduledJobRunStatus,
  })
}

/** Stamp the completion outcome onto a run row. Caps the log excerpt
 * defensively. The runner calls this once per invocation (success or
 * failure). */
export async function recordCompletion(
  runId: string,
  input: {
    completedAt: Date
    status: ScheduledJobRunStatus
    logExcerpt?: string
    logRef?: string
    errorSummary?: string
    metrics?: Record<string, unknown>
    rowsTouched?: number
  },
): Promise<void> {
  const excerpt = input.logExcerpt
    ? truncateUtf8(input.logExcerpt, MAX_LOG_EXCERPT_BYTES)
    : undefined
  await ScheduledJobRun.updateOne(
    { _id: runId },
    {
      $set: {
        completedAt: input.completedAt,
        status: input.status,
        ...(excerpt !== undefined ? { logExcerpt: excerpt } : {}),
        ...(input.logRef !== undefined ? { logRef: input.logRef } : {}),
        ...(input.errorSummary !== undefined ? { errorSummary: input.errorSummary } : {}),
        ...(input.metrics !== undefined ? { metrics: input.metrics } : {}),
        ...(input.rowsTouched !== undefined ? { rowsTouched: input.rowsTouched } : {}),
      },
    },
  )
}

/** Recent runs for one job, most-recent first. The admin detail page's
 * "Recent runs" panel + run-history tab read this. */
export async function listRecentForJob(
  jobId: string,
  limit: number,
): Promise<IScheduledJobRun[]> {
  return ScheduledJobRun.find({ jobId })
    .sort({ startedAt: -1 })
    .limit(limit)
    .lean<IScheduledJobRun[]>()
    .exec()
}

/** Whether the job has ever had a run that succeeded with this outcome,
 * read from the `metrics.status` the job's own result writes. A run that
 * succeeded but did no work (a skip, or a source that doesn't apply) records
 * a different outcome, so asking for `'ok'` means "it actually did the work
 * at least once". */
export async function hasRunWithOutcome(jobId: string, outcome: string): Promise<boolean> {
  const hit = await ScheduledJobRun.exists({ jobId, status: 'succeeded', 'metrics.status': outcome })
  return hit !== null
}

/** Truncate to a UTF-8 byte budget without splitting a codepoint.
 * Used by `recordCompletion` to keep the row size bounded even if
 * the runner forgot to trim. */
function truncateUtf8(s: string, bytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= bytes) return s
  const buf = Buffer.from(s, 'utf8')
  let cut = bytes
  // Walk back over any continuation bytes (0b10xxxxxx) so we don't
  // split a multi-byte codepoint.
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--
  return buf.subarray(0, cut).toString('utf8') + '… (truncated)'
}
