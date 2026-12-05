/**
 * scheduledRunRepository — centralized access point for the
 * `ScheduledRun` Mongoose model.
 *
 * Consolidates the three prior call sites that reached into
 * `db/models/ScheduledRun.js`: the schedule dispatcher
 * (`application/scheduling/dispatcher.ts`, the per-tick poll), the
 * service layer that owns schedule semantics
 * (`application/scheduling/service.ts`, CRUD + claim + pause + record),
 * and the CRUD route (`routes/scheduledRuns.ts`, workspace-scoped
 * existence guards). Those three call sites no longer reach
 * into the model file directly — they go through the functions
 * exported here.
 *
 * Layering note: the cron-expression computation (`computeNextRunAt`)
 * stays in `application/scheduling/service.ts` — it's domain
 * orchestration, not persistence. The repo only owns Mongoose calls:
 * the atomic claim (`claimAtomic`), the status/nextRunAt setter, and
 * the standard CRUD shape. The service composes those calls with cron
 * computation to preserve the per-tick poll → atomic claim → expiry
 * check → fire-and-forget pipeline verbatim.
 *
 * One documented exception: `db/scoped.ts` (the workspace-scoped model
 * registry that drives the workspace cascade) imports `ScheduledRun`
 * directly via a relative path. That module is internal `db/` plumbing
 * — it builds the cascade list — and is not a domain consumer in the
 * layered-architecture sense. The same exception holds for the other
 * scoped models that were consolidated earlier.
 *
 * Mirrors the shape of `domain/applications/applicationRepository.ts`
 * and `domain/variants/variantRepository.ts`: module-level functions,
 * no class wrapper, `lean<T>()` projections where callers don't need a
 * live Mongoose document. Live (non-lean) lookups are reserved for the
 * service's read-then-decide paths (`update`, `togglePause`,
 * `claimNextRun`) which need the current cron + timezone to compute
 * the next firing.
 */

import {
  ScheduledRun,
  type IScheduledRun,
  type ScheduleFrequency,
  type ScheduleStatus,
} from '@server/db/models/ScheduledRun.js'
import { assertPlainFields } from '@server/db/scoped.js'

export type {
  IScheduledRun,
  ScheduleFrequency,
  ScheduleStatus,
}

// ── Projection types ───────────────────────────────────────────────────

/** Projection used by the dispatcher's per-tick poll. The dispatcher
 * only reads `_id` from each row — the full lookup happens inside
 * `claimAtomic` (which re-fetches with the freshly-computed `nextRunAt`
 * filter). `_id` is the only field declared required; everything else
 * is intentionally absent from the projection. */
export interface ScheduledRunDueRow {
  _id: string
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Live Mongoose document fetch by id, ignoring workspace scope. Used
 * by the service layer (`update`, `togglePause`, `claimNextRun`) which
 * needs the current `cronExpression` + `timezone` + `status` to compute
 * the next firing before issuing a write. Returns `null` when the
 * schedule does not exist. */
export async function findById(id: string): Promise<IScheduledRun | null> {
  return ScheduledRun.findById(id)
}

/** Lean fetch by id. Used by the service's `findOne` getter, which
 * surfaces the schedule to UI callers via the CRUD route — no mutation
 * happens off the result. Returns `null` when the schedule does not
 * exist. */
export async function findByIdLean(id: string): Promise<IScheduledRun | null> {
  return ScheduledRun.findById(id).lean<IScheduledRun | null>()
}

/** Existence check scoped to a workspace. Used by `routes/scheduledRuns.ts`
 * (update / delete / toggle) as the workspace-scoped guard before
 * delegating to the service. Returns `false` when the schedule does
 * not exist or belongs to a different workspace. */
export async function existsByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<boolean> {
  return Boolean(await ScheduledRun.exists({ _id: id, workspaceId }))
}

/** List schedules in a workspace, optionally narrowed by variant.
 * Sorted by `nextRunAt` ascending so the route returns "what's firing
 * soonest" at the top. Returns live Mongoose documents —
 * `routes/scheduledRuns.ts` serializes the full shape. */
export async function listByWorkspace(opts: {
  workspaceId: string
  variantId?: string
}): Promise<IScheduledRun[]> {
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId }
  if (opts.variantId) filter.variantId = opts.variantId
  return ScheduledRun.find(filter).sort({ nextRunAt: 1 })
}

/** Lean list of all schedules across workspaces, sorted by
 * `createdAt` desc. Used by the service's `findAll` getter — kept for
 * the existing service surface; the route does not call this path. */
export async function listAll(): Promise<IScheduledRun[]> {
  return ScheduledRun.find().sort({ createdAt: -1 }).lean<IScheduledRun[]>()
}

/** Lean list of schedules for a single variant, sorted by `createdAt`
 * desc. Used by the service's `findByVariant` getter. */
export async function listByVariant(variantId: string): Promise<IScheduledRun[]> {
  return ScheduledRun.find({ variantId }).sort({ createdAt: -1 }).lean<IScheduledRun[]>()
}

/** Lean projection used by the dispatcher's per-tick poll. Returns
 * every active schedule whose `nextRunAt` is at or before `now`. The
 * dispatcher iterates and calls `claimAtomic` to take exclusive
 * ownership of each one — the projection is intentionally narrow
 * (`_id` only) because the full doc is re-fetched inside the claim. */
export async function listActiveDue(now: Date): Promise<ScheduledRunDueRow[]> {
  return ScheduledRun.find({
    status: 'active',
    nextRunAt: { $lte: now },
  })
    .select('_id')
    .lean<ScheduledRunDueRow[]>()
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Input shape for `create` — mirrors the service handler's spread of
 * the route body plus the explicit `workspaceId` stamp and the
 * service-computed `nextRunAt`. Kept loose
 * (`Partial<IScheduledRun>`) because the route passes through
 * additional optional fields via `...req.body`. */
export interface CreateScheduledRunInput extends Partial<IScheduledRun> {
  workspaceId: string
  variantId: string
  templateId: string
  templateName: string
  frequency: ScheduleFrequency
  cronExpression: string
  timezone: string
  startDate: Date
}

/** Create a new schedule. The service computes `nextRunAt` from the
 * cron expression before calling and passes it in via `input`. Returns
 * the live Mongoose document so the route can serialize it with status
 * 201. */
export async function create(input: CreateScheduledRunInput): Promise<IScheduledRun> {
  assertPlainFields(input)
  return ScheduledRun.create(input)
}

/** Update a schedule by id, returning the lean updated document.
 * `$set` is applied verbatim — the service is responsible for shaping
 * the patch (e.g., recomputing `nextRunAt` when `cronExpression` /
 * `timezone` change) before calling. Returns `null` when the schedule
 * does not exist. */
export async function updateById(
  id: string,
  patch: Record<string, unknown>,
): Promise<IScheduledRun | null> {
  assertPlainFields(patch)
  return ScheduledRun.findByIdAndUpdate(id, { $set: patch }, { returnDocument: 'after' }).lean<IScheduledRun | null>()
}

/** Set a schedule's status and next-firing time atomically. Used by
 * the service's `setStatus` — when setting `paused`, the service
 * passes `nextRunAt: undefined` (which `$set` writes as a delete-ish
 * field; the schema's `nextRunAt` is already optional). Returns the
 * lean updated document, or `null` when the schedule does not exist. */
export async function setStatusAndNextRun(
  id: string,
  status: ScheduleStatus,
  nextRunAt: Date | undefined,
): Promise<IScheduledRun | null> {
  return ScheduledRun.findByIdAndUpdate(
    id,
    { $set: { status, nextRunAt } },
    { returnDocument: 'after' },
  ).lean<IScheduledRun | null>()
}

/** Turn a paused schedule active with its next firing, in one update that
 * matches only while it is still paused. Returns the updated document, or
 * `null` when the schedule is missing or already active: an active
 * schedule keeps the firing it has, so a repeated resume can't push a run
 * that is already due past its time. */
export async function activateIfPaused(id: string, nextRunAt: Date): Promise<IScheduledRun | null> {
  return ScheduledRun.findOneAndUpdate(
    { _id: id, status: 'paused' },
    { $set: { status: 'active', nextRunAt } },
    { returnDocument: 'after' },
  ).lean<IScheduledRun | null>()
}

/** Atomically claim a due schedule. Re-asserts the
 * `nextRunAt <= now AND status = 'active'` filter inside the update so
 * concurrent pollers (overlapping ticks, multiple instances) can't
 * both win the same firing. Returns the PRE-update lean document (so
 * the dispatcher sees the previously-scheduled `nextRunAt` /
 * `endDate` / `templateId` it should run against) or `null` when
 * another caller claimed first or the schedule is no longer active.
 * Service computes `newNextRunAt` via the cron expression before
 * calling.
 *
 * **Claim-lease.** The filter ALSO requires no live lease
 * (`lockedUntil` unset / null / expired) and the update stamps
 * `lockedBy` / `lockedUntil` / `currentRunId` in the same atomic
 * `findOneAndUpdate`. This mirrors the admin-tier `claimDueJob` lease
 * and closes the overlap gap: a schedule whose run outlasts
 * its cadence (e.g. an hourly schedule whose run takes 90 minutes)
 * can no longer be double-claimed into a second concurrent run, because
 * the live lease fails the filter until `releaseLease` (or the
 * `lockedUntil` crash-recovery deadline) clears it. The `nextRunAt`
 * advance and the PRE-update (`new: false`) snapshot return are
 * preserved verbatim — the dispatcher still runs against the pre-claim
 * doc and the cadence still advances at claim time. */
export async function claimAtomic(
  id: string,
  now: Date,
  newNextRunAt: Date,
  lease: {
    lockedBy: string
    lockedUntil: Date
    currentRunId: string
  },
): Promise<IScheduledRun | null> {
  return ScheduledRun.findOneAndUpdate(
    {
      _id: id,
      nextRunAt: { $lte: now },
      status: 'active',
      // No live lease — unset, null, or expired. A stale lease
      // (crashed process past its `lockedUntil`) is re-claimable.
      $or: [
        { lockedUntil: { $exists: false } },
        { lockedUntil: null },
        { lockedUntil: { $lt: now } },
      ],
    },
    {
      $set: {
        nextRunAt: newNextRunAt,
        lastRunAt: now,
        lockedBy: lease.lockedBy,
        lockedUntil: lease.lockedUntil,
        currentRunId: lease.currentRunId,
      },
    },
    { new: false },
  ).lean<IScheduledRun | null>()
}

/** Release the claim-lease after a dispatch finishes or skips.
 * Clears `lockedBy` / `lockedUntil` / `currentRunId` so the schedule's
 * next due tick can claim again. Mirrors the admin-tier `releaseLease`,
 * minus the `lastRunAt` / `lastRunStatus` stamp — on this side
 * `claimAtomic` already advanced `lastRunAt` at claim time and the
 * dispatcher records the runId via `setLastRunId`, so release only has
 * to drop the lease.
 *
 * **Fenced on `currentRunId`.** The `$unset` is conditioned on the row
 * still carrying the caller's `currentRunId`. This matters because —
 * unlike the admin runner, which hard-aborts a run at `maxDurationSec`
 * well before its 2× lease deadline — this dispatcher has no hard run
 * timeout, so a run CAN outlive its `lockedUntil`. Without the fence,
 * an old run that expired, got re-claimed by a fresh dispatch (new
 * `currentRunId`), and only THEN finished would clear the *new* lease,
 * re-opening the overlap window this whole change closes. The
 * `currentRunId` fence makes a stale release a harmless no-op — the new
 * holder keeps its lease.
 *
 * **Called on EVERY exit path after a successful claim** — the
 * completion callback, the `startTestRun` `.catch`, and every early-
 * return/skip branch in the dispatcher. A stranded lease would block
 * the schedule until `lockedUntil` expires, so the dispatcher is
 * meticulous about always releasing. Idempotent: a no-match (already
 * released, or re-claimed) is a harmless zero-row update. */
export async function releaseLease(id: string, currentRunId: string): Promise<void> {
  await ScheduledRun.updateOne(
    { _id: id, currentRunId },
    { $unset: { lockedBy: '', lockedUntil: '', currentRunId: '' } },
  )
}

/** Stamp the most recent `runId` on a schedule. Fire-and-forget from
 * the dispatcher after kicking off the run — surfaces "what did this
 * schedule kick off last" for the dashboard. */
export async function setLastRunId(id: string, runId: string): Promise<void> {
  await ScheduledRun.findByIdAndUpdate(id, { $set: { lastRunId: runId } })
}

// ── Deletes ────────────────────────────────────────────────────────────

/** Delete a single schedule by id. The route confirms workspace scope
 * via `existsByIdInWorkspace` before calling. */
export async function deleteById(id: string): Promise<void> {
  await ScheduledRun.findByIdAndDelete(id)
}
