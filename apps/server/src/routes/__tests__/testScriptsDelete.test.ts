/**
 * Route tests for deleting test scripts:
 *   DELETE /test-scripts/:id  and  DELETE /test-scripts?applicationId=&variantId=
 *
 * Both hand off to the case repository, which deletes the script, keeps
 * the test, clears its link and syncs git. That cascade is tested against
 * a real database beside the repository; these pin the HTTP contract.
 */
import express, { type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (_req: Request, _res: ExpressResponse, next: NextFunction) => next(),
}))

const repo = vi.hoisted(() => ({
  deleteScriptById: vi.fn(),
  deleteScriptsByVariant: vi.fn(),
  syncCanonicalById: vi.fn(),
}))
vi.mock('@server/domain/testCases/index.js', () => ({ testCaseRepo: repo }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({}))

const router = (await import('@server/routes/testScripts.js')).default

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  Object.values(repo).forEach(m => m.mockReset())
  const app = express()
  app.use('/api/workspaces/:wid/test-scripts', (req, _res, next) => {
    ;(req as Request & { workspaceId?: string }).workspaceId = String(req.params.wid)
    next()
  }, router)
  await new Promise<void>((resolve) => {
    server = createServer(app)
    server.listen(0, () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces/ws-1/test-scripts`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('DELETE /test-scripts/:id', () => {
  it('deletes through the case repository in the caller\'s workspace', async () => {
    repo.deleteScriptById.mockResolvedValue(true)
    const res = await fetch(`${baseUrl}/s-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(repo.deleteScriptById).toHaveBeenCalledWith('ws-1', 's-1')
  })

  it('answers 404 when there is no script and no test pointing at it', async () => {
    repo.deleteScriptById.mockResolvedValue(false)
    const res = await fetch(`${baseUrl}/s-missing`, { method: 'DELETE' })
    expect(res.status).toBe(404)
  })
})

describe('DELETE /test-scripts', () => {
  it('deletes a variant\'s scripts through the case repository', async () => {
    repo.deleteScriptsByVariant.mockResolvedValue(3)
    const res = await fetch(`${baseUrl}?applicationId=app-1&variantId=v-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, deleted: 3 })
    expect(repo.deleteScriptsByVariant).toHaveBeenCalledWith({ workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1' })
  })

  it('requires an application', async () => {
    const res = await fetch(baseUrl, { method: 'DELETE' })
    expect(res.status).toBe(400)
    expect(repo.deleteScriptsByVariant).not.toHaveBeenCalled()
  })
})
