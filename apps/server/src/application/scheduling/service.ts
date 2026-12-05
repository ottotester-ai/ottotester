/**
 * ScheduledRunService — CRUD + dispatch helpers for scheduled test runs.
 * Ported from an earlier NestJS service, adapted to plain TS.
 *
 * Owns the schedule's orchestration semantics: cron-expression
 * evaluation (`computeNextRunAt`), the read-then-mutate paths
 * (`update`, `togglePause`, `claimNextRun`), and the auto-pause of
 * 'once' schedules through the dispatcher. Persistence lives in
 * `domain/scheduledRuns/scheduledRunRepository.ts` — this module
 * composes those calls with cron computation but never reaches into
 * the Mongoose model directly.
 */
import { resolveNextRunAt } from './cronResolver.js'
import * as scheduledRunRepo from '@server/domain/scheduledRuns/scheduledRunRepository.js'
import type { IScheduledRun } from '@server/domain/scheduledRuns/scheduledRunRepository.js'

/** Claim-lease duration. When a schedule is claimed, its lease
 * deadline is `now + SCHEDULED_RUN_LEASE_MINUTES`. The lease is
 * released early on every dispatch exit path — the deadline only
 * governs crash recovery (a process that died mid-run never released),
 * so the default is deliberately generous: it must exceed the longest
 * plausible run. Mirrors the admin runner's `maxDurationSec * 2`
 * crash-recovery posture with a fixed env-tunable cap instead
 * of a per-job multiplier. Garbage / non-positive / unset falls back
 * to the 120-minute default so a typo can't NaN the deadline. */
const SCHEDULED_RUN_LEASE_MINUTES = (() => {
  const raw = parseInt(process.env.SCHEDULED_RUN_LEASE_MINUTES || '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : 120
})()

/** The next time a schedule fires, from now. Goes through the same resolver
 * the Global Admin jobs use, so a cron expression that doesn't parse throws
 * `InvalidCronError` and a time zone that doesn't throws
 * `InvalidTimezoneError`. That is the only check either gets before it is
 * saved, and the routes answer both with a 400. */
export function computeNextRunAt(cronExpression: string, timezone: string): Date {
  return resolveNextRunAt(cronExpression, timezone, new Date())
}

export async function create(data: {
  workspaceId: string
  variantId: string
  templateId: string
  templateName: string
  frequency: IScheduledRun['frequency']
  cronExpression: string
  timezone: string
  startDate: string
  endDate?: string
  daysOfWeek?: number[]
  /** User who initiated this schedule. Drives the
   * `schedule.dispatch_failed` notification fan-out — the
   * scheduler is the primary recipient, their workspace teammates
   * are the backup. Required at the service layer; route handlers
   * populate from `req.user!.id`. */
  createdBy: string
}): Promise<IScheduledRun> {
  const nextRunAt = computeNextRunAt(data.cronExpression, data.timezone)
  return scheduledRunRepo.create({
    ...data,
    startDate: new Date(data.startDate),
    endDate: data.endDate ? new Date(data.endDate) : undefined,
    status: 'active',
    nextRunAt,
  })
}

export async function findAll(): Promise<IScheduledRun[]> {
  return scheduledRunRepo.listAll()
}

export async function findByVariant(variantId: string): Promise<IScheduledRun[]> {
  return scheduledRunRepo.listByVariant(variantId)
}

export async function findOne(id: string): Promise<IScheduledRun | null> {
  return scheduledRunRepo.findByIdLean(id)
}

/** The fields a person may change on a schedule. The rest is the
 * scheduler's own (its lease, its next and last runs) or set once by the
 * server (`createdBy`, who gets its failure alerts). */
export const SCHEDULE_EDITABLE_FIELDS = [
  'variantId', 'templateId', 'templateName', 'frequency', 'cronExpression',
  'timezone', 'startDate', 'endDate', 'daysOfWeek',
] as const

/** Update a schedule's editable fields. Copies only `SCHEDULE_EDITABLE_FIELDS`
 * from `input`, field by field, so a body carrying anything else (the
 * route refuses it too) writes nothing more. */
export async function update(id: string, input: Record<string, unknown>): Promise<IScheduledRun | null> {
  const data = Object.fromEntries(
    SCHEDULE_EDITABLE_FIELDS.filter((field) => input[field] !== undefined).map((field) => [field, input[field]]),
  ) as Partial<{
    variantId: string
    templateId: string
    templateName: string
    frequency: IScheduledRun['frequency']
    cronExpression: string
    timezone: string
    startDate: string
    endDate: string
    daysOfWeek: number[]
  }>
  const existing = await scheduledRunRepo.findById(id)
  if (!existing) return null
  const cron = data.cronExpression ?? existing.cronExpression
  const tz = data.timezone ?? existing.timezone
  // A new next firing only when the cron expression or time zone changes,
  // which are all it depends on. Recomputing on every save (a rename, a
  // new end date) would push a run that is due and not yet claimed to its
  // next time, and that run would be skipped.
  const timingChanged = cron !== existing.cronExpression || tz !== existing.timezone
  return scheduledRunRepo.updateById(id, {
    ...data,
    ...(data.startDate && { startDate: new Date(data.startDate) }),
    ...(data.endDate && { endDate: new Date(data.endDate) }),
    ...(timingChanged && { nextRunAt: computeNextRunAt(cron, tz) }),
  })
}

export async function remove(id: string): Promise<void> {
  await scheduledRunRepo.deleteById(id)
}

export async function togglePause(id: string): Promise<IScheduledRun | null> {
  const schedule = await scheduledRunRepo.findById(id)
  if (!schedule) return null
  return setStatus(id, schedule.status === 'active' ? 'paused' : 'active')
}

/**
 * Set a schedule to exactly `status`, whatever it was. Unlike the toggle, a
 * repeated call leaves the same state, so a caller working from an old view
 * of the schedule can't resume one it meant to pause. A paused schedule
 * can't start a run, because `claimAtomic` matches only active schedules in
 * the same update that claims one.
 *
 * Resuming works out a new next firing only for a schedule that is paused,
 * in an update that matches only while it still is (`activateIfPaused`). An
 * active schedule keeps the firing it has: a resume sent twice, or while a
 * run is due and not yet claimed, must not push that run to the next day.
 */
export async function setStatus(id: string, status: IScheduledRun['status']): Promise<IScheduledRun | null> {
  if (status === 'paused') return scheduledRunRepo.setStatusAndNextRun(id, 'paused', undefined)
  const schedule = await scheduledRunRepo.findById(id)
  if (!schedule) return null
  if (schedule.status !== 'paused') return scheduledRunRepo.findByIdLean(id)
  const resumed = await scheduledRunRepo.activateIfPaused(id, computeNextRunAt(schedule.cronExpression, schedule.timezone))
  // Null means another call resumed it first; answer with what it holds now.
  return resumed ?? scheduledRunRepo.findByIdLean(id)
}

/**
 * Atomically claim a due schedule. Only one caller wins — prevents
 * duplicate runs across instances or overlapping poll ticks.
 *
 * Reads the schedule's current cron + timezone to compute the next
 * firing, then delegates to the repo's `claimAtomic` which re-asserts
 * the `nextRunAt <= now AND status = 'active'` filter inside the
 * update. The returned doc is the PRE-update snapshot — callers run
 * against that schedule's previously-pending firing while the next
 * `nextRunAt` is already advanced on disk.
 *
 * **Claim-lease.** The caller (dispatcher) pre-generates the
 * runId and passes it as `currentRunId` plus a `lockedBy` process id;
 * this computes `lockedUntil = now + SCHEDULED_RUN_LEASE_MINUTES` and
 * threads all three through to `claimAtomic`, whose filter rejects a
 * row that still holds a live lease. That is what stops a long-running
 * schedule from being double-claimed into overlapping runs. The
 * dispatcher MUST release the lease (`releaseLease`) on every exit
 * path after a successful claim.
 */
export async function claimNextRun(
  id: string,
  lease: { lockedBy: string; currentRunId: string },
): Promise<IScheduledRun | null> {
  const schedule = await scheduledRunRepo.findById(id)
  if (!schedule) return null
  const now = new Date()
  const newNextRunAt = computeNextRunAt(schedule.cronExpression, schedule.timezone)
  const lockedUntil = new Date(now.getTime() + SCHEDULED_RUN_LEASE_MINUTES * 60_000)
  return scheduledRunRepo.claimAtomic(id, now, newNextRunAt, {
    lockedBy: lease.lockedBy,
    lockedUntil,
    currentRunId: lease.currentRunId,
  })
}

/** Release the claim-lease for a schedule. Thin wrapper over
 * the repo so the dispatcher manages the lease lifecycle (claim +
 * release) symmetrically through the service. Must be called on every
 * dispatch exit path after a successful claim — see `dispatchSchedule`.
 *
 * `currentRunId` is the fence token (the runId this dispatch claimed
 * with): the repo only clears the lease while the row still carries it,
 * so an old run that outlived its lease and was re-claimed can't clear
 * the new holder's lease. */
export async function releaseLease(id: string, currentRunId: string): Promise<void> {
  await scheduledRunRepo.releaseLease(id, currentRunId)
}

export async function recordLastRun(id: string, runId: string): Promise<void> {
  await scheduledRunRepo.setLastRunId(id, runId)
}
