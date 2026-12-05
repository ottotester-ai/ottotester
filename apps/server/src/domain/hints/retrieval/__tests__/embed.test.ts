/**
 * Embed helper tests.
 *
 * Pure-function coverage for `buildEmbedText` (no external deps) and
 * error-swallowing coverage for `tryEmbedHint` (mocks the embedding
 * provider so the test asserts the wrapper contract, not OpenAI).
 *
 * The retriever's full ranking path is covered by `rank.test.ts`
 * (pure helper) and the opt-in smoke test (real OpenAI + Mongo).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// `ai`'s exports are an ESM module namespace — `vi.spyOn` can't
// redefine them. Use `vi.mock` (hoisted to the top of the file) and
// pass through the real exports we don't need to override. Only
// `embed` gets a controllable `vi.fn`; `embedMany` and the rest stay
// real so other tests in the suite are unaffected if they tree-share
// this module.
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    embed: vi.fn(actual.embed),
  }
})

import { embed } from 'ai'
import { buildEmbedText, tryEmbedHint } from '@server/domain/hints/retrieval/embed.js'

describe('buildEmbedText', () => {
  it('formats a fully-populated hint into the canonical embed shape', () => {
    const text = buildEmbedText({
      category: 'selector',
      element: 'submit-button',
      pattern: 'use data-testid for stability',
      antipattern: 'avoid nth-child',
      selector: '[data-testid="submit"]',
    })
    // First line: [category] element: pattern. Subsequent lines for
    // antipattern + selector. Mirrors what the LLM already sees in the
    // existing prompt injection so query and document vectors share
    // the same embedding space.
    expect(text).toBe(
      `[selector] submit-button: use data-testid for stability\n` +
        `Antipattern: avoid nth-child\n` +
        `Selector: [data-testid="submit"]`,
    )
  })

  it('omits antipattern + selector lines when not present', () => {
    const text = buildEmbedText({
      category: 'timing',
      element: 'spinner',
      pattern: 'wait for spinner to disappear',
    })
    expect(text).toBe('[timing] spinner: wait for spinner to disappear')
    expect(text).not.toContain('Antipattern')
    expect(text).not.toContain('Selector')
  })

  it('handles a query-shape input (only `pattern`) — what the retriever passes for failure context', () => {
    // The retriever embeds the query as `{ pattern: queryText }` so
    // that path stays consistent with how documents are embedded.
    const text = buildEmbedText({ pattern: 'TimeoutError waiting for [data-testid="continue"]' })
    expect(text).toBe('[unknown] : TimeoutError waiting for [data-testid="continue"]')
  })

  it('handles an empty input gracefully', () => {
    expect(buildEmbedText({})).toBe('[unknown] :')
  })
})

describe('tryEmbedHint — best-effort wrapper', () => {
  beforeEach(() => {
    vi.mocked(embed).mockReset()
  })

  it('returns null and logs a warning when the underlying embed throws', async () => {
    // The contract: a flaky embedding API never fails the hint write.
    // `tryEmbedHint` swallows the error, logs at warn, returns null,
    // and `upsertHints` then sets `pendingEmbed: true` on the doc so
    // the backfill script picks it up later.
    vi.mocked(embed).mockRejectedValueOnce(new Error('rate limited'))

    const log = vi.fn()
    const result = await tryEmbedHint({ pattern: 'anything' }, log)

    expect(result).toBeNull()
    expect(log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('rate limited'),
    )
  })
})
