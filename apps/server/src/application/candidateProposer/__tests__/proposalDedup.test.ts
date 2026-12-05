/**
 * `dedupeProposalBatch` — the shared proposal-stage semantic dedup
 * both transports call. The dedup ENGINE is unit-tested separately
 * (`semanticDedup.test.ts`); this pins the helper's ORCHESTRATION: enable
 * gate, corpus fetch, judge wiring, survivor + surviving-index computation,
 * and fail-open.
 *
 * Mocked boundaries: the embedding-config resolvers (so 3-D vectors compare
 * cleanly), the candidate corpus fetch, the agent-config resolver, and the
 * judge builder (so a verdict is deterministic). The real engine runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const TEST_MODEL = 'test-embedding-model'

const hoisted = vi.hoisted(() => ({
  listActiveVectorsForApp: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  listPendingInSource: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  adjudicate: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
}))

vi.mock('@server/domain/testCases/retrieval/embed.js', async () => ({
  resolveEmbeddingDimensions: () => 3,
  resolveEmbeddingModel: () => TEST_MODEL,
  // The real one. Omitting it made the threshold lookup throw, which
  // this best-effort layer swallows, so every candidate survived and
  // the cases failed as "nothing was suppressed" rather than as a
  // missing mock export.
  perModelValue: (
    await vi.importActual<typeof import('@server/infrastructure/embed/index.js')>(
      '@server/infrastructure/embed/index.js',
    )
  ).perModelValue,
}))

vi.mock('@server/domain/candidateTests/index.js', async () => ({
  listActiveVectorsForApp: (...a: unknown[]) => hoisted.listActiveVectorsForApp(...a),
  listPendingInSource: (...a: unknown[]) => hoisted.listPendingInSource(...a),
  // The real fingerprint, so an exact-text match is the real one.
  computeCandidateContentHash: (
    await vi.importActual<typeof import('@server/domain/candidateTests/candidateTestRepository.js')>(
      '@server/domain/candidateTests/candidateTestRepository.js',
    )
  ).computeCandidateContentHash,
}))

vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: () => ({ model: 'test:model', temperature: 0 }),
}))

vi.mock('@server/application/agents/dedupJudge.js', () => ({
  buildDedupAdjudicator: () => (...a: unknown[]) => hoisted.adjudicate(...a),
}))

import { dedupeProposalBatch } from '../proposalDedup.js'
import { _setCachedAppSettingsForTests } from '@server/db/models/AppSettings.js'
import type { ProposedCandidateInput } from '@server/domain/candidateTests/index.js'

const ENABLED = 'TESTCASE_SEMANTIC_DEDUP_ENABLED'

function vec(v: number[]) {
  return { vector: v, embeddingModel: TEST_MODEL, embeddingDimensions: v.length, embeddedAt: new Date() }
}

function cand(name: string, v: number[] | null): ProposedCandidateInput {
  return {
    name,
    description: `${name} description`,
    tags: [],
    embedding: v === null ? null : vec(v),
  }
}

function existing(name: string, v: number[]) {
  return { _id: `id-${name}`, name, vector: v, embeddingModel: TEST_MODEL, embeddingDimensions: v.length }
}

const base = { workspaceId: 'ws-1', applicationId: 'app-1', traceId: 'trace-1', billing: { orgId: 'org-test' } }

beforeEach(() => {
  hoisted.listActiveVectorsForApp.mockReset()
  hoisted.adjudicate.mockReset()
  hoisted.listPendingInSource.mockReset().mockResolvedValue([])
  _setCachedAppSettingsForTests(null) // judge ON, threshold from the model
  // Pinned so the threshold is the measured 0.88 these fixtures assume.
  // The threshold follows the embedding model, and an
  // unmeasured one deliberately errs high, which would trip nothing.
  process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
  delete process.env[ENABLED]
})
afterEach(() => _setCachedAppSettingsForTests(null))

describe('dedupeProposalBatch', () => {
  it('is a no-op passthrough when the semantic layer is disabled (no corpus read)', async () => {
    process.env[ENABLED] = 'false'
    const candidates = [cand('a', [1, 0, 0]), cand('b', [0, 1, 0])]
    const res = await dedupeProposalBatch({ ...base, candidates })
    expect(res.survivors).toBe(candidates)
    expect(res.survivingIndices).toEqual([0, 1])
    expect(res.counters).toEqual({ escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 })
    expect(hoisted.listActiveVectorsForApp).not.toHaveBeenCalled()
  })

  it('is a no-op passthrough for an empty batch', async () => {
    const res = await dedupeProposalBatch({ ...base, candidates: [] })
    expect(res.survivors).toEqual([])
    expect(res.survivingIndices).toEqual([])
    expect(hoisted.listActiveVectorsForApp).not.toHaveBeenCalled()
  })

  it('suppresses a candidate the judge calls "same"; survivors + indices stay parallel', async () => {
    hoisted.listActiveVectorsForApp.mockResolvedValue([existing('Existing dup', [1, 0, 0])])
    hoisted.adjudicate.mockResolvedValue({ verdict: 'same', reason: 'paraphrase' })
    // a matches the existing vector (escalates → judged same → suppressed);
    // b is orthogonal (kept, no escalation).
    const candidates = [cand('a', [1, 0, 0]), cand('b', [0, 1, 0])]
    const res = await dedupeProposalBatch({ ...base, candidates })
    expect(res.survivors.map(c => c.name)).toEqual(['b'])
    expect(res.survivingIndices).toEqual([1])
    expect(res.counters).toEqual({ escalated: 1, suppressed: 1, rescued: 0, judgeFailures: 0 })
  })

  it('keeps a judge-rescued ("different") candidate', async () => {
    hoisted.listActiveVectorsForApp.mockResolvedValue([existing('Existing', [1, 0, 0])])
    hoisted.adjudicate.mockResolvedValue({ verdict: 'different', reason: 'AND vs OR' })
    const candidates = [cand('a', [1, 0, 0])]
    const res = await dedupeProposalBatch({ ...base, candidates })
    expect(res.survivors.map(c => c.name)).toEqual(['a'])
    expect(res.survivingIndices).toEqual([0])
    expect(res.counters).toEqual({ escalated: 1, suppressed: 0, rescued: 1, judgeFailures: 0 })
  })

  it('fails open — a corpus-read error keeps every candidate', async () => {
    hoisted.listActiveVectorsForApp.mockRejectedValue(new Error('db down'))
    const candidates = [cand('a', [1, 0, 0]), cand('b', [1, 0, 0])]
    const res = await dedupeProposalBatch({ ...base, candidates })
    expect(res.survivors).toBe(candidates)
    expect(res.survivingIndices).toEqual([0, 1])
    expect(res.counters).toEqual({ escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 })
  })
})

describe('dedupeProposalBatch — checking a source for its kept suggestions', async () => {
  const SOURCE = { applicationId: 'app-1', referenceDocId: 'doc-1' }
  const { computeCandidateContentHash } = await vi.importActual<
    typeof import('@server/domain/candidateTests/candidateTestRepository.js')
  >('@server/domain/candidateTests/candidateTestRepository.js')

  /** A kept in-use suggestion of the source, as `listPendingInSource` returns it. */
  function pending(name: string, v: number[] | null) {
    return {
      _id: `id-${name}`,
      name,
      contentHash: computeCandidateContentHash({ name, description: `${name} description` }),
      ...(v ? { vector: v, embeddingModel: TEST_MODEL, embeddingDimensions: v.length } : {}),
    }
  }

  /** The judge answers by the pair it is shown. */
  function judge(verdicts: Record<string, 'same' | 'different' | 'uncertain' | null>) {
    hoisted.adjudicate.mockImplementation(async (input: unknown) => {
      const { newCase, existingName } = input as { newCase: { name: string }; existingName: string }
      const v = verdicts[`${newCase.name}|${existingName}`]
      return v === undefined || v === null ? null : { verdict: v, reason: 'test' }
    })
  }

  beforeEach(() => {
    hoisted.listActiveVectorsForApp.mockResolvedValue([])
  })

  it('an exact text match marks the kept suggestion seen and drops the proposal, without the judge', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0])])
    const candidates = [cand('Other', [0, 0, 1]), cand('By number', [1, 0, 0])]
    const res = await dedupeProposalBatch({ ...base, candidates, source: SOURCE })
    expect(res.sourceCheck.seenIds).toEqual(['id-By number'])
    expect(res.survivors.map(c => c.name)).toEqual(['Other'])
    expect(res.survivingIndices).toEqual([0])
    expect(hoisted.adjudicate).not.toHaveBeenCalled()
  })

  it('a judged "same" marks it seen and drops the proposal', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0])])
    judge({ 'Lookup by patent number|By number': 'same' })
    const res = await dedupeProposalBatch({
      ...base, candidates: [cand('Lookup by patent number', [1, 0, 0])], source: SOURCE,
    })
    expect(res.sourceCheck).toEqual({ seenIds: ['id-By number'], missingIds: [] })
    expect(res.survivors).toEqual([])
    expect(res.counters.escalated).toBe(1)
  })

  it('proves a suggestion missing when nothing in the batch comes close', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0]), pending('By date', [0, 1, 0])])
    const res = await dedupeProposalBatch({ ...base, candidates: [cand('Unrelated', [0, 0, 1])], source: SOURCE })
    expect([...res.sourceCheck.missingIds].sort()).toEqual(['id-By date', 'id-By number'])
    expect(res.survivors.map(c => c.name)).toEqual(['Unrelated'])
  })

  it('proves it missing when the judge explicitly says "different"', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0])])
    judge({ 'Lookup by name|By number': 'different' })
    const res = await dedupeProposalBatch({ ...base, candidates: [cand('Lookup by name', [1, 0, 0])], source: SOURCE })
    expect(res.sourceCheck).toEqual({ seenIds: [], missingIds: ['id-By number'] })
    expect(res.survivors.map(c => c.name)).toEqual(['Lookup by name'])
  })

  it.each([
    ['answers "uncertain"', 'uncertain' as const],
    ['fails', null],
  ])('does not mark missing when the judge %s', async (_label, verdict) => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0])])
    judge({ 'Lookup by name|By number': verdict })
    const res = await dedupeProposalBatch({ ...base, candidates: [cand('Lookup by name', [1, 0, 0])], source: SOURCE })
    expect(res.sourceCheck).toEqual({ seenIds: [], missingIds: [] })
  })

  it('does not mark missing when a proposal has no usable vector', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0])])
    const res = await dedupeProposalBatch({
      ...base, candidates: [cand('Far away', [0, 0, 1]), cand('No vector', null)], source: SOURCE,
    })
    expect(res.sourceCheck.missingIds).toEqual([])
  })

  it('does not mark missing a kept suggestion that has no usable vector', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('Never embedded', null)])
    const res = await dedupeProposalBatch({ ...base, candidates: [cand('Far away', [0, 0, 1])], source: SOURCE })
    expect(res.sourceCheck.missingIds).toEqual([])
  })

  it('does not mark missing a suggestion the judge was never asked about, though a proposal came close', async () => {
    // The engine judges only the NEAREST suggestion. B is close to the
    // proposal too, but A was nearer, so B was never compared directly.
    hoisted.listPendingInSource.mockResolvedValue([pending('A', [1, 0, 0]), pending('B', [0.98, 0.2, 0])])
    judge({ 'P|A': 'different' })
    const res = await dedupeProposalBatch({ ...base, candidates: [cand('P', [1, 0, 0])], source: SOURCE })
    expect(res.sourceCheck.missingIds).toEqual(['id-A'])
  })

  it('compares each proposal with the kept suggestions only, not with an earlier proposal', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('C', [0, 0, 1])])
    judge({ 'P1|C': 'different', 'P2|C': 'same' })
    // P2 is nearer to P1 than to C. With the usual growing set it would be
    // compared with P1 and say nothing about C.
    const res = await dedupeProposalBatch({
      ...base, candidates: [cand('P1', [0, 0.05, 1]), cand('P2', [0, 0.06, 1])], source: SOURCE,
    })
    expect(res.sourceCheck.seenIds).toEqual(['id-C'])
    expect(res.survivors.map(c => c.name)).toEqual(['P1'])
  })

  it('marks nothing missing when another kept suggestion could not be compared', async () => {
    // B is far from everything, but A has no vector, so the run was incomplete.
    hoisted.listPendingInSource.mockResolvedValue([pending('A', null), pending('B', [0, 1, 0])])
    const res = await dedupeProposalBatch({ ...base, candidates: [cand('Far', [0, 0, 1])], source: SOURCE })
    expect(res.sourceCheck.missingIds).toEqual([])
  })

  it('marks nothing missing after an "uncertain" answer elsewhere, but keeps a match', async () => {
    hoisted.listPendingInSource.mockResolvedValue([
      pending('A', [1, 0, 0]), pending('B', [0, 1, 0]), pending('C', [0, 0, 1]),
    ])
    judge({ 'P|A': 'uncertain', 'Q|C': 'same' })
    const res = await dedupeProposalBatch({
      ...base, candidates: [cand('P', [1, 0, 0]), cand('Q', [0, 0, 1])], source: SOURCE,
    })
    // B was far from everything, but the run had a gap.
    expect(res.sourceCheck).toEqual({ seenIds: ['id-C'], missingIds: [] })
  })

  it('treats an empty batch as inconclusive', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0])])
    const res = await dedupeProposalBatch({ ...base, candidates: [], source: SOURCE })
    expect(res.sourceCheck).toEqual({ seenIds: [], missingIds: [] })
  })

  it('leaves the kept suggestions out of the app-wide check, so they are judged once', async () => {
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0])])
    hoisted.listActiveVectorsForApp.mockResolvedValue([{ ...existing('By number', [1, 0, 0]), _id: 'id-By number' }])
    judge({ 'Lookup by name|By number': 'different' })
    const res = await dedupeProposalBatch({ ...base, candidates: [cand('Lookup by name', [1, 0, 0])], source: SOURCE })
    expect(hoisted.adjudicate).toHaveBeenCalledTimes(1)
    expect(res.survivors.map(c => c.name)).toEqual(['Lookup by name'])
  })

  it('a failed source check changes no marks and keeps the usual dedup', async () => {
    hoisted.listPendingInSource.mockRejectedValue(new Error('db down'))
    const candidates = [cand('a', [1, 0, 0])]
    const res = await dedupeProposalBatch({ ...base, candidates, source: SOURCE })
    expect(res.sourceCheck).toEqual({ seenIds: [], missingIds: [] })
    expect(res.survivors).toBe(candidates)
  })

  it('with the semantic layer off, matches exact text only and proves nothing missing', async () => {
    process.env[ENABLED] = 'false'
    hoisted.listPendingInSource.mockResolvedValue([pending('By number', [1, 0, 0]), pending('By date', [0, 1, 0])])
    const res = await dedupeProposalBatch({
      ...base, candidates: [cand('By number', [1, 0, 0]), cand('Far', [0, 0, 1])], source: SOURCE,
    })
    expect(res.sourceCheck).toEqual({ seenIds: ['id-By number'], missingIds: [] })
    expect(res.survivors.map(c => c.name)).toEqual(['Far'])
  })
})
