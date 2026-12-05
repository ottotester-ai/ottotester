/**
 * Route test: adding or editing a proposed test so it matches one the app
 * already has is refused with a 409 and a plain explanation, and an
 * unexpected failure answers without the error's own text.
 *
 * The repository decides "duplicate" (and is tested against real Mongo in
 * `userCandidateDuplicate.integration.test.ts`). This pins the HTTP side:
 * the real `CandidateDuplicateError` maps to 409 with the message the
 * dialog shows, the 500 carries only the route's own words, and the
 * routes' 400 and 404 answers are as before.
 */
import express, { type Request } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/auth/middleware.js')>(
    '@server/infrastructure/auth/middleware.js',
  )
  return { requireWorkspacePermission: actual.requireWorkspacePermission }
})
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findOneByIdInWorkspace: (...a: unknown[]) => apps.findOneByIdInWorkspace(...a),
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({ initOnAppCreate: vi.fn() }))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))
vi.mock('@server/application/candidateProposer/index.js', () => ({ enqueueProposerForReferenceDoc: vi.fn() }))

const cand = vi.hoisted(() => ({ createUserCandidate: vi.fn(), updateCandidate: vi.fn(), findById: vi.fn() }))
const apps = vi.hoisted(() => ({ findOneByIdInWorkspace: vi.fn() }))
vi.mock('@server/domain/candidateTests/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/candidateTests/candidateTestRepository.js')>(
    '@server/domain/candidateTests/candidateTestRepository.js',
  )
  return {
    createUserCandidate: (...a: unknown[]) => cand.createUserCandidate(...a),
    updateCandidate: (...a: unknown[]) => cand.updateCandidate(...a),
    findById: (...a: unknown[]) => cand.findById(...a),
    // The real error classes, so the route's `instanceof` checks are the real ones.
    CandidateDuplicateError: actual.CandidateDuplicateError,
    CandidateInUseError: actual.CandidateInUseError,
    CANDIDATE_TEST_TAGS: [],
  }
})

const { CandidateDuplicateError } = await import('@server/domain/candidateTests/candidateTestRepository.js')
const applicationsRouter = (await import('@server/routes/applications.js')).default

const DUPLICATE = {
  code: 'duplicate',
  error: 'This app already has a proposed test that matches this one. Change its name, description or steps, or edit the existing test. It may be under Archived.',
}
/** What the database says about a duplicate. It must never reach the dialog. */
const RAW = 'E11000 duplicate key error collection: ottotester.candidatetests index: app_contenthash_unique'

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  cand.createUserCandidate.mockReset().mockResolvedValue({ _id: 'cand-2', name: 'Checkout works' })
  cand.updateCandidate.mockReset().mockResolvedValue({ _id: 'cand-1', name: 'Checkout works' })
  cand.findById.mockReset().mockResolvedValue({ _id: 'cand-1', applicationId: 'app-1' })
  apps.findOneByIdInWorkspace.mockReset().mockResolvedValue({ _id: 'app-1', referenceDocs: [] })
  const app = express()
  app.use(express.json())
  app.use('/api/workspaces/:wid/applications', (req, _res, next) => {
    ;(req as Request & { workspaceId?: string }).workspaceId = String(req.params.wid)
    req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
    req.workspaceRole = 'admin'
    next()
  }, applicationsRouter)
  server = createServer(app)
  await new Promise<void>(r => server.listen(0, r))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces/ws-1/applications`
})
afterEach(async () => {
  await new Promise<void>(r => server.close(() => r()))
})

const send = (method: 'POST' | 'PATCH', path: string, body: unknown) =>
  fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const add = (body: unknown) => send('POST', '/app-1/candidates', body)
const edit = (body: unknown) => send('PATCH', '/app-1/candidates/cand-1', body)

describe('POST /:id/candidates', () => {
  it('answers 409 with a plain explanation when the app already has a test with this text', async () => {
    cand.createUserCandidate.mockRejectedValue(new CandidateDuplicateError({ cause: new Error(RAW) }))
    const res = await add({ name: 'Checkout works', description: 'D' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(DUPLICATE)
  })

  it('answers an unexpected failure with only the route\'s own words', async () => {
    cand.createUserCandidate.mockRejectedValue(new Error(RAW))
    const res = await add({ name: 'Checkout works', description: 'D' })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to add the test' })
  })

  it('keeps the bad-input and missing-app answers', async () => {
    const bad = await add({ name: 'Checkout works' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: 'description is required' })

    apps.findOneByIdInWorkspace.mockResolvedValue(null)
    const missing = await add({ name: 'Checkout works', description: 'D' })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'Application not found' })
    expect(cand.createUserCandidate).not.toHaveBeenCalled()
  })

  it('adds a test with new text', async () => {
    const res = await add({ name: 'Checkout works', description: 'D' })
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ _id: 'cand-2', name: 'Checkout works' })
  })
})

describe('PATCH /:id/candidates/:candidateId', () => {
  it('answers 409 with the same explanation when an edit would match another test', async () => {
    cand.updateCandidate.mockRejectedValue(new CandidateDuplicateError({ cause: new Error(RAW) }))
    const res = await edit({ name: 'Checkout works' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual(DUPLICATE)
  })

  it('answers an unexpected failure with only the route\'s own words', async () => {
    cand.updateCandidate.mockRejectedValue(new Error(RAW))
    const res = await edit({ name: 'Checkout works' })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to save the test' })
  })

  it('keeps the missing-test answer', async () => {
    cand.findById.mockResolvedValue(null)
    const res = await edit({ name: 'Checkout works' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Test not found' })
    expect(cand.updateCandidate).not.toHaveBeenCalled()
  })
})
