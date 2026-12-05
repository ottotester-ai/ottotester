/**
 * `DELETE /api/test-plans/:appId/:variantId/test-case/:testCaseId` route.
 *
 * Coverage previously lived on `DELETE /api/test-cases/:id` (retired
 * alongside the merged endpoint cleanup). The cascade contract
 * stays load-bearing — the testPlans route is now the only way to
 * delete a single TestCase from the UI, so its semantics need
 * regression protection:
 *
 *   - The route deletes cleanly whether or not a script exists: it routes
 *     through `testCaseRepo.deleteById`, which owns the script cascade
 *     Earlier, a separate route-level script delete ran AFTER the
 *     case delete and could orphan the script.
 *   - Unknown IDs surface as 404 BEFORE any delete fires.
 *   - The route uses `TestCase.exists` for the workspace gate; a
 *     workspace mismatch surfaces as 404 same as a missing id (the
 *     scope check is the gate).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  // Spies typed against the real call shapes so CI's strict tsc accepts
  // the spread-args wrappers below.
  testCaseExists: vi.fn<(filter: Record<string, unknown>) => Promise<unknown>>(),
  deleteByIdSpy: vi.fn<(id: string) => Promise<void>>(async () => {}),
  applyEdit: vi.fn<(...a: unknown[]) => Promise<{ rewriteScript: boolean } | null>>(),
  findById: vi.fn<(id: string) => Promise<Record<string, unknown> | null>>(),
  findTestsNeeding: vi.fn<(variantId: string, ids: string[]) => Promise<Array<{ _id: string; name: string }>>>(),
}))

vi.mock('../../db/models/index.js', () => ({
  TestCase: {
    exists: (filter: Record<string, unknown>) => hoisted.testCaseExists(filter),
  },
  TestPlan: {
    // Only TestPlan.findOne is touched on the OTHER routes in this
    // file; the DELETE per-id path under test never reaches for it,
    // but the import resolves it lazily so a no-op shape suffices.
    findOne: vi.fn(),
    exists: vi.fn(),
  },
}))

vi.mock('@server/domain/testCases/index.js', async () => ({
  // The label helpers are pure; the needed-by route uses the real ones.
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/stateId.js')),
  testCaseRepo: {
    deleteById: (id: string) => hoisted.deleteByIdSpy(id),
    applyEdit: (...a: unknown[]) => hoisted.applyEdit(...a),
    findById: (id: string) => hoisted.findById(id),
    findTestsNeeding: (variantId: string, ids: string[]) => hoisted.findTestsNeeding(variantId, ids),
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

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/testPlans.js')
  const app: Express = express()
  // The real app parses JSON bodies before every route; the edit route needs it.
  app.use(express.json())
  // The workspace a member reaches the router under, set where the real
  // app mounts it; the reads here have no permission gate of their own.
  app.use((req, _res, next) => { (req as unknown as { workspaceId: string }).workspaceId = 'ws-1'; next() })
  app.use('/api/test-plans', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/test-plans`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.testCaseExists.mockReset()
  hoisted.deleteByIdSpy.mockReset().mockImplementation(async () => {})
  hoisted.applyEdit.mockReset().mockImplementation(async () => ({ rewriteScript: false }))
  hoisted.findById.mockReset()
  hoisted.findTestsNeeding.mockReset()
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /api/test-plans/:appId/:variantId/test-case/:testCaseId/needed-by', () => {
  const create = { _id: 'tc-create', workspaceId: 'ws-1', variantId: 'var-1', name: 'Create an employee', stateId: 'employee:active' }

  it('names the tests that need it', async () => {
    hoisted.findById.mockResolvedValueOnce(create)
    hoisted.findTestsNeeding.mockResolvedValueOnce([{ _id: 'tc-terminate', name: 'Terminate an employee' }])
    const res = await fetch(`${url}/app-1/var-1/test-case/tc-create/needed-by`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ tests: [{ id: 'tc-terminate', name: 'Terminate an employee' }] })
    expect(hoisted.findTestsNeeding).toHaveBeenCalledWith('var-1', ['tc-create'])
  })

  it('names nothing for a test with no label, without looking', async () => {
    hoisted.findById.mockResolvedValueOnce({ ...create, stateId: undefined })
    const res = await fetch(`${url}/app-1/var-1/test-case/tc-create/needed-by`)
    expect(await res.json()).toEqual({ tests: [] })
    expect(hoisted.findTestsNeeding).not.toHaveBeenCalled()
  })

  it('returns 404 for a test in another workspace or variant', async () => {
    hoisted.findById.mockResolvedValueOnce({ ...create, workspaceId: 'ws-other' })
    expect((await fetch(`${url}/app-1/var-1/test-case/tc-create/needed-by`)).status).toBe(404)
    hoisted.findById.mockResolvedValueOnce(create)
    expect((await fetch(`${url}/app-1/var-other/test-case/tc-create/needed-by`)).status).toBe(404)
    expect(hoisted.findTestsNeeding).not.toHaveBeenCalled()
  })
})

describe('DELETE /api/test-plans/:appId/:variantId/test-case/:testCaseId', () => {
  it('deletes a case by routing through the repo, which owns the script cascade', async () => {
    hoisted.testCaseExists.mockResolvedValueOnce({ _id: 'tc-1' })
    const res = await fetch(`${url}/app-1/var-1/test-case/tc-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = await res.json() as { success: boolean }
    expect(body.success).toBe(true)
    // The route no longer deletes the script itself; deleteById cascades it
    // (the cascade is exercised in caseRepositoryCascade.test.ts).
    expect(hoisted.deleteByIdSpy).toHaveBeenCalledWith('tc-1')
  })

  it('returns 404 when the test case does not exist in the workspace', async () => {
    hoisted.testCaseExists.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/app-1/var-1/test-case/missing`, { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(hoisted.deleteByIdSpy).not.toHaveBeenCalled()
  })

  it('uses the workspaceId from the gate when checking existence (defense-in-depth tenancy)', async () => {
    // Even when the caller passes a known case id, the route's `exists`
    // filter includes `workspaceId`. A case belonging to a different
    // workspace surfaces as 404 — same as missing.
    hoisted.testCaseExists.mockResolvedValueOnce(null)
    await fetch(`${url}/app-1/var-1/test-case/tc-other-ws`, { method: 'DELETE' })
    expect(hoisted.testCaseExists).toHaveBeenCalledWith({
      _id: 'tc-other-ws',
      workspaceId: 'ws-1',
    })
  })
})

describe('PATCH /api/test-plans/:appId/:variantId/test-case/:testCaseId', () => {
  const patch = (body: Record<string, unknown>) =>
    fetch(`${url}/app-1/var-1/test-case/tc-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  it("hands the edit to the test-case repository, scoped to the caller's workspace, which links the role", async () => {
    expect((await patch({ role: 'Workspace Admin', priority: 'P1' })).status).toBe(200)
    expect(hoisted.applyEdit).toHaveBeenCalledWith('tc-1', 'ws-1', { role: 'Workspace Admin', priority: 'P1' }, { scriptSent: false })
  })

  it('sends a cleared role as null, and leaves out a type it does not accept', async () => {
    await patch({ role: null, type: 'other' })
    expect(hoisted.applyEdit).toHaveBeenCalledWith('tc-1', 'ws-1', { role: null }, { scriptSent: false })
  })

  it("answers not found for a test case outside the caller's workspace", async () => {
    hoisted.applyEdit.mockResolvedValueOnce(null)
    expect((await patch({ role: 'Workspace Admin' })).status).toBe(404)
  })
})
