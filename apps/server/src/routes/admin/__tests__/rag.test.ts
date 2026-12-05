/**
 * /api/admin/rag route integration. Mocks every retrieval +
 * repo + audit + auth dependency at the module boundary so the test
 * exercises the request/response shapes, validation, parallel
 * retriever wiring, and audit-row firing without touching Mongo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findVariantById: vi.fn<(...a: unknown[]) => unknown>(),
  findApplicationById: vi.fn<(...a: unknown[]) => unknown>(),
  getWorkspaceByIdIncludingDeleted: vi.fn<(...a: unknown[]) => unknown>(),
  findActiveForVariant: vi.fn<(...a: unknown[]) => unknown>(),
  denseQuery: vi.fn<(...a: unknown[]) => unknown>(),
  lexicalQuery: vi.fn<(...a: unknown[]) => unknown>(),
  rrfFuse: vi.fn<(...a: unknown[]) => unknown>(),
  resolveRetrieverKind: vi.fn<(...a: unknown[]) => unknown>().mockReturnValue('hybrid'),
  resolveRetrievalMode: vi.fn<(...a: unknown[]) => unknown>().mockReturnValue('topk'),
  findForFilter: vi.fn<(...a: unknown[]) => unknown>(),
  audited: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
}))

vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findById: (...a: unknown[]) => hoisted.findVariantById(...a),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findById: (...a: unknown[]) => hoisted.findApplicationById(...a),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getWorkspaceByIdIncludingDeleted: (...a: unknown[]) =>
    hoisted.getWorkspaceByIdIncludingDeleted(...a),
}))
vi.mock('@server/domain/hints/hintRepository.js', () => ({
  findActiveForVariant: (...a: unknown[]) => hoisted.findActiveForVariant(...a),
}))

// Mock the factory so it returns retriever stubs whose `query` is a
// per-kind hoisted spy. The route only fetches dense + lexical via
// the factory — hybrid is computed locally via the mocked
// `rrfFuse` to avoid running dense twice.
vi.mock('@server/domain/hints/retrieval/retrieverFactory.js', () => ({
  getHintRetriever: (opts: { kind: 'dense' | 'lexical' | 'hybrid' }) => {
    if (opts.kind === 'dense') return { query: (...a: unknown[]) => hoisted.denseQuery(...a) }
    if (opts.kind === 'lexical') return { query: (...a: unknown[]) => hoisted.lexicalQuery(...a) }
    throw new Error(`unexpected kind: ${opts.kind}`)
  },
  // For GET /config — returns the env-resolved retriever kind.
  resolveRetrieverKind: (...a: unknown[]) => hoisted.resolveRetrieverKind(...a),
}))

// For GET /config — returns the env-resolved retrieval mode.
vi.mock('@server/domain/hints/retrieval/mode.js', () => ({
  resolveRetrievalMode: (...a: unknown[]) => hoisted.resolveRetrievalMode(...a),
}))

// `rrfFuse` is the extracted fusion helper that hybrid + the
// inspector both use. Mocked here so the route test doesn't have to
// double as a fusion-arithmetic test (fusion math has its own
// coverage in HybridHintRetriever.test.ts).
vi.mock('@server/domain/hints/retrieval/HybridHintRetriever.js', () => ({
  rrfFuse: (...a: unknown[]) => hoisted.rrfFuse(...a),
}))

// Identity expansion for the test — the route's `buildHintQueryText`
// call is exercised via the real helper, but stubbing here keeps the
// expanded-query assertion simple (input === output for one
// unlabeled line).
vi.mock('@server/domain/hints/retrieval/queryBuilder.js', () => ({
  buildHintQueryText: (opts: { lines: Array<{ value?: string }> }) =>
    opts.lines.map((l) => l.value).filter(Boolean).join(' '),
}))

vi.mock('@server/infrastructure/bi/hintRetrievalRepository.js', () => ({
  getHintRetrievalRepository: () => ({
    findForFilter: (...a: unknown[]) => hoisted.findForFilter(...a),
  }),
}))

vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditedAction: (opts: unknown, fn: () => Promise<unknown>, _captureAfter?: unknown) =>
    hoisted.audited(opts).then(() => fn()),
  AUDIT_ACTIONS: { rag: { inspector_query: 'rag.inspector_query' } },
  AUDIT_TARGET_TYPES: { variant: 'variant' },
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    ;(req as unknown as { user: { id: string; email: string; name: string } }).user = {
      id: 'admin-1',
      email: 'admin@example.com',
      name: 'Admin',
    }
    next()
  }
  return { requireSession: passthrough, requireSuperadmin: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/admin/rag.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/rag', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/admin/rag`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

const SAMPLE_VARIANT = {
  _id: 'v-1',
  name: 'g2x-staging',
  applicationId: 'a-1',
  workspaceId: 'w-1',
}

const SAMPLE_APP = { _id: 'a-1', name: 'g2x.staging.gov' }
const SAMPLE_WORKSPACE = { _id: 'w-1', name: 'acme-internal' }

const SAMPLE_HINT_A = {
  _id: 'h-a',
  pattern: 'use getByRole for results list',
  antipattern: 'getByText alone',
  category: 'selector',
  sourceRunId: 'r-1',
  confirmationCount: 42,
}
const SAMPLE_HINT_B = {
  _id: 'h-b',
  pattern: 'await data-loaded before count',
  antipattern: 'count without wait',
  category: 'timing',
  sourceRunId: 'r-2',
  confirmationCount: 17,
}

beforeEach(async () => {
  hoisted.findVariantById.mockReset()
  hoisted.findApplicationById.mockReset()
  hoisted.getWorkspaceByIdIncludingDeleted.mockReset()
  hoisted.findActiveForVariant.mockReset()
  hoisted.denseQuery.mockReset()
  hoisted.lexicalQuery.mockReset()
  hoisted.rrfFuse.mockReset()
  // Restore the resolver defaults each test (the hoisted construction
  // installs initial returnValues but they're cleared by mockReset);
  // explicit defaults here so the /config tests don't depend on
  // test order.
  hoisted.resolveRetrieverKind.mockReset().mockReturnValue('hybrid')
  hoisted.resolveRetrievalMode.mockReset().mockReturnValue('topk')
  hoisted.findForFilter.mockReset()
  hoisted.audited.mockReset().mockResolvedValue(undefined)
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /api/admin/rag/config', () => {
  it('returns the env-resolved mode + retriever', async () => {
    hoisted.resolveRetrievalMode.mockReturnValue('dual')
    hoisted.resolveRetrieverKind.mockReturnValue('hybrid')

    const res = await fetch(`${url}/config`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { mode: string; retriever: string }
    expect(body).toEqual({ mode: 'dual', retriever: 'hybrid' })
  })

  it('reflects whatever the resolvers return on subsequent calls (fresh-on-load contract)', async () => {
    // First call — top-K only.
    hoisted.resolveRetrievalMode.mockReturnValueOnce('topk')
    hoisted.resolveRetrieverKind.mockReturnValueOnce('hybrid')
    let res = await fetch(`${url}/config`)
    expect(await res.json()).toEqual({ mode: 'topk', retriever: 'hybrid' })

    // Second call — operator just rotated env to enable RAG, page refreshes.
    hoisted.resolveRetrievalMode.mockReturnValueOnce('rag')
    hoisted.resolveRetrieverKind.mockReturnValueOnce('dense')
    res = await fetch(`${url}/config`)
    expect(await res.json()).toEqual({ mode: 'rag', retriever: 'dense' })
  })
})

describe('POST /api/admin/rag/query', () => {
  it('returns 200 with all four columns and resolved variant info on the happy path', async () => {
    hoisted.findVariantById.mockResolvedValue(SAMPLE_VARIANT)
    hoisted.findApplicationById.mockResolvedValue(SAMPLE_APP)
    hoisted.getWorkspaceByIdIncludingDeleted.mockResolvedValue(SAMPLE_WORKSPACE)
    hoisted.findActiveForVariant.mockResolvedValue([SAMPLE_HINT_A, SAMPLE_HINT_B])
    hoisted.denseQuery.mockResolvedValue([
      { hint: SAMPLE_HINT_A, denseScore: 0.91, lexicalScore: null, finalScore: 0.91, rank: 1 },
    ])
    hoisted.lexicalQuery.mockResolvedValue([
      { hint: SAMPLE_HINT_B, lexicalScore: 12.4, finalScore: 12.4, rank: 1 },
    ])
    // The route now computes hybrid via the extracted `rrfFuse`
    // helper (mocked here). Returning a hint that appears in dense
    // confirms the contribution-chip lookup is wired correctly.
    hoisted.rrfFuse.mockReturnValue([
      {
        hint: SAMPLE_HINT_A,
        denseScore: 0.91,
        lexicalScore: null,
        finalScore: 0.031,
        rank: 1,
      },
    ])

    const res = await fetch(`${url}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        agentKind: 'generator',
        queryText: 'search returns relevant results',
        k: 10,
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      variant: { id: string; name: string; applicationName?: string; workspaceName?: string }
      expandedQuery: string
      results: {
        topk: Array<{ scoreLabel: string; scoreValue: number; rank: number }>
        dense: Array<{ scoreLabel: string; scoreValue: number }>
        lexical: Array<{ scoreLabel: string; scoreValue: number }>
        hybrid: Array<{
          scoreLabel: string
          scoreValue: number
          denseContribution?: { score?: number; rank?: number }
          lexicalContribution?: { score?: number; rank?: number }
        }>
      }
    }
    expect(body.variant.name).toBe('g2x-staging')
    expect(body.variant.applicationName).toBe('g2x.staging.gov')
    expect(body.variant.workspaceName).toBe('acme-internal')
    expect(body.expandedQuery).toBe('search returns relevant results')
    expect(body.results.topk).toHaveLength(2)
    expect(body.results.topk[0]!.scoreLabel).toBe('confirms')
    expect(body.results.topk[0]!.scoreValue).toBe(42)
    expect(body.results.topk[0]!.rank).toBe(1)
    expect(body.results.dense[0]!.scoreLabel).toBe('cosine')
    expect(body.results.dense[0]!.scoreValue).toBe(0.91)
    expect(body.results.lexical[0]!.scoreLabel).toBe('textScore')
    expect(body.results.lexical[0]!.scoreValue).toBe(12.4)
    expect(body.results.hybrid[0]!.scoreLabel).toBe('rrf')
    expect(body.results.hybrid[0]!.scoreValue).toBe(0.031)
    // Hybrid hit appears in dense; should carry dense contribution.
    expect(body.results.hybrid[0]!.denseContribution?.score).toBe(0.91)
    expect(body.results.hybrid[0]!.denseContribution?.rank).toBe(1)
    // Same hit NOT in lexical (lexical returned a different hint);
    // contribution exists but score is undefined.
    expect(body.results.hybrid[0]!.lexicalContribution?.score).toBeUndefined()
  })

  it('audits the inspector query against the variant target', async () => {
    hoisted.findVariantById.mockResolvedValue(SAMPLE_VARIANT)
    hoisted.findApplicationById.mockResolvedValue(SAMPLE_APP)
    hoisted.getWorkspaceByIdIncludingDeleted.mockResolvedValue(SAMPLE_WORKSPACE)
    hoisted.findActiveForVariant.mockResolvedValue([])
    hoisted.denseQuery.mockResolvedValue([])
    hoisted.lexicalQuery.mockResolvedValue([])
    hoisted.rrfFuse.mockReturnValue([])

    await fetch(`${url}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', agentKind: 'healer', queryText: 'hi' }),
    })

    expect(hoisted.audited).toHaveBeenCalledTimes(1)
    const opts = hoisted.audited.mock.calls[0]![0] as {
      action: string
      targetType: string
      targetId: string
      meta: Record<string, unknown>
    }
    expect(opts.action).toBe('rag.inspector_query')
    expect(opts.targetType).toBe('variant')
    expect(opts.targetId).toBe('v-1')
    expect(opts.meta.agentKind).toBe('healer')
    expect(opts.meta.queryText).toBe('hi')
  })

  it('returns 404 when the variant is missing', async () => {
    hoisted.findVariantById.mockResolvedValue(null)

    const res = await fetch(`${url}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-missing', agentKind: 'generator', queryText: 'q' }),
    })
    expect(res.status).toBe(404)
    // None of the retrievers should have been called — the variant
    // check is the gate.
    expect(hoisted.denseQuery).not.toHaveBeenCalled()
    expect(hoisted.lexicalQuery).not.toHaveBeenCalled()
    expect(hoisted.rrfFuse).not.toHaveBeenCalled()
  })

  it('returns 400 when agentKind is invalid', async () => {
    const res = await fetch(`${url}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', agentKind: 'planner', queryText: 'q' }),
    })
    expect(res.status).toBe(400)
  })

  it('returns 400 when queryText is empty', async () => {
    const res = await fetch(`${url}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', agentKind: 'generator', queryText: '  ' }),
    })
    expect(res.status).toBe(400)
  })

  it('calls dense exactly once and over-fetches lexical by 4× for fusion', async () => {
    // Running the hybrid retriever
    // standalone would re-embed the query (dense runs twice per inspector
    // call). The route now computes hybrid locally via `rrfFuse`, so
    // dense fires once. Lexical is over-fetched (k * 4) so the fusion
    // sees the same candidate pool size hybrid would have, AND the
    // contribution-chip lookup map covers hits hybrid surfaces from
    // lexical rank > k.
    hoisted.findVariantById.mockResolvedValue(SAMPLE_VARIANT)
    hoisted.findApplicationById.mockResolvedValue(SAMPLE_APP)
    hoisted.getWorkspaceByIdIncludingDeleted.mockResolvedValue(SAMPLE_WORKSPACE)
    hoisted.findActiveForVariant.mockResolvedValue([])
    hoisted.denseQuery.mockResolvedValue([])
    hoisted.lexicalQuery.mockResolvedValue([])
    hoisted.rrfFuse.mockReturnValue([])

    await fetch(`${url}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        agentKind: 'generator',
        queryText: 'q',
        k: 10,
      }),
    })

    expect(hoisted.denseQuery).toHaveBeenCalledTimes(1)
    expect(hoisted.denseQuery).toHaveBeenCalledWith(
      expect.objectContaining({ variantId: 'v-1', k: 10 }),
    )
    expect(hoisted.lexicalQuery).toHaveBeenCalledTimes(1)
    expect(hoisted.lexicalQuery).toHaveBeenCalledWith(
      expect.objectContaining({ variantId: 'v-1', k: 40 }),
    )
    // rrfFuse called once with (dense, overfetched-lexical, displayK).
    expect(hoisted.rrfFuse).toHaveBeenCalledTimes(1)
    const fuseArgs = hoisted.rrfFuse.mock.calls[0]!
    expect(fuseArgs[2]).toBe(10)
  })

  it('returns 400 when k exceeds the max', async () => {
    const res = await fetch(`${url}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        variantId: 'v-1',
        agentKind: 'generator',
        queryText: 'q',
        k: 999,
      }),
    })
    expect(res.status).toBe(400)
  })
})

describe('GET /api/admin/rag/sample-queries', () => {
  it('returns the recent samples in the compact picker shape', async () => {
    hoisted.findForFilter.mockResolvedValue([
      {
        _id: 'hr-1',
        variantId: 'v-1',
        agentPhase: 'generator',
        queryText: 'search returns relevant results',
        runId: 'r-100',
        createdAt: new Date('2026-05-17T10:00:00Z'),
        ragIds: ['h-a', 'h-b'],
        topkIds: ['h-c'],
      },
      {
        _id: 'hr-2',
        variantId: 'v-1',
        agentPhase: 'healer',
        queryText: 'login button click missing',
        runId: 'r-101',
        createdAt: new Date('2026-05-17T11:00:00Z'),
        ragIds: [],
        topkIds: ['h-d'],
      },
    ])

    const res = await fetch(`${url}/sample-queries?variantId=v-1&limit=20`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      samples: Array<{
        id: string
        variantId: string
        agentPhase: string
        queryText: string
        runId: string
        ragHitCount: number
        topkHitCount: number
      }>
    }
    expect(body.samples).toHaveLength(2)
    expect(body.samples[0]!.queryText).toBe('search returns relevant results')
    expect(body.samples[0]!.ragHitCount).toBe(2)
    expect(body.samples[0]!.topkHitCount).toBe(1)
    expect(body.samples[1]!.agentPhase).toBe('healer')
  })

  it('forwards optional filters to the repo', async () => {
    hoisted.findForFilter.mockResolvedValue([])

    await fetch(`${url}/sample-queries?variantId=v-xyz&agentPhase=healer&limit=5`)

    expect(hoisted.findForFilter).toHaveBeenCalledWith(
      expect.objectContaining({ variantId: 'v-xyz', agentPhase: 'healer', limit: 5 }),
    )
  })

  it('returns 400 for unknown agentPhase', async () => {
    const res = await fetch(`${url}/sample-queries?agentPhase=planner`)
    expect(res.status).toBe(400)
    expect(hoisted.findForFilter).not.toHaveBeenCalled()
  })

  it('returns 400 when limit is out of range', async () => {
    const res = await fetch(`${url}/sample-queries?limit=999`)
    expect(res.status).toBe(400)
    expect(hoisted.findForFilter).not.toHaveBeenCalled()
  })
})
