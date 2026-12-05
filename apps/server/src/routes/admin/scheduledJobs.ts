/**
 * /api/admin/scheduled-jobs — superadmin-only catalog management.
 *
 * Five endpoints:
 *   - `GET    /` — list every catalog row. Read-only.
 *   - `GET    /:jobId` — detail + recent runs.
 *   - `PATCH  /:jobId` — operator edit (cron / timezone / status /
 *     alerts). Respects `editPolicy`: `code-owned-schedule` rejects
 *     cron + timezone edits with 403. Writes an audit row.
 *   - `POST   /:jobId/run-now` — trigger an immediate run via the
 *     same claim primitive as the scheduled tick. Does NOT recompute
 *     `nextRunAt`. Writes an audit row.
 *   - `DELETE /:jobId` — only when `registered === false` (registered
 *     rows return 409 — operators use pause/disable instead). Writes
 *     an audit row.
 *
 * Sits behind `requireSession` + `requireSuperadmin` — the
 * `routes/admin/` trust-boundary rule. NO POST to create a new row;
 * the catalog comes from the boot seeder, not from operator input.
 *
 * **Why a sibling file under `routes/admin/`.** Trust boundary —
 * scheduled-job management is a superadmin-tier operation
 * (CLAUDE.md §"routes/admin/" — directory groups routes by gate).
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import {
  deleteByJobId,
  findByJobId,
  listAll,
  listRecentForJob,
  setNextRunAt,
  updateConfig,
  ScheduleNotOperatorEditableError,
  type IScheduledJob,
  type IScheduledJobRun,
  type ScheduledJobStatus,
  type ScheduledJobFailureAlert,
} from '@server/domain/scheduledJobs/index.js'
import {
  InvalidCronError,
  InvalidTimezoneError,
  resolveNextRunAt,
  validateCron,
} from '@server/application/scheduling/cronResolver.js'
import {
  triggerRunNow,
  RunNowFailedError,
} from '@server/application/scheduling/jobRunner.js'
import { jobOffReason, type JobOff } from '@server/application/scheduling/jobRegistry.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

/** Default recent-runs count returned by GET /:jobId. The detail
 * page shows "last ~10 runs" alongside the most recent log; an
 * operator chasing more history goes to the run-history tab (a
 * separate route, slice 2). */
const RECENT_RUNS_DEFAULT = 10

// ── Wire shapes ─────────────────────────────────────────────────────

/** Catalog row as returned by the admin UI. Dates rendered as ISO
 * strings so the JSON wire shape is stable. */
export interface ScheduledJobRow {
  jobId: string
  cron: string
  timezone: string
  status: ScheduledJobStatus
  onFailure: ScheduledJobFailureAlert
  maxDurationSec: number
  displayName: string
  description: string
  definitionHash: string
  editPolicy: IScheduledJob['editPolicy']
  registered: boolean
  lastRunAt: string | null
  lastRunStatus: IScheduledJob['lastRunStatus'] | null
  nextRunAt: string | null
  /** True when a run is currently in flight (lease held and not
   * expired). The detail page surfaces this as a spinner. */
  runInProgress: boolean
  /** Why the job does not apply to this install, or null when it does.
   * Worked out on each read, never stored. */
  off: JobOff | null
}

/** Run row as returned by the admin UI. */
export interface ScheduledJobRunRow {
  runId: string
  jobId: string
  trigger: IScheduledJobRun['trigger']
  startedAt: string
  completedAt: string | null
  status: IScheduledJobRun['status']
  logExcerpt: string | null
  logRef: string | null
  errorSummary: string | null
  metrics: Record<string, unknown> | null
  rowsTouched: number | null
}

function projectRow(row: IScheduledJob): ScheduledJobRow {
  const now = new Date()
  const runInProgress = Boolean(
    row.lockedUntil && row.lockedUntil.getTime() > now.getTime(),
  )
  return {
    jobId: row.jobId,
    cron: row.cron,
    timezone: row.timezone,
    status: row.status,
    onFailure: row.onFailure,
    maxDurationSec: row.maxDurationSec,
    displayName: row.displayName,
    description: row.description,
    definitionHash: row.definitionHash,
    editPolicy: row.editPolicy,
    registered: row.registered,
    lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
    lastRunStatus: row.lastRunStatus ?? null,
    nextRunAt: row.nextRunAt ? row.nextRunAt.toISOString() : null,
    runInProgress,
    off: jobOffReason(row.jobId),
  }
}

function projectRun(row: IScheduledJobRun): ScheduledJobRunRow {
  return {
    runId: row._id,
    jobId: row.jobId,
    trigger: row.trigger,
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    status: row.status,
    logExcerpt: row.logExcerpt ?? null,
    logRef: row.logRef ?? null,
    errorSummary: row.errorSummary ?? null,
    metrics: (row.metrics as Record<string, unknown> | undefined) ?? null,
    rowsTouched: row.rowsTouched ?? null,
  }
}

// ── GET / ───────────────────────────────────────────────────────────

router.get('/', async (_req, res) => {
  try {
    const rows = await listAll()
    res.json({ jobs: rows.map(projectRow) })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list scheduled jobs',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── GET /:jobId ─────────────────────────────────────────────────────

router.get('/:jobId', async (req, res) => {
  const jobId = req.params.jobId
  try {
    const row = await findByJobId(jobId)
    if (!row) return res.status(404).json({ error: `No scheduled job with id "${jobId}"` })
    const runs = await listRecentForJob(jobId, RECENT_RUNS_DEFAULT)
    res.json({
      job: projectRow(row),
      recentRuns: runs.map(projectRun),
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load scheduled job',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── PATCH /:jobId ───────────────────────────────────────────────────

interface PatchBody {
  cron?: string
  timezone?: string
  status?: ScheduledJobStatus
  onFailure?: ScheduledJobFailureAlert
}

function pickFieldsTouched(patch: PatchBody, existing: IScheduledJob): string[] {
  const fields: string[] = []
  if (patch.cron !== undefined && patch.cron !== existing.cron) fields.push('cron')
  if (patch.timezone !== undefined && patch.timezone !== existing.timezone) fields.push('timezone')
  if (patch.status !== undefined && patch.status !== existing.status) fields.push('status')
  if (patch.onFailure !== undefined && patch.onFailure !== existing.onFailure) fields.push('onFailure')
  return fields
}

/** Map a status transition to the dedicated audit action when one
 * applies. Returns the catch-all `config_updated` when no status
 * change is part of the patch, or when the status change pairs with
 * non-status edits (config_updated covers both at once). */
function selectStatusAction(
  fieldsTouched: string[],
  existing: IScheduledJob,
  patch: PatchBody,
): string {
  if (fieldsTouched.length === 1 && fieldsTouched[0] === 'status') {
    if (patch.status === 'paused') return AUDIT_ACTIONS.scheduledJob.paused
    if (patch.status === 'disabled') return AUDIT_ACTIONS.scheduledJob.disabled
    if (patch.status === 'active' && existing.status !== 'active') {
      return AUDIT_ACTIONS.scheduledJob.resumed
    }
  }
  return AUDIT_ACTIONS.scheduledJob.config_updated
}

router.patch('/:jobId', async (req, res) => {
  const jobId = req.params.jobId
  const body = (req.body ?? {}) as PatchBody

  // Validate cron up front so a malformed expression returns a clean
  // 400 with no audit row.
  if (body.cron !== undefined) {
    const v = validateCron(body.cron)
    if (!v.valid) {
      return res.status(400).json({
        error: `Invalid cron expression — ${v.error ?? 'please provide a valid 5-field cron expression.'}`,
      })
    }
  }

  const existing = await findByJobId(jobId)
  if (!existing) return res.status(404).json({ error: `No scheduled job with id "${jobId}"` })

  const fieldsTouched = pickFieldsTouched(body, existing)
  if (fieldsTouched.length === 0) {
    return res.status(200).json({ job: projectRow(existing) })
  }

  // Validate the timezone (and the cron+timezone combination) BEFORE
  // entering the wrapped action so a bad timezone doesn't half-write
  // the row: updateConfig would persist the new cron/timezone and
  // THEN resolveNextRunAt would throw inside the wrapped action,
  // leaving Mongo with a row that has no valid nextRunAt. We probe
  // with the post-merge effective values and discard the result — the
  // in-handler recompute will repeat the call (it's pure, cheap, and
  // idempotent).
  const effectiveCron = body.cron ?? existing.cron
  const effectiveTimezone = body.timezone ?? existing.timezone
  try {
    resolveNextRunAt(effectiveCron, effectiveTimezone, new Date())
  } catch (err) {
    if (err instanceof InvalidCronError || err instanceof InvalidTimezoneError) {
      return res.status(400).json({ error: err.message })
    }
    throw err
  }

  // Audit context — captured before the wrapped action runs. The
  // status-specific action wins when the patch is status-only.
  const action = selectStatusAction(fieldsTouched, existing, body)
  const beforeSnapshot = {
    cron: existing.cron,
    timezone: existing.timezone,
    status: existing.status,
    onFailure: existing.onFailure,
  }

  try {
    const updated = await auditedAction<IScheduledJob>(
      {
        action,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.scheduledJob,
        targetId: jobId,
        before: beforeSnapshot,
        meta: { fieldsTouched, displayName: existing.displayName },
      },
      async () => {
        const next = await updateConfig(jobId, body)
        if (!next) throw new Error(`updateConfig returned null for jobId="${jobId}"`)

        // If cron or timezone changed (or the row resumed from
        // disabled), recompute nextRunAt. Disabling clears it (the
        // repo handles that inside updateConfig). The resume-from-
        // disabled path needs us to set a fresh nextRunAt here
        // because updateConfig only knows about the status field
        // — it leaves nextRunAt management to the caller.
        const cronChanged = body.cron !== undefined && body.cron !== existing.cron
        const tzChanged = body.timezone !== undefined && body.timezone !== existing.timezone
        const resumedFromDisabled =
          body.status === 'active' && existing.status === 'disabled'
        const resumedFromPaused =
          body.status === 'active' && existing.status === 'paused' && !existing.nextRunAt
        if (cronChanged || tzChanged || resumedFromDisabled || resumedFromPaused) {
          try {
            const fresh = resolveNextRunAt(next.cron, next.timezone, new Date())
            await setNextRunAt(jobId, fresh)
            next.nextRunAt = fresh
          } catch (err) {
            // Re-throw as a 400-mappable error type.
            if (err instanceof InvalidCronError || err instanceof InvalidTimezoneError) {
              throw err
            }
            throw err
          }
        }
        return next
      },
      (row) => ({
        cron: row.cron,
        timezone: row.timezone,
        status: row.status,
        onFailure: row.onFailure,
        nextRunAt: row.nextRunAt ? row.nextRunAt.toISOString() : null,
      }),
    )
    res.json({ job: projectRow(updated) })
  } catch (err) {
    if (err instanceof ScheduleNotOperatorEditableError) {
      return res.status(403).json({
        error:
          "This job's schedule is owned by code. You can pause it or change its alerts, but cron and timezone cannot be edited from the admin surface.",
      })
    }
    if (err instanceof InvalidCronError || err instanceof InvalidTimezoneError) {
      return res.status(400).json({ error: err.message })
    }
    res.status(500).json({
      error: 'Failed to update scheduled job',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── POST /:jobId/run-now ────────────────────────────────────────────

router.post('/:jobId/run-now', async (req, res) => {
  const jobId = req.params.jobId
  try {
    const result = await auditedAction<{ runId: string }>(
      {
        action: AUDIT_ACTIONS.scheduledJob.run_now,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.scheduledJob,
        targetId: jobId,
        meta: { via: req.originalUrl },
      },
      () => triggerRunNow(jobId),
      (out) => ({ runId: out.runId }),
    )
    res.status(202).json({ runId: result.runId })
  } catch (err) {
    if (err instanceof RunNowFailedError) {
      return res.status(409).json({ error: err.message })
    }
    res.status(500).json({
      error: 'Failed to trigger run',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── DELETE /:jobId ──────────────────────────────────────────────────

router.delete('/:jobId', async (req, res) => {
  const jobId = req.params.jobId
  const existing = await findByJobId(jobId)
  if (!existing) return res.status(404).json({ error: `No scheduled job with id "${jobId}"` })

  if (existing.registered) {
    return res.status(409).json({
      error:
        'This job is still registered in code. Pause or disable it instead — deletion is only available for jobs whose code definition has been removed.',
    })
  }

  try {
    await auditedAction<void>(
      {
        action: AUDIT_ACTIONS.scheduledJob.deleted,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.scheduledJob,
        targetId: jobId,
        before: {
          cron: existing.cron,
          timezone: existing.timezone,
          status: existing.status,
          displayName: existing.displayName,
        },
        meta: { displayName: existing.displayName },
      },
      async () => {
        await deleteByJobId(jobId)
      },
    )
    res.status(204).end()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to delete scheduled job',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
