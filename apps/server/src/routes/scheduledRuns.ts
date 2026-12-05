/**
 * /api/scheduled-runs — CRUD for scheduled test runs.
 */
import { Router } from 'express'
import * as scheduledRunRepo from '@server/domain/scheduledRuns/scheduledRunRepository.js'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import * as service from '@server/application/scheduling/service.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { firstNonFieldKey, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'
import { findReferenceProblem } from '@server/application/access/workspaceReferences.js'

const router = Router({ mergeParams: true })

/** True when `templateId` names a template this workspace's schedules
 * are allowed to use — one in the scheduler pool.
 *
 * A schedule pointing at a manual template is what let an edit made
 * before a manual run change what ran overnight. Hiding those rows from
 * the scheduler's list is presentation; this check is what holds when an
 * id is pasted, replayed from an old client, or guessed. Absent ids pass
 * — an update that doesn't touch the template isn't ours to reject. */
async function templateIsUsableBySchedules(
  templateId: unknown,
  workspaceId: string,
): Promise<boolean> {
  if (templateId === undefined) return true
  if (typeof templateId !== 'string' || !templateId) return false
  const template = await runTemplateRepo.findOneByIdInWorkspaceForPool(
    templateId,
    workspaceId,
    'scheduler',
  )
  return Boolean(template)
}

/** One message for both write paths. Plain language: the operator did
 * not choose an id, they chose a row in a list, so the useful thing to
 * say is which list it has to come from. */
const NOT_A_SCHEDULE_TEMPLATE =
  'Pick a run setting from the Scheduled list. This one belongs somewhere else.'

/** The plain reason when a save is refused because its cron expression or
 * time zone doesn't parse, else null. The service throws the cron
 * resolver's `InvalidCronError` / `InvalidTimezoneError`; they are matched
 * by name, as the run template routes match theirs, so a test that replaces
 * the service keeps every other error on its 500. */
function scheduleRefusal(error: unknown, body: unknown): string | null {
  if (!(error instanceof Error)) return null
  const sent = (body && typeof body === 'object' ? body : {}) as { cronExpression?: unknown; timezone?: unknown }
  // Quote the value when this request sent it; an update can trip over the
  // one already saved, which goes unquoted.
  const quoted = (value: unknown) => (typeof value === 'string' ? ` ${JSON.stringify(value)}` : '')
  if (error.name === 'InvalidCronError') {
    return `The schedule is not valid: the cron expression${quoted(sent.cronExpression)} doesn't parse. Use five fields, such as "0 2 * * *" for 2 AM every day.`
  }
  if (error.name === 'InvalidTimezoneError') {
    return `The schedule is not valid: the time zone${quoted(sent.timezone)} isn't recognized. Use a name such as "America/New_York" or "UTC".`
  }
  return null
}

const SCHEDULE_STATUSES = ['active', 'paused'] as const

/** Fields a schedule's body may never carry. `createdBy` is who receives
 * its failure alerts, set from the signed-in person when it is created;
 * a body that could change it could send those alerts to anyone. The
 * rest are the scheduler's own lease and run bookkeeping. */
const SCHEDULE_SERVER_FIELDS = [
  'createdBy', 'lockedBy', 'lockedUntil', 'currentRunId', 'nextRunAt', 'lastRunAt', 'lastRunId',
] as const

/** The first server-owned field in `body`, or null. */
function serverFieldIn(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  return SCHEDULE_SERVER_FIELDS.find((field) => field in (body as Record<string, unknown>)) ?? null
}

// List schedules — optionally filtered by variantId
router.get('/', async (req, res) => {
  try {
    const { variantId } = req.query
    const schedules = await scheduledRunRepo.listByWorkspace({
      workspaceId: String(req.workspaceId),
      ...(variantId ? { variantId: String(variantId) } : {}),
    })
    res.json(schedules)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch schedules' })
  }
})

// Create a schedule
router.post('/', requireWorkspacePermission('scheduledRuns.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    const serverField = serverFieldIn(req.body)
    if (serverField) return res.status(400).json({ error: `'${serverField}' is set by OttoTester and can't be sent.` })
    if (!(await templateIsUsableBySchedules(req.body?.templateId, String(req.workspaceId)))) {
      return res.status(400).json({ error: NOT_A_SCHEDULE_TEMPLATE })
    }
    // The variant, too, must be this workspace's: the dispatcher reads it
    // to address the run and its alerts.
    const problem = await findReferenceProblem(String(req.workspaceId), { variantId: req.body?.variantId })
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const schedule = await service.create({
      ...req.body,
      workspaceId: String(req.workspaceId),
      // Stamp creator so schedule.dispatch_failed notifications can
      // resolve recipients via creator-and-team scope.
      createdBy: req.user!.id,
    })
    res.status(201).json(schedule)
  } catch (error) {
    const refusal = scheduleRefusal(error, req.body)
    if (refusal) return res.status(400).json({ error: refusal })
    const msg = error instanceof Error ? error.message : String(error)
    res.status(500).json({ error: `Failed to create schedule: ${msg}` })
  }
})

// Update a schedule
router.put('/:id', requireWorkspacePermission('scheduledRuns.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    // Refused rather than dropped, so a caller learns; the service copies
    // only the editable fields as well.
    const serverField = serverFieldIn(req.body)
    if (serverField) return res.status(400).json({ error: `'${serverField}' is set by OttoTester and can't be sent.` })
    // Confirm the schedule belongs to this workspace before updating.
    const exists = await scheduledRunRepo.existsByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!exists) return res.status(404).json({ error: 'Schedule not found' })
    if (!(await templateIsUsableBySchedules(req.body?.templateId, String(req.workspaceId)))) {
      return res.status(400).json({ error: NOT_A_SCHEDULE_TEMPLATE })
    }
    const problem = await findReferenceProblem(String(req.workspaceId), { variantId: req.body?.variantId })
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const schedule = await service.update(String(req.params.id), req.body)
    if (!schedule) return res.status(404).json({ error: 'Schedule not found' })
    res.json(schedule)
  } catch (error) {
    const refusal = scheduleRefusal(error, req.body)
    if (refusal) return res.status(400).json({ error: refusal })
    res.status(500).json({ error: 'Failed to update schedule' })
  }
})

// Delete a schedule
router.delete('/:id', requireWorkspacePermission('scheduledRuns.write'), async (req, res) => {
  try {
    const exists = await scheduledRunRepo.existsByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!exists) return res.status(404).json({ error: 'Schedule not found' })
    await service.remove(String(req.params.id))
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete schedule' })
  }
})

// Toggle pause/resume
router.patch('/:id/toggle', requireWorkspacePermission('scheduledRuns.write'), async (req, res) => {
  try {
    const exists = await scheduledRunRepo.existsByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!exists) return res.status(404).json({ error: 'Schedule not found' })
    const schedule = await service.togglePause(String(req.params.id))
    if (!schedule) return res.status(404).json({ error: 'Schedule not found' })
    res.json(schedule)
  } catch (error) {
    res.status(500).json({ error: 'Failed to toggle schedule' })
  }
})

// Set paused or active. Unlike the toggle above, which the screen uses, a
// repeated call leaves the same state: `{ "status": "paused" }` sent twice is
// still paused.
router.patch('/:id/status', requireWorkspacePermission('scheduledRuns.write'), async (req, res) => {
  try {
    const status = req.body?.status
    if (!(SCHEDULE_STATUSES as readonly unknown[]).includes(status)) {
      return res.status(400).json({ error: 'Send status "active" to resume the schedule, or "paused" to pause it.' })
    }
    const exists = await scheduledRunRepo.existsByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!exists) return res.status(404).json({ error: 'Schedule not found' })
    const schedule = await service.setStatus(String(req.params.id), status as (typeof SCHEDULE_STATUSES)[number])
    if (!schedule) return res.status(404).json({ error: 'Schedule not found' })
    res.json(schedule)
  } catch (error) {
    const refusal = scheduleRefusal(error, req.body)
    if (refusal) return res.status(400).json({ error: refusal })
    res.status(500).json({ error: 'Failed to change the schedule' })
  }
})

export default router
