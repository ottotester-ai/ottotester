/**
 * Route test for GET /test-scripts/:id/fixes, the Fix history panel's read.
 *
 * The projection and the workspace filter are tested against a real
 * database beside the repository; this pins the HTTP contract.
 */
import express, { type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (_req: Request, _res: ExpressResponse, next: NextFunction) => next(),
}))
vi.mock('@server/domain/testCases/index.js', () => ({ testCaseRepo: {} }))
const scripts = vi.hoisted(() => ({ listFixTries: vi.fn() }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => scripts)

const router = (await import('@server/routes/testScripts.js')).default

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  scripts.listFixTries.mockReset()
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

describe('GET /test-scripts/:id/fixes', () => {
  it('reads the fix attempts in the caller\'s workspace', async () => {
    scripts.listFixTries.mockResolvedValue([
      { runId: 'r1', healedAt: '2026-07-07T10:00:00.000Z', failureReason: 'a', changesDescription: 'b', wasSuccessful: true },
    ])
    const res = await fetch(`${baseUrl}/s-1/fixes`)
    expect(res.status).toBe(200)
    expect(await res.json()).toHaveLength(1)
    expect(scripts.listFixTries).toHaveBeenCalledWith('s-1', 'ws-1')
  })

  it('answers 404 when the script is not in this workspace', async () => {
    scripts.listFixTries.mockResolvedValue(null)
    const res = await fetch(`${baseUrl}/s-other/fixes`)
    expect(res.status).toBe(404)
  })
})
