/**
 * Re-reading a reference document, plain or "Read the rest".
 *
 * A plain re-read deletes the document's unused proposed tests and
 * forgets any read progress, so the read starts from the first part.
 * `continue: true` carries on a read that stopped part-way: nothing is
 * deleted and the progress is kept, so finished rounds are not paid for
 * twice.
 */
import express, { type Express, type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission:
    () => (req: Request, _res: ExpressResponse, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
      ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-default' }
      next()
    },
}))

const state = vi.hoisted(() => ({
  findOneByIdInWorkspace: vi.fn(),
  clearReferenceDocReadProgress: vi.fn(),
  clearProposedForReferenceDoc: vi.fn(),
  clearProposedForApplication: vi.fn(),
  enqueueProposerForReferenceDoc: vi.fn(),
  isReferenceDocBeingRead: vi.fn(),
  confirmReferenceDocParts: vi.fn(),
  archiveProposedForParts: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  listByWorkspace: vi.fn(),
  findOneByIdInWorkspace: state.findOneByIdInWorkspace,
  clearReferenceDocReadProgress: state.clearReferenceDocReadProgress,
  confirmReferenceDocParts: state.confirmReferenceDocParts,
  isDocumentKind: (v: unknown) => v === 'requirements' || v === 'defects' || v === 'reference',
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({ initOnAppCreate: vi.fn() }))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))
vi.mock('@server/application/candidateProposer/index.js', () => ({
  enqueueProposerForReferenceDoc: state.enqueueProposerForReferenceDoc,
  isReferenceDocBeingRead: state.isReferenceDocBeingRead,
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  clearProposedForReferenceDoc: state.clearProposedForReferenceDoc,
  clearProposedForApplication: state.clearProposedForApplication,
  archiveProposedForParts: state.archiveProposedForParts,
  CANDIDATE_TEST_TAGS: [],
}))

const applicationsRouter = (await import('@server/routes/applications.js')).default

let server: ReturnType<typeof createServer>
let baseUrl: string

function mountApp(): Express {
  const app: Express = express()
  app.use(express.json())
  app.use(
    '/api/workspaces/:wid/applications',
    (req, _res, next) => {
      ;(req as Request & { workspaceId?: string }).workspaceId = String(req.params.wid)
      next()
    },
    applicationsRouter,
  )
  return app
}

beforeEach(async () => {
  Object.values(state).forEach(m => m.mockReset())
  state.findOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1', referenceDocs: [{ id: 'doc-1' }, { id: 'doc-2' }] })
  state.isReferenceDocBeingRead.mockResolvedValue(false)
  state.clearProposedForApplication.mockResolvedValue({ deleted: 5, kept: 0 })
  state.clearProposedForReferenceDoc.mockResolvedValue({ deleted: 3, kept: 1 })
  state.enqueueProposerForReferenceDoc.mockResolvedValue({ kind: 'enqueued' })
  await new Promise<void>((resolve) => {
    server = createServer(mountApp())
    server.listen(0, () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function rePropose(body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/reference-docs/doc-1/re-propose`, {
    method: 'POST',
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
}

describe('POST re-propose', () => {
  it('a plain re-read deletes unused proposed tests and starts from the first part', async () => {
    const res = await rePropose()
    expect(res.status).toBe(202)
    expect(state.clearProposedForReferenceDoc).toHaveBeenCalledWith('app-1', 'doc-1')
    expect(state.clearReferenceDocReadProgress).toHaveBeenCalledWith('app-1', 'doc-1')
    expect(state.enqueueProposerForReferenceDoc).toHaveBeenCalledTimes(1)
    expect(await res.json()).toMatchObject({ deletedExisting: 3 })
  })

  it('refuses to start over while the document is being read, deleting nothing', async () => {
    state.isReferenceDocBeingRead.mockResolvedValue(true)
    const res = await rePropose()
    expect(res.status).toBe(409)
    expect(state.clearProposedForReferenceDoc).not.toHaveBeenCalled()
    expect(state.clearReferenceDocReadProgress).not.toHaveBeenCalled()
    expect(state.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })

  it('"Read the rest" deletes nothing and keeps the progress', async () => {
    const res = await rePropose({ continue: true })
    expect(res.status).toBe(202)
    expect(state.clearProposedForReferenceDoc).not.toHaveBeenCalled()
    expect(state.clearReferenceDocReadProgress).not.toHaveBeenCalled()
    expect(state.enqueueProposerForReferenceDoc).toHaveBeenCalledTimes(1)
    expect(await res.json()).toMatchObject({ deletedExisting: 0 })
  })
})

describe('POST re-propose-all', () => {
  const reProposeAll = () => fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/candidates/re-propose-all`, { method: 'POST' })

  it('clears the read progress of every document before starting each one over', async () => {
    const res = await reProposeAll()
    expect(res.status).toBe(202)
    expect(state.clearReferenceDocReadProgress.mock.calls).toEqual([['app-1', 'doc-1'], ['app-1', 'doc-2']])
    expect(state.enqueueProposerForReferenceDoc).toHaveBeenCalledTimes(2)
  })

  it('refuses while any document is being read, deleting nothing', async () => {
    state.isReferenceDocBeingRead.mockImplementation(async (_a: string, docId: string) => docId === 'doc-2')
    const res = await reProposeAll()
    expect(res.status).toBe(409)
    expect(state.clearProposedForApplication).not.toHaveBeenCalled()
    expect(state.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
  })
})

describe('POST confirm-parts', () => {
  const confirm = (body: unknown) => fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/reference-docs/doc-1/confirm-parts`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })

  it('confirms the kept parts and archives the tests of the unticked ones', async () => {
    state.confirmReferenceDocParts.mockResolvedValue({ kind: 'confirmed', excludedPartIds: ['p2'] })
    state.archiveProposedForParts.mockResolvedValue(3)
    const res = await confirm({ keptPartIds: ['p1', 'p3'], partsContentHash: 'h1' })
    expect(res.status).toBe(200)
    expect(state.confirmReferenceDocParts).toHaveBeenCalledWith('app-1', 'doc-1', ['p1', 'p3'], 'h1', undefined)
    expect(state.archiveProposedForParts).toHaveBeenCalledWith('app-1', 'doc-1', ['p2'])
    expect(await res.json()).toEqual({ kept: 2, excluded: 1, archived: 3 })
  })

  it('refuses while the document is being read, changing nothing', async () => {
    state.isReferenceDocBeingRead.mockResolvedValue(true)
    expect((await confirm({ keptPartIds: ['p1'], partsContentHash: 'h1' })).status).toBe(409)
    expect(state.confirmReferenceDocParts).not.toHaveBeenCalled()
    expect(state.archiveProposedForParts).not.toHaveBeenCalled()
  })

  it('refuses a review of a list that has since changed, archiving nothing', async () => {
    state.confirmReferenceDocParts.mockResolvedValue({ kind: 'text-changed' })
    expect((await confirm({ keptPartIds: ['p1'], partsContentHash: 'old' })).status).toBe(409)
    expect(state.archiveProposedForParts).not.toHaveBeenCalled()
  })

  it('passes the type picked in the same review to the confirm', async () => {
    state.confirmReferenceDocParts.mockResolvedValue({ kind: 'confirmed', excludedPartIds: [] })
    state.archiveProposedForParts.mockResolvedValue(0)
    expect((await confirm({ keptPartIds: ['p1'], partsContentHash: 'h1', kind: 'reference' })).status).toBe(200)
    expect(state.confirmReferenceDocParts).toHaveBeenCalledWith('app-1', 'doc-1', ['p1'], 'h1', 'reference')
  })

  it('refuses an unknown type, saving nothing', async () => {
    expect((await confirm({ keptPartIds: ['p1'], partsContentHash: 'h1', kind: 'notes' })).status).toBe(400)
    expect(state.confirmReferenceDocParts).not.toHaveBeenCalled()
  })

  it('refuses a request without the parts to keep or the reviewed list', async () => {
    expect((await confirm({ keptPartIds: ['p1'] })).status).toBe(400)
    expect((await confirm({ partsContentHash: 'h1' })).status).toBe(400)
  })
})
