/**
 * A schedule and a CI rule can only point at a template in their own pool.
 *
 * Both write surfaces resolve the incoming `templateId` through the pool-
 * narrowed repository read and reject with a 400 when it comes back empty.
 * Offering only the right rows in the picker is presentation; this is the
 * check that holds when an id is pasted, replayed by an old client, or
 * guessed — which is the whole point of the pool split, since a schedule
 * silently bound to a manual template is exactly the bug being removed.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findOneByIdInWorkspaceForPool: vi.fn<(...a: unknown[]) => unknown>(),
  scheduleCreate: vi.fn<(...a: unknown[]) => unknown>(),
  scheduleUpdate: vi.fn<(...a: unknown[]) => unknown>(),
  scheduleExists: vi.fn<(...a: unknown[]) => unknown>(),
  ruleCreate: vi.fn<(...a: unknown[]) => unknown>(),
  ruleUpdate: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  findOneByIdInWorkspaceForPool: (...a: unknown[]) => hoisted.findOneByIdInWorkspaceForPool(...a),
}))

vi.mock('@server/application/scheduling/service.js', () => ({
  create: (...a: unknown[]) => hoisted.scheduleCreate(...a),
  update: (...a: unknown[]) => hoisted.scheduleUpdate(...a),
  remove: vi.fn(),
  togglePause: vi.fn(),
}))

vi.mock('@server/domain/scheduledRuns/scheduledRunRepository.js', () => ({
  listByWorkspace: vi.fn(async () => []),
  existsByIdInWorkspace: (...a: unknown[]) => hoisted.scheduleExists(...a),
}))

vi.mock('@server/domain/triggerRules/triggerRuleRepository.js', () => ({
  create: (...a: unknown[]) => hoisted.ruleCreate(...a),
  update: (...a: unknown[]) => hoisted.ruleUpdate(...a),
  listByWorkspace: vi.fn(async () => []),
  deleteById: vi.fn(),
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string; user: { id: string } }).workspaceId = 'ws-1'
    ;(req as unknown as { user: { id: string } }).user = { id: 'user-1' }
    next()
  }
  return { requireWorkspacePermission: passthrough }
})
vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))

let server: ReturnType<typeof createServer> | null = null
let base = ''

async function startServer(): Promise<void> {
  const schedules = await import('@server/routes/scheduledRuns.js')
  const rules = await import('@server/routes/triggerRules.js')
  const app: Express = express()
  app.use(express.json())
  // The session middleware is mocked above, so stamp what the handlers
  // read off the request for the routes that don't go through a guard.
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string; user: { id: string } }).workspaceId = 'ws-1'
    ;(req as unknown as { user: { id: string } }).user = { id: 'user-1' }
    next()
  })
  app.use('/api/workspaces/:workspaceId/scheduled-runs', schedules.default)
  app.use('/api/workspaces/:workspaceId/trigger-rules', rules.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/workspaces/ws-1`
}

/** A well-formed schedule body — only `templateId` varies per test. */
const scheduleBody = (templateId: string) => ({
  variantId: 'variant-1',
  templateId,
  templateName: 'Nightly',
  frequency: 'daily',
  cronExpression: '0 3 * * *',
  timezone: 'UTC',
  startDate: new Date().toISOString(),
})

/** A well-formed CI rule body — only `templateId` varies per test. */
const ruleBody = (templateId: string) => ({
  provider: 'github',
  integrationId: 'integration-1',
  repoIdentifier: 'acme/checkout',
  templateId,
  eventType: 'deployment_status',
})

beforeEach(async () => {
  for (const fn of Object.values(hoisted)) fn.mockReset()
  hoisted.scheduleExists.mockResolvedValue(true)
  hoisted.scheduleCreate.mockResolvedValue({ _id: 'sched-1' })
  hoisted.scheduleUpdate.mockResolvedValue({ _id: 'sched-1' })
  hoisted.ruleCreate.mockResolvedValue({ _id: 'rule-1' })
  hoisted.ruleUpdate.mockResolvedValue({ _id: 'rule-1' })
  await startServer()
})

afterEach(async () => {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
})

/** Stand in for the pool-narrowed read: a hit only for the id that really
 * is in the pool being asked about. */
function templateInPool(id: string, pool: string): void {
  hoisted.findOneByIdInWorkspaceForPool.mockImplementation(
    async (askedId: unknown, _ws: unknown, askedPool: unknown) =>
      askedId === id && askedPool === pool ? { _id: id, pool } : null,
  )
}

describe('scheduled runs — pool binding', () => {
  it('rejects a template that is not in the scheduler pool', async () => {
    templateInPool('sched-template', 'scheduler')

    const res = await fetch(`${base}/scheduled-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(scheduleBody('manual-template')),
    })

    expect(res.status).toBe(400)
    expect(hoisted.scheduleCreate).not.toHaveBeenCalled()
    // Asked about the scheduler pool specifically — a check against the
    // wrong pool would pass everything the manual surface can see.
    expect(hoisted.findOneByIdInWorkspaceForPool).toHaveBeenCalledWith(
      'manual-template',
      'ws-1',
      'scheduler',
    )
  })

  it('accepts a template that is in the scheduler pool', async () => {
    templateInPool('sched-template', 'scheduler')

    const res = await fetch(`${base}/scheduled-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(scheduleBody('sched-template')),
    })

    expect(res.status).toBe(201)
    expect(hoisted.scheduleCreate).toHaveBeenCalled()
  })

  it('rejects moving an existing schedule onto a template from another pool', async () => {
    templateInPool('sched-template', 'scheduler')

    const res = await fetch(`${base}/scheduled-runs/sched-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ templateId: 'manual-template' }),
    })

    expect(res.status).toBe(400)
    expect(hoisted.scheduleUpdate).not.toHaveBeenCalled()
  })

  it('lets an edit that does not touch the template through', async () => {
    templateInPool('sched-template', 'scheduler')

    const res = await fetch(`${base}/scheduled-runs/sched-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timezone: 'America/Chicago' }),
    })

    expect(res.status).toBe(200)
    expect(hoisted.scheduleUpdate).toHaveBeenCalled()
    expect(hoisted.findOneByIdInWorkspaceForPool).not.toHaveBeenCalled()
  })
})

describe('CI trigger rules — pool binding', () => {
  it('rejects a template that is not in the CI pool', async () => {
    templateInPool('ci-template', 'ci')

    const res = await fetch(`${base}/trigger-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ruleBody('manual-template')),
    })

    expect(res.status).toBe(400)
    expect(hoisted.ruleCreate).not.toHaveBeenCalled()
    expect(hoisted.findOneByIdInWorkspaceForPool).toHaveBeenCalledWith(
      'manual-template',
      'ws-1',
      'ci',
    )
  })

  it('accepts a template that is in the CI pool', async () => {
    templateInPool('ci-template', 'ci')

    const res = await fetch(`${base}/trigger-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ruleBody('ci-template')),
    })

    expect(res.status).toBe(201)
    expect(hoisted.ruleCreate).toHaveBeenCalled()
  })

  it('rejects moving an existing rule onto a template from another pool', async () => {
    templateInPool('ci-template', 'ci')

    const res = await fetch(`${base}/trigger-rules/rule-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ templateId: 'sched-template' }),
    })

    expect(res.status).toBe(400)
    expect(hoisted.ruleUpdate).not.toHaveBeenCalled()
  })
})
