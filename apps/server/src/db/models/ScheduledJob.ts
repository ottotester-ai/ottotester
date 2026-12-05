/**
 * ScheduledJob — admin-tier catalog of code-registered recurring jobs.
 *
 * **Layering.** Domain model. Read + written exclusively through
 * `domain/scheduledJobs/scheduledJobRepository.ts` — every other
 * caller (admin routes, the boot seeder, the runner, the runs
 * repository) goes through the repo's public API.
 *
 * **Not workspace-scoped.** Scheduled jobs are admin-tier (one row per
 * registered job, shared by every workspace) — this collection is
 * deliberately outside the workspace-scoping primitive. The catalog
 * mirrors the in-memory registry that lives in code; operators see and
 * tune cadence/alerts/status, but the catalog itself is global.
 *
 * **Distributed claim safety.** Multiple backend replicas may tick the
 * runner concurrently. The `lockedBy` / `lockedUntil` / `currentRunId`
 * fields enable an atomic `findOneAndUpdate` claim — the first replica
 * to flip an unclaimed row wins and runs the job; the rest see the
 * unmodified pre-claim doc and skip. The lease is auto-released on
 * completion AND timed out at `maxDurationSec * 2` to prevent a
 * crashed process from permanently locking a row. The integration test
 * at `domain/scheduledJobs/__tests__/claimAtomic.integration.test.ts`
 * pins the property "two parallel claims, exactly one wins."
 *
 * **Three orthogonal status concepts.**
 *   - `active` — runner picks the row up on every tick where
 *     `nextRunAt <= now()`. Default for fresh rows.
 *   - `paused` — temporary operator hold. `nextRunAt` is preserved so
 *     resuming returns to the same cadence; runner skips while paused.
 *   - `disabled` — operator says "off for the foreseeable future."
 *     `nextRunAt` is cleared; resuming requires re-setting cadence.
 *
 * **`registered: false`** is orthogonal to status. It means the job's
 * code definition has been removed (a future deploy deleted the
 * registry entry). Even an `active` row with `registered: false` will
 * NOT run — the runner re-checks the registry by jobId on every tick.
 * Operators decide when to actually drop the Mongo row (the admin UI's
 * `DELETE` path is gated to `registered === false`).
 *
 * **editPolicy** resolves the "code-defined sweep vs operator-
 * editable schedule" tension. Two values:
 *   - `'schedule-editable'` (default) — operators may change cron,
 *     timezone, status, alerts.
 *   - `'code-owned-schedule'` — cron + timezone are pinned to the
 *     registry's defaults; operators may only pause/resume + change
 *     alerts. The built-in maintenance sweepers (such as
 *     `hardDeleteSweep` and `modelPricingRefresh`) use this.
 *
 * **definitionHash** tracks the registry's metadata version. The boot
 * seeder writes a hash over `{ displayName, description, defaultCron,
 * defaultTimezone, maxDurationSec, editPolicy }` from the registry.
 * When a deploy changes the description, the hash changes, the row's
 * code-owned fields refresh, and the admin detail page can surface
 * "definition changed on this deploy."
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'

/** Operator-controlled status. See file header for the per-value
 * semantics. `registered: false` (on the row) overrides regardless of
 * this value — the runner skips an un-registered row even when
 * `status === 'active'`. */
export type ScheduledJobStatus = 'active' | 'paused' | 'disabled'

/** Locks down whether operators can edit the schedule (`cron` +
 * `timezone`). See file header. */
export type ScheduledJobEditPolicy = 'schedule-editable' | 'code-owned-schedule'

/** Alert routing on job failure. `'silent'` mutes the alert. Any other
 * value makes the runner send a `schedule.job_failed` notification to
 * the Global Admins, whose own preferences pick the transport (see
 * `fireFailureAlert` in the job runner). */
export type ScheduledJobFailureAlert = 'silent' | 'email' | 'slack'

export interface IScheduledJob extends Document<string> {
  _id: string

  /** Stable identifier shared with the in-memory registry. The seeder
   * upserts by jobId, the runner looks up the registry's `run`
   * function by jobId, the admin routes locate rows by jobId. */
  jobId: string

  /** Five-field cron expression interpreted in `timezone`. */
  cron: string

  /** IANA timezone name (e.g. `America/New_York`). The cron expression
   * is read in this zone; `nextRunAt` is stored canonical UTC. */
  timezone: string

  status: ScheduledJobStatus

  /** Failure alert routing. `'silent'` mutes the alert; any other value
   * sends a `schedule.job_failed` notification to the Global Admins (see
   * `ScheduledJobFailureAlert`). */
  onFailure: ScheduledJobFailureAlert

  /** Code-owned. Hard cap on a single run's duration. The runner kills
   * a run that exceeds this. Refreshed by the boot seeder from the
   * registry's `maxDurationSec`. */
  maxDurationSec: number

  /** Code-owned display name. Refreshed by the seeder. */
  displayName: string

  /** Code-owned short description. Refreshed by the seeder. */
  description: string

  /** Hash of the registry's code-owned metadata. The detail UI
   * surfaces "definition changed on this deploy" when the persisted
   * hash differs from the registry's current hash. Written by the
   * seeder. */
  definitionHash: string

  /** Whether operators can retime the schedule. See file header. */
  editPolicy: ScheduledJobEditPolicy

  /** Whether a matching registry entry exists in this build. Flipped
   * to false by the boot seeder for jobs no longer in code. */
  registered: boolean

  /** Distributed-claim lock. `lockedBy` is the process id that holds
   * the lease; `lockedUntil` is the lease deadline (UTC). When
   * `lockedUntil < now`, the lease is stale and the next tick may
   * re-claim. */
  lockedBy?: string
  lockedUntil?: Date

  /** The ScheduledJobRun row id currently in progress under this
   * lease. Cleared when the lease releases. Used to correlate logs
   * back to a run after the lease window. */
  currentRunId?: string

  /** UTC timestamp of the most recently completed run. */
  lastRunAt?: Date

  /** Status of the most recently completed run. Cached on the catalog
   * row so the list view can render "Last run failed" without a join
   * to ScheduledJobRun. */
  lastRunStatus?: 'succeeded' | 'failed' | 'timed-out'

  /** UTC timestamp of the next scheduled tick. Set by the runner
   * after a successful claim+execute (recomputed via
   * `cronResolver`). Cleared when the row is `disabled`. */
  nextRunAt?: Date

  /** User who created this row (used as the default audit-actor for
   * seeder-created rows: the literal `'system:boot-seeder'`). */
  createdBy: string

  createdAt: Date
  updatedAt: Date
}

const ScheduledJobSchema = new Schema<IScheduledJob>(
  {
    _id: { type: String, default: () => randomUUID() },
    jobId: { type: String, required: true, unique: true, index: true },
    cron: { type: String, required: true },
    timezone: { type: String, required: true },

    status: {
      type: String,
      enum: ['active', 'paused', 'disabled'],
      required: true,
      default: 'active',
    },

    onFailure: {
      type: String,
      enum: ['silent', 'email', 'slack'],
      required: true,
      default: 'silent',
    },

    maxDurationSec: { type: Number, required: true },
    displayName: { type: String, required: true },
    description: { type: String, required: true, default: '' },
    definitionHash: { type: String, required: true },

    editPolicy: {
      type: String,
      enum: ['schedule-editable', 'code-owned-schedule'],
      required: true,
      default: 'schedule-editable',
    },

    registered: { type: Boolean, required: true, default: true, index: true },

    lockedBy: { type: String },
    lockedUntil: { type: Date },
    currentRunId: { type: String },

    lastRunAt: { type: Date },
    lastRunStatus: {
      type: String,
      enum: ['succeeded', 'failed', 'timed-out'],
    },
    nextRunAt: { type: Date, index: true },

    createdBy: { type: String, required: true },
  },
  { timestamps: true, collection: 'scheduledJobs' },
)

// Compound for the runner's tick query: due AND active AND registered.
// Without this index, every tick scans the full catalog; with it the
// runner's read is bounded by the (rare) due-now subset.
ScheduledJobSchema.index({ status: 1, registered: 1, nextRunAt: 1 })

export const ScheduledJob = mongoose.model<IScheduledJob>(
  'ScheduledJob',
  ScheduledJobSchema,
)
