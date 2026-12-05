/**
 * ScheduledJobRun — one row per invocation of a registered scheduled
 * job.
 *
 * **Layering.** Domain model. Read + written exclusively through
 * `domain/scheduledJobs/scheduledJobRunRepository.ts`.
 *
 * **Log-storage shape — avoids unbounded Mongo bloat.** Long-running
 * jobs would otherwise stuff multi-MB log payloads onto this row over
 * time. Four bounded fields keep the catalog detail page fast:
 *   - `logExcerpt` — the last ~4 KB of stdout/stderr (always available
 *     in Mongo for quick triage from the detail page; capped to keep
 *     the row size predictable).
 *   - `logRef` — pointer to the full log in the existing observability
 *     sink (Phoenix today). The detail page renders this as "View full
 *     log →".
 *   - `errorSummary` — when status is `failed` or `timed-out`, a one-
 *     line cause for the catalog's run-history strip.
 *   - `metrics` — structured per-job key/values (e.g. `{ embedded:
 *     17, failed: 1 }`) so dashboards don't have to parse text.
 *
 * **Retention.** Rows older than `SCHEDULED_JOB_RUN_RETENTION_DAYS`
 * (90 by default) are pruned by extending `hardDeleteSweep` — the
 * existing pattern. Deferred to slice 1 follow-up; the schema's
 * indexes on `createdAt` make the cleanup query cheap when it lands.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'

/** Run outcome. */
export type ScheduledJobRunStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed-out'

export interface IScheduledJobRun extends Document<string> {
  _id: string

  /** Job identifier (the registry's stable id). Indexed for the
   * detail page's "all runs of this job" query. */
  jobId: string

  /** The catalog row this run is recorded against. Stored separately
   * from `jobId` because deleting the catalog row preserves run rows
   * (orphan history) and the detail page joins by either. */
  scheduledJobId: string

  /** What started this run. `'scheduled'` is the runner's tick;
   * `'run-now'` is an operator-triggered ad-hoc run from the admin UI;
   * `'boot-claim-release'` is the runner's startup cleanup of a stale
   * lease (very rare). */
  trigger: 'scheduled' | 'run-now' | 'boot-claim-release'

  /** The runner process / pod id that claimed the lease. Surfaces in
   * the detail page so operators can correlate to container logs. */
  runnerId: string

  startedAt: Date
  completedAt?: Date

  status: ScheduledJobRunStatus

  /** Last ~4 KB of stdout/stderr. Capped at write time by the runner;
   * the schema doesn't enforce the cap (lets test fixtures inject
   * shorter excerpts without padding). */
  logExcerpt?: string

  /** Pointer into the observability sink (Phoenix). Optional — best-
   * effort; not every test fixture will populate it. */
  logRef?: string

  /** One-line error cause when `status === 'failed'` or `'timed-out'`. */
  errorSummary?: string

  /** Structured per-job metrics. Shape varies per job; `Schema.Types.Mixed`
   * preserves nested objects. */
  metrics?: Record<string, unknown>

  /** Cached count of rows the job touched. Convenience field —
   * exposed on the detail page; sometimes also present in `metrics`
   * for forensic clarity. */
  rowsTouched?: number

  createdAt: Date
  updatedAt: Date
}

const ScheduledJobRunSchema = new Schema<IScheduledJobRun>(
  {
    _id: { type: String, default: () => randomUUID() },
    jobId: { type: String, required: true, index: true },
    scheduledJobId: { type: String, required: true, index: true },

    trigger: {
      type: String,
      enum: ['scheduled', 'run-now', 'boot-claim-release'],
      required: true,
    },
    runnerId: { type: String, required: true },

    startedAt: { type: Date, required: true },
    completedAt: { type: Date },

    status: {
      type: String,
      enum: ['running', 'succeeded', 'failed', 'timed-out'],
      required: true,
    },

    logExcerpt: { type: String },
    logRef: { type: String },
    errorSummary: { type: String },
    metrics: { type: Schema.Types.Mixed },
    rowsTouched: { type: Number },
  },
  { timestamps: true, collection: 'scheduledJobRuns' },
)

// Detail page's "recent runs of this job" query — ordered most-recent
// first.
ScheduledJobRunSchema.index({ jobId: 1, startedAt: -1 })

export const ScheduledJobRun = mongoose.model<IScheduledJobRun>(
  'ScheduledJobRun',
  ScheduledJobRunSchema,
)
