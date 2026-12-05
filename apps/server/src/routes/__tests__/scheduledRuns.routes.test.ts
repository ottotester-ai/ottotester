/**
 * /scheduled-runs: a schedule that doesn't parse is a 400, and the status
 * route sets the state it is sent.
 *
 * Runs the real scheduling service, so the cron expression and time zone
 * go through the same resolver a saved schedule does. Only the repositories
 * and the session are faked. That a paused schedule starts no run is shown
 * against real Mongo in `scheduleStatus.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  creates: [] as Array<Record<string, unknown>>,
}))

vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  // Every template here is on the scheduled list.
  findOneByIdInWorkspaceForPool: async (id: string) => ({ _id: id, pool: 'scheduler' }),
}))

vi.mock('@server/domain/scheduledRuns/scheduledRunRepository.js', () => ({
  listByWorkspace: async () => [...hoisted.rows.values()],
  existsByIdInWorkspace: async (id: string, workspaceId: string) => hoisted.rows.get(id)?.workspaceId === workspaceId,
  findById: async (id: string) => hoisted.rows.get(id) ?? null,
  findByIdLean: async (id: string) => hoisted.rows.get(id) ?? null,
  activateIfPaused: async (id: string, nextRunAt: Date) => {
    const row = hoisted.rows.get(id)
    if (!row || row.status !== 'paused') return null
    row.status = 'active'
    row.nextRunAt = nextRunAt
    return row
  },
  create: async (data: Record<string, unknown>) => {
    hoisted.creates.push(data)
    const row = { _id: `s-${hoisted.creates.length}`, ...data }
    hoisted.rows.set(row._id, row)
    return row
  },
  updateById: async (id: string, patch: Record<string, unknown>) => {
    const row = hoisted.rows.get(id)
    if (!row) return null
    Object.assign(row, patch)
    return row
  },
  setStatusAndNextRun: async (id: string, status: string, nextRunAt: Date | undefined) => {
    const row = hoisted.rows.get(id)
    if (!row) return null
    row.status = status
    if (nextRunAt) row.nextRunAt = nextRunAt
    return row
  },
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}))
vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))

let server: ReturnType<typeof createServer> | null = null
let base = ''

beforeEach(async () => {
  hoisted.rows.clear()
  hoisted.creates.length = 0
  const { default: router } = await import('@server/routes/scheduledRuns.js')
  const app: Express = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string; user: { id: string } }).workspaceId = 'ws-1'
    ;(req as unknown as { user: { id: string } }).user = { id: 'user-1' }
    next()
  })
  app.use('/scheduled-runs', router)
  server = createServer(app)
  await new Promise<void>(resolve => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/scheduled-runs`
})

afterEach(async () => {
  await new Promise<void>(resolve => server!.close(() => resolve()))
  server = null
})

const send = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const schedule = (overrides: Record<string, unknown> = {}) => ({
  variantId: 'var-1',
  templateId: 'tpl-1',
  templateName: 'Nightly checkout',
  frequency: 'daily',
  cronExpression: '0 2 * * *',
  timezone: 'UTC',
  startDate: '2026-11-15',
  ...overrides,
})

function seed(id: string, status: 'active' | 'paused'): void {
  hoisted.rows.set(id, { _id: id, workspaceId: 'ws-1', cronExpression: '0 2 * * *', timezone: 'UTC', status })
}

describe('a schedule that does not parse', () => {
  it('answers 400 on create for a cron expression that does not parse, and saves nothing', async () => {
    const res = await send('POST', '/', schedule({ cronExpression: '61 * * * *' }))
    expect(res.status).toBe(400)
    expect(res.body.error).toBe(
      'The schedule is not valid: the cron expression "61 * * * *" doesn\'t parse. Use five fields, such as "0 2 * * *" for 2 AM every day.',
    )
    expect(hoisted.creates).toHaveLength(0)
  })

  it('answers 400 on create for a time zone that does not exist', async () => {
    const res = await send('POST', '/', schedule({ timezone: 'Mars/Olympus' }))
    expect(res.status).toBe(400)
    expect(res.body.error).toBe(
      'The schedule is not valid: the time zone "Mars/Olympus" isn\'t recognized. Use a name such as "America/New_York" or "UTC".',
    )
    expect(hoisted.creates).toHaveLength(0)
  })

  it('answers 400, not 500, on update', async () => {
    seed('s-9', 'active')
    const res = await send('PUT', '/s-9', { cronExpression: 'every night' })
    expect(res.status).toBe(400)
    expect(String(res.body.error)).toMatch(/^The schedule is not valid: the cron expression "every night" doesn't parse/)
  })

  it('still saves a schedule that parses', async () => {
    const res = await send('POST', '/', schedule())
    expect(res.status).toBe(201)
    expect(hoisted.creates).toHaveLength(1)
  })
})

describe('PATCH /:id/status', () => {
  it('pausing twice leaves the schedule paused', async () => {
    seed('s-1', 'active')
    expect((await send('PATCH', '/s-1/status', { status: 'paused' })).body.status).toBe('paused')
    expect((await send('PATCH', '/s-1/status', { status: 'paused' })).body.status).toBe('paused')
  })

  it('resuming twice leaves it active, with its next firing worked out once', async () => {
    seed('s-2', 'paused')
    const first = await send('PATCH', '/s-2/status', { status: 'active' })
    const second = await send('PATCH', '/s-2/status', { status: 'active' })
    expect(second.body.status).toBe('active')
    expect(new Date(String(first.body.nextRunAt)).getTime()).toBeGreaterThan(Date.now())
    expect(second.body.nextRunAt).toBe(first.body.nextRunAt)
  })

  it('refuses a status other than active or paused', async () => {
    seed('s-3', 'active')
    const res = await send('PATCH', '/s-3/status', { status: 'stopped' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('Send status "active" to resume the schedule, or "paused" to pause it.')
    expect(hoisted.rows.get('s-3')?.status).toBe('active')
  })

  it('answers 404 for a schedule in another workspace, and changes nothing', async () => {
    hoisted.rows.set('s-4', { _id: 's-4', workspaceId: 'ws-2', cronExpression: '0 2 * * *', timezone: 'UTC', status: 'active' })
    const res = await send('PATCH', '/s-4/status', { status: 'paused' })
    expect(res.status).toBe(404)
    expect(hoisted.rows.get('s-4')?.status).toBe('active')
  })
})
