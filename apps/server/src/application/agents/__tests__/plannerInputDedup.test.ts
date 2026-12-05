/**
 * Pick-time dedup — stop planning a test the variant already has.
 *
 * A real run spent 50 planner iterations and 16½ minutes on a saved candidate
 * pick that had already become a test case, then dropped the result at the
 * post-planner filter and reported success. Every deduper we had ran on
 * planner OUTPUT, so none of them could prevent the work — only discard it.
 *
 * These cover the decision itself. The three predicates are ordered cheapest
 * and most certain first, and every uncertain signal keeps the candidate:
 * a wrongly-kept candidate costs one planning pass, a wrongly-skipped one
 * costs coverage the operator explicitly asked for.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

const env = vi.hoisted(() => ({ dedupOn: true, threshold: 0.88 }))

vi.mock('@server/domain/testCases/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/testCases/index.js')>(
    '@server/domain/testCases/index.js',
  )
  return {
    ...actual,
    resolveSemanticDedupEnabled: () => env.dedupOn,
    resolveSemanticDedupThreshold: () => env.threshold,
  }
})

const { findExistingCoverage, shouldSkipPlanningEntirely } = await import(
  '@server/application/agents/planner.js'
)

/** 1536 is the live embedding width; the values only need to be comparable. */
function vec(seed: number, dims = 1536): number[] {
  return Array.from({ length: dims }, (_, i) => Math.sin((i + 1) * seed))
}

function existing(over: Partial<TestCaseRow> = {}): TestCaseRow {
  return {
    _id: 'tc-1',
    name: 'Search stopword in document body',
    type: 'test',
    embeddingModel: 'text-embedding-3-small',
    embeddingDimensions: 1536,
    ...over,
  } as unknown as TestCaseRow
}

function candidate(over: Record<string, unknown> = {}) {
  return {
    _id: 'cand-1',
    name: 'Search stopword in document body',
    description: 'Search for a stopword that appears in the body',
    embeddingModel: 'text-embedding-3-small',
    embeddingDimensions: 1536,
    ...over,
  }
}

beforeEach(() => {
  env.dedupOn = true
  env.threshold = 0.88
})

describe('findExistingCoverage — the source link', () => {
  it('skips a candidate whose test carries its candidateTestId', async () => {
    const found = await findExistingCoverage(
      candidate(),
      [existing({ candidateTestId: 'cand-1' })],
      undefined,
    )
    expect(found?.name).toBe('Search stopword in document body')
  })

  it('skips even when the test has since been RENAMED', async () => {
    // The case exact-name matching provably cannot cover, and the strongest
    // proof the durable link is what is being used. This is the repro: the
    // existing test carried the picked candidate's id.
    const found = await findExistingCoverage(
      candidate({ name: 'Search stopword in document body' }),
      [existing({ _id: 'tc-9', name: 'Totally different title now', candidateTestId: 'cand-1' })],
      undefined,
    )
    expect(found?.name).toBe('Totally different title now')
  })

  it('does not match a link belonging to a different candidate', async () => {
    const found = await findExistingCoverage(
      candidate({ name: 'Something else entirely' }),
      [existing({ name: 'Unrelated', candidateTestId: 'cand-OTHER' })],
      undefined,
    )
    expect(found).toBeNull()
  })
})

describe('findExistingCoverage — exact name', () => {
  it('skips a legacy row created before the link was stamped', async () => {
    const found = await findExistingCoverage(
      candidate(),
      [existing({ candidateTestId: undefined })],
      undefined,
    )
    expect(found?.name).toBe('Search stopword in document body')
  })

  it('ignores fixtures — those dedupe by role elsewhere', async () => {
    const found = await findExistingCoverage(
      candidate(),
      [existing({ type: 'fixture' })],
      undefined,
    )
    expect(found).toBeNull()
  })
})

describe('findExistingCoverage — similarity and the judge', () => {
  const near = vec(0.5)

  it('does NOT skip on a cosine match alone when no judge is configured', async () => {
    // Silently discarding an explicitly-picked candidate on a score is the
    // over-suppression the judge was added to stop.
    const found = await findExistingCoverage(
      candidate({ name: 'Reworded but same idea', vector: near }),
      [existing({ name: 'Original wording', vector: near })],
      undefined,
    )
    expect(found).toBeNull()
  })

  it('skips when the judge says the two are the same', async () => {
    const judge = vi.fn(async () => ({ verdict: 'same' as const, reason: 'same scenario' }))
    const found = await findExistingCoverage(
      candidate({ name: 'Reworded but same idea', vector: near }),
      [existing({ name: 'Original wording', vector: near })],
      judge,
    )
    expect(found?.name).toBe('Original wording')
    expect(found?.detail).toMatch(/similar/)
    expect(judge).toHaveBeenCalledOnce()
  })

  for (const verdict of ['different', 'uncertain'] as const) {
    it(`keeps the candidate on a "${verdict}" verdict`, async () => {
      const judge = vi.fn(async () => ({ verdict, reason: 'not the same' }))
      const found = await findExistingCoverage(
        candidate({ name: 'Reworded', vector: near }),
        [existing({ name: 'Original', vector: near })],
        judge,
      )
      expect(found).toBeNull()
    })
  }

  it('keeps the candidate when the judge fails', async () => {
    const judge = vi.fn(async () => null)
    const found = await findExistingCoverage(
      candidate({ name: 'Reworded', vector: near }),
      [existing({ name: 'Original', vector: near })],
      judge,
    )
    expect(found).toBeNull()
  })

  it('keeps the candidate when it has no vector — never guesses', async () => {
    const judge = vi.fn()
    const found = await findExistingCoverage(
      candidate({ name: 'No vector here', vector: undefined }),
      [existing({ name: 'Original', vector: near })],
      judge as never,
    )
    expect(found).toBeNull()
    expect(judge).not.toHaveBeenCalled()
  })

  it('keeps the candidate when its stored dimensions disagree with its vector', async () => {
    // A corrupted row or provider drift. The corpus is filtered to the stored
    // dimension, so scoring would compare different-length vectors — and
    // `cosineSimilarity` throws on that, which would crash pick validation
    // rather than failing open (caught in review).
    const judge = vi.fn()
    const found = await findExistingCoverage(
      candidate({ name: 'Drifted', vector: vec(0.5, 768), embeddingDimensions: 1536 }),
      [existing({ name: 'Original', vector: near })],
      judge as never,
    )
    expect(found).toBeNull()
    expect(judge).not.toHaveBeenCalled()
  })

  it('keeps the candidate when the embedding models differ', async () => {
    // Cosine across different models is meaningless; comparing anyway would
    // suppress on noise.
    const judge = vi.fn()
    const found = await findExistingCoverage(
      candidate({ name: 'Reworded', vector: near, embeddingModel: 'text-embedding-3-large' }),
      [existing({ name: 'Original', vector: near, embeddingModel: 'text-embedding-3-small' })],
      judge as never,
    )
    expect(found).toBeNull()
    expect(judge).not.toHaveBeenCalled()
  })

  it('does no similarity work at all when semantic dedup is switched off', async () => {
    env.dedupOn = false
    const judge = vi.fn()
    const found = await findExistingCoverage(
      candidate({ name: 'Reworded', vector: near }),
      [existing({ name: 'Original', vector: near })],
      judge as never,
    )
    expect(found).toBeNull()
    expect(judge).not.toHaveBeenCalled()
  })

  it('still skips on the source link with semantic dedup off', async () => {
    // The link is not a similarity signal, so the kill switch must not
    // disable it.
    env.dedupOn = false
    const found = await findExistingCoverage(
      candidate(),
      [existing({ candidateTestId: 'cand-1', name: 'Renamed' })],
      undefined,
    )
    expect(found?.name).toBe('Renamed')
  })
})

describe('findExistingCoverage — a genuinely new candidate', () => {
  it('is kept and planned as before', async () => {
    const found = await findExistingCoverage(
      candidate({ _id: 'cand-new', name: 'Filter results by date range', vector: vec(3) }),
      [existing({ name: 'Search stopword in document body', vector: vec(41) })],
      vi.fn(async () => ({ verdict: 'same' as const, reason: 'x' })),
    )
    expect(found).toBeNull()
  })

  it('is kept when the variant has no tests at all', async () => {
    expect(await findExistingCoverage(candidate(), [], undefined)).toBeNull()
  })
})

describe("findExistingCoverage — a candidate made from a team's existing test", () => {
  const near = vec(0.5)
  const fromSuite = (over: Record<string, unknown> = {}) =>
    candidate({ sourceTest: { file: 'e2e/search.spec.ts', title: 'finds a stopword' }, ...over })

  it('is planned even when the judge calls it the same as an existing test', async () => {
    const judge = vi.fn(async () => ({ verdict: 'same' as const, reason: 'same scenario' }))
    const found = await findExistingCoverage(
      fromSuite({ name: 'Reworded but same idea', vector: near }),
      [existing({ name: 'Original wording', vector: near })],
      judge,
    )
    expect(found).toBeNull()
    expect(judge).not.toHaveBeenCalled()
  })

  it('is skipped only by a test already linked to it', async () => {
    expect(await findExistingCoverage(fromSuite(), [existing({ name: 'Renamed', candidateTestId: 'cand-1' })], undefined))
      .toEqual({ name: 'Renamed', detail: '' })
  })

  it('is planned even when an existing test has its very name', async () => {
    expect(await findExistingCoverage(fromSuite(), [existing()], undefined)).toBeNull()
  })
})

describe('shouldSkipPlanningEntirely', () => {
  it('skips planning when every pick was covered and there is no prompt', async () => {
    expect(shouldSkipPlanningEntirely({ pickedCount: 1, survivingCount: 0 })).toBe(true)
  })

  it('still plans when free-text instructions remain', () => {
    // The picks are gone but the operator asked for something else too.
    expect(shouldSkipPlanningEntirely({
      pickedCount: 2, survivingCount: 0, aiInstructions: 'Test the checkout flow',
    })).toBe(false)
    expect(shouldSkipPlanningEntirely({
      pickedCount: 2, survivingCount: 0, additionalInstructions: 'Focus on mobile',
    })).toBe(false)
  })

  it('treats whitespace-only instructions as no instructions', () => {
    expect(shouldSkipPlanningEntirely({
      pickedCount: 1, survivingCount: 0, aiInstructions: '   \n ',
    })).toBe(true)
  })

  it('never fires on a pure free-text run', () => {
    // No picks were made, so nothing was filtered — this guard must not
    // touch the ordinary prompt-driven run.
    expect(shouldSkipPlanningEntirely({ pickedCount: 0, survivingCount: 0 })).toBe(false)
  })

  it('never fires while any pick survived', () => {
    expect(shouldSkipPlanningEntirely({ pickedCount: 3, survivingCount: 1 })).toBe(false)
  })
})
