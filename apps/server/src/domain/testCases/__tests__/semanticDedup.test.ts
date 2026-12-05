/**
 * Semantic dedup engine (item-generic).
 *
 * The vector for each new item is INJECTED via `resolveVector` (the real
 * `cosineSimilarity` from `ai` does the scoring), so the partition behavior
 * is pinned deterministically:
 *   - different wording / same meaning (parallel vectors) → suppressed;
 *   - different meaning (orthogonal vectors) → kept;
 *   - no resolvable vector → kept (best-effort fallback);
 *   - skipped items → passed through (the planner's fixtures dedup by role);
 *   - intra-batch paraphrase → second one suppressed against the first;
 *   - existing rows without a vector → no signal, new item kept.
 *
 * Only the two embedding-config resolvers are mocked (they gate the corpus
 * filter to the test's model + 3-D vectors); nothing here embeds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const TEST_MODEL = 'test-embedding-model'

vi.mock('@server/domain/testCases/retrieval/embed.js', async () => ({
  // 3-D vectors keep the fixtures readable; the real cosine runs over them.
  resolveEmbeddingDimensions: () => 3,
  // Corpus is filtered to this model — existing fixtures use it too.
  resolveEmbeddingModel: () => TEST_MODEL,
  // The REAL one, not a stub: the threshold cases below are about what
  // it actually resolves to, and a stub here would assert our own
  // fixture rather than the behavior. It reads the embedding model
  // through infrastructure, so it still honors EMBEDDING_MODEL.
  perModelValue: (
    await vi.importActual<typeof import('@server/infrastructure/embed/index.js')>(
      '@server/infrastructure/embed/index.js',
    )
  ).perModelValue,
}))

import {
  partitionBySemanticSimilarity,
  topCoverageMatch,
  resolveSemanticDedupEnabled,
  resolveSemanticDedupThreshold,
  UNMEASURED_TESTCASE_SEMANTIC_DEDUP_THRESHOLD,
  type ExistingCaseVector,
} from '@server/domain/testCases/semanticDedup.js'
import { _setCachedAppSettingsForTests } from '@server/db/models/AppSettings.js'
import type { ShreddedTestCase } from '@server/domain/testCases/dispatcher.js'

/** Minimal ShreddedTestCase — only the fields the dedup touches matter;
 * the rest are filled to satisfy the type. */
function shred(name: string, type: 'test' | 'fixture' = 'test'): ShreddedTestCase {
  return {
    name,
    description: `${name} description`,
    workflow: '',
    intent: 'happy-path',
    categories: [],
    priority: 'P1',
    status: 'planned',
    mcpSteps: [],
    suite: 'default',
    type,
    file: `${name}.spec.ts`,
  } as unknown as ShreddedTestCase
}

/** A fixed embedding result, tagged with the active test model so it's
 * corpus-comparable. */
function vec(v: number[]) {
  return { vector: v, embeddingModel: TEST_MODEL, embeddingDimensions: v.length, embeddedAt: new Date() }
}

/** Build a `resolveVector` that returns a fixed vector for every item (or
 * `null` to simulate "no usable vector"). */
function rv(v: number[] | null) {
  return () => (v === null ? null : vec(v))
}

/** The planner's adapter under test: embed each case, skip fixtures. Here the
 * "embed" is the injected fixed vector. */
const skipFixtures = (tc: ShreddedTestCase) => tc.type === 'fixture'

/** Existing case fixture. Defaults to the active model so it's in the
 * comparison corpus; pass `model` to simulate a stale-model row. */
function existing(name: string, vector?: number[], model: string | undefined = TEST_MODEL): ExistingCaseVector {
  return { _id: `id-${name}`, name, vector, embeddingModel: model, embeddingDimensions: vector?.length }
}

describe('partitionBySemanticSimilarity', () => {
  it('suppresses a new case whose meaning matches an existing one (parallel vectors)', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('User signs in successfully')],
      existingCases: [existing('Authenticated user reaches dashboard', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(0)
    expect(res.suppressed).toHaveLength(1)
    expect(res.suppressed[0].matchName).toBe('Authenticated user reaches dashboard')
    expect(res.suppressed[0].score).toBeGreaterThanOrEqual(0.88)
  })

  it('keeps a new case whose meaning differs (orthogonal vectors)', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Promo code rejects expired coupons')],
      existingCases: [existing('User signs in successfully', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([0, 1, 0]),
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
  })

  it('keeps a new case when no vector can be resolved (best-effort fallback)', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Anything')],
      existingCases: [existing('Existing', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv(null),
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
  })

  it('passes skipped items (fixtures) straight through without resolving a vector', async () => {
    const resolveVector = vi.fn(rv([1, 0, 0]))
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Sign-in setup', 'fixture')],
      existingCases: [existing('Sign-in setup variant', [1, 0, 0])],
      threshold: 0.88,
      resolveVector,
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
    expect(resolveVector).not.toHaveBeenCalled()
  })

  it('suppresses an intra-batch paraphrase against an earlier-accepted new case', async () => {
    // Two new cases, no existing corpus. Both resolve to the same vector;
    // the first is kept (becomes part of the corpus), the second collides.
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Log in works'), shred('Sign in succeeds')],
      existingCases: [],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.toDispatch[0].name).toBe('Log in works')
    expect(res.suppressed).toHaveLength(1)
    expect(res.suppressed[0].case.name).toBe('Sign in succeeds')
    expect(res.suppressed[0].matchName).toBe('Log in works')
  })

  it('keeps a new case when the only existing row has no vector (no signal)', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('New test')],
      existingCases: [existing('Existing without vector', undefined)],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
  })

  it('ignores existing vectors from a different embedding model (no false suppression on model swap)', async () => {
    // Identical vector, but the existing row was embedded by a DIFFERENT
    // model — cosine across models is meaningless, so it must not match.
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('New after model swap')],
      existingCases: [existing('Old model row', [1, 0, 0], 'some-old-model')],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
  })

  it('ignores a resolved vector of the wrong dimension (model drift)', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('New')],
      existingCases: [existing('Existing', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([1, 0]), // 2-D, expected 3-D → kept
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
  })

  it('keeps a new item whose resolved vector is from a stale model (no cross-model suppression)', async () => {
    // The pass-through path (proposer) can hand back a candidate's stored
    // vector from BEFORE a model swap — same dims, different model. Even
    // though it is identical to an active-model corpus vector, cosine across
    // models is meaningless, so the item must be kept, not suppressed.
    const staleVec = { vector: [1, 0, 0], embeddingModel: 'stale-model', embeddingDimensions: 3, embeddedAt: new Date() }
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('New with a stale-model vector')],
      existingCases: [existing('Existing', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: () => staleVec,
      skip: skipFixtures,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
  })

  it('with no injected judge, a threshold match suppresses with mode "cosine"', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Dup')],
      existingCases: [existing('Existing', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
    })
    expect(res.suppressed).toHaveLength(1)
    expect(res.suppressed[0].mode).toBe('cosine')
    expect(res.suppressed[0].rationale).toBeUndefined()
    expect(res.counters).toEqual({ escalated: 0, suppressed: 1, rescued: 0, judgeFailures: 0 })
  })

  it('is item-generic: works for a non-ShreddedTestCase item with pass-through vectors', async () => {
    // A candidate-shaped item that carries its OWN stored vector — the
    // proposer's shape. `resolveVector` reads the item's vector (no embed),
    // and there is no fixture concept, so no `skip`.
    interface CandidateLike { name: string; description: string; embedding: ReturnType<typeof vec> | null }
    const items: CandidateLike[] = [
      { name: 'Search returns results for a valid query', description: 'happy path', embedding: vec([1, 0, 0]) },
      { name: 'Searching finds matching rows', description: 'paraphrase', embedding: vec([1, 0, 0]) },
      { name: 'Sorting orders results ascending', description: 'unrelated', embedding: vec([0, 1, 0]) },
    ]
    const res = await partitionBySemanticSimilarity({
      newCases: items,
      existingCases: [],
      threshold: 0.88,
      resolveVector: (c: CandidateLike) => c.embedding,
    })
    // First kept, second is an intra-batch paraphrase (suppressed), third differs (kept).
    expect(res.toDispatch.map(c => c.name)).toEqual([
      'Search returns results for a valid query',
      'Sorting orders results ascending',
    ])
    expect(res.suppressed).toHaveLength(1)
    expect(res.suppressed[0].case.name).toBe('Searching finds matching rows')
  })
})

describe('partitionBySemanticSimilarity — injected judge', () => {
  it('escalates a threshold match to the judge; "same" suppresses with mode "judge" + rationale', async () => {
    const adjudicate = vi.fn().mockResolvedValue({ verdict: 'same', reason: 'both check the dashboard loads' })
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Sign in with valid credentials')],
      existingCases: [existing('Authenticated user reaches dashboard', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
      adjudicate,
    })
    expect(adjudicate).toHaveBeenCalledTimes(1)
    expect(res.toDispatch).toHaveLength(0)
    expect(res.suppressed).toHaveLength(1)
    expect(res.suppressed[0].mode).toBe('judge')
    expect(res.suppressed[0].rationale).toBe('both check the dashboard loads')
    expect(res.counters).toEqual({ escalated: 1, suppressed: 1, rescued: 0, judgeFailures: 0 })
  })

  it('"different" rescues the case (kept), never suppresses', async () => {
    const adjudicate = vi.fn().mockResolvedValue({ verdict: 'different', reason: 'AND vs OR operator' })
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Search with AND operator')],
      existingCases: [existing('Search with OR operator', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
      adjudicate,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
    expect(res.counters).toEqual({ escalated: 1, suppressed: 0, rescued: 1, judgeFailures: 0 })
  })

  it('"uncertain" also keeps the case', async () => {
    const adjudicate = vi.fn().mockResolvedValue({ verdict: 'uncertain', reason: 'ambiguous' })
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Maybe a dup')],
      existingCases: [existing('Existing', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
      adjudicate,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.counters.rescued).toBe(1)
    expect(res.suppressed).toHaveLength(0)
  })

  it('a judge failure (null) keeps the case (fail-open) and counts a judgeFailure', async () => {
    const adjudicate = vi.fn().mockResolvedValue(null)
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Judge down')],
      existingCases: [existing('Existing', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([1, 0, 0]),
      skip: skipFixtures,
      adjudicate,
    })
    expect(res.toDispatch).toHaveLength(1)
    expect(res.suppressed).toHaveLength(0)
    expect(res.counters).toEqual({ escalated: 1, suppressed: 0, rescued: 0, judgeFailures: 1 })
  })

  it('does NOT call the judge for a below-threshold case', async () => {
    // Orthogonal vectors → score 0, below threshold → no escalation.
    const adjudicate = vi.fn().mockResolvedValue({ verdict: 'same', reason: 'x' })
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('Unrelated')],
      existingCases: [existing('Existing', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([0, 1, 0]),
      skip: skipFixtures,
      adjudicate,
    })
    expect(adjudicate).not.toHaveBeenCalled()
    expect(res.toDispatch).toHaveLength(1)
    expect(res.counters).toEqual({ escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 })
  })
})

describe('env resolvers', () => {
  const ENABLED = 'TESTCASE_SEMANTIC_DEDUP_ENABLED'
  const THRESH = 'TESTCASE_SEMANTIC_DEDUP_THRESHOLD'
  beforeEach(() => {
    delete process.env[ENABLED]
    delete process.env[THRESH]
  })

  it('defaults enabled ON when unset', () => {
    expect(resolveSemanticDedupEnabled()).toBe(true)
  })

  it('honors explicit off values', () => {
    for (const v of ['false', '0', 'off', 'no']) {
      process.env[ENABLED] = v
      expect(resolveSemanticDedupEnabled()).toBe(false)
    }
  })

  it('takes the threshold measured for the configured model', () => {
    // Not a fixed number any more. The value belongs to the model that
    // produced the vectors: 0.88 flags 20.2% of this corpus under one
    // model and 49.0% under another. See ADR 0035.
    process.env.EMBEDDING_MODEL = 'sentence-transformers/all-MiniLM-L6-v2'
    expect(resolveSemanticDedupThreshold()).toBe(0.863)

    process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
    expect(resolveSemanticDedupThreshold()).toBe(0.88)
  })

  it('errs high for a model nobody has measured', () => {
    // Too high leaves duplicates somebody can see; too low suppresses
    // things that are actually different. Err toward the visible one.
    process.env.EMBEDDING_MODEL = 'some-model-we-have-never-measured'
    expect(resolveSemanticDedupThreshold()).toBe(UNMEASURED_TESTCASE_SEMANTIC_DEDUP_THRESHOLD)
    expect(UNMEASURED_TESTCASE_SEMANTIC_DEDUP_THRESHOLD).toBeGreaterThan(0.88)
  })

  it('falls back to the default on non-numeric / out-of-range values', () => {
    process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
    for (const bad of ['abc', '2', '-3', '']) {
      process.env[THRESH] = bad
      expect(resolveSemanticDedupThreshold()).toBe(0.88)
    }
  })

  it('honors a valid in-range threshold', () => {
    process.env[THRESH] = '0.8'
    expect(resolveSemanticDedupThreshold()).toBe(0.8)
  })
})

describe('resolveSemanticDedupThreshold — AppSettings cascade', () => {
  beforeEach(() => {
    delete process.env.TESTCASE_SEMANTIC_DEDUP_THRESHOLD
    _setCachedAppSettingsForTests(null)
  })
  afterEach(() => _setCachedAppSettingsForTests(null))

  it('prefers the AppSettings doc value over env and built-in', () => {
    process.env.TESTCASE_SEMANTIC_DEDUP_THRESHOLD = '0.80'
    _setCachedAppSettingsForTests({ testSimilarity: { duplicateThreshold: 0.95 } })
    expect(resolveSemanticDedupThreshold()).toBe(0.95)
  })

  it('falls through to env when the doc value is unset', () => {
    process.env.TESTCASE_SEMANTIC_DEDUP_THRESHOLD = '0.80'
    _setCachedAppSettingsForTests({})
    expect(resolveSemanticDedupThreshold()).toBe(0.80)
  })

  it('ignores an out-of-range doc value and falls through', () => {
    process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
    _setCachedAppSettingsForTests({ testSimilarity: { duplicateThreshold: 1.5 } })
    expect(resolveSemanticDedupThreshold()).toBe(0.88)
  })
})

describe('topCoverageMatch (cosine-only, stored vectors)', () => {
  it('returns the nearest existing match at/above threshold', () => {
    const m = topCoverageMatch({
      vector: [1, 0, 0],
      embeddingModel: TEST_MODEL,
      embeddingDimensions: 3,
      existingCases: [existing('Existing dup', [1, 0, 0]), existing('Unrelated', [0, 1, 0])],
      threshold: 0.88,
    })
    expect(m).toEqual({ name: 'Existing dup', score: expect.any(Number) })
    expect(m!.score).toBeGreaterThanOrEqual(0.88)
  })

  it('returns null when nothing clears the threshold', () => {
    const m = topCoverageMatch({
      vector: [1, 0, 0], embeddingModel: TEST_MODEL, embeddingDimensions: 3,
      existingCases: [existing('Unrelated', [0, 1, 0])], threshold: 0.88,
    })
    expect(m).toBeNull()
  })

  it('returns null when the item has no stored vector (no embed fallback)', () => {
    const m = topCoverageMatch({
      vector: undefined, embeddingModel: TEST_MODEL, embeddingDimensions: 3,
      existingCases: [existing('Existing', [1, 0, 0])], threshold: 0.88,
    })
    expect(m).toBeNull()
  })

  it('excludes corpus rows from a different embedding model', () => {
    const m = topCoverageMatch({
      vector: [1, 0, 0], embeddingModel: TEST_MODEL, embeddingDimensions: 3,
      existingCases: [existing('Other model', [1, 0, 0], 'some-other-model')], threshold: 0.88,
    })
    expect(m).toBeNull()
  })
})

describe('partitionBySemanticSimilarity — outcomes and a fixed comparison set', () => {
  it('reports each item\'s decision and the existing case it was compared with', async () => {
    const byName: Record<string, number[] | null> = { near: [1, 0, 0], far: [0, 1, 0], none: null }
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('near'), shred('far'), shred('none')],
      existingCases: [existing('Target', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: item => (byName[item.name] ? vec(byName[item.name]!) : null),
      adjudicate: async () => ({ verdict: 'different', reason: 'test' }),
    })
    expect(res.outcomes.map(o => [o.item.name, o.decision, o.matchedId])).toEqual([
      ['near', 'different', 'id-Target'],
      ['far', 'below', 'id-Target'],
      ['none', 'no-vector', undefined],
    ])
  })

  it('lists existing cases left out of the comparison for lack of a usable vector', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('x')],
      existingCases: [existing('Has vector', [1, 0, 0]), existing('No vector'), existing('Stale', [1, 0, 0], 'old-model')],
      threshold: 0.88,
      resolveVector: rv([0, 1, 0]),
    })
    expect(res.excludedExistingIds.sort()).toEqual(['id-No vector', 'id-Stale'])
  })

  it('by default compares a later item with an earlier kept one', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('first'), shred('second')],
      existingCases: [],
      threshold: 0.88,
      resolveVector: rv([0, 0, 1]),
    })
    expect(res.toDispatch.map(t => t.name)).toEqual(['first'])
    expect(res.outcomes[1]?.decision).toBe('cosine')
    // Matched the earlier batch item, not an existing case.
    expect(res.outcomes[1]?.matchedId).toBeUndefined()
  })

  it('with a fixed set, compares only with the existing cases', async () => {
    const res = await partitionBySemanticSimilarity({
      newCases: [shred('first'), shred('second')],
      existingCases: [existing('Elsewhere', [1, 0, 0])],
      threshold: 0.88,
      resolveVector: rv([0, 0, 1]),
      fixedCorpus: true,
    })
    expect(res.toDispatch.map(t => t.name)).toEqual(['first', 'second'])
    expect(res.outcomes.map(o => o.decision)).toEqual(['below', 'below'])
  })
})
