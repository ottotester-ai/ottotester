/**
 * /api/admin/scheduled-jobs route tests.
 *
 * Stubs the auth middleware, scheduledJobs repo, cron resolver, audit
 * repo, and runner so the route's branching can be pinned without
 * Mongo or a running runner. Coverage:
 *
 *   - GET /          — returns projected rows
 *   - GET /:jobId    — returns row + recent runs (404 on miss)
 *   - PATCH /:jobId  — schedule edit on schedule-editable row succeeds
 *   - PATCH /:jobId  — schedule edit on code-owned-schedule row → 403
 *   - PATCH /:jobId  — bad cron → 400 (validates BEFORE audit)
 *   - PATCH /:jobId  — every successful mutation writes an audit row
 *   - POST /:jobId/run-now — 202 on success + audit row
 *   - POST /:jobId/run-now — 409 when claim fails (in-progress)
 *   - DELETE /:jobId — 204 on un-registered row + audit row
 *   - DELETE /:jobId — 409 on registered row (won't delete an active job)
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────

const actor = { id: 'sa-1', email: 'sa@x.io' }

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: actor.id, email: actor.email, isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: actor.id, email: actor.email, isSuperadmin: true }
    next()
  },
}))

// ── ScheduledJobs repo stub ────────────────────────────────────────────

const rowState = vi.hoisted(() => ({ rows: new Map<string, Record<string, unknown>>() }))
const runState = vi.hoisted(() => ({ runs: new Map<string, Record<string, unknown>[]>() }))

class FakeScheduleNotEditable extends Error {
  readonly jobId: string
  constructor(jobId: string) {
    super(`code-owned: ${jobId}`)
    this.jobId = jobId
    this.name = 'ScheduleNotOperatorEditableError'
  }
}

const repoFns = vi.hoisted(() => ({
  listAll: vi.fn(),
  findByJobId: vi.fn(),
  listRecentForJob: vi.fn(),
  updateConfig: vi.fn(),
  setNextRunAt: vi.fn(),
  deleteByJobId: vi.fn(),
}))

vi.mock('@server/domain/scheduledJobs/index.js', () => ({
  listAll: repoFns.listAll,
  findByJobId: repoFns.findByJobId,
  listRecentForJob: repoFns.listRecentForJob,
  updateConfig: repoFns.updateConfig,
  setNextRunAt: repoFns.setNextRunAt,
  deleteByJobId: repoFns.deleteByJobId,
  ScheduleNotOperatorEditableError: FakeScheduleNotEditable,
}))

// ── Cron resolver stub ─────────────────────────────────────────────────

class FakeInvalidCron extends Error {
  constructor(cron: string) {
    super(`bad cron: ${cron}`)
    this.name = 'InvalidCronError'
  }
}
class FakeInvalidTimezone extends Error {
  constructor(tz: string) {
    super(`bad tz: ${tz}`)
    this.name = 'InvalidTimezoneError'
  }
}

const cronFns = vi.hoisted(() => ({
  validateCron: vi.fn(),
  resolveNextRunAt: vi.fn(),
}))

vi.mock('@server/application/scheduling/cronResolver.js', () => ({
  validateCron: cronFns.validateCron,
  resolveNextRunAt: cronFns.resolveNextRunAt,
  InvalidCronError: FakeInvalidCron,
  InvalidTimezoneError: FakeInvalidTimezone,
}))

// ── Runner stub ────────────────────────────────────────────────────────

class FakeRunNowFailed extends Error {
  readonly jobId: string
  constructor(jobId: string, msg: string) {
    super(msg)
    this.jobId = jobId
    this.name = 'RunNowFailedError'
  }
}

const runnerFns = vi.hoisted(() => ({
  triggerRunNow: vi.fn(),
}))

vi.mock('@server/application/scheduling/jobRunner.js', () => ({
  triggerRunNow: runnerFns.triggerRunNow,
  RunNowFailedError: FakeRunNowFailed,
}))

// ── Audit infrastructure stub ──────────────────────────────────────────

interface FakeAuditEvent {
  action: string
  targetType: string
  targetId: string
  actorUserId: string
  result: 'success' | 'failure'
}

const auditState = vi.hoisted(() => ({ rows: [] as FakeAuditEvent[] }))

vi.mock('@server/infrastructure/audit/index.js', () => ({
  AUDIT_ACTIONS: {
    scheduledJob: {
      config_updated: 'scheduledJob.config_updated',
      paused: 'scheduledJob.paused',
      resumed: 'scheduledJob.resumed',
      disabled: 'scheduledJob.disabled',
      deleted: 'scheduledJob.deleted',
      run_now: 'scheduledJob.run_now',
    },
  },
  AUDIT_TARGET_TYPES: {
    scheduledJob: 'scheduledJob',
  },
  auditedAction: async <T>(
    ctx: {
      action: string
      actorUserId: string
      targetType: string
      targetId: string
    },
    fn: () => Promise<T>,
  ): Promise<T> => {
    try {
      const result = await fn()
      auditState.rows.push({
        action: ctx.action,
        targetType: ctx.targetType,
        targetId: ctx.targetId,
        actorUserId: ctx.actorUserId,
        result: 'success',
      })
      return result
    } catch (err) {
      auditState.rows.push({
        action: ctx.action,
        targetType: ctx.targetType,
        targetId: ctx.targetId,
        actorUserId: ctx.actorUserId,
        result: 'failure',
      })
      throw err
    }
  },
}))

// ── Test bootstrap ─────────────────────────────────────────────────────

const { default: router } = await import('../scheduledJobs.js')
// The real registry: whether a job is off is asked of its definition.
const { registerJob, _resetRegistryForTests } = await import('@server/application/scheduling/jobRegistry.js')

let app: Express
let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  rowState.rows.clear()
  runState.runs.clear()
  auditState.rows.length = 0
  repoFns.listAll.mockReset().mockImplementation(async () => [...rowState.rows.values()])
  repoFns.findByJobId.mockReset().mockImplementation(async (id: string) => rowState.rows.get(id) ?? null)
  repoFns.listRecentForJob.mockReset().mockImplementation(async (id: string) => runState.runs.get(id) ?? [])
  repoFns.updateConfig.mockReset()
  repoFns.setNextRunAt.mockReset().mockResolvedValue(undefined)
  repoFns.deleteByJobId.mockReset().mockImplementation(async (id: string) => {
    rowState.rows.delete(id)
  })
  cronFns.validateCron.mockReset().mockReturnValue({ valid: true })
  cronFns.resolveNextRunAt.mockReset().mockReturnValue(new Date('2026-06-09T15:00:00Z'))
  runnerFns.triggerRunNow.mockReset()

  app = express()
  app.use(express.json())
  app.use('/api/admin/scheduled-jobs', router)
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function seedRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  const row = {
    _id: 'mongo-id',
    jobId: 'a',
    cron: '0 * * * *',
    timezone: 'UTC',
    status: 'active',
    onFailure: 'silent',
    maxDurationSec: 60,
    displayName: 'A',
    description: 'desc',
    definitionHash: 'h',
    editPolicy: 'schedule-editable',
    registered: true,
    createdBy: 'system:boot-seeder',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
  rowState.rows.set(row.jobId as string, row)
  return row
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('GET /api/admin/scheduled-jobs', () => {
  it('lists every catalog row', async () => {
    seedRow({ jobId: 'a' })
    seedRow({ jobId: 'b' })
    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs`)
    expect(resp.status).toBe(200)
    const body = (await resp.json()) as { jobs: { jobId: string }[] }
    expect(body.jobs.map((j) => j.jobId).sort()).toEqual(['a', 'b'])
  })

  it('says why a job does not apply here, and null for one that does', async () => {
    _resetRegistryForTests()
    const base = {
      displayName: 'A', description: 'd', defaultCron: '0 6 * * *', defaultTimezone: 'UTC',
      maxDurationSec: 60, editPolicy: 'code-owned-schedule' as const, run: async () => ({}),
    }
    registerJob({
      ...base,
      jobId: 'a',
      whenOff: () => ({
        reason: 'Off until this install has an Anthropic key.',
        turnsOnWhen: 'It turns on by itself once the key is set and the server restarts.',
      }),
    })
    registerJob({ ...base, jobId: 'b' })
    seedRow({ jobId: 'a' })
    seedRow({ jobId: 'b' })

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs`)
    const body = (await resp.json()) as { jobs: { jobId: string; off: unknown }[] }
    const byId = Object.fromEntries(body.jobs.map(j => [j.jobId, j.off]))
    expect(byId.a).toEqual({
      reason: 'Off until this install has an Anthropic key.',
      turnsOnWhen: 'It turns on by itself once the key is set and the server restarts.',
    })
    expect(byId.b).toBeNull()
    _resetRegistryForTests()
  })

  it('surfaces runInProgress when the row has a future lockedUntil', async () => {
    seedRow({
      jobId: 'a',
      lockedBy: 'runner-1',
      lockedUntil: new Date(Date.now() + 60_000),
      currentRunId: 'run-1',
    })
    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs`)
    const body = (await resp.json()) as { jobs: { jobId: string; runInProgress: boolean }[] }
    expect(body.jobs[0].runInProgress).toBe(true)
  })
})

describe('GET /api/admin/scheduled-jobs/:jobId', () => {
  it('returns the row plus its recent runs', async () => {
    seedRow({ jobId: 'a' })
    runState.runs.set('a', [
      {
        _id: 'run-1',
        jobId: 'a',
        trigger: 'scheduled',
        startedAt: new Date('2026-06-09T12:00:00Z'),
        status: 'succeeded',
      },
    ])
    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a`)
    expect(resp.status).toBe(200)
    const body = (await resp.json()) as {
      job: { jobId: string }
      recentRuns: { runId: string }[]
    }
    expect(body.job.jobId).toBe('a')
    expect(body.recentRuns).toHaveLength(1)
    expect(body.recentRuns[0].runId).toBe('run-1')
  })

  it('returns 404 when the row does not exist', async () => {
    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/missing`)
    expect(resp.status).toBe(404)
  })
})

describe('PATCH /api/admin/scheduled-jobs/:jobId', () => {
  it('cron edit on schedule-editable row succeeds + writes audit row', async () => {
    seedRow({ jobId: 'a', editPolicy: 'schedule-editable' })
    repoFns.updateConfig.mockResolvedValue({
      ...rowState.rows.get('a'),
      cron: '0 6 * * *',
    })

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '0 6 * * *' }),
    })
    expect(resp.status).toBe(200)
    const body = (await resp.json()) as { job: { cron: string } }
    expect(body.job.cron).toBe('0 6 * * *')
    expect(auditState.rows).toHaveLength(1)
    expect(auditState.rows[0].action).toBe('scheduledJob.config_updated')
    expect(auditState.rows[0].targetId).toBe('a')
    expect(auditState.rows[0].result).toBe('success')
  })

  it('cron edit on code-owned-schedule row → 403', async () => {
    seedRow({ jobId: 'sweep', editPolicy: 'code-owned-schedule' })
    repoFns.updateConfig.mockRejectedValue(new FakeScheduleNotEditable('sweep'))

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/sweep`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '0 6 * * *' }),
    })
    expect(resp.status).toBe(403)
  })

  it('rejects a malformed cron BEFORE calling the repo', async () => {
    seedRow({ jobId: 'a' })
    cronFns.validateCron.mockReturnValue({ valid: false, error: 'expected 5 fields' })

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: 'not-a-cron' }),
    })
    expect(resp.status).toBe(400)
    expect(repoFns.updateConfig).not.toHaveBeenCalled()
    // No audit row for a rejected-at-validation request.
    expect(auditState.rows).toHaveLength(0)
  })

  it('rejects a malformed timezone BEFORE calling the repo', async () => {
    seedRow({ jobId: 'a' })
    cronFns.resolveNextRunAt.mockImplementation(() => {
      throw new FakeInvalidTimezone('Not/A_Real_Zone')
    })

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timezone: 'Not/A_Real_Zone' }),
    })
    expect(resp.status).toBe(400)
    expect(repoFns.updateConfig).not.toHaveBeenCalled()
    // No audit row for a rejected-at-validation request.
    expect(auditState.rows).toHaveLength(0)
  })

  it('status-only pause writes scheduledJob.paused (not the catch-all)', async () => {
    seedRow({ jobId: 'a', status: 'active' })
    repoFns.updateConfig.mockResolvedValue({
      ...rowState.rows.get('a'),
      status: 'paused',
    })

    await fetch(`${baseUrl}/api/admin/scheduled-jobs/a`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paused' }),
    })

    expect(auditState.rows).toHaveLength(1)
    expect(auditState.rows[0].action).toBe('scheduledJob.paused')
  })
})

describe('POST /api/admin/scheduled-jobs/:jobId/run-now', () => {
  it('triggers a run + returns 202 + writes audit row', async () => {
    seedRow({ jobId: 'a' })
    runnerFns.triggerRunNow.mockResolvedValue({ runId: 'run-1' })

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a/run-now`, {
      method: 'POST',
    })
    expect(resp.status).toBe(202)
    const body = (await resp.json()) as { runId: string }
    expect(body.runId).toBe('run-1')
    expect(auditState.rows).toHaveLength(1)
    expect(auditState.rows[0].action).toBe('scheduledJob.run_now')
    expect(auditState.rows[0].result).toBe('success')
  })

  it('returns 409 when the runner reports the claim failed', async () => {
    seedRow({ jobId: 'a' })
    runnerFns.triggerRunNow.mockRejectedValue(
      new FakeRunNowFailed('a', 'already in progress'),
    )

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a/run-now`, {
      method: 'POST',
    })
    expect(resp.status).toBe(409)
    // Failure audit row written.
    expect(auditState.rows).toHaveLength(1)
    expect(auditState.rows[0].result).toBe('failure')
  })

  it('returns 409 with the job\'s own sentence when it does not apply here', async () => {
    seedRow({ jobId: 'a' })
    runnerFns.triggerRunNow.mockRejectedValue(
      new FakeRunNowFailed('a', 'Off until this install has an Anthropic key.'),
    )

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a/run-now`, { method: 'POST' })
    expect(resp.status).toBe(409)
    expect(((await resp.json()) as { error: string }).error).toBe('Off until this install has an Anthropic key.')
  })
})

describe('DELETE /api/admin/scheduled-jobs/:jobId', () => {
  it('deletes an un-registered row + writes audit row', async () => {
    seedRow({ jobId: 'orphan', registered: false })

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/orphan`, {
      method: 'DELETE',
    })
    expect(resp.status).toBe(204)
    expect(repoFns.deleteByJobId).toHaveBeenCalledWith('orphan')
    expect(auditState.rows).toHaveLength(1)
    expect(auditState.rows[0].action).toBe('scheduledJob.deleted')
  })

  it('refuses to delete a still-registered row with 409', async () => {
    seedRow({ jobId: 'a', registered: true })

    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/a`, {
      method: 'DELETE',
    })
    expect(resp.status).toBe(409)
    expect(repoFns.deleteByJobId).not.toHaveBeenCalled()
    expect(auditState.rows).toHaveLength(0)
  })

  it('returns 404 for an unknown jobId', async () => {
    const resp = await fetch(`${baseUrl}/api/admin/scheduled-jobs/missing`, {
      method: 'DELETE',
    })
    expect(resp.status).toBe(404)
  })
})
