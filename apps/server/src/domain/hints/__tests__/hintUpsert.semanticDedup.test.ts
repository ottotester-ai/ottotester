/**
 * `upsertHints` — write-time semantic dedup.
 *
 * Covers the silent-drop behavior added between hintSpec validation and
 * the existing `findMatch` exact-match branch:
 *
 *   - Paraphrase hits drop silently — no insert, no reinforce, no
 *     supersede; the matching existing hint is byte-for-byte unchanged
 *     (no `confirmationCount` bump, no `lastConfirmedAt` refresh, no
 *     `reinforceHint` / `supersedeHint` call).
 *   - Distinct candidates still flow through to the existing logic.
 *   - Within-batch paraphrase collisions collapse — the second
 *     candidate sees the just-inserted one via the in-memory snapshot
 *     and silent-drops against it.
 *   - `HINT_SEMANTIC_DEDUP_ENABLED=false` bypasses the layer entirely.
 *   - Grace-window interaction: silent-drop fires before grace, so a
 *     paraphrase of a grace-protected hint still drops (grace only
 *     protects against reinforce/supersede, not against drop).
 *   - The candidate embedding is computed at most once per candidate
 *     and reused on the insert path.
 *
 * Mocking strategy mirrors `hintUpsert.test.ts`: mock the repo module
 * + the embedding helper at file scope, then stub responses per-test.
 * For these tests we DO need `tryEmbedHint` to return a real-shaped
 * `HintEmbeddingResult` so `rankByCosine` has vectors to score. The
 * harness gives each test a tiny deterministic embedding map keyed by
 * a substring of the candidate text — paraphrase pairs map to the
 * SAME vector (cosine 1.0 → above threshold), distinct pairs map to
 * ORTHOGONAL vectors (cosine 0 → below threshold). No real embedding
 * API, no real Mongo.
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

// `tryEmbedHint` gets a deterministic per-test mock. Each call returns
// a HintEmbeddingResult whose vector is keyed by a substring fingerprint
// of the input (see `installEmbeddingMap` below). The dimension is
// pinned to whatever `resolveEmbeddingDimensions()` returns so the
// downstream `rankByCosine` dim-filter doesn't reject the vectors.
// `resolveEmbeddingDimensions` itself is the production helper (env-
// resolved, defaults to 1536) — we don't mock it, we use vectors at
// matching length.
vi.mock('@server/domain/hints/retrieval/embed.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/hints/retrieval/embed.js')>(
    '@server/domain/hints/retrieval/embed.js',
  )
  return {
    ...actual,
    tryEmbedHint: vi.fn(),
  }
})

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRecentRunIdsForVariant: vi.fn(),
}))

vi.mock('@server/db/models/Hint.js', () => ({
  Hint: { findByIdAndDelete: vi.fn() },
}))

import * as hintRepo from '@server/domain/hints/hintRepository.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import {
  tryEmbedHint,
  resolveEmbeddingDimensions,
  type HintEmbedInput,
  type HintEmbeddingResult,
} from '@server/domain/hints/retrieval/embed.js'
import { upsertHints } from '@server/domain/hints/hintUpsert.js'
import type { IHint } from '@server/db/models/Hint.js'
import type { HintCandidate } from '@server/domain/hints/hintMatchers.js'

const DIM = resolveEmbeddingDimensions()

/** Build a unit-norm vector at the configured dimension. The first
 * `axis` slots are zero; slot `axis` is 1; the rest are zero — so
 * vectors with different `axis` indices are orthogonal (cosine 0) and
 * vectors with the same `axis` are identical (cosine 1). */
function unitVector(axis: number): number[] {
  const v = new Array(DIM).fill(0) as number[]
  v[axis % DIM] = 1
  return v
}

function makeEmbedding(axis: number): HintEmbeddingResult {
  return {
    vector: unitVector(axis),
    embeddingModel: 'text-embedding-3-small',
    embeddingDimensions: DIM,
    embeddedAt: new Date(),
  }
}

/** Install a deterministic embedding map. Each entry maps a substring
 * fingerprint to the axis index for `unitVector` — when the mocked
 * `tryEmbedHint` is called with an input whose `buildEmbedText` output
 * contains the substring, it returns the matching vector. Order
 * matters: the first matching substring wins, so longer / more-
 * specific fingerprints should be ordered first. */
function installEmbeddingMap(entries: Array<[needle: string, axis: number]>): void {
  vi.mocked(tryEmbedHint).mockImplementation(async (input: HintEmbedInput) => {
    const text = [input.category, input.element, input.pattern, input.antipattern, input.selector]
      .filter(Boolean)
      .join(' ')
    for (const [needle, axis] of entries) {
      if (text.includes(needle)) return makeEmbedding(axis)
    }
    // Unknown input → no embedding. The dedup layer treats null as
    // "couldn't check, fall through to exact-match", which is safer
    // than picking an arbitrary axis and accidentally colliding with
    // another test's vector.
    return null
  })
}

/** Existing-hint factory pre-loaded with a vector at the given axis. */
function makeHintWithVector(
  overrides: Partial<IHint> & { _id: string; sourceRunId: string; axis: number },
): IHint {
  const { axis, ...rest } = overrides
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
    vector: unitVector(axis),
    embeddingModel: 'text-embedding-3-small',
    embeddingDimensions: DIM,
    embeddedAt: new Date(),
    pendingEmbed: false,
    ...rest,
  } as IHint
}

const baseInput = {
  workspaceId: 'ws-1',
  variantId: 'v-1',
  runId: 'run-current',
  source: 'generator' as const,
  applicationId: 'app-1',
}

let savedFlag: string | undefined
let savedThreshold: string | undefined

beforeEach(() => {
  savedFlag = process.env.HINT_SEMANTIC_DEDUP_ENABLED
  savedThreshold = process.env.HINT_SEMANTIC_DEDUP_THRESHOLD

  vi.mocked(hintRepo.findAllForVariant).mockReset().mockResolvedValue([])
  vi.mocked(hintRepo.insertHint).mockReset().mockResolvedValue('new-id')
  vi.mocked(hintRepo.reinforceHint).mockReset().mockResolvedValue(undefined)
  vi.mocked(hintRepo.supersedeHint).mockReset().mockResolvedValue(undefined)
  vi.mocked(hintRepo.deactivateHint).mockReset().mockResolvedValue(undefined)
  vi.mocked(hintRepo.countActiveForVariant).mockReset().mockResolvedValue(0)
  vi.mocked(runRepo.findRecentRunIdsForVariant).mockReset().mockResolvedValue([])
  vi.mocked(tryEmbedHint).mockReset()
})

afterEach(() => {
  if (savedFlag === undefined) delete process.env.HINT_SEMANTIC_DEDUP_ENABLED
  else process.env.HINT_SEMANTIC_DEDUP_ENABLED = savedFlag
  if (savedThreshold === undefined) delete process.env.HINT_SEMANTIC_DEDUP_THRESHOLD
  else process.env.HINT_SEMANTIC_DEDUP_THRESHOLD = savedThreshold
})

// ───────────────────────────────────────────────────────────────────
// 1. Paraphrase pair drops silently; existing hint untouched.
// ───────────────────────────────────────────────────────────────────

describe('semantic dedup — paraphrase hit', () => {
  it('silently drops a paraphrase candidate and does NOT touch the existing hint', async () => {
    // Hint A: stored. Candidate B: same insight worded differently.
    // Both are pre-mapped to the SAME embedding axis → cosine 1.0 →
    // above the 0.88 default threshold → drop.
    installEmbeddingMap([
      ['getByRole instead of getByText', 0],
      ['prefer getByRole over getByText', 0],
    ])
    const existingA = makeHintWithVector({
      _id: 'h-A',
      sourceRunId: 'run-old',
      category: 'selector',
      element: 'Submit button',
      pattern: 'use getByRole instead of getByText for buttons',
      axis: 0,
      // Distinguishing field so an unexpected reinforce/supersede mutation
      // would be visible: a non-default confirmationCount that the existing-
      // hint match would bump to N+1, and an old lastConfirmedAt that
      // reinforce would overwrite to "now".
      confirmationCount: 7,
      lastConfirmedAt: new Date('2025-01-01T00:00:00Z'),
    })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([existingA])

    const candidateB: HintCandidate = {
      category: 'selector',
      element: 'Submit button alt',
      pattern: 'prefer getByRole over getByText when targeting button elements',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidateB] })

    expect(result.semanticDropped).toBe(1)
    expect(result.inserted).toBe(0)
    expect(result.reinforced).toBe(0)
    expect(result.superseded).toBe(0)

    // The existing hint must not be written to in any form.
    expect(hintRepo.insertHint).not.toHaveBeenCalled()
    expect(hintRepo.reinforceHint).not.toHaveBeenCalled()
    expect(hintRepo.supersedeHint).not.toHaveBeenCalled()
    // And the in-memory snapshot fields the test pinned above must be
    // untouched — silent-drop never mutates the matching hint.
    expect(existingA.confirmationCount).toBe(7)
    expect(existingA.lastConfirmedAt).toEqual(new Date('2025-01-01T00:00:00Z'))
  })
})

// ───────────────────────────────────────────────────────────────────
// 2. Semantically distinct candidates both persist.
// ───────────────────────────────────────────────────────────────────

describe('semantic dedup — distinct candidate', () => {
  it('falls through to the insert path when the top cosine is below threshold', async () => {
    // Existing on axis 0; candidate on axis 1 → cosine 0 → below 0.88.
    installEmbeddingMap([
      ['Wait for network idle', 0],
      ['Validate form input', 1],
    ])
    const existing = makeHintWithVector({
      _id: 'h-old',
      sourceRunId: 'run-old',
      category: 'timing',
      pattern: 'Wait for network idle before asserting on dynamic content',
      axis: 0,
    })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([existing])

    const distinctCandidate: HintCandidate = {
      category: 'interaction',
      pattern: 'Validate form input lengths before submission to avoid silent truncation',
    }
    const result = await upsertHints({ ...baseInput, candidates: [distinctCandidate] })

    expect(result.semanticDropped).toBe(0)
    expect(result.inserted).toBe(1)
    expect(hintRepo.insertHint).toHaveBeenCalledTimes(1)
  })
})

// ───────────────────────────────────────────────────────────────────
// 3. Within-batch paraphrase collision.
// ───────────────────────────────────────────────────────────────────

describe('semantic dedup — within-batch collision', () => {
  it('first paraphrase inserts; second silently drops against the in-memory snapshot', async () => {
    // No pre-existing hint. Two candidates in one batch share axis 0 →
    // the second sees the first as an in-memory entry and drops.
    installEmbeddingMap([
      ['hover the menu trigger', 0],
      ['mouse over the menu trigger', 0],
    ])
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([])

    const cands: HintCandidate[] = [
      { category: 'timing', pattern: 'hover the menu trigger before clicking nested items to give it time to open' },
      { category: 'timing', pattern: 'mouse over the menu trigger first so the submenu is visible before any click' },
    ]
    const result = await upsertHints({ ...baseInput, candidates: cands })

    expect(result.inserted).toBe(1)
    expect(result.semanticDropped).toBe(1)
    expect(hintRepo.insertHint).toHaveBeenCalledTimes(1)
  })
})

// ───────────────────────────────────────────────────────────────────
// 4. Kill switch.
// ───────────────────────────────────────────────────────────────────

describe('semantic dedup — kill switch', () => {
  it('HINT_SEMANTIC_DEDUP_ENABLED=false bypasses the semantic check; candidate persists as new', async () => {
    process.env.HINT_SEMANTIC_DEDUP_ENABLED = 'false'
    // The candidate WOULD be a paraphrase hit if the layer were on
    // (same axis), but the flag is off, so the embed should not even
    // be consulted for dedup. The insert path will still call
    // `tryEmbedHint` for the embedding it persists — that's fine.
    installEmbeddingMap([
      ['use getByRole', 0],
      ['prefer getByRole', 0],
    ])
    const existing = makeHintWithVector({
      _id: 'h-A',
      sourceRunId: 'run-old',
      category: 'selector',
      element: 'Submit button',
      pattern: 'use getByRole instead of getByText for buttons',
      axis: 0,
    })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([existing])

    const candidate: HintCandidate = {
      category: 'selector',
      element: 'Save button',
      pattern: 'prefer getByRole over getByText when targeting button elements',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })

    expect(result.semanticDropped).toBe(0)
    // The candidate's `element` ("Save button") differs from existing's
    // ("Submit button") so the matchKey for selector-category differs
    // → no exact-match hit → falls through to insert.
    expect(result.inserted).toBe(1)
    expect(hintRepo.insertHint).toHaveBeenCalledTimes(1)
  })
})

// ───────────────────────────────────────────────────────────────────
// 5. Grace-window interaction.
// ───────────────────────────────────────────────────────────────────

describe('semantic dedup — grace-window interaction', () => {
  it('a paraphrase of a grace-protected hint still drops silently (drop fires before grace)', async () => {
    installEmbeddingMap([
      ['Wait for spinner', 0],
      ['Pause until the spinner', 0],
    ])
    // Existing hint authored by a recent run — would normally be
    // grace-protected from reinforcement. But silent-drop happens
    // BEFORE the grace check fires, so the candidate is dropped
    // regardless of grace state and `gracedOut` stays 0.
    const existing = makeHintWithVector({
      _id: 'h-fresh',
      sourceRunId: 'run-recent',
      category: 'timing',
      pattern: 'Wait for spinner to clear before clicking',
      axis: 0,
    })
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([existing])
    vi.mocked(runRepo.findRecentRunIdsForVariant).mockResolvedValue(['run-recent'])

    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'Pause until the spinner finishes before clicking through to the next page',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })

    expect(result.semanticDropped).toBe(1)
    expect(result.gracedOut).toBe(0)
    expect(result.reinforced).toBe(0)
    expect(hintRepo.reinforceHint).not.toHaveBeenCalled()
    expect(hintRepo.supersedeHint).not.toHaveBeenCalled()
  })
})

// ───────────────────────────────────────────────────────────────────
// 6. No double-embed on the insert path.
// ───────────────────────────────────────────────────────────────────

describe('semantic dedup — embed reuse', () => {
  it('computes the candidate embedding exactly once when dedup misses and the candidate inserts', async () => {
    // No existing hints → dedup necessarily misses (empty `existing`
    // array). Candidate then flows to the insert branch, which reuses
    // the embedding computed at the top of the loop. Total: 1 embed
    // call per candidate.
    installEmbeddingMap([
      ['close the modal', 0],
    ])
    vi.mocked(hintRepo.findAllForVariant).mockResolvedValue([])

    const candidate: HintCandidate = {
      category: 'timing',
      pattern: 'close the modal before navigating so the next page test is not blocked',
    }
    const result = await upsertHints({ ...baseInput, candidates: [candidate] })

    expect(result.inserted).toBe(1)
    // Crucial invariant: exactly ONE embed call. The dedup-time embed
    // is the one the insert path reuses.
    expect(tryEmbedHint).toHaveBeenCalledTimes(1)
  })
})
