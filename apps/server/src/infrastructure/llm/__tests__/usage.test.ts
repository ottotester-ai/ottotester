import { describe, it, expect } from 'vitest'
import { extractCacheTokens, extractReportedCostCents, normalizeUsage } from '../usage.js'

/** AI SDK 7's usage shape, as `generateText` returns it. */
function usage(input: number, output: number, details: { read?: number | null; write?: number | null; reasoning?: unknown } = {}) {
  return {
    inputTokens: input,
    inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: details.read, cacheWriteTokens: details.write },
    outputTokens: output,
    outputTokenDetails: { textTokens: undefined, reasoningTokens: details.reasoning },
    totalTokens: input + output,
  }
}

/**
 * Cache-token extraction from AI SDK 7's `inputTokenDetails`, which every
 * supplier's adapter fills. The per-supplier payloads, end to end through
 * the real adapters, are in `supplierUsage.recorded.test.ts`.
 */
describe('extractCacheTokens', () => {
  it('reads cache reads and writes from the usage details', () => {
    expect(extractCacheTokens(usage(2000, 50, { read: 1500, write: 300 })))
      .toEqual({ cacheReadTokens: 1500, cacheWriteTokens: 300 })
  })

  // Cache-write reads `undefined` wherever nobody measured it, and only
  // becomes 0 at the `normalizeUsage` boundary.
  it('leaves an unreported cache write absent, and keeps a reported 0', () => {
    expect(extractCacheTokens(usage(1000, 50, { read: 800 })))
      .toEqual({ cacheReadTokens: 800, cacheWriteTokens: undefined })
    expect(extractCacheTokens(usage(1000, 50, { read: 800, write: null })))
      .toEqual({ cacheReadTokens: 800, cacheWriteTokens: undefined })
    expect(extractCacheTokens(usage(1000, 50, { read: 0, write: 0 })))
      .toEqual({ cacheReadTokens: 0, cacheWriteTokens: 0 })
  })

  it('defensive — undefined / null / non-numeric / negative collapse to 0', () => {
    expect(extractCacheTokens(undefined)).toEqual({ cacheReadTokens: 0, cacheWriteTokens: undefined })
    expect(extractCacheTokens(null)).toEqual({ cacheReadTokens: 0, cacheWriteTokens: undefined })
    expect(extractCacheTokens({ inputTokenDetails: 'lots' })).toEqual({ cacheReadTokens: 0, cacheWriteTokens: undefined })
    expect(extractCacheTokens({ inputTokenDetails: { cacheReadTokens: -5, cacheWriteTokens: Number.NaN } }))
      .toEqual({ cacheReadTokens: 0, cacheWriteTokens: 0 })
  })

  it('rounds fractional counts to integers', () => {
    expect(extractCacheTokens(usage(1000, 0, { read: 799.6 })))
      .toEqual({ cacheReadTokens: 800, cacheWriteTokens: undefined })
  })
})

describe('normalizeUsage', () => {
  it('records the whole input, the cache counts and the reasoning tokens as reported', () => {
    expect(normalizeUsage(usage(2000, 120, { read: 1500, write: 300, reasoning: 70 }))).toEqual({
      promptTokens: 2000, completionTokens: 120, totalTokens: 2120,
      inputTokens: 2000, outputTokens: 120,
      cacheReadTokens: 1500, cacheWriteTokens: 300, reasoningTokens: 70,
    })
  })

  it('does not read the fields AI SDK 7 removed', () => {
    const old = { inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedInputTokens: 80, reasoningTokens: 5 }
    expect(normalizeUsage(old)).toMatchObject({ cacheReadTokens: 0, reasoningTokens: 0 })
  })
})

/**
 * The seller-reported cost. OpenRouter bills us, so it knows what
 * a call cost and now returns it on every response; the direct providers
 * return token counts and leave the arithmetic to us.
 *
 * The fixture shape mirrors `OpenRouterUsageAccounting` in the provider
 * package: `providerMetadata.openrouter.usage.cost`, in credits, where one
 * credit is one US dollar.
 */
describe('normalizeUsage — reported cost', () => {
  const usage = { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 }
  const withCost = (cost: unknown) => ({ openrouter: { usage: { cost } } })

  it('reads the reported cost and converts credits to cents', () => {
    // 0.0123 credits = 1.23 cents.
    expect(normalizeUsage(usage, withCost(0.0123)).reportedCostCents).toBeCloseTo(1.23, 10)
  })

  it('keeps the value fractional, because rounding happens per tuple later', () => {
    // A single call is usually a fraction of a cent. Rounding here would
    // zero nearly every call; computeRunCostCents rounds once per
    // (agent, model) tuple instead.
    const cents = normalizeUsage(usage, withCost(0.000004)).reportedCostCents
    expect(cents).toBeCloseTo(0.0004, 10)
    expect(cents).not.toBe(0)
  })

  it('treats a reported zero as a real answer, not a missing one', () => {
    // A free model genuinely costs nothing. If this collapsed to
    // undefined we would price it from the rate card and label a known
    // figure an estimate.
    expect(normalizeUsage(usage, withCost(0)).reportedCostCents).toBe(0)
  })

  it.each([
    ['absent', {}],
    ['null', { openrouter: { usage: { cost: null } } }],
    ['not a number', { openrouter: { usage: { cost: 'free' } } }],
    ['negative', { openrouter: { usage: { cost: -1 } } }],
    ['no provider metadata at all', undefined],
  ])('reports nothing when the cost is %s, so the caller falls back', (_label, pm) => {
    expect(normalizeUsage(usage, pm).reportedCostCents).toBeUndefined()
  })

  it('leaves a direct provider untouched — tokens only, no cost', () => {
    const out = normalizeUsage({ ...usage, inputTokenDetails: { cacheReadTokens: 800 } }, { anthropic: { usage: {} } })
    expect(out.reportedCostCents).toBeUndefined()
    expect(out.cacheReadTokens).toBe(800)
  })

  it('does not invent the key when there is no figure', () => {
    // Absent rather than `undefined`, so a Mongo update builder that
    // enumerates optional fields cannot write a null over a real value.
    expect('reportedCostCents' in normalizeUsage(usage, {})).toBe(false)
  })
})

/**
 * A whole OpenRouter usage payload, in the shape the provider package
 * types as `OpenRouterUsageAccounting` and hands back on
 * `providerMetadata.openrouter.usage`.
 *
 * When a live capture disagrees with this, update the fixture and the
 * normalizer together rather than one of them.
 */
describe('normalizeUsage — a full OpenRouter payload', () => {
  const usage = {
    inputTokens: 4321,
    inputTokenDetails: { noCacheTokens: 1321, cacheReadTokens: 3000, cacheWriteTokens: undefined },
    outputTokens: 512,
    outputTokenDetails: { textTokens: 384, reasoningTokens: 128 },
    totalTokens: 4833,
  }
  const providerMetadata = {
    openrouter: {
      provider: 'Anthropic',
      usage: {
        promptTokens: 4321,
        promptTokensDetails: { cachedTokens: 3000 },
        completionTokens: 512,
        completionTokensDetails: { reasoningTokens: 128 },
        totalTokens: 4833,
        cost: 0.0182,
        costDetails: { upstreamInferenceCost: 0.0175 },
      },
    },
  }

  it('reads every field off one realistic response', () => {
    const out = normalizeUsage(usage, providerMetadata)
    expect(out).toMatchObject({
      promptTokens: 4321,
      completionTokens: 512,
      totalTokens: 4833,
      inputTokens: 4321,
      outputTokens: 512,
      cacheReadTokens: 3000,
      cacheWriteTokens: 0,
      reasoningTokens: 128,
    })
    // 0.0182 credits, one credit being one dollar, is 1.82 cents.
    expect(out.reportedCostCents).toBeCloseTo(1.82, 10)
  })

  it('takes cost, not costDetails.upstreamInferenceCost', () => {
    // upstreamInferenceCost is what the underlying provider charged
    // OpenRouter. `cost` is what OpenRouter charged us, and ours is the
    // one that turns up on an invoice.
    expect(normalizeUsage(usage, providerMetadata).reportedCostCents).not.toBeCloseTo(1.75, 2)
  })
})

/**
 * The shared cost reader.
 *
 * Exported because the embedding path cannot use `normalizeUsage` at all:
 * an embedding returns `{ tokens }` rather than the input/output shape
 * the normalizer reads, so running it through would zero every count.
 * Only the cost sits in the same place on both paths, so only that part
 * is shared. These cases pin that it behaves identically either way.
 */
describe('extractReportedCostCents', () => {
  it('reads the same location the chat path reads', () => {
    expect(extractReportedCostCents({ openrouter: { usage: { cost: 0.0182 } } })).toBeCloseTo(1.82, 10)
  })

  it('agrees with normalizeUsage on the same input', () => {
    const pm = { openrouter: { usage: { cost: 0.5 } } }
    expect(extractReportedCostCents(pm)).toBe(
      normalizeUsage({ inputTokens: 1, outputTokens: 1 }, pm).reportedCostCents,
    )
  })

  it.each([
    ['nothing at all', undefined],
    ['an empty blob', {}],
    ['a direct provider blob', { anthropic: { cacheReadInputTokens: 10 } }],
    ['a negative cost', { openrouter: { usage: { cost: -1 } } }],
  ])('reports nothing for %s', (_label, pm) => {
    expect(extractReportedCostCents(pm)).toBeUndefined()
  })

  it('still treats a reported zero as an answer', () => {
    expect(extractReportedCostCents({ openrouter: { usage: { cost: 0 } } })).toBe(0)
  })
})
