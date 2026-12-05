/**
 * Route tests for the Proposed tab's status read, "Add as a proposed test",
 * and Restore:
 *
 *   GET   /:id/candidates/scripted-status?variantId=
 *   POST  /:id/candidates/from-test/:testCaseId
 *   PATCH /:id/candidates/:candidateId   (active: true)
 *
 * The coverage calculation and the repositories are mocked; their rules
 * are covered by `application/testReporting/coverage/__tests__/candidateCoverage.test.ts` and
 * the real-Mongo integration tests. This file pins the HTTP wrapping: what
 * the status route reshapes, what the add route copies and links, and
 * every refusal.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
    next()
  }
  return { requirePermission: passthrough, requireWorkspacePermission: passthrough }
})

const state = vi.hoisted(() => ({
  findApp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  findVariant: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getCoverage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  findCandidate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  findOrCreate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  updateCandidate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  hardDelete: vi.fn<(...args: unknown[]) => Promise<void>>(),
  listVectors: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  findTest: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  linkToCandidate: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  findForSemanticDedup: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  dedupEnabled: vi.fn<() => boolean>(),
}))

vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => state.findApp(...args),
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findOneByIdInWorkspace: (...args: unknown[]) => state.findVariant(...args),
}))
vi.mock('@server/application/testReporting/coverage/candidateCoverage.js', () => ({
  getCandidateCoverage: (...args: unknown[]) => state.getCoverage(...args),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  findById: (...args: unknown[]) => state.findCandidate(...args),
  findOrCreateUserCandidate: (...args: unknown[]) => state.findOrCreate(...args),
  updateCandidate: (...args: unknown[]) => state.updateCandidate(...args),
  hardDelete: (...args: unknown[]) => state.hardDelete(...args),
  listActiveVectorsForApp: (...args: unknown[]) => state.listVectors(...args),
  CandidateInUseError: class CandidateInUseError extends Error {},
  CANDIDATE_TEST_TAGS: [],
}))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findById: (...args: unknown[]) => state.findTest(...args),
    linkToCandidate: (...args: unknown[]) => state.linkToCandidate(...args),
    findForSemanticDedup: (...args: unknown[]) => state.findForSemanticDedup(...args),
  },
  topCoverageMatch: (input: { vector?: number[] }) =>
    input.vector ? { name: 'Existing test', score: 0.95 } : null,
  resolveSemanticDedupEnabled: () => state.dedupEnabled(),
  resolveSemanticDedupThreshold: () => 0.9,
}))

// Modules the router imports transitively; stubbed so the import succeeds.
vi.mock('@server/infrastructure/git/appRepo.js', () => ({ initOnAppCreate: vi.fn(), resolveSlug: vi.fn() }))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))
vi.mock('@server/application/candidateProposer/index.js', () => ({ enqueueProposerForReferenceDoc: vi.fn() }))
vi.mock('@server/domain/slack/routingRules/index.js', () => ({}))
vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({}))
vi.mock('@server/domain/ci/integrations/index.js', () => ({}))
vi.mock('@server/domain/triggerRules/triggerRuleRepository.js', () => ({}))
vi.mock('@server/infrastructure/github/index.js', () => ({ isGitHubAppConfigured: vi.fn(), getInstallation: vi.fn() }))
vi.mock('@server/application/notifications/workspaceSlackChannels.js', () => ({ listWorkspaceSlackChannels: vi.fn() }))

const applicationsRouter = (await import('@server/routes/applications.js')).default

let server: ReturnType<typeof createServer> | null = null
let baseUrl = ''

beforeEach(async () => {
  for (const fn of Object.values(state)) fn.mockReset()
  state.findApp.mockResolvedValue({ _id: 'app-1', workspaceId: 'ws-1' })
  state.findVariant.mockResolvedValue({ _id: 'var-1', applicationId: 'app-1', workspaceId: 'ws-1' })
  state.dedupEnabled.mockReturnValue(false)
  state.linkToCandidate.mockResolvedValue(true)

  const app: Express = express()
  app.use(express.json())
  // The read routes carry no permission gate of their own; in production
  // the parent workspace mount sets this.
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  })
  app.use('/api/applications', applicationsRouter)
  server = createServer(app)
  await new Promise<void>(resolve => server!.listen(0, resolve))
  baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/applications`
})

afterEach(async () => {
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = null
  }
})

// ── GET scripted-status ───────────────────────────────────────────────

describe('GET /:id/candidates/scripted-status', () => {
  const coverage = {
    applicationId: 'app-1',
    variantId: 'var-1',
    totalActiveCandidates: 3,
    authoredCount: 1,
    passingCount: 1,
    authoredPct: 33,
    passingPct: 33,
    summary: { total: 3, proposed: 1, planned: 1, scripted: 0, ready: 1 },
    uncountedTestIds: ['t-loose'],
    byCandidate: [
      { candidateTestId: 'c-prop', name: 'P', source: 'proposed', status: 'proposed', state: 'no-test', links: [] },
      {
        candidateTestId: 'c-plan', name: 'Q', source: 'proposed', status: 'planned', state: 'no-test',
        links: [{ testCaseId: 't-plan', testCaseName: 'Plan' }],
      },
      {
        candidateTestId: 'c-ready', name: 'R', source: 'proposed', status: 'ready', state: 'passing',
        links: [{ testCaseId: 't-ready', testCaseName: 'Ready', testScriptId: 's1', healthStatus: 'passing' }],
      },
    ],
  }

  it('reshapes the one coverage calculation into the tab maps', async () => {
    state.getCoverage.mockResolvedValue(coverage)
    const res = await fetch(`${baseUrl}/app-1/candidates/scripted-status?variantId=var-1`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(state.getCoverage).toHaveBeenCalledWith({ workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'var-1' })
    expect(body.byCandidate).toEqual({ 'c-prop': 'proposed', 'c-plan': 'planned', 'c-ready': 'ready' })
    expect(body.linksByCandidate).toEqual({
      'c-plan': coverage.byCandidate[1].links,
      'c-ready': coverage.byCandidate[2].links,
    })
    expect(body.summary).toEqual(coverage.summary)
    // The coverage figures live on the one coverage route, not here.
    expect(body.coverage).toBeUndefined()
    expect(body.uncountedTestIds).toEqual(['t-loose'])
    expect(body.coverageByCandidate).toEqual({})
  })

  it('checks "already covered by" only for proposed suggestions', async () => {
    state.getCoverage.mockResolvedValue(coverage)
    state.dedupEnabled.mockReturnValue(true)
    state.findForSemanticDedup.mockResolvedValue([])
    state.listVectors.mockResolvedValue([
      { _id: 'c-prop', name: 'P', vector: [1] },
      { _id: 'c-ready', name: 'R', vector: [1] },
    ])
    const res = await fetch(`${baseUrl}/app-1/candidates/scripted-status?variantId=var-1`)
    const body = await res.json()
    expect(state.findForSemanticDedup).toHaveBeenCalledWith('var-1')
    expect(Object.keys(body.coverageByCandidate)).toEqual(['c-prop'])
  })

  it('404s a variant from another application before computing anything', async () => {
    state.findVariant.mockResolvedValue({ _id: 'var-1', applicationId: 'app-OTHER' })
    const res = await fetch(`${baseUrl}/app-1/candidates/scripted-status?variantId=var-1`)
    expect(res.status).toBe(404)
    expect(state.getCoverage).not.toHaveBeenCalled()
  })

  it('400s without a variant', async () => {
    const res = await fetch(`${baseUrl}/app-1/candidates/scripted-status`)
    expect(res.status).toBe(400)
  })
})

// ── POST from-test ────────────────────────────────────────────────────

function testRow(over: Record<string, unknown> = {}) {
  return {
    _id: 't-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    name: '  Search by design number  ',
    description: 'Looks up a design patent',
    intent: 'happy-path',
    type: 'test',
    mcpSteps: [
      {
        perform: 'Type "D123" in the search box',
        expect: [
          { kind: 'visible', target: 'the results list', value: true },
          { kind: 'text_contains', target: 'the first result', value: 'D123' },
        ],
      },
      { perform: '   ', expect: [] },
      { expect: [{ kind: 'url_matches', pattern: '/patent/' }] },
    ],
    ...over,
  }
}

const post = (id = 't-1') =>
  fetch(`${baseUrl}/app-1/candidates/from-test/${id}`, { method: 'POST' })

describe('POST /:id/candidates/from-test/:testCaseId', () => {
  it('creates a suggestion from the test text and links only that test', async () => {
    state.findTest.mockResolvedValue(testRow())
    state.findOrCreate.mockResolvedValue({
      outcome: 'created',
      candidate: { _id: 'c-new', name: 'Search by design number', active: true },
    })

    const res = await post()
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({
      outcome: 'created',
      candidate: { _id: 'c-new', name: 'Search by design number', active: true },
    })
    expect(state.findOrCreate).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      name: 'Search by design number',
      description: 'Looks up a design patent',
      intent: 'happy-path',
      steps: [
        {
          perform: 'Type "D123" in the search box',
          expect: [
            { kind: 'freeform', description: 'the results list is visible' },
            { kind: 'freeform', description: 'the first result contains text "D123"' },
          ],
        },
        // The empty step is dropped; a check-only step keeps its check.
        { expect: [{ kind: 'freeform', description: 'URL matches "/patent/"' }] },
      ],
      createdBy: 'u-1',
    })
    expect(state.linkToCandidate).toHaveBeenCalledTimes(1)
    expect(state.linkToCandidate).toHaveBeenCalledWith('t-1', 'c-new', undefined)
  })

  it('folds action-only steps into the next step that checks something, and keeps the actions after the last check after it', async () => {
    // A suggestion step with no check is refused on update and dropped by
    // the editor, so an action-only test step must not become one.
    state.findTest.mockResolvedValue(testRow({
      mcpSteps: [
        { perform: 'Open Quick Lookup', expect: [] },
        { perform: 'Type D123', expect: [] },
        { perform: 'Press Search', expect: [{ kind: 'visible', target: 'the results', value: true }] },
        { perform: 'Close the dialog', expect: [] },
      ],
    }))
    state.findOrCreate.mockResolvedValue({ outcome: 'created', candidate: { _id: 'c-new', name: 'x', active: true } })
    await post()
    const { steps } = state.findOrCreate.mock.calls[0]![0] as { steps: Array<{ perform?: string; expect: unknown[] }> }
    expect(steps).toEqual([
      { perform: 'Open Quick Lookup, then type D123, then press Search', expect: [{ kind: 'freeform', description: 'the results is visible' }] },
      { perform: 'Close the dialog', expect: [{ kind: 'freeform', description: 'The steps finish without an error' }] },
    ])
    expect(steps.every(s => s.expect.length > 0)).toBe(true)
  })

  it('gives a test with no checks one step that checks the steps finish', async () => {
    state.findTest.mockResolvedValue(testRow({
      mcpSteps: [{ perform: 'Open Quick Lookup', expect: [] }, { perform: 'Type D123', expect: [] }],
    }))
    state.findOrCreate.mockResolvedValue({ outcome: 'created', candidate: { _id: 'c-new', name: 'x', active: true } })
    await post()
    expect(state.findOrCreate).toHaveBeenCalledWith(expect.objectContaining({
      steps: [{
        perform: 'Open Quick Lookup, then type D123',
        expect: [{ kind: 'freeform', description: 'The steps finish without an error' }],
      }],
    }))
  })

  it('uses the name as the description when the test has none', async () => {
    state.findTest.mockResolvedValue(testRow({ description: '' }))
    state.findOrCreate.mockResolvedValue({ outcome: 'created', candidate: { _id: 'c-new', name: 'x', active: true } })
    await post()
    expect(state.findOrCreate).toHaveBeenCalledWith(expect.objectContaining({ description: 'Search by design number' }))
  })

  it('links to an existing suggestion with the same text and says so', async () => {
    state.findTest.mockResolvedValue(testRow())
    state.findOrCreate.mockResolvedValue({
      outcome: 'existing', archived: false, candidate: { _id: 'c-old', name: 'Search', active: true },
    })
    const res = await post()
    expect(res.status).toBe(200)
    expect((await res.json()).outcome).toBe('existing')
    expect(state.linkToCandidate).toHaveBeenCalledWith('t-1', 'c-old', undefined)
  })

  it('links to an archived match and reports it as archived, without restoring it', async () => {
    state.findTest.mockResolvedValue(testRow())
    state.findOrCreate.mockResolvedValue({
      outcome: 'existing', archived: true, candidate: { _id: 'c-arch', name: 'Search', active: false },
    })
    const res = await post()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      outcome: 'archived', candidate: { _id: 'c-arch', name: 'Search', active: false },
    })
    expect(state.updateCandidate).not.toHaveBeenCalled()
  })

  it('replaces a link to a suggestion that no longer exists', async () => {
    state.findTest.mockResolvedValue(testRow({ candidateTestId: 'c-deleted' }))
    state.findCandidate.mockResolvedValue(null)
    state.findOrCreate.mockResolvedValue({ outcome: 'created', candidate: { _id: 'c-new', name: 'x', active: true } })
    const res = await post()
    expect(res.status).toBe(201)
    expect(state.linkToCandidate).toHaveBeenCalledWith('t-1', 'c-new', 'c-deleted')
  })

  it('409s a test linked to a suggestion that exists, active or archived', async () => {
    for (const active of [true, false]) {
      state.findTest.mockResolvedValue(testRow({ candidateTestId: 'c-1' }))
      state.findCandidate.mockResolvedValue({ _id: 'c-1', applicationId: 'app-1', active })
      const res = await post()
      expect(res.status).toBe(409)
      expect((await res.json()).code).toBe('already-linked')
    }
    expect(state.findOrCreate).not.toHaveBeenCalled()
    expect(state.linkToCandidate).not.toHaveBeenCalled()
  })

  it('409s a sign-in helper', async () => {
    state.findTest.mockResolvedValue(testRow({ type: 'fixture' }))
    const res = await post()
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('sign-in-helper')
    expect(state.findOrCreate).not.toHaveBeenCalled()
  })

  it('409s a wording conflict and links nothing', async () => {
    state.findTest.mockResolvedValue(testRow())
    state.findOrCreate.mockResolvedValue({ outcome: 'conflict', existingId: 'c-other' })
    const res = await post()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      code: 'wording-conflict',
      error: "A different proposed test already uses this wording. Change the test's name or description, then try again.",
    })
    expect(state.linkToCandidate).not.toHaveBeenCalled()
  })

  it('409s when the test was linked elsewhere meanwhile, and takes back the suggestion it just made', async () => {
    state.findTest.mockResolvedValue(testRow())
    state.findOrCreate.mockResolvedValue({ outcome: 'created', candidate: { _id: 'c-new', name: 'x', active: true } })
    state.linkToCandidate.mockResolvedValue(false)
    state.hardDelete.mockResolvedValue(undefined)
    const res = await post()
    expect(res.status).toBe(409)
    expect(state.hardDelete).toHaveBeenCalledWith('c-new')
  })

  it('leaves a reused suggestion alone when the link loses the race', async () => {
    state.findTest.mockResolvedValue(testRow())
    state.findOrCreate.mockResolvedValue({
      outcome: 'existing', archived: false, candidate: { _id: 'c-old', name: 'x', active: true },
    })
    state.linkToCandidate.mockResolvedValue(false)
    const res = await post()
    expect(res.status).toBe(409)
    expect(state.hardDelete).not.toHaveBeenCalled()
  })

  it('404s a test from another application', async () => {
    state.findTest.mockResolvedValue(testRow({ applicationId: 'app-OTHER' }))
    const res = await post()
    expect(res.status).toBe(404)
    expect(state.findOrCreate).not.toHaveBeenCalled()
  })
})

// ── PATCH restore ─────────────────────────────────────────────────────

describe('PATCH /:id/candidates/:candidateId (Restore)', () => {
  const patch = (body: unknown) =>
    fetch(`${baseUrl}/app-1/candidates/c-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('passes active: true through to the repository', async () => {
    state.findCandidate.mockResolvedValue({ _id: 'c-1', applicationId: 'app-1', active: false })
    state.updateCandidate.mockResolvedValue({ _id: 'c-1', active: true })
    const res = await patch({ active: true })
    expect(res.status).toBe(200)
    expect(state.updateCandidate).toHaveBeenCalledWith('c-1', expect.objectContaining({ active: true }))
  })

  it('refuses active: false, which is not a second way to archive', async () => {
    state.findCandidate.mockResolvedValue({ _id: 'c-1', applicationId: 'app-1', active: true })
    const res = await patch({ active: false })
    expect(res.status).toBe(400)
    expect(state.updateCandidate).not.toHaveBeenCalled()
  })
})
