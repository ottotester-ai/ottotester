/**
 * `upsertHints` — outcome shape + grace hold-back contract.
 *
 * Covers the load-bearing pieces of the policy layer that aren't already
 * verified by the matcher / spec / repository unit tests:
 *
 *   - The structured `UpsertResult` (current shape: `gracedOut`,
 *     `validationRejected` instead of the old `rejected`).
 *   - Grace hold-back: a candidate matching a hint authored within the
 *     `GRACE_RUN_COUNT` window is skipped, increments `gracedOut`, and
 *     does NOT call `reinforceHint` / `supersedeHint`. Inserts (no
 *     existing match) bypass the rule.
 *   - Validation failures still go to `validationRejected` and never
 *     reach the match step.
 *   - Same-run repeated reinforcement: the second pass for a hint just
 *     authored by the current run is held back, locking the per-run
 *     signal-integrity invariant behind the grace rule.
 *
 * Mocking strategy follows the codebase pattern (see
 * `retrieval/__tests__/fetchHints.test.ts`): mock the repository modules
 * + the embedding helper at file scope, then stub responses per-test in
 * `beforeEach`. The grace-set lookup goes through
 * `domain/testRuns/runRepository.findRecentRunIdsForVariant` so we
 * mock that helper directly rather than the raw
 * `TestRun.find().sort()...` chain. No Mongo, no AI SDK calls.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@server/domain/hints/hintRepository.js', () => ({
  findAllForVariant: vi.fn(),
  insertHint: vi.fn(),
  reinforceHint: vi.fn(),
  supersedeHint: vi.fn(),
  deactivateHint: vi.fn(),
  countActiveForVariant: vi.fn(),
}))

// Partial mock — `tryEmbedHint` is the only function `hintUpsert` calls
// dynamically per-candidate; everything else (`resolveEmbeddingDimensions`
// etc.) keeps its real implementation. Since these tests don't exercise
// the semantic-dedup path (`tryEmbedHint` returns null → no embedding
// → dedup short-circuits), the real `resolveEmbeddingDimensions` is fine.
vi.mock('@server/domain/hints/retrieval/embed.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/hints/retrieval/embed.js')>(
    '@server/domain/hints/retrieval/embed.js',
  )
  return {
    ...actual,
    tryEmbedHint: vi.fn(async () => null),
  }
})

// `getRecentRunIds` calls `runRepo.findRecentRunIdsForVariant(variantId,
// count)`. Mock the module so each test can queue the run-id list the
// grace-window check should see.
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRecentRunIdsForVariant: vi.fn(),
}))

// `purgeInactiveHints` uses `Hint.findByIdAndDelete` directly. We don't
// exercise the inactive-hint branch here, but the import must resolve.
vi.mock('@server/db/models/Hint.js', () => ({
  Hint: { findByIdAndDelete: vi.fn() },
}))

import * as hintRepo from '@server/domain/hints/hintRepository.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import {
  upsertHints,
  enforceCap,
  GRACE_RUN_COUNT,
  MAX_HINTS_PER_VARIANT,
  DEFAULT_MAX_HINTS_PER_VARIANT,
  resolveMaxHintsPerVariant,
} from '@server/domain/hints/hintUpsert.js'
import type { IHint } from '@server/db/models/Hint.js'
import type { HintCandidate } from '@server/domain/hints/hintMatchers.js'

/** Build an IHint with the fields `findMatch`, scoring, and the grace
 * check actually read. Other fields are left at sensible defaults so
 * the test stays narrow. */
function makeHint(overrides: Partial<IHint> & { _id: string; sourceRunId: string }): IHint {
  return {
    workspaceId: 'ws-1',
    variantId: 'v-1',
    source: 'generator',
    category: 'timing',
    pattern: 'Wait for network idle before asserting',
    createdAt: new Date(),
    confirmationCount: 1,
    lastConfirmedAt: new Date(),
    failureCount: 0,
    active: true,
    ...overrides,
  } as IHint
}

/** Stub the recent-run-ids lookup with the list the grace-window check
 * should observe. The production helper returns string ids directly (the
 * `.find(...).sort(...).select(...).lean(...).exec()` chain is hidden
 * inside `runRepository`), so the mock is a single-value resolve. */
function stubRecentRunIds(ids: string[]) {
  vi.mocked(runRepo.findRecentRunIdsForVariant).mockResolvedValue(ids)
}

const baseInput = {
  workspaceId: 'ws-1',
  variantId: 'v-1',
  runId: 'run-current',
  source: 'generator' as const,
  applicationId: 'app-1',
}

beforeEach(() => {
  // Default to an empty corpus; tests that need an existing hint stack
  // their own value via `mockResolvedValue([...])` (sticky) or
  // `mockResolvedValueOnce` queues. Sticky default keeps the
  // `purgeInactiveHints` second call from blowing up on tests that
  // don't care about the active-corpus shape.
  vi.mocked(hintRepo.findAllForVariant).mockReset().mockResolvedValue([])
  vi.mocked(hintRepo.insertHint).mockReset().mockResolvedValue('new-id')
  vi.mocked(hintRepo.reinforceHint).mockReset().mockResolvedValue(undefined)
  vi.mocked(hintRepo.supersedeHint).mockReset().mockResolvedValue(undefined)
  vi.mocked(hintRepo.deactivateHint).mockReset().mockResolvedValue(undefined)
  vi.mocked(hintRepo.countActiveForVariant).mockReset().mockResolvedValue(0)
  vi.mocked(runRepo.findRecentRunIdsForVariant).mockReset()
  stubRecentRunIds([])
})

describe('upsertHints — UpsertResult shape', () => {
  it('returns the structured result with all seven counters at zero for an empty batch', async () => {
    const result = await upsertHints({ ...baseInput, candidates: [] })
    expect(result).toEqual({
      inserted: 0,
      reinforced: 0,
      superseded: 0,
      gracedOut: 0,
      evicted: 0,
      validationRejected: 0,
      semanticDropped: 0,
    })
    // Empty-batch shortcut — no repo touch, no recent-runs query.
    expect(hintRepo.findAllForVariant).not.toHaveBeenCalled()
    expect(runRepo.findRecentRunIdsForVariant).not.toHaveBeenCalled()
  })

  it('counts a fresh insert in `inserted` (and nothing else)', async () => {
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([])
    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })
    expect(result.inserted).toBe(1)
    expect(result.reinforced).toBe(0)
    expect(result.superseded).toBe(0)
    expect(result.gracedOut).toBe(0)
    expect(result.validationRejected).toBe(0)
    expect(hintRepo.insertHint).toHaveBeenCalledTimes(1)
  })
})

describe('upsertHints — validation rejection', () => {
  it('routes hintSpec failures to `validationRejected` without consulting findMatch', async () => {
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([])
    // A `selector`-category candidate with no element AND no selector is
    // an error-severity violation in `validateHint` (selectors must
    // identify a target). The exact rule id isn't load-bearing for this
    // test — what matters is that the count lands in `validationRejected`
    // and that no insert/reinforce/supersede call fires.
    const bogus: HintCandidate = {
      category: 'selector',
      pattern: 'Try clicking the thing',
    }
    const result = await upsertHints({ ...baseInput, candidates: [bogus] })
    expect(result.validationRejected).toBe(1)
    expect(result.inserted).toBe(0)
    expect(result.reinforced).toBe(0)
    expect(result.superseded).toBe(0)
    expect(result.gracedOut).toBe(0)
    expect(hintRepo.insertHint).not.toHaveBeenCalled()
    expect(hintRepo.reinforceHint).not.toHaveBeenCalled()
    expect(hintRepo.supersedeHint).not.toHaveBeenCalled()
  })
})

describe('upsertHints — grace hold-back', () => {
  it('skips reinforce and increments `gracedOut` when the matched hint is from a recent run', async () => {
    const existing = makeHint({
      _id: 'h-1',
      sourceRunId: 'run-recent',
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([existing])
    stubRecentRunIds(['run-recent', 'run-other'])

    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })

    expect(result.gracedOut).toBe(1)
    expect(result.reinforced).toBe(0)
    expect(result.superseded).toBe(0)
    expect(result.inserted).toBe(0)
    expect(result.validationRejected).toBe(0)
    expect(hintRepo.reinforceHint).not.toHaveBeenCalled()
    expect(hintRepo.supersedeHint).not.toHaveBeenCalled()
    expect(hintRepo.insertHint).not.toHaveBeenCalled()
  })

  it('skips supersede and increments `gracedOut` when the contradicting match is recent', async () => {
    // Selector contradiction: same element, different selector. The
    // recent-run authorship still wins — we hold back the supersede.
    const existing = makeHint({
      _id: 'h-2',
      sourceRunId: 'run-recent',
      category: 'selector',
      element: 'Submit button',
      selector: 'button.submit',
      pattern: undefined,
    })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([existing])
    stubRecentRunIds(['run-recent'])

    const candidate: HintCandidate = {
      category: 'selector',
      element: 'Submit button',
      selector: 'getByRole("button", { name: "Submit" })',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })

    expect(result.gracedOut).toBe(1)
    expect(result.superseded).toBe(0)
    expect(hintRepo.supersedeHint).not.toHaveBeenCalled()
  })

  it('does NOT hold back inserts — no existing match means no grace check applies', async () => {
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([])
    // Even though the current run is in the recent-runs window, an
    // insert (no match found) bypasses the rule entirely.
    stubRecentRunIds([baseInput.runId])

    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'Always wait for the spinner to clear before clicking',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })

    expect(result.inserted).toBe(1)
    expect(result.gracedOut).toBe(0)
    expect(hintRepo.insertHint).toHaveBeenCalledTimes(1)
  })

  it('reinforces normally when the matched hint is OUTSIDE the grace window', async () => {
    const existing = makeHint({
      _id: 'h-3',
      sourceRunId: 'run-very-old',
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([existing])
    // Recent runs do NOT include the hint's source — grace doesn't apply.
    stubRecentRunIds(['run-recent-1', 'run-recent-2'])

    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })

    expect(result.reinforced).toBe(1)
    expect(result.gracedOut).toBe(0)
    expect(hintRepo.reinforceHint).toHaveBeenCalledTimes(1)
  })

  it('regression: same-run repeated reinforcement is held back on the second pass', async () => {
    // Simulates the mid-run extraction scenario: the same
    // run inserts a hint, then later in that same run another extraction
    // pass tries to reinforce it. Without the grace hold-back, this would
    // double-count `confirmationCount`. With it, the second pass is
    // graced out.
    //
    // Each `upsertHints` invocation calls `findAllForVariant` twice:
    // once for the snapshot at the top, and once inside
    // `purgeInactiveHints` near the bottom. Two invocations therefore
    // queue four return values; the inactive-purge calls always get
    // `[]` (no inactive hints to purge in these tests).
    const persisted = makeHint({
      _id: 'h-fresh',
      sourceRunId: baseInput.runId,
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    })
    vi.mocked(hintRepo.findAllForVariant)
      .mockResolvedValueOnce([])          // pass 1 — snapshot
      .mockResolvedValueOnce([])          // pass 1 — purge
      .mockResolvedValueOnce([persisted]) // pass 2 — snapshot
      .mockResolvedValueOnce([])          // pass 2 — purge
    stubRecentRunIds([baseInput.runId])

    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    }
    const first = await upsertHints({ ...baseInput, candidates: [candidate] })
    expect(first.inserted).toBe(1)

    // Pass 2: corpus now has the just-inserted hint, authored by the
    // current run. Same candidate → match found → grace hold-back fires.
    const second = await upsertHints({ ...baseInput, candidates: [candidate] })
    expect(second.gracedOut).toBe(1)
    expect(second.reinforced).toBe(0)
    expect(second.inserted).toBe(0)
    // Crucially: no second reinforce call, so `confirmationCount` on the
    // persisted doc never inflates within this run.
    expect(hintRepo.reinforceHint).not.toHaveBeenCalled()
  })

  it('only fetches the recent-run set once per upsert (reused for cap eviction)', async () => {
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([])
    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'Always wait for network idle before asserting on dynamic content',
    }
    await upsertHints({ ...baseInput, candidates: [candidate] })
    // One recent-runs lookup — the grace set captured before the
    // candidate loop is reused by `enforceCap`.
    expect(runRepo.findRecentRunIdsForVariant).toHaveBeenCalledTimes(1)
  })
})

describe('upsertHints — exported constants', () => {
  it('exposes the grace-run window count (consumed by callers building grace sets)', () => {
    expect(GRACE_RUN_COUNT).toBeGreaterThan(0)
  })
})

/**
 * `enforceCap` efficacy-aware eviction.
 *
 * `enforceCap` evicts hints ascending by `evictionScore` once a variant
 * is over `MAX_HINTS_PER_VARIANT`. `evictionScore` is efficacy-aware,
 * gated on `HINT_EFFICACY_RERANK`.
 *
 * These tests drive `enforceCap` directly with a tiny crafted corpus:
 * `countActiveForVariant` is stubbed one over the cap so `overage` = 1
 * (exactly one hint is evicted) and `findAllForVariant` returns two
 * non-grace candidates. The hint that gets `deactivateHint`'d is the
 * lowest-scoring one — which the flag flips.
 */
describe('enforceCap — efficacy-aware eviction', () => {
  let savedFlag: string | undefined

  beforeEach(() => {
    savedFlag = process.env.HINT_EFFICACY_RERANK
    // One over the cap → overage = 1 → exactly one eviction.
    vi.mocked(hintRepo.countActiveForVariant).mockResolvedValue(MAX_HINTS_PER_VARIANT + 1)
  })

  afterEach(() => {
    if (savedFlag === undefined) delete process.env.HINT_EFFICACY_RERANK
    else process.env.HINT_EFFICACY_RERANK = savedFlag
  })

  // `proven`: well-confirmed, fresh, proven-EFFECTIVE (100/100 heals).
  // `ineffective`: identically well-confirmed and fresh, but proven-
  // INEFFECTIVE (0/100 heals). Same `computeScore`, opposite efficacy.
  function corpus() {
    const proven = makeHint({
      _id: 'h-proven',
      sourceRunId: 'run-old',
      confirmationCount: 10,
      failureCount: 0,
      lastConfirmedAt: new Date(),
      effectiveCount: 100,
      adoptedCount: 100,
    } as Partial<IHint> & { _id: string; sourceRunId: string })
    const ineffective = makeHint({
      _id: 'h-ineffective',
      sourceRunId: 'run-old',
      confirmationCount: 10,
      failureCount: 0,
      lastConfirmedAt: new Date(),
      effectiveCount: 0,
      adoptedCount: 100,
    } as Partial<IHint> & { _id: string; sourceRunId: string })
    return { proven, ineffective }
  }

  it('flag OFF: evicts by computeScore — efficacy does not break the tie', async () => {
    delete process.env.HINT_EFFICACY_RERANK
    const { proven, ineffective } = corpus()
    // `proven` is listed first; with equal computeScore the sort
    // tiebreaks by oldest `lastConfirmedAt` (equal here) → input order
    // holds, so the FIRST listed hint is evicted.
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([proven, ineffective])

    const evicted = await enforceCap('v-1', new Set())

    expect(evicted).toBe(1)
    expect(hintRepo.deactivateHint).toHaveBeenCalledTimes(1)
    // Flag off: efficacy is inert — the proven hint (listed first) is
    // the one evicted, exactly as with plain `computeScore`.
    expect(hintRepo.deactivateHint).toHaveBeenCalledWith('h-proven', expect.any(String))
  })

  it('flag ON: evicts the proven-ineffective hint before the proven-effective one', async () => {
    process.env.HINT_EFFICACY_RERANK = 'true'
    const { proven, ineffective } = corpus()
    // Same input order as the flag-off test — only the flag differs.
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([proven, ineffective])

    const evicted = await enforceCap('v-1', new Set())

    expect(evicted).toBe(1)
    expect(hintRepo.deactivateHint).toHaveBeenCalledTimes(1)
    // Flag on: the efficacy multiplier sinks the ineffective hint's
    // score below the effective one — it is evicted instead.
    expect(hintRepo.deactivateHint).toHaveBeenCalledWith('h-ineffective', expect.any(String))
  })

  it('flag ON: a proven-ineffective hint is evicted before a merely-old, unproven one', async () => {
    process.env.HINT_EFFICACY_RERANK = 'true'
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
    // `aged`: old (recency-decayed computeScore) but NO heal track
    // record → efficacy multiplier 1.0 (neutral).
    const aged = makeHint({
      _id: 'h-aged',
      sourceRunId: 'run-old',
      confirmationCount: 10,
      failureCount: 0,
      lastConfirmedAt: sixtyDaysAgo,
      effectiveCount: 0,
      adoptedCount: 0,
    } as Partial<IHint> & { _id: string; sourceRunId: string })
    // `ineffective`: fresh, well-confirmed (higher raw computeScore),
    // but proven-INEFFECTIVE → multiplier < 1 sinks it below `aged`.
    const ineffective = makeHint({
      _id: 'h-ineffective',
      sourceRunId: 'run-old',
      confirmationCount: 10,
      failureCount: 0,
      lastConfirmedAt: new Date(),
      effectiveCount: 0,
      adoptedCount: 100,
    } as Partial<IHint> & { _id: string; sourceRunId: string })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([aged, ineffective])

    const evicted = await enforceCap('v-1', new Set())

    expect(evicted).toBe(1)
    // Despite the higher raw computeScore, the proven-ineffective hint
    // is evicted first — efficacy beats mere recency.
    expect(hintRepo.deactivateHint).toHaveBeenCalledWith('h-ineffective', expect.any(String))
  })

  it('flag OFF: the merely-old hint is evicted before the proven-ineffective one (no efficacy)', async () => {
    delete process.env.HINT_EFFICACY_RERANK
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
    const aged = makeHint({
      _id: 'h-aged',
      sourceRunId: 'run-old',
      confirmationCount: 10,
      failureCount: 0,
      lastConfirmedAt: sixtyDaysAgo,
      effectiveCount: 0,
      adoptedCount: 0,
    } as Partial<IHint> & { _id: string; sourceRunId: string })
    const ineffective = makeHint({
      _id: 'h-ineffective',
      sourceRunId: 'run-old',
      confirmationCount: 10,
      failureCount: 0,
      lastConfirmedAt: new Date(),
      effectiveCount: 0,
      adoptedCount: 100,
    } as Partial<IHint> & { _id: string; sourceRunId: string })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([aged, ineffective])

    const evicted = await enforceCap('v-1', new Set())

    expect(evicted).toBe(1)
    // Flag off: ordering follows raw computeScore — the recency-decayed
    // `aged` hint scores lowest and is evicted, efficacy ignored.
    expect(hintRepo.deactivateHint).toHaveBeenCalledWith('h-aged', expect.any(String))
  })
})

/**
 * Per-variant hint store cap — env-tunable (default raised
 * from an earlier 30 to 100). The resolver follows the same shape as
 * the other hint knobs (out-of-range fallback to default), and
 * `enforceCap` reads it at call time so a mid-process env flip takes
 * effect immediately — proving the wiring is what these tests pin.
 */
describe('MAX_HINTS_PER_VARIANT — env-tunable resolver', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env.MAX_HINTS_PER_VARIANT
    delete process.env.MAX_HINTS_PER_VARIANT
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.MAX_HINTS_PER_VARIANT
    else process.env.MAX_HINTS_PER_VARIANT = saved
  })

  it('default resolved value is 100', () => {
    expect(resolveMaxHintsPerVariant()).toBe(100)
    expect(DEFAULT_MAX_HINTS_PER_VARIANT).toBe(100)
  })

  it('exposed const is stable across mid-process env flips (snapshot at module load)', () => {
    // Capture the const's value before mutating the env. Whatever the
    // module saw at load time — whether that was the default 100 or an
    // env-set value the test runner injected — the const should NOT
    // change when env is flipped mid-process. The resolver-based path
    // (`resolveMaxHintsPerVariant()`, `enforceCap`'s internal call) is
    // what tracks live env; the bare-name const is a load-time snapshot
    // for backward compat. (Copilot review: avoid asserting the const
    // equals the default at load time, which assumed a clean env that
    // CI / test runner globals may not provide.)
    const snapshot = MAX_HINTS_PER_VARIANT
    process.env.MAX_HINTS_PER_VARIANT = '77'
    // Resolver picks up the new env immediately…
    expect(resolveMaxHintsPerVariant()).toBe(77)
    // …but the load-time const is unchanged.
    expect(MAX_HINTS_PER_VARIANT).toBe(snapshot)
  })

  it('honors a valid integer override', () => {
    process.env.MAX_HINTS_PER_VARIANT = '50'
    expect(resolveMaxHintsPerVariant()).toBe(50)
  })

  it('falls back to the default on zero / negative / non-integer / non-numeric values', () => {
    for (const bad of ['0', '-5', '3.5', 'lots', '']) {
      process.env.MAX_HINTS_PER_VARIANT = bad
      expect(resolveMaxHintsPerVariant()).toBe(DEFAULT_MAX_HINTS_PER_VARIANT)
    }
  })

  it('falls back to the default on values above the sanity bound (1000)', () => {
    process.env.MAX_HINTS_PER_VARIANT = '5000'
    expect(resolveMaxHintsPerVariant()).toBe(DEFAULT_MAX_HINTS_PER_VARIANT)
  })

  it('enforceCap reads the env value at call time — eviction kicks in at the override', async () => {
    // Cap to 50; corpus is 51 active hints → overage = 1 → exactly one
    // eviction. With the old hard-coded 30, this test would have
    // tried to evict 21 (51 - 30); the override wiring makes the math
    // come out to 1 evicted instead.
    process.env.MAX_HINTS_PER_VARIANT = '50'
    vi.mocked(hintRepo.countActiveForVariant).mockResolvedValue(51)
    const corpus: IHint[] = Array.from({ length: 51 }, (_, i) =>
      makeHint({
        _id: `h-${i}`,
        sourceRunId: 'run-old',
        confirmationCount: 1,
        failureCount: 0,
        lastConfirmedAt: new Date(Date.now() - i * 1000),
      } as Partial<IHint> & { _id: string; sourceRunId: string }),
    )
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue(corpus)

    const evicted = await enforceCap('v-1', new Set())
    expect(evicted).toBe(1)
    expect(hintRepo.deactivateHint).toHaveBeenCalledTimes(1)
  })

  it('enforceCap does not evict when count is at or below the resolved cap', async () => {
    process.env.MAX_HINTS_PER_VARIANT = '50'
    vi.mocked(hintRepo.countActiveForVariant).mockResolvedValue(50)
    const evicted = await enforceCap('v-1', new Set())
    expect(evicted).toBe(0)
    expect(hintRepo.deactivateHint).not.toHaveBeenCalled()
  })

  it('enforceCap evicts at the default-100 boundary with no env override', async () => {
    // Pins the default-default scenario: with no env set, eviction
    // kicks in once the corpus exceeds 100, not the legacy 30.
    vi.mocked(hintRepo.countActiveForVariant).mockResolvedValue(101)
    const corpus: IHint[] = Array.from({ length: 101 }, (_, i) =>
      makeHint({
        _id: `h-${i}`,
        sourceRunId: 'run-old',
        confirmationCount: 1,
        failureCount: 0,
        lastConfirmedAt: new Date(Date.now() - i * 1000),
      } as Partial<IHint> & { _id: string; sourceRunId: string }),
    )
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue(corpus)

    const evicted = await enforceCap('v-1', new Set())
    expect(evicted).toBe(1)
  })
})
