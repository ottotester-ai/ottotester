/**
 * `fetchHintsForAgent` mode dispatch tests.
 *
 * The wrapper is the seam between agent hint-fetch sites and the
 * retrieval mode. Three modes (topk / rag / dual) plus a fail-open
 * RAG branch in dual mode — each exercised here with mocked
 * dependencies so the test runs without Mongo.
 *
 * All three modes now persist a row to the retrieval log via the
 * `hintRetrievalRepository.record` method. The tests assert the
 * shape of each persisted row to lock down the new always-write
 * semantics (and especially `ragSkipped: true` in topk mode, which
 * distinguishes "didn't try" from `ragFailed: true`).
 *
 * Mocks via `vi.mock` at file scope (hoisted) since `vi.spyOn` can't
 * redefine ESM module namespace exports — same gotcha as `embed.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@server/domain/hints/hintRepository.js', () => ({
  findActiveForVariant: vi.fn(),
  // `fetchHintsForAgent` bumps `injectedCount` for every
  // hint it returns. Stubbed here so the seam can be asserted without
  // Mongo; resolves so the best-effort wrapper sees no error.
  incrementInjectedCounts: vi.fn().mockResolvedValue(undefined),
}))

// Mock only `getHintRetriever` so the tests can stub the retriever
// without spinning up Mongo. `resolveRetrieverKind` is just an env
// reader — let the real one through so provenance.retrieverKind
// reflects what `HINT_RETRIEVER` resolves to (or its `hybrid` default).
vi.mock('@server/domain/hints/retrieval/retrieverFactory.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/hints/retrieval/retrieverFactory.js')>('@server/domain/hints/retrieval/retrieverFactory.js')
  return {
    ...actual,
    getHintRetriever: vi.fn(),
  }
})

const recordMock = vi.fn()
vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>('@server/infrastructure/bi/index.js')
  return {
    ...actual,
    getHintRetrievalRepository: () => ({
      record: recordMock,
      findForRun: vi.fn(),
      findForFilter: vi.fn(),
    }),
  }
})

import * as hintRepo from '@server/domain/hints/hintRepository.js'
import { getHintRetriever } from '@server/domain/hints/retrieval/retrieverFactory.js'
import { fetchHintsForAgent } from '@server/domain/hints/retrieval/fetchHints.js'
import type { IHint } from '@server/db/models/Hint.js'
import type { ScoredHint } from '@server/domain/hints/retrieval/types.js'

function makeHint(
  id: string,
  counts: { effectiveCount?: number; adoptedCount?: number } = {},
): IHint {
  return { _id: id, ...counts } as unknown as IHint
}

function makeScoredHint(
  id: string,
  denseScore: number,
  rank: number,
  counts: { effectiveCount?: number; adoptedCount?: number } = {},
): ScoredHint {
  return {
    hint: makeHint(id, counts),
    denseScore,
    lexicalScore: null,
    finalScore: denseScore,
    rank,
  }
}

const baseOpts = {
  runId: 'r1',
  workspaceId: 'w1',
  applicationId: 'app1',
  variantId: 'v1',
  testCaseId: 'tc1',
  testScriptId: null as string | null,
}

const SAVED_ENV: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'HINT_RETRIEVAL_MODE',
  'NODE_ENV',
  'HINT_RETRIEVER',
  'HINT_EMBEDDING_MODEL',
  'HINT_EMBEDDING_DIMENSIONS',
  // The efficacy re-rank flag + priors. Saved/restored
  // here so the flag-on/off re-rank tests below don't leak into the
  // mode-dispatch tests (which assume default ranking).
  'HINT_EFFICACY_RERANK',
  'HINT_EFFICACY_PRIOR_ALPHA',
  'HINT_EFFICACY_PRIOR_BETA',
] as const

beforeEach(() => {
  for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k]
  vi.mocked(hintRepo.findActiveForVariant).mockReset()
  vi.mocked(getHintRetriever).mockReset()
  vi.mocked(hintRepo.incrementInjectedCounts).mockReset().mockResolvedValue(undefined)
  recordMock.mockReset()
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k]
    else process.env[k] = SAVED_ENV[k]
  }
})

describe('fetchHintsForAgent — topk mode', () => {
  it('calls only `findActiveForVariant` and persists a row with ragSkipped:true', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    const topkHints = [makeHint('a'), makeHint('b')]
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce(topkHints)

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'healer',
      queryText: 'unused in topk mode',
    })

    expect(result.hints).toEqual(topkHints)
    expect(getHintRetriever).not.toHaveBeenCalled()

    expect(recordMock).toHaveBeenCalledTimes(1)
    const [input] = recordMock.mock.calls[0]!
    expect(input.runId).toBe('r1')
    expect(input.workspaceId).toBe('w1')
    expect(input.applicationId).toBe('app1')
    expect(input.variantId).toBe('v1')
    expect(input.testCaseId).toBe('tc1')
    expect(input.testScriptId).toBeNull()
    expect(input.agentPhase).toBe('healer')
    expect(input.topkIds).toEqual(['a', 'b'])
    expect(input.ragIds).toEqual([])
    expect(input.ragScores).toEqual([])
    expect(input.ragSkipped).toBe(true)
    expect(input.ragFailed).toBe(false)
    expect(input.overlap).toBe(0)
  })

  it('populates provenance with topk-only fields (no retrieverKind / embedding fields)', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    const topkHints = [makeHint('a'), makeHint('b')]
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce(topkHints)

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'healer',
      queryText: 'login flow',
      k: 5,
    })

    expect(result.provenance.mode).toBe('topk')
    expect(result.provenance.queryText).toBe('login flow')
    expect(result.provenance.kRequested).toBe(5)
    expect(result.provenance.kReturned).toBe(2)
    expect(result.provenance.retrievedAt).toBeInstanceOf(Date)
    // RAG-side fields are intentionally absent in topk mode.
    expect(result.provenance.retrieverKind).toBeUndefined()
    expect(result.provenance.embeddingModel).toBeUndefined()
    expect(result.provenance.embeddingDimensions).toBeUndefined()
    expect(result.provenance.failed).toBeUndefined()
  })
})

describe('fetchHintsForAgent — rag mode', () => {
  it('calls only the retriever and persists a row with empty topkIds + ragSkipped:false', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    const ragQuery = vi.fn().mockResolvedValueOnce([
      makeScoredHint('x', 0.9, 1),
      makeScoredHint('y', 0.8, 2),
    ])
    vi.mocked(getHintRetriever).mockReturnValueOnce({ query: ragQuery })

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'generator',
      queryText: 'login flow timeout',
    })

    expect(result.hints.map(h => h._id)).toEqual(['x', 'y'])
    expect(hintRepo.findActiveForVariant).not.toHaveBeenCalled()
    // 25, raised from 10: memory holds up to 100 per variant,
    // so showing 10 left most of it inert on any given call.
    expect(ragQuery).toHaveBeenCalledWith({
      variantId: 'v1',
      queryText: 'login flow timeout',
      k: 25,
    })

    expect(recordMock).toHaveBeenCalledTimes(1)
    const [input] = recordMock.mock.calls[0]!
    expect(input.topkIds).toEqual([])
    expect(input.ragIds).toEqual(['x', 'y'])
    expect(input.ragSkipped).toBe(false)
    expect(input.ragFailed).toBe(false)
    expect(input.ragScores).toHaveLength(2)
    expect(input.ragScores[0]).toMatchObject({ hintId: 'x', rank: 1 })
  })

  it('populates provenance with retrieverKind + embedding fields', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    process.env.HINT_RETRIEVER = 'dense'
    process.env.HINT_EMBEDDING_MODEL = 'text-embedding-3-small'
    process.env.HINT_EMBEDDING_DIMENSIONS = '1536'
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockResolvedValueOnce([makeScoredHint('x', 0.9, 1)]),
    })

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'generator',
      queryText: 'q',
      k: 7,
    })

    expect(result.provenance.mode).toBe('rag')
    expect(result.provenance.retrieverKind).toBe('dense')
    expect(result.provenance.embeddingModel).toBe('text-embedding-3-small')
    expect(result.provenance.embeddingDimensions).toBe(1536)
    expect(result.provenance.queryText).toBe('q')
    expect(result.provenance.kRequested).toBe(7)
    expect(result.provenance.kReturned).toBe(1)
    expect(result.provenance.retrievedAt).toBeInstanceOf(Date)
    expect(result.provenance.failed).toBeUndefined()
  })

  it('propagates retrieval errors (no fallback in rag mode)', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    const ragQuery = vi.fn().mockRejectedValueOnce(new Error('embedding api down'))
    vi.mocked(getHintRetriever).mockReturnValueOnce({ query: ragQuery })

    await expect(
      fetchHintsForAgent({
        ...baseOpts,
        agentPhase: 'healer',
        queryText: 'q',
      }),
    ).rejects.toThrow('embedding api down')

    // No row persisted — the call errored before reaching the
    // record path. Matches `topk`'s semantics where no row is
    // written if the underlying retrieval throws.
    expect(recordMock).not.toHaveBeenCalled()
  })
})

describe('fetchHintsForAgent — dual mode', () => {
  it('runs both rankings, persists a row with both, and injects topk', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'dual'
    const topkHints = [makeHint('a'), makeHint('b'), makeHint('c')]
    const ragScored = [
      makeScoredHint('c', 0.95, 1),
      makeScoredHint('a', 0.7, 2),
      makeScoredHint('z', 0.5, 3),
    ]
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce(topkHints)
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockResolvedValueOnce(ragScored),
    })

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'generator',
      queryText: 'login flow',
    })

    // Inject topk — same behavior as topk mode for the prompt path.
    expect(result.hints).toEqual(topkHints)

    // Provenance: dual + retrieverKind + embedding fields, no
    // failure flag because the rag-side succeeded. `retrieverKind`
    // reflects the default (`hybrid`) when the env isn't
    // set explicitly.
    expect(result.provenance.mode).toBe('dual')
    expect(result.provenance.retrieverKind).toBe('hybrid')
    expect(result.provenance.embeddingModel).toBeDefined()
    expect(result.provenance.embeddingDimensions).toBeGreaterThan(0)
    expect(result.provenance.queryText).toBe('login flow')
    expect(result.provenance.kRequested).toBe(25)
    // `kReturned` reflects the topk-side count (what gets injected).
    expect(result.provenance.kReturned).toBe(3)
    expect(result.provenance.failed).toBeUndefined()

    // Persisted row captures both rankings + overlap (ids in both: a, c → 2).
    expect(recordMock).toHaveBeenCalledTimes(1)
    const [input] = recordMock.mock.calls[0]!
    expect(input.runId).toBe('r1')
    expect(input.variantId).toBe('v1')
    expect(input.agentPhase).toBe('generator')
    expect(input.queryText).toBe('login flow')
    expect(input.topkIds).toEqual(['a', 'b', 'c'])
    expect(input.ragIds).toEqual(['c', 'a', 'z'])
    expect(input.overlap).toBe(2)
    expect(input.ragSkipped).toBe(false)
    expect(input.ragFailed).toBe(false)
    expect(input.ragScores).toHaveLength(3)
    expect(input.ragScores[0]).toEqual({
      hintId: 'c',
      denseScore: 0.95,
      lexicalScore: null,
      finalScore: 0.95,
      rank: 1,
    })
  })

  it('propagates config errors (getHintRetriever throws synchronously) even in dual mode', async () => {
    // A synchronous config error (e.g. `HINT_RETRIEVER=pgvector` which
    // is still unimplemented) is NOT transient and must fail loud —
    // silently logging `ragFailed: true` on every entry would mask
    // the real misconfiguration. Only query-time errors (next test)
    // get swallowed.
    process.env.HINT_RETRIEVAL_MODE = 'dual'
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([makeHint('a')])
    vi.mocked(getHintRetriever).mockImplementationOnce(() => {
      throw new Error('HINT_RETRIEVER=pgvector is not implemented yet')
    })

    await expect(
      fetchHintsForAgent({
        ...baseOpts,
        agentPhase: 'healer',
        queryText: 'q',
      }),
    ).rejects.toThrow('not implemented')

    expect(recordMock).not.toHaveBeenCalled()
  })

  it('fails open on query-time errors — still injects topk + persists row with ragFailed:true', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'dual'
    const topkHints = [makeHint('a'), makeHint('b')]
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce(topkHints)
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockRejectedValueOnce(new Error('rate limited')),
    })
    const log = vi.fn()

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'healer',
      queryText: 'q',
      log,
    })

    // Topk still injected — the agent run is unaffected by the RAG hiccup.
    expect(result.hints).toEqual(topkHints)

    // Provenance reflects the rag-side failure: dual mode, embedding
    // fields still set (we attempted), `failed: true` + reason.
    expect(result.provenance.mode).toBe('dual')
    expect(result.provenance.retrieverKind).toBe('hybrid')
    expect(result.provenance.embeddingModel).toBeDefined()
    expect(result.provenance.embeddingDimensions).toBeGreaterThan(0)
    // kReturned still reflects topk count — that's what the prompt sees.
    expect(result.provenance.kReturned).toBe(2)
    expect(result.provenance.failed).toBe(true)
    expect(result.provenance.failureReason).toContain('rate limited')

    // Row persisted with the failure visible.
    expect(recordMock).toHaveBeenCalledTimes(1)
    const [input] = recordMock.mock.calls[0]!
    expect(input.ragFailed).toBe(true)
    expect(input.ragSkipped).toBe(false)
    expect(input.ragFailureReason).toContain('rate limited')
    expect(input.ragIds).toEqual([])
    expect(input.ragScores).toEqual([])
    expect(input.overlap).toBe(0)

    // Caller's log received the warning so corpus-health issues
    // surface in the run log too, not just the retrieval collection.
    // Every line fetchHintsForAgent emits is tagged `'rag'` —
    // the wrapper forwards `(level, msg, undefined, 'rag')`.
    expect(log).toHaveBeenCalledWith(
      'debug',
      expect.any(String),
      expect.stringContaining('rate limited'),
      'rag',
    )
  })
})

// ── injectedCount seam ────────────────────────────────────────────
//
// `fetchHintsForAgent` is the single seam every injected hint passes
// through, so it is the one place `injectedCount` is bumped. The bump
// counts the hints actually injected into the agent prompt: `topkIds`
// in topk + dual mode (dual injects topk, RAG runs comparison-only),
// `ragIds` in rag mode.

describe('fetchHintsForAgent — injectedCount bump', () => {
  it('bumps injectedCount for the topk ids in topk mode', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([
      makeHint('a'),
      makeHint('b'),
    ])

    await fetchHintsForAgent({ ...baseOpts, agentPhase: 'healer', queryText: 'x' })

    expect(hintRepo.incrementInjectedCounts).toHaveBeenCalledTimes(1)
    expect(hintRepo.incrementInjectedCounts).toHaveBeenCalledWith(['a', 'b'])
  })

  it('bumps injectedCount for the rag ids in rag mode', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockResolvedValueOnce([
        makeScoredHint('x', 0.9, 1),
        makeScoredHint('y', 0.8, 2),
      ]),
    })

    await fetchHintsForAgent({ ...baseOpts, agentPhase: 'generator', queryText: 'x' })

    expect(hintRepo.incrementInjectedCounts).toHaveBeenCalledTimes(1)
    expect(hintRepo.incrementInjectedCounts).toHaveBeenCalledWith(['x', 'y'])
  })

  it('bumps injectedCount for the topk ids (the injected set) in dual mode', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'dual'
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([
      makeHint('a'),
      makeHint('b'),
    ])
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockResolvedValueOnce([makeScoredHint('z', 0.9, 1)]),
    })

    await fetchHintsForAgent({ ...baseOpts, agentPhase: 'healer', queryText: 'x' })

    // dual injects topk into the prompt — the counter follows topk,
    // not the comparison-only rag set.
    expect(hintRepo.incrementInjectedCounts).toHaveBeenCalledTimes(1)
    expect(hintRepo.incrementInjectedCounts).toHaveBeenCalledWith(['a', 'b'])
  })

  it('a failed injectedCount bump does not break the agent path', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([makeHint('a')])
    vi.mocked(hintRepo.incrementInjectedCounts).mockRejectedValueOnce(
      new Error('mongo offline'),
    )
    const log = vi.fn()

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'healer',
      queryText: 'x',
      log,
    })

    // Hints still returned despite the counter-write failure.
    expect(result.hints.map(h => h._id)).toEqual(['a'])
    // The warn line is tagged `'rag'` like every other line
    // fetchHintsForAgent emits — the wrapper forwards the override.
    expect(log).toHaveBeenCalledWith(
      'debug',
      expect.stringContaining('injectedCount'),
      expect.any(String),
      'rag',
    )
  })
})

// ── RAG retrieval visibility ──────────────────────────────────────
//
// `fetchHintsForAgent` emits exactly one concise info line per
// retrieval that returned ≥1 hint, tagged `'rag'`, so hint retrieval
// is visible in the run's Activity Log. No line on a 0-hint retrieval.

describe('fetchHintsForAgent — RAG retrieval visibility', () => {
  it('emits one rag-tagged info line naming the hint count + agent phase', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([
      makeHint('a'),
      makeHint('b'),
    ])
    const log = vi.fn()

    await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'generator',
      queryText: 'q',
      log,
    })

    // The success line is tagged `'rag'` (4th arg) and names both the
    // count and the agent phase the hints were injected into.
    expect(log).toHaveBeenCalledWith(
      'debug',
      'Retrieved 2 hints from memory, injected into the generator prompt',
      undefined,
      'rag',
    )
  })

  it('singularizes the count for a single retrieved hint', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockResolvedValueOnce([makeScoredHint('x', 0.9, 1)]),
    })
    const log = vi.fn()

    await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'healer',
      queryText: 'q',
      log,
    })

    expect(log).toHaveBeenCalledWith(
      'debug',
      'Retrieved 1 hint from memory, injected into the healer prompt',
      undefined,
      'rag',
    )
  })

  it('emits NO retrieval line when 0 hints were retrieved', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'topk'
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([])
    const log = vi.fn()

    await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'generator',
      queryText: 'q',
      log,
    })

    // No "Retrieved … hint(s)" line at all — empty corpus is the
    // common case and a 0-count line would just be noise.
    const retrievalLine = log.mock.calls.find(
      ([, msg]) => typeof msg === 'string' && msg.startsWith('Retrieved '),
    )
    expect(retrievalLine).toBeUndefined()
  })
})

// ── efficacy re-rank wiring ───────────────────────────────────────
//
// `fetchHintsForAgent` is the seam where `applyEfficacyRerank` runs on
// the retriever's output (`runRagPath` for rag mode, `runRagPathSafe`
// for dual mode). These tests prove the wiring end-to-end through the
// real `applyEfficacyRerank` — the shadow-mode flag, not a mock,
// decides whether the re-rank fires.
//
// Each retriever stub returns hints in DESCENDING `finalScore` /
// ASCENDING rank — `x` (rank 1) is proven-INEFFECTIVE, `y` (rank 2) is
// proven-EFFECTIVE. Flag off → the retriever order survives. Flag on →
// the proven-effective hint overtakes despite its lower raw score.

describe('fetchHintsForAgent — efficacy re-rank (rag mode)', () => {
  it('flag OFF (default): returns the retriever ranking UNCHANGED', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    delete process.env.HINT_EFFICACY_RERANK
    // x ranks above y from the retriever; x is proven-ineffective and
    // y proven-effective — flag-ON this would flip them.
    const ragQuery = vi.fn().mockResolvedValueOnce([
      makeScoredHint('x', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
      makeScoredHint('y', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
    ])
    vi.mocked(getHintRetriever).mockReturnValueOnce({ query: ragQuery })

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'generator',
      queryText: 'q',
    })

    // Identical ranking to the retriever's own — the shadow-mode guarantee.
    expect(result.hints.map(h => h._id)).toEqual(['x', 'y'])
    // The persisted ragScores keep the retriever's original scores/ranks.
    const [input] = recordMock.mock.calls[0]!
    expect(input.ragIds).toEqual(['x', 'y'])
    expect(input.ragScores[0]).toMatchObject({ hintId: 'x', finalScore: 0.9, rank: 1 })
    expect(input.ragScores[1]).toMatchObject({ hintId: 'y', finalScore: 0.5, rank: 2 })
  })

  it('flag ON: re-ranks so the proven-effective hint overtakes the proven-ineffective one', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'rag'
    process.env.HINT_EFFICACY_RERANK = 'true'
    const ragQuery = vi.fn().mockResolvedValueOnce([
      makeScoredHint('x', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
      makeScoredHint('y', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
    ])
    vi.mocked(getHintRetriever).mockReturnValueOnce({ query: ragQuery })

    const result = await fetchHintsForAgent({
      ...baseOpts,
      agentPhase: 'generator',
      queryText: 'q',
    })

    // y (proven-effective) now leads despite its lower raw retriever score.
    expect(result.hints.map(h => h._id)).toEqual(['y', 'x'])
    // The persisted ragScores reflect the re-ranked order + fresh ranks.
    const [input] = recordMock.mock.calls[0]!
    expect(input.ragIds).toEqual(['y', 'x'])
    expect(input.ragScores[0]).toMatchObject({ hintId: 'y', rank: 1 })
    expect(input.ragScores[1]).toMatchObject({ hintId: 'x', rank: 2 })
  })
})

describe('fetchHintsForAgent — efficacy re-rank (dual mode)', () => {
  it('flag OFF (default): the rag-side ranking is UNCHANGED in the persisted row', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'dual'
    delete process.env.HINT_EFFICACY_RERANK
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([makeHint('a')])
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockResolvedValueOnce([
        makeScoredHint('x', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
        makeScoredHint('y', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
      ]),
    })

    await fetchHintsForAgent({ ...baseOpts, agentPhase: 'healer', queryText: 'q' })

    // Rag side runs comparison-only in dual mode; with the flag off its
    // persisted ranking is the retriever's, untouched.
    const [input] = recordMock.mock.calls[0]!
    expect(input.ragIds).toEqual(['x', 'y'])
  })

  it('flag ON: the rag-side ranking in the persisted row is efficacy re-ranked', async () => {
    process.env.HINT_RETRIEVAL_MODE = 'dual'
    process.env.HINT_EFFICACY_RERANK = 'true'
    vi.mocked(hintRepo.findActiveForVariant).mockResolvedValueOnce([makeHint('a')])
    vi.mocked(getHintRetriever).mockReturnValueOnce({
      query: vi.fn().mockResolvedValueOnce([
        makeScoredHint('x', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
        makeScoredHint('y', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
      ]),
    })

    await fetchHintsForAgent({ ...baseOpts, agentPhase: 'healer', queryText: 'q' })

    const [input] = recordMock.mock.calls[0]!
    expect(input.ragIds).toEqual(['y', 'x'])
  })
})
