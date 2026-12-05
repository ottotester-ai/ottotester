/**
 * `GET /test-plans/:applicationId/:variantId/test-cases` — the list the
 * Tests page loads. This suite pins what the route adds to each saved row:
 *   - a test with a label gets it in words (`stateInWords`), from the real
 *     `stateIdInWords`, since the browser may not split a label;
 *   - a test without one, or with a malformed one, gets no such field,
 *     and the list still loads.
 *
 * Every other router dependency is mocked so importing it pulls no real
 * Mongoose models in (mirrors testCases.retry's mock-the-import-surface
 * pattern).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findByPlan: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
}))

vi.mock('@server/db/models/index.js', () => ({
  TestPlan: { findOne: async () => ({ _id: 'plan-1' }) },
  TestCase: {},
}))
vi.mock('@server/domain/testCases/index.js', async () => {
  const { stateIdInWords } = await import('@server/domain/testCases/stateId.js')
  return {
    testCaseRepo: {
      findByPlan: (...a: unknown[]) => hoisted.findByPlan(...a),
      findDeletedPrerequisitesFor: async (_variantId: string, ids: string[]) => new Map(ids.filter(id => id === 'tc-cut-off').map(id => [id, [{ stateId: 'employee:active', name: 'Create an employee' }]])),
    },
    variantHasCases: vi.fn(),
    stateIdInWords,
  }
})
vi.mock('@server/domain/variants/variantRepository.js', () => ({}))
vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditedAction: vi.fn(), AUDIT_ACTIONS: {}, AUDIT_TARGET_TYPES: {},
}))
vi.mock('@server/domain/testPlans/index.js', () => ({ TestPlanRepository: class {} }))
vi.mock('@server/application/fixtures/signInPreflight.js', () => ({ canRetrySignInBlock: () => false }))
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}))

let server: ReturnType<typeof createServer> | null = null
let url = ''

beforeEach(async () => {
  hoisted.findByPlan.mockReset()
  vi.resetModules()
  const mod = await import('@server/routes/testPlans.js')
  const app: Express = express()
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  })
  app.use('/test-plans', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/test-plans`
})
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
})

describe('GET /test-plans/:applicationId/:variantId/test-cases', () => {
  it('adds the label in words to a test with a label, and nothing to one without', async () => {
    hoisted.findByPlan.mockResolvedValue([
      { _id: 'a', name: 'Make the employee active', stateId: 'employee:active', dependencies: ['b'] },
      { _id: 'b', name: 'Create an employee', stateId: 'employee:exists' },
      { _id: 'c', name: 'Search the employee list' },
    ])
    const res = await fetch(`${url}/app-1/var-1/test-cases`)
    expect(res.status).toBe(200)
    const rows = await res.json() as Array<{ _id: string; stateId?: string; stateInWords?: string }>
    expect(rows.map((r) => [r._id, r.stateId, r.stateInWords])).toEqual([
      ['a', 'employee:active', 'an active employee'],
      ['b', 'employee:exists', 'an employee'],
      ['c', undefined, undefined],
    ])
    expect('stateInWords' in rows[2]!).toBe(false)
    expect(hoisted.findByPlan).toHaveBeenCalledWith('plan-1', { workspaceId: 'ws-1' })
  })

  it('flags a test a deleted prerequisite test cuts off, by the chain rule, and nothing on the rest', async () => {
    hoisted.findByPlan.mockResolvedValue([
      // Under a sign-in block, so its own block says nothing about it.
      { _id: 'tc-cut-off', name: 'Terminate an employee', status: 'blocked', blockedKind: 'sign-in' },
      { _id: 'c', name: 'Search the employee list' },
    ])
    const rows = await (await fetch(`${url}/app-1/var-1/test-cases`)).json() as Array<{ _id: string; cutOffByDeletedTest?: boolean }>
    expect(rows.map((r) => [r._id, r.cutOffByDeletedTest])).toEqual([['tc-cut-off', true], ['c', undefined]])
    expect('cutOffByDeletedTest' in rows[1]!).toBe(false)
  })

  it('still loads the list when one stored label is malformed', async () => {
    hoisted.findByPlan.mockResolvedValue([
      { _id: 'a', name: 'Make the employee active', stateId: 'employee:active' },
      { _id: 'x', name: 'Old setup step', stateId: 'Employee Active' },
    ])
    const res = await fetch(`${url}/app-1/var-1/test-cases`)
    expect(res.status).toBe(200)
    const rows = await res.json() as Array<{ _id: string; stateInWords?: string }>
    expect(rows.map((r) => [r._id, r.stateInWords])).toEqual([['a', 'an active employee'], ['x', undefined]])
    expect('stateInWords' in rows[1]!).toBe(false)
  })
})
