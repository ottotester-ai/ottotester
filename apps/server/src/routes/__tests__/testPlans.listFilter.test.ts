/**
 * `GET /api/test-plans`: the `applicationId` filter. It narrows the list
 * only when it is one application id, as text. Anything else, such as
 * the same parameter given twice, is left out of the query rather than
 * passed into it. The list always stays inside the caller's workspace.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  find: vi.fn<(filter: Record<string, unknown>) => { sort: () => Promise<unknown[]> }>(),
}))

vi.mock('../../db/models/index.js', () => ({
  TestCase: { exists: vi.fn() },
  TestPlan: {
    find: (filter: Record<string, unknown>) => hoisted.find(filter),
    findOne: vi.fn(),
    exists: vi.fn(),
  },
}))

vi.mock('@server/domain/testCases/index.js', async () => ({
  // The label helpers are pure; the needed-by route uses the real ones.
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/stateId.js')),
  testCaseRepo: {
    deleteById: vi.fn(),
    applyEdit: vi.fn(),
    findById: vi.fn(),
    findTestsNeeding: vi.fn(),
  },
  // The copy route imports this from the same module. It is
  // never reached by the delete path under test, but an unmocked name here
  // resolves to undefined at import time.
  readPlanCases: vi.fn(async () => []),
}))

vi.mock('@server/domain/testPlans/index.js', () => ({
  TestPlanRepository: class {},
}))

// Both added by the copy route. Without these the real modules
// load and register their Mongoose models against a connection this suite
// never makes, which surfaces as "Cannot overwrite `TestPlan` model once
// compiled" rather than as anything to do with what is being tested.
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findOneByIdInWorkspace: vi.fn(async () => null),
}))

vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditedAction: vi.fn(),
  AUDIT_ACTIONS: { testPlan: { copied: 'testPlan.copied' } },
  AUDIT_TARGET_TYPES: { test_plan: 'test_plan' },
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return {
    requirePermission: passthrough,
    requireWorkspacePermission: passthrough,
  }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

beforeEach(async () => {
  hoisted.find.mockReset().mockImplementation(() => ({ sort: async () => [] }))
  const mod = await import('@server/routes/testPlans.js')
  const app: Express = express()
  app.use((req, _res, next) => { (req as unknown as { workspaceId: string }).workspaceId = 'ws-1'; next() })
  app.use('/api/test-plans', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/test-plans`
})

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
})

describe('GET /api/test-plans, filtered by application', () => {
  it('narrows the list to one application id given as text', async () => {
    const res = await fetch(`${url}?applicationId=app-1`)
    expect(res.status).toBe(200)
    expect(hoisted.find).toHaveBeenCalledWith({ workspaceId: 'ws-1', applicationId: 'app-1' })
  })

  it('leaves out an application id given more than once', async () => {
    const res = await fetch(`${url}?applicationId=app-1&applicationId=app-2`)
    expect(res.status).toBe(200)
    expect(hoisted.find).toHaveBeenCalledWith({ workspaceId: 'ws-1' })
  })

  it('lists the whole workspace with no application id', async () => {
    await fetch(url)
    expect(hoisted.find).toHaveBeenCalledWith({ workspaceId: 'ws-1' })
  })
})
