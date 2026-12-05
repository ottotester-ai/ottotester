/**
 * scheduledJobRepository — the only module that talks to the
 * `ScheduledJob` Mongoose model.
 *
 * Routes / runners / seeders go through this module's public
 * functions; nobody else imports the model directly. This is the
 * "domain objects belong to one module" rule from CLAUDE.md applied
 * to the catalog.
 *
 * **Atomic-claim helper.** `claimDueJob` is the load-bearing
 * concurrency primitive — when multiple backend replicas tick the
 * runner concurrently, only one wins the row's lease. The filter
 * re-asserts every claim precondition (status active, registered
 * true, due now, no live lease) so a stale read can't bypass the
 * lock. See `ScheduledJob` file header for the lease semantics.
 *
 * **Edit-policy enforcement.** The repo's `updateConfig` accepts
 * an `editPolicy` argument and rejects schedule changes on
 * `code-owned-schedule` rows. The route layer ALSO checks editPolicy
 * before calling (so the 403 carries route-tier context); the repo
 * check is defense-in-depth — a future caller that forgot the route
 * check would still get blocked here.
 */
import {
  ScheduledJob,
  type IScheduledJob,
  type ScheduledJobStatus,
  type ScheduledJobEditPolicy,
  type ScheduledJobFailureAlert,
} from '@server/db/models/ScheduledJob.js'

export type { IScheduledJob, ScheduledJobStatus, ScheduledJobEditPolicy, ScheduledJobFailureAlert }

/** Input passed by the boot seeder when creating a row for a newly-
 * registered job. */
export interface CreateScheduledJobInput {
  jobId: string
  cron: string
  timezone: string
  maxDurationSec: number
  displayName: string
  description: string
  definitionHash: string
  editPolicy: ScheduledJobEditPolicy
  /** Status stamped on the fresh row. Optional — defaults to
   * `'active'`. Applied via `$setOnInsert` only, so an existing
   * operator-owned status is never overwritten by a re-seed. Lets a
   * code-defined job whose env toggle says "off" (e.g.
   * `MODEL_PRICING_REFRESH_ENABLED=false`) seed a `'disabled'` row. */
  status?: ScheduledJobStatus
  createdBy: string
}

/** Input passed by the boot seeder when refreshing code-owned fields
 * on an existing row. The repo writes only the named fields; operator-
 * owned fields (cron, timezone, status, onFailure) are NOT touched
 * unless editPolicy is `'code-owned-schedule'` (in which case the
 * seeder calls `refreshCodeOwnedScheduleFields` instead, which DOES
 * refresh cron + timezone). */
export interface RefreshCodeOwnedMetadataInput {
  jobId: string
  maxDurationSec: number
  displayName: string
  description: string
  definitionHash: string
  editPolicy: ScheduledJobEditPolicy
}

/** Operator-driven config edits via the admin UI. Mutually-exclusive
 * field set with what the seeder owns — these are the operator-
 * editable knobs only. */
export interface UpdateConfigInput {
  cron?: string
  timezone?: string
  status?: ScheduledJobStatus
  onFailure?: ScheduledJobFailureAlert
}

// ── Reads ───────────────────────────────────────────────────────────

/** List every catalog row. Used by the admin GET endpoint. Ordered
 * alphabetically by displayName for stable UI rendering. */
export async function listAll(): Promise<IScheduledJob[]> {
  return ScheduledJob.find({}).sort({ displayName: 1 }).lean<IScheduledJob[]>().exec()
}

/** Get a single row by jobId. The admin detail endpoint + every
 * route that mutates use this. Returns null when no row matches. */
export async function findByJobId(jobId: string): Promise<IScheduledJob | null> {
  return ScheduledJob.findOne({ jobId }).lean<IScheduledJob | null>().exec()
}

/** Get every catalog row regardless of status. The seeder uses this
 * to compute the "no longer registered" set. */
export async function listAllRegardlessOfStatus(): Promise<IScheduledJob[]> {
  return ScheduledJob.find({}).lean<IScheduledJob[]>().exec()
}

// ── Boot seeder writes ──────────────────────────────────────────────

/** Create a fresh row for a newly-registered job. Uses upsert so
 * concurrent seeders (e.g. two replicas booting at once) don't race
 * — the `jobId` unique index makes the second writer a no-op. Returns
 * the post-write doc. */
export async function createForNewRegistration(
  input: CreateScheduledJobInput,
): Promise<IScheduledJob> {
  const doc = await ScheduledJob.findOneAndUpdate(
    { jobId: input.jobId },
    {
      $setOnInsert: {
        jobId: input.jobId,
        cron: input.cron,
        timezone: input.timezone,
        // Seed status — defaults to `active`, but a code-defined job
        // can seed a `disabled`/`paused` row via `input.status`.
        status: (input.status ?? 'active') as ScheduledJobStatus,
        onFailure: 'silent' as ScheduledJobFailureAlert,
        maxDurationSec: input.maxDurationSec,
        displayName: input.displayName,
        description: input.description,
        definitionHash: input.definitionHash,
        editPolicy: input.editPolicy,
        registered: true,
        createdBy: input.createdBy,
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean<IScheduledJob>().exec()
  return doc
}

/** Refresh the code-owned metadata fields on an existing row. The
 * seeder calls this on every boot; operator-owned fields (cron,
 * timezone, status, onFailure) are NOT touched. Also flips
 * `registered: true` — important when a job is re-added after a
 * deploy that had it un-registered. */
export async function refreshCodeOwnedMetadata(
  input: RefreshCodeOwnedMetadataInput,
): Promise<void> {
  await ScheduledJob.updateOne(
    { jobId: input.jobId },
    {
      $set: {
        maxDurationSec: input.maxDurationSec,
        displayName: input.displayName,
        description: input.description,
        definitionHash: input.definitionHash,
        editPolicy: input.editPolicy,
        registered: true,
      },
    },
  )
}

/** Refresh BOTH code-owned metadata AND cron/timezone — the path the
 * seeder takes for `editPolicy === 'code-owned-schedule'` rows. The
 * sweeper-style jobs the catalog absorbs (hardDeleteSweep et al)
 * register with this policy; their cron lives in code and the
 * operator must not retime them. */
export async function refreshCodeOwnedScheduleFields(
  input: RefreshCodeOwnedMetadataInput & { cron: string; timezone: string },
): Promise<void> {
  await ScheduledJob.updateOne(
    { jobId: input.jobId },
    {
      $set: {
        cron: input.cron,
        timezone: input.timezone,
        maxDurationSec: input.maxDurationSec,
        displayName: input.displayName,
        description: input.description,
        definitionHash: input.definitionHash,
        editPolicy: input.editPolicy,
        registered: true,
      },
    },
  )
}

/** Mark every row whose jobId is NOT in the registered set as
 * `registered: false`. The seeder calls this at the end of its
 * sweep so removed-from-code jobs surface in the catalog with a
 * "no longer registered — Delete?" banner. */
export async function markUnregisteredExcept(
  registeredJobIds: readonly string[],
): Promise<number> {
  const result = await ScheduledJob.updateMany(
    { jobId: { $nin: [...registeredJobIds] }, registered: true },
    { $set: { registered: false } },
  )
  return result.modifiedCount ?? 0
}

// ── Operator-driven mutations ───────────────────────────────────────

/** Apply an operator config edit. Honors editPolicy:
 *   - Any policy: status + onFailure are operator-editable.
 *   - `'schedule-editable'`: cron + timezone are operator-editable.
 *   - `'code-owned-schedule'`: cron + timezone changes are rejected
 *     (throws ScheduleNotOperatorEditableError).
 *
 * Returns the post-write doc. Throws when the row doesn't exist or
 * the policy blocks a schedule change. */
export async function updateConfig(
  jobId: string,
  patch: UpdateConfigInput,
): Promise<IScheduledJob | null> {
  const existing = await ScheduledJob.findOne({ jobId }).lean<IScheduledJob | null>().exec()
  if (!existing) return null

  const wantsScheduleChange =
    (patch.cron !== undefined && patch.cron !== existing.cron) ||
    (patch.timezone !== undefined && patch.timezone !== existing.timezone)

  if (wantsScheduleChange && existing.editPolicy === 'code-owned-schedule') {
    throw new ScheduleNotOperatorEditableError(jobId)
  }

  // Status transition semantics:
  //   - 'paused' preserves nextRunAt (resuming returns to the same cadence)
  //   - 'disabled' clears nextRunAt (resuming requires re-setting cadence)
  //   - 'active' from 'disabled' would need nextRunAt set — left to the
  //     caller to recompute via cronResolver and pass back through a
  //     second call to `setNextRunAt` below. The route layer wires this.
  const $set: Record<string, unknown> = {}
  const $unset: Record<string, unknown> = {}
  if (patch.cron !== undefined) $set.cron = patch.cron
  if (patch.timezone !== undefined) $set.timezone = patch.timezone
  if (patch.onFailure !== undefined) $set.onFailure = patch.onFailure
  if (patch.status !== undefined) {
    $set.status = patch.status
    if (patch.status === 'disabled') $unset.nextRunAt = ''
  }

  const update: Record<string, unknown> = {}
  if (Object.keys($set).length > 0) update.$set = $set
  if (Object.keys($unset).length > 0) update.$unset = $unset

  return ScheduledJob.findOneAndUpdate({ jobId }, update, {
    returnDocument: 'after',
  }).lean<IScheduledJob | null>().exec()
}

/** Set `nextRunAt` on a row. Used after a successful schedule change
 * (cron / timezone / disable→active) where the caller computed the
 * fresh next-fire time via `cronResolver`. */
export async function setNextRunAt(jobId: string, nextRunAt: Date | null): Promise<void> {
  if (nextRunAt === null) {
    await ScheduledJob.updateOne({ jobId }, { $unset: { nextRunAt: '' } })
  } else {
    await ScheduledJob.updateOne({ jobId }, { $set: { nextRunAt } })
  }
}

/** Delete a row. The route gates this to `registered === false`; the
 * repo enforces nothing further (a future test/cleanup path may want
 * to drop registered rows). */
export async function deleteByJobId(jobId: string): Promise<void> {
  await ScheduledJob.deleteOne({ jobId })
}

// ── Atomic-claim primitive ──────────────────────────────────────────

/** The row a scheduled tick may act on: active, registered, due, and not
 * leased. Shared by the claim and the skip so the two can never disagree
 * about which row is due. */
function dueRowFilter(jobId: string, now: Date) {
  return {
    jobId,
    status: 'active' as const,
    registered: true,
    nextRunAt: { $lte: now },
    $or: [
      { lockedUntil: { $exists: false } },
      { lockedUntil: null },
      { lockedUntil: { $lt: now } },
    ],
  }
}

/**
 * Move a due job's next run forward without running it, for a job that
 * does not apply to this install.
 *
 * Under the same precondition as `claimDueJob`, so it only moves a row
 * that is still active, still due and not leased. An operator's newer
 * schedule, a pause or a disable, and a run another replica just claimed
 * all win; two replicas skipping the same row write the same value.
 * Returns whether the row moved.
 */
export async function skipDueJob(jobId: string, args: { now: Date; nextRunAt: Date }): Promise<boolean> {
  const result = await ScheduledJob.updateOne(dueRowFilter(jobId, args.now), { $set: { nextRunAt: args.nextRunAt } })
  return result.modifiedCount > 0
}

/** Atomically claim a due job. Re-asserts the precondition filter
 * inside the update so concurrent claims can't both win:
 *   - status === 'active'
 *   - registered === true
 *   - nextRunAt <= now
 *   - lease is unset OR expired
 *
 * On success returns the doc AFTER the lease was stamped (so the
 * runner can read `currentRunId` + verify the lease deadline it
 * itself wrote). On contention returns null — another claimer won
 * OR the precondition no longer holds. The runner treats a null
 * return as "skip this row this tick."
 *
 * **Why returnDocument: 'after'.** The runner needs the post-claim
 * doc to confirm the lease it wrote and to read the fields it will
 * stream into the ScheduledJobRun row (jobId, scheduledJobId via _id,
 * editPolicy, etc.). The pre-claim doc would still work — but the
 * post-claim doc is unambiguous about "who won this lease."
 */
export async function claimDueJob(
  jobId: string,
  args: {
    now: Date
    lockedBy: string
    lockedUntil: Date
    currentRunId: string
  },
): Promise<IScheduledJob | null> {
  return ScheduledJob.findOneAndUpdate(
    dueRowFilter(jobId, args.now),
    {
      $set: {
        lockedBy: args.lockedBy,
        lockedUntil: args.lockedUntil,
        currentRunId: args.currentRunId,
      },
    },
    { returnDocument: 'after' },
  ).lean<IScheduledJob | null>().exec()
}

/** Force-claim a job for an operator-triggered "Run now" — bypasses
 * the `nextRunAt <= now` precondition but STILL enforces the
 * lease-not-held check (so an in-progress scheduled run isn't
 * trampled by a concurrent run-now click). Returns null on contention
 * with that same semantics. */
export async function claimForRunNow(
  jobId: string,
  args: {
    now: Date
    lockedBy: string
    lockedUntil: Date
    currentRunId: string
  },
): Promise<IScheduledJob | null> {
  return ScheduledJob.findOneAndUpdate(
    {
      jobId,
      registered: true,
      $or: [
        { lockedUntil: { $exists: false } },
        { lockedUntil: null },
        { lockedUntil: { $lt: args.now } },
      ],
    },
    {
      $set: {
        lockedBy: args.lockedBy,
        lockedUntil: args.lockedUntil,
        currentRunId: args.currentRunId,
      },
    },
    { returnDocument: 'after' },
  ).lean<IScheduledJob | null>().exec()
}

/** Release the lease after a run finishes (success or failure).
 * Always stamps `lastRunAt` so the catalog list view can render
 * "Last run: 2 hours ago" without a join. For scheduled runs the
 * caller ALSO sets `nextRunAt` via `setNextRunAt` to advance the
 * cadence; for run-now the cadence is intentionally untouched. */
export async function releaseLease(
  jobId: string,
  args: {
    lastRunAt: Date
    lastRunStatus: 'succeeded' | 'failed' | 'timed-out'
  },
): Promise<void> {
  await ScheduledJob.updateOne(
    { jobId },
    {
      $set: {
        lastRunAt: args.lastRunAt,
        lastRunStatus: args.lastRunStatus,
      },
      $unset: { lockedBy: '', lockedUntil: '', currentRunId: '' },
    },
  )
}

/** Find rows due now AND active AND registered. Used by the runner's
 * tick. The compound index `{ status, registered, nextRunAt }` makes
 * this cheap. */
export async function findDueJobs(now: Date): Promise<IScheduledJob[]> {
  return ScheduledJob.find({
    status: 'active',
    registered: true,
    nextRunAt: { $lte: now },
  }).lean<IScheduledJob[]>().exec()
}

// ── Errors ──────────────────────────────────────────────────────────

/** Thrown when an operator config edit attempts to retime a
 * `code-owned-schedule` row. The repo layer throws so the route gets
 * a typed error to map to 403; defense-in-depth against route-layer
 * misses. */
export class ScheduleNotOperatorEditableError extends Error {
  readonly jobId: string
  constructor(jobId: string) {
    super(
      `Cannot edit cron or timezone on job '${jobId}' — its schedule is owned by code.`,
    )
    this.name = 'ScheduleNotOperatorEditableError'
    this.jobId = jobId
  }
}
