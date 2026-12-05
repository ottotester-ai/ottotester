/**
 * Route tests for what a reference document counts as:
 *   PATCH /:id/reference-docs/:docId  with `kind`
 *   GET   /:id                        attaches `effectiveKind` + `kindSource`
 *
 * The repository writers and the proposer enqueue are stubbed so each test
 * pins the HTTP contract without a database. `effectiveDocumentKind` and
 * `isDocumentKind` stay real: they are the rule under test, and the route
 * must not carry a copy of it.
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
  setReferenceDocKind: vi.fn(),
  setReferenceDocProposerIntents: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/applications/applicationRepository.js')
  >('@server/domain/applications/applicationRepository.js')
  return {
    ...actual,
    findOneByIdInWorkspace: repoState.findOneByIdInWorkspace,
    setReferenceDocKind: repoState.setReferenceDocKind,
    setReferenceDocProposerIntents: repoState.setReferenceDocProposerIntents,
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
  cascadeReferenceDocDelete: vi.fn(),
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

const DOC_URL = () => `${baseUrl}/api/workspaces/ws-1/applications/app-1/reference-docs/doc-1`
const patch = (body: unknown) =>
  fetch(DOC_URL(), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

function appWithDocs(docs: Array<Record<string, unknown>>) {
  const json = { _id: 'app-1', workspaceId: 'ws-1', name: 'App', referenceDocs: docs }
  return { ...json, toJSON: () => json }
}

beforeEach(async () => {
  Object.values(repoState).forEach(m => m.mockReset())
  Object.values(candidateState).forEach(m => m.mockReset())
  proposerState.enqueueProposerForReferenceDoc.mockReset()
  repoState.setReferenceDocKind.mockResolvedValue({ kind: 'ok' })
  repoState.setReferenceDocProposerIntents.mockResolvedValue({ kind: 'ok' })
  repoState.findOneByIdInWorkspace.mockResolvedValue(appWithDocs([]))
  candidateState.countForApplication.mockResolvedValue(0)
  candidateState.countCandidatesByReferenceDoc.mockResolvedValue(new Map())
  await new Promise<void>((resolve) => {
    server = createServer(mountApp())
    server.listen(0, () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('PATCH /:id/reference-docs/:docId — what the document counts as', () => {
  it('saves a valid kind as the user\'s choice', async () => {
    const res = await patch({ kind: 'requirements' })
    expect(res.status).toBe(200)
    expect(repoState.setReferenceDocKind).toHaveBeenCalledWith('app-1', 'ws-1', 'doc-1', 'requirements')
    // Only the kind was sent, so the kinds-of-tests setting is untouched.
    expect(repoState.setReferenceDocProposerIntents).not.toHaveBeenCalled()
  })

  it('queues no read and leaves the document\'s test ideas alone', async () => {
    await patch({ kind: 'defects' })
    expect(proposerState.enqueueProposerForReferenceDoc).not.toHaveBeenCalled()
    expect(candidateState.clearProposedForReferenceDoc).not.toHaveBeenCalled()
  })

  it('answers 400 for a kind outside the three and writes nothing', async () => {
    for (const kind of ['sideways', '', null, 3, ['requirements']]) {
      const res = await patch({ kind })
      expect(res.status, JSON.stringify(kind)).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe('Pick Requirements, Defects or Reference.')
    }
    expect(repoState.setReferenceDocKind).not.toHaveBeenCalled()
  })

  it('checks both fields before writing either', async () => {
    const res = await patch({ kind: 'requirements', proposerIntents: [] })
    expect(res.status).toBe(400)
    expect(repoState.setReferenceDocKind).not.toHaveBeenCalled()
    expect(repoState.setReferenceDocProposerIntents).not.toHaveBeenCalled()
  })

  it('saves both when both are sent', async () => {
    const res = await patch({ kind: 'reference', proposerIntents: ['negative'] })
    expect(res.status).toBe(200)
    expect(repoState.setReferenceDocKind).toHaveBeenCalledWith('app-1', 'ws-1', 'doc-1', 'reference')
    expect(repoState.setReferenceDocProposerIntents).toHaveBeenCalledWith('app-1', 'ws-1', 'doc-1', ['negative'])
  })

  it('answers 400 for the kinds of test of a document of existing tests, and writes no kind sent with them', async () => {
    repoState.setReferenceDocProposerIntents.mockResolvedValue({ kind: 'existing-tests' })
    for (const body of [{ proposerIntents: ['negative'] }, { proposerIntents: null }, { kind: 'requirements', proposerIntents: ['negative'] }]) {
      const res = await patch(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(((await res.json()) as { error: string }).error)
        .toBe('Existing tests have no kinds to choose. Each one is proposed as your team wrote it.')
    }
    expect(repoState.setReferenceDocKind).not.toHaveBeenCalled()
  })

  it('answers 400 when the body names neither field', async () => {
    const res = await patch({ name: 'x' })
    expect(res.status).toBe(400)
  })

  it('answers 404 when the document is not there', async () => {
    repoState.setReferenceDocKind.mockResolvedValue({ kind: 'not-found' })
    const res = await patch({ kind: 'requirements' })
    expect(res.status).toBe(404)
  })
})

describe('GET /:id — what each document counts as', () => {
  it('attaches the resolved kind and who decided it', async () => {
    repoState.findOneByIdInWorkspace.mockResolvedValue(appWithDocs([
      { id: 'mine', kind: 'defects', suggestedKind: 'reference' },
      { id: 'suggested', suggestedKind: 'requirements', suggestedKindReason: 'a spec' },
      { id: 'old' },
    ]))
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { referenceDocs: Array<Record<string, unknown>> }
    const byId = Object.fromEntries(body.referenceDocs.map(d => [d.id, d]))
    expect(byId.mine).toMatchObject({ effectiveKind: 'defects', kindSource: 'user' })
    expect(byId.suggested).toMatchObject({ effectiveKind: 'requirements', kindSource: 'suggested' })
    expect(byId.old).toMatchObject({ effectiveKind: 'reference', kindSource: 'none' })
  })
})
