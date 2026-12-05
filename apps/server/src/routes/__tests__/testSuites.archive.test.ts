/**
 * DELETE + restore flow for `/api/test-suites`.
 *
 * Covers the orchestration the route owns:
 *   - DELETE on a non-protected suite archives (soft-delete) and replies success
 *   - DELETE on a ciProtected suite without ?force=true + header rejects 409
 *   - DELETE on a ciProtected suite WITH both gates archives
 *   - POST /:id/restore clears archivedAt
 *
 * Repos are mocked at the module boundary; the route's own logic
 * (find → guard → archive → response) is what's under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  archiveOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  restoreOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => hoisted.findOneByIdInWorkspace(...args),
  archiveOneByIdInWorkspace: (...args: unknown[]) => hoisted.archiveOneByIdInWorkspace(...args),
  restoreOneByIdInWorkspace: (...args: unknown[]) => hoisted.restoreOneByIdInWorkspace(...args),
  // Symbols the route imports but this test doesn't exercise.
  listByWorkspace: vi.fn(),
  listArchivedByWorkspace: vi.fn(),
  create: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
}))
vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { requireWorkspacePermission: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/testSuites.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/test-suites', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/test-suites`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.findOneByIdInWorkspace.mockReset()
  hoisted.archiveOneByIdInWorkspace.mockReset()
  hoisted.restoreOneByIdInWorkspace.mockReset()
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('DELETE /api/test-suites/:id', () => {
  it('archives a non-protected suite and returns archived:true', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 's-1', name: 'smoke', ciProtected: false,
    })
    const archivedAt = new Date('2026-05-18T12:00:00Z')
    hoisted.archiveOneByIdInWorkspace.mockResolvedValueOnce({ _id: 's-1', archivedAt })

    const res = await fetch(`${url}/s-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ success: true, archived: true })
    expect(hoisted.archiveOneByIdInWorkspace).toHaveBeenCalledWith('s-1', 'ws-1')
  })

  it('404s when the suite does not exist', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing`, { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(hoisted.archiveOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('409s on a ciProtected suite when neither force nor confirm header is supplied', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 's-1', name: 'smoke', ciProtected: true,
    })
    const res = await fetch(`${url}/s-1`, { method: 'DELETE' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body).toMatchObject({ error: 'ci_protected', ciProtected: true, entityName: 'smoke' })
    expect(hoisted.archiveOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('409s on a ciProtected suite when force=true but confirm header is missing', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 's-1', name: 'smoke', ciProtected: true,
    })
    const res = await fetch(`${url}/s-1?force=true`, { method: 'DELETE' })
    expect(res.status).toBe(409)
    expect(hoisted.archiveOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('409s on a ciProtected suite when confirm header does not match the name', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 's-1', name: 'smoke', ciProtected: true,
    })
    const res = await fetch(`${url}/s-1?force=true`, {
      method: 'DELETE',
      headers: { 'X-OttoTester-Confirm-Delete': 'wrong-name' },
    })
    expect(res.status).toBe(409)
    expect(hoisted.archiveOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('archives a ciProtected suite when both gates satisfied', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 's-1', name: 'smoke', ciProtected: true,
    })
    hoisted.archiveOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 's-1', archivedAt: new Date(),
    })
    const res = await fetch(`${url}/s-1?force=true`, {
      method: 'DELETE',
      headers: { 'X-OttoTester-Confirm-Delete': 'smoke' },
    })
    expect(res.status).toBe(200)
    expect(hoisted.archiveOneByIdInWorkspace).toHaveBeenCalledWith('s-1', 'ws-1')
  })
})

describe('POST /api/test-suites/:id/restore', () => {
  it('clears archivedAt and returns the restored suite', async () => {
    hoisted.restoreOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 's-1', name: 'smoke',
    })
    const res = await fetch(`${url}/s-1/restore`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ _id: 's-1', name: 'smoke' })
    expect(hoisted.restoreOneByIdInWorkspace).toHaveBeenCalledWith('s-1', 'ws-1')
  })

  it('404s when the suite does not exist', async () => {
    hoisted.restoreOneByIdInWorkspace.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing/restore`, { method: 'POST' })
    expect(res.status).toBe(404)
  })
})
