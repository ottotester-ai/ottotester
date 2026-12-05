/**
 * Route tests for deleting a reference document:
 *   DELETE /:id/reference-docs/:docId
 *
 * The order is the contract: the app and the document are checked against
 * the workspace first, then the document's proposed tests are cleaned up,
 * and only then is the document removed. A failed cleanup keeps the
 * document so a retry can finish. Repositories are stubbed; the cleanup's
 * own rules are tested against a real database beside its repository.
 */
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response as ExpressResponse,
} from 'express'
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

const repoState = vi.hoisted(() => ({
  findOneByIdInWorkspace: vi.fn(),
  pullReferenceDoc: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/applications/applicationRepository.js')
  >('@server/domain/applications/applicationRepository.js')
  return {
    ...actual,
    findOneByIdInWorkspace: repoState.findOneByIdInWorkspace,
    pullReferenceDoc: repoState.pullReferenceDoc,
  }
})

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  initOnAppCreate: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))

const proposerState = vi.hoisted(() => ({ enqueueProposerForReferenceDoc: vi.fn() }))
vi.mock('@server/application/candidateProposer/index.js', () => ({
  enqueueProposerForReferenceDoc: proposerState.enqueueProposerForReferenceDoc,
}))

const candidateState = vi.hoisted(() => ({
  cascadeReferenceDocDelete: vi.fn(),
  clearProposedForReferenceDoc: vi.fn(),
  countForApplication: vi.fn(),
  countCandidatesByReferenceDoc: vi.fn(),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  findById: vi.fn(),
  listForApplication: vi.fn(),
  countForApplication: candidateState.countForApplication,
  countCandidatesByReferenceDoc: candidateState.countCandidatesByReferenceDoc,
  createUserCandidate: vi.fn(),
  updateCandidate: vi.fn(),
  softDelete: vi.fn(),
  hardDelete: vi.fn(),
  cascadeApplicationDelete: vi.fn(),
  cascadeReferenceDocDelete: candidateState.cascadeReferenceDocDelete,
  clearProposedForReferenceDoc: candidateState.clearProposedForReferenceDoc,
  clearProposedForApplication: vi.fn(),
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

const del = (app = 'app-1', doc = 'doc-1') =>
  fetch(`${baseUrl}/api/workspaces/ws-1/applications/${app}/reference-docs/${doc}`, { method: 'DELETE' })

const APP = { _id: 'app-1', workspaceId: 'ws-1', name: 'App', referenceDocs: [{ id: 'doc-1', filename: 'spec.docx' }] }

beforeEach(async () => {
  Object.values(repoState).forEach(m => m.mockReset())
  Object.values(candidateState).forEach(m => m.mockReset())
  repoState.findOneByIdInWorkspace.mockResolvedValue(APP)
  repoState.pullReferenceDoc.mockResolvedValue('ok')
  candidateState.cascadeReferenceDocDelete.mockResolvedValue({ deleted: 0, orphaned: 0 })
  await new Promise<void>((resolve) => {
    server = createServer(mountApp())
    server.listen(0, () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('DELETE /:id/reference-docs/:docId', () => {
  it('cleans up the proposed tests for this workspace, then removes the document', async () => {
    const res = await del()
    expect(res.status).toBe(204)
    expect(candidateState.cascadeReferenceDocDelete).toHaveBeenCalledWith('app-1', 'doc-1', 'ws-1')
    expect(repoState.pullReferenceDoc).toHaveBeenCalledWith('app-1', 'ws-1', 'doc-1')
    expect(candidateState.cascadeReferenceDocDelete.mock.invocationCallOrder[0])
      .toBeLessThan(repoState.pullReferenceDoc.mock.invocationCallOrder[0]!)
  })

  it('keeps the document and answers an error when the cleanup fails', async () => {
    candidateState.cascadeReferenceDocDelete.mockRejectedValue(new Error('db down'))
    const res = await del()
    expect(res.status).toBe(500)
    expect(repoState.pullReferenceDoc).not.toHaveBeenCalled()
  })

  it('answers 404 and changes no proposed test for an app outside the workspace', async () => {
    repoState.findOneByIdInWorkspace.mockResolvedValue(null)
    const res = await del('app-elsewhere')
    expect(res.status).toBe(404)
    expect(candidateState.cascadeReferenceDocDelete).not.toHaveBeenCalled()
    expect(repoState.pullReferenceDoc).not.toHaveBeenCalled()
  })

  it('answers 404 and changes no proposed test for a document the app does not have', async () => {
    const res = await del('app-1', 'doc-missing')
    expect(res.status).toBe(404)
    expect(candidateState.cascadeReferenceDocDelete).not.toHaveBeenCalled()
  })
})
