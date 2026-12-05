/**
 * Route test: permanently deleting a suggestion that tests were built from
 * is refused with a 409 and a plain explanation; archiving is not.
 *
 * The repository decides "in use" (and is tested against real Mongo in
 * `keepLinkedSuggestions.integration.test.ts`). This pins the HTTP side:
 * the real `CandidateInUseError` maps to 409 with the message the screen
 * shows, and nothing else changes for a delete that is allowed.
 */
import express, { type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real permission gate, so a refused role is refused by the same code
// production runs. It reads only `req.workspaceRole`, set per test below.
vi.mock('@server/infrastructure/auth/middleware.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/auth/middleware.js')>(
    '@server/infrastructure/auth/middleware.js',
  )
  return { requireWorkspacePermission: actual.requireWorkspacePermission }
})
let workspaceRole: 'admin' | 'tester' | 'reviewer' = 'admin'
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findOneByIdInWorkspace: (...a: unknown[]) => apps.findOneByIdInWorkspace(...a),
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({ initOnAppCreate: vi.fn() }))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))
vi.mock('@server/application/candidateProposer/index.js', () => ({ enqueueProposerForReferenceDoc: vi.fn() }))

const cand = vi.hoisted(() => ({ hardDelete: vi.fn(), softDelete: vi.fn(), hardDeleteAllForApp: vi.fn() }))
const apps = vi.hoisted(() => ({ findOneByIdInWorkspace: vi.fn() }))
vi.mock('@server/domain/candidateTests/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/candidateTests/candidateTestRepository.js')>(
    '@server/domain/candidateTests/candidateTestRepository.js',
  )
  return {
    findById: vi.fn(async () => ({ _id: 'cand-1', applicationId: 'app-1' })),
    hardDelete: (...a: unknown[]) => cand.hardDelete(...a),
    softDelete: (...a: unknown[]) => cand.softDelete(...a),
    hardDeleteAllForApp: (...a: unknown[]) => cand.hardDeleteAllForApp(...a),
    // The real error class, so the route's `instanceof` check is the real one.
    CandidateInUseError: actual.CandidateInUseError,
    CANDIDATE_TEST_TAGS: [],
  }
})

const { CandidateInUseError } = await import('@server/domain/candidateTests/candidateTestRepository.js')
const applicationsRouter = (await import('@server/routes/applications.js')).default

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  cand.hardDelete.mockReset().mockResolvedValue(undefined)
  cand.softDelete.mockReset().mockResolvedValue(undefined)
  cand.hardDeleteAllForApp.mockReset().mockResolvedValue({ deleted: 28, kept: 9 })
  workspaceRole = 'admin'
  apps.findOneByIdInWorkspace.mockReset().mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
  const app = express()
  app.use(express.json())
  app.use('/api/workspaces/:wid/applications', (req, _res, next) => {
    ;(req as Request & { workspaceId?: string }).workspaceId = String(req.params.wid)
    req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
    req.workspaceRole = workspaceRole
    next()
  }, applicationsRouter)
  server = createServer(app)
  await new Promise<void>(r => server.listen(0, r))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces/ws-1/applications`
})
afterEach(async () => {
  await new Promise<void>(r => server.close(() => r()))
})

describe('DELETE /:id/candidates/:candidateId', () => {
  it('answers 409 with a plain explanation when tests were built from the suggestion', async () => {
    cand.hardDelete.mockRejectedValue(new CandidateInUseError('cand-1'))
    const res = await fetch(`${baseUrl}/app-1/candidates/cand-1?hard=true`, { method: 'DELETE' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      code: 'candidate-in-use',
      error: 'Tests were built from this proposed test. Archive it instead, so its tests stay linked to it.',
    })
  })

  it('deletes a suggestion no test uses', async () => {
    const res = await fetch(`${baseUrl}/app-1/candidates/cand-1?hard=true`, { method: 'DELETE' })
    expect(res.status).toBe(204)
    expect(cand.hardDelete).toHaveBeenCalledWith('cand-1')
  })

  it('archives without the in-use check', async () => {
    const res = await fetch(`${baseUrl}/app-1/candidates/cand-1`, { method: 'DELETE' })
    expect(res.status).toBe(204)
    expect(cand.softDelete).toHaveBeenCalledWith('cand-1')
    expect(cand.hardDelete).not.toHaveBeenCalled()
  })
})

describe('DELETE /:id/candidates', () => {
  it('deletes every suggestion of the app and reports how many were kept', async () => {
    const res = await fetch(`${baseUrl}/app-1/candidates`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ deleted: 28, kept: 9 })
    expect(apps.findOneByIdInWorkspace).toHaveBeenCalledWith('app-1', 'ws-1')
    expect(cand.hardDeleteAllForApp).toHaveBeenCalledWith('app-1')
  })

  it('answers 403 and deletes nothing for a role that cannot change apps', async () => {
    workspaceRole = 'reviewer'
    const res = await fetch(`${baseUrl}/app-1/candidates`, { method: 'DELETE' })
    expect(res.status).toBe(403)
    expect(cand.hardDeleteAllForApp).not.toHaveBeenCalled()
  })

  it('answers 404 and deletes nothing for an app outside the workspace', async () => {
    apps.findOneByIdInWorkspace.mockResolvedValue(null)
    const res = await fetch(`${baseUrl}/app-9/candidates`, { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(cand.hardDeleteAllForApp).not.toHaveBeenCalled()
  })
})
