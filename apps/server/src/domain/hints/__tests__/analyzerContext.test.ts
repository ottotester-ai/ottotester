/**
 * `analyzerContext` — pre-extraction retrieval for the analyzer
 * prompt.
 *
 * Locks the contract for the small module that owns:
 *   - Env-knob resolution (`ANALYZER_CONTEXT_ENABLED`,
 *     `ANALYZER_CONTEXT_HINT_COUNT`).
 *   - The natural-language query construction passed to the retriever.
 *   - The one-line render shape used inside the analyzer's
 *     "do not restate" prompt block.
 *   - The `fetchHintsForAnalyzerContext` orchestration: kill-switch
 *     short-circuit, empty-input short-circuit, retriever invocation,
 *     graceful degradation on retriever failure, and — critically —
 *     no `injectedCount` bump on this path.
 *
 * The `injectedCount`-suppression test is load-bearing: efficacy
 * re-rank (`HINT_EFFICACY_RERANK`) uses
 * `adoptedCount / injectedCount` as the denominator for its
 * classifier; analyzer-context retrievals must NOT inflate that
 * denominator because the analyzer never produces a downstream
 * adoption signal. Bumping would distort the signal at exactly the
 * point we're trying to clean it up.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  queryMock: vi.fn(),
  // Spy for the bump function — assert it is NOT called from the
  // analyzer-context path. Defined here so `vi.mock` can hoist it.
  bumpInjectedMock: vi.fn(),
}))

// Mock the dense retriever the helper instantiates. Construction is
// no-op; `.query` delegates to the per-test mock. Module mock so the
// helper picks up the stub when it imports `MongoHintRetriever`.
// Define as an honest class so `new MongoHintRetriever(...)` works —
// `vi.fn().mockImplementation(() => ({ query: ... }))` is callable but
// not constructable under ESM strict-mode `new`, which trips
// "is not a constructor".
vi.mock('@server/domain/hints/retrieval/MongoHintRetriever.js', () => ({
  MongoHintRetriever: class {
    query = hoisted.queryMock
  },
}))

// Mock the repo to detect any bump call. The bump *should never* fire
// on the analyzer-context path — `fetchHintsForAnalyzerContext` calls
// the retriever directly (not via `fetchHintsForAgent`, which is the
// only seam that bumps). We assert non-invocation, but stub the function
// regardless so an accidental call in test setup doesn't go to real
// Mongo.
vi.mock('@server/domain/hints/hintRepository.js', () => ({
  incrementInjectedCounts: hoisted.bumpInjectedMock,
}))

import {
  analyzerContextSearchFailedMessage,
  buildAnalyzerContextQuery,
  fetchHintsForAnalyzerContext,
  renderHintLine,
  resolveAnalyzerContextEnabled,
  resolveAnalyzerContextHintCount,
  DEFAULT_ANALYZER_CONTEXT_HINT_COUNT,
} from '@server/domain/hints/analyzerContext.js'
import type { FailureItem } from '@server/domain/hints/runtimeTracker.js'

const ORIGINAL_ENV = { ...process.env }

beforeEach(() => {
  hoisted.queryMock.mockReset()
  hoisted.bumpInjectedMock.mockReset()
})

afterEach(() => {
  // Restore the env so a per-test override doesn't leak into the next
  // test. Same pattern as `hintUpsert.semanticDedup.test.ts`.
  process.env = { ...ORIGINAL_ENV }
})

describe('resolveAnalyzerContextEnabled', () => {
  it('defaults ON when unset', () => {
    delete process.env.ANALYZER_CONTEXT_ENABLED
    expect(resolveAnalyzerContextEnabled()).toBe(true)
  })

  it('defaults ON when empty', () => {
    process.env.ANALYZER_CONTEXT_ENABLED = ''
    expect(resolveAnalyzerContextEnabled()).toBe(true)
  })

  it.each(['1', 'true', 'TRUE', 'yes', 'on', ' true '])('honors truthy value %j', (v) => {
    process.env.ANALYZER_CONTEXT_ENABLED = v
    expect(resolveAnalyzerContextEnabled()).toBe(true)
  })

  it.each(['0', 'false', 'no', 'off', 'random-junk'])('treats %j as off', (v) => {
    process.env.ANALYZER_CONTEXT_ENABLED = v
    expect(resolveAnalyzerContextEnabled()).toBe(false)
  })
})

describe('resolveAnalyzerContextHintCount', () => {
  it('defaults to DEFAULT when unset', () => {
    delete process.env.ANALYZER_CONTEXT_HINT_COUNT
    expect(resolveAnalyzerContextHintCount()).toBe(DEFAULT_ANALYZER_CONTEXT_HINT_COUNT)
  })

  it('honors an integer value', () => {
    process.env.ANALYZER_CONTEXT_HINT_COUNT = '7'
    expect(resolveAnalyzerContextHintCount()).toBe(7)
  })

  it('clamps above the cap at 50', () => {
    process.env.ANALYZER_CONTEXT_HINT_COUNT = '500'
    expect(resolveAnalyzerContextHintCount()).toBe(50)
  })

  it('falls back to default on non-numeric', () => {
    process.env.ANALYZER_CONTEXT_HINT_COUNT = 'abc'
    expect(resolveAnalyzerContextHintCount()).toBe(DEFAULT_ANALYZER_CONTEXT_HINT_COUNT)
  })

  it('falls back to default on zero or negative', () => {
    process.env.ANALYZER_CONTEXT_HINT_COUNT = '0'
    expect(resolveAnalyzerContextHintCount()).toBe(DEFAULT_ANALYZER_CONTEXT_HINT_COUNT)
    process.env.ANALYZER_CONTEXT_HINT_COUNT = '-5'
    expect(resolveAnalyzerContextHintCount()).toBe(DEFAULT_ANALYZER_CONTEXT_HINT_COUNT)
  })

  it('falls back to default on non-integer', () => {
    process.env.ANALYZER_CONTEXT_HINT_COUNT = '3.7'
    expect(resolveAnalyzerContextHintCount()).toBe(DEFAULT_ANALYZER_CONTEXT_HINT_COUNT)
  })
})

describe('buildAnalyzerContextQuery', () => {
  it('combines test name and error excerpt per failure', () => {
    const q = buildAnalyzerContextQuery([
      { phase: 'execution', error: 'expect(loc).toBeVisible() failed: 0 elements', testName: 'login flow' },
      { phase: 'execution', error: 'timeout 30000ms exceeded waiting for selector', testName: 'checkout' },
    ])
    expect(q).toContain('login flow:')
    expect(q).toContain('checkout:')
    expect(q).toContain('toBeVisible')
    expect(q).toContain('timeout')
  })

  it('truncates each error to 500 chars', () => {
    const longError = 'x'.repeat(2000)
    const q = buildAnalyzerContextQuery([
      { phase: 'execution', error: longError, testName: 'login' },
    ])
    // The error portion alone should not exceed 500 chars — the
    // prefix and any trim normalization can add a small amount.
    expect(q.length).toBeLessThan(600)
  })

  it('falls back to error-only when testName is missing', () => {
    const q = buildAnalyzerContextQuery([
      { phase: 'execution', error: 'novel failure' },
    ])
    expect(q).toBe('novel failure')
  })

  it('returns empty string for empty input', () => {
    expect(buildAnalyzerContextQuery([])).toBe('')
  })
})

describe('renderHintLine', () => {
  it('renders [category] + pattern when pattern is present', () => {
    expect(renderHintLine({ category: 'selector', pattern: 'use getByRole' })).toBe(
      '- [selector] use getByRole',
    )
  })

  it('falls back to element when pattern is missing', () => {
    expect(renderHintLine({ category: 'assertion', element: 'transactions table' })).toBe(
      '- [assertion] transactions table',
    )
  })

  it('truncates long descriptions with an ellipsis', () => {
    const long = 'x'.repeat(300)
    const line = renderHintLine({ category: 'timing', pattern: long })
    expect(line.length).toBeLessThan(170)
    expect(line.endsWith('…')).toBe(true)
  })

  it('collapses embedded newlines and runs of whitespace to a single space (Copilot review)', () => {
    // Real LLM output occasionally lands with embedded `\n`s in hint
    // text. The "do not restate" prompt block relies on one hint per
    // line — letting raw newlines through would split a single hint
    // across multiple lines and risk mangling the adjacent instruction
    // text. The renderer must guarantee one rendered line per input.
    const line = renderHintLine({
      category: 'selector',
      pattern: 'prefer getByRole\n\nover getByText\twhen targeting   buttons',
    })
    expect(line).toBe('- [selector] prefer getByRole over getByText when targeting buttons')
    expect(line.includes('\n')).toBe(false)
  })

  it('still respects the truncation cap when whitespace collapse leaves the text long', () => {
    // A hint padded with `\n\n` could SLIP under the length check by
    // raw length only to render long. After whitespace collapse the
    // truncation cap still has to apply.
    const padded = ('long pattern text '.repeat(20)).replace(/ /g, '\n\n')
    const line = renderHintLine({ category: 'timing', pattern: padded })
    expect(line.length).toBeLessThan(170)
    expect(line.includes('\n')).toBe(false)
  })
})

describe('fetchHintsForAnalyzerContext', () => {
  const failures: FailureItem[] = [
    { phase: 'execution', error: 'something broke', testName: 'login' },
  ]

  it('returns [] without calling the retriever when the kill switch is OFF', async () => {
    process.env.ANALYZER_CONTEXT_ENABLED = 'false'
    const out = await fetchHintsForAnalyzerContext({ variantId: 'v1', failures })
    expect(out).toEqual([])
    expect(hoisted.queryMock).not.toHaveBeenCalled()
  })

  it('returns [] without calling the retriever when there are no failures', async () => {
    const out = await fetchHintsForAnalyzerContext({ variantId: 'v1', failures: [] })
    expect(out).toEqual([])
    expect(hoisted.queryMock).not.toHaveBeenCalled()
  })

  it('calls the retriever scoped to the variant with a query derived from the failures', async () => {
    hoisted.queryMock.mockResolvedValueOnce([])
    await fetchHintsForAnalyzerContext({ variantId: 'v-abc', failures })
    expect(hoisted.queryMock).toHaveBeenCalledTimes(1)
    const args = hoisted.queryMock.mock.calls[0][0]
    expect(args.variantId).toBe('v-abc')
    expect(args.queryText).toContain('login')
    expect(args.queryText).toContain('something broke')
  })

  it('honors ANALYZER_CONTEXT_HINT_COUNT when calling the retriever', async () => {
    process.env.ANALYZER_CONTEXT_HINT_COUNT = '3'
    hoisted.queryMock.mockResolvedValueOnce([])
    await fetchHintsForAnalyzerContext({ variantId: 'v1', failures })
    const args = hoisted.queryMock.mock.calls[0][0]
    expect(args.k).toBe(3)
  })

  it('maps ScoredHints back to the narrow prompt-shape', async () => {
    hoisted.queryMock.mockResolvedValueOnce([
      {
        hint: {
          _id: 'h1',
          category: 'selector',
          pattern: 'use getByRole',
          element: 'login button',
          // Fields beyond the prompt shape are present on the real
          // IHint but should not bleed into the rendered output.
          variantId: 'v1',
          source: 'analyzer',
          sourceRunId: 'r1',
          confirmationCount: 1,
          createdAt: new Date(),
          lastConfirmedAt: new Date(),
          active: true,
        },
        denseScore: 0.91,
        finalScore: 0.91,
        rank: 1,
      },
    ])
    const out = await fetchHintsForAnalyzerContext({ variantId: 'v1', failures })
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({
      category: 'selector',
      element: 'login button',
      pattern: 'use getByRole',
    })
  })

  it('degrades gracefully to [] when the retriever throws', async () => {
    hoisted.queryMock.mockRejectedValueOnce(new Error('embed API down'))
    const logSpy = vi.fn()
    const out = await fetchHintsForAnalyzerContext({
      variantId: 'v1',
      failures,
      log: logSpy,
    })
    expect(out).toEqual([])
    // Surfaces in the activity log so a corpus-health issue isn't
    // silent — same pattern as `runRagPathSafe` in `fetchHints.ts`.
    expect(logSpy).toHaveBeenCalledWith(
      'debug',
      "Couldn't search Agent Memory, so extraction will continue without the notes it already has. "
      + 'Exact repeats are still caught when notes are saved. The embedding model is the usual cause: check its '
      + 'health under Embedding model on Global Admin, AI Models, Assignments. Reason: embed API down',
    )
  })

  it('words the warning without setting names, the chat model or the analyzer', () => {
    const message = analyzerContextSearchFailedMessage('x')
    const ours = message.slice(0, message.indexOf('Reason:'))
    expect(ours).not.toMatch(/[A-Z]+_[A-Z_]+/)
    expect(ours).not.toMatch(/chat model|analy[sz]er/i)
  })

  it('does NOT bump injectedCount on this path (load-bearing)', async () => {
    // This is the assertion that makes the analyzer-context path
    // safe for the efficacy denominator. Bumping would dilute
    // `adoptedCount / injectedCount` with non-actionable injections.
    // The helper bypasses `fetchHintsForAgent` precisely to avoid
    // the bump; this test pins that contract.
    hoisted.queryMock.mockResolvedValueOnce([
      {
        hint: {
          _id: 'h1',
          category: 'selector',
          pattern: 'use getByRole',
          variantId: 'v1',
          source: 'analyzer',
          sourceRunId: 'r1',
          confirmationCount: 1,
          createdAt: new Date(),
          lastConfirmedAt: new Date(),
          active: true,
        },
        denseScore: 0.91,
        finalScore: 0.91,
        rank: 1,
      },
    ])
    await fetchHintsForAnalyzerContext({ variantId: 'v1', failures })
    expect(hoisted.bumpInjectedMock).not.toHaveBeenCalled()
  })
})
