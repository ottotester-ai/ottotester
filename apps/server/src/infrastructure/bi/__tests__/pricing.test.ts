/**
 * Pricing helper unit tests.
 *
 * Pure-function coverage for `computeRunCostCents` and
 * `lookupPricingFromRows`. No DB, no async — these run fast and lock
 * in the cost math so a future refactor of the rate-card lookup
 * doesn't silently produce different rollup figures.
 */
import { describe, it, expect } from 'vitest'
import {
  computeArtifactCostCents,
  computeRunCostCents,
  lookupPricingFromRows,
  type TokenRollupRow,
} from '../pricing.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

/** Build a minimal `IModelPricing` row for tests. The `Document`
 * shape adds Mongoose-internal fields the math doesn't care about;
 * a structural cast keeps test data terse without losing type
 * safety on the fields the function actually reads. */
function priceRow(partial: Partial<IModelPricing> & {
  namePattern: string
  inputCentsPer1M: number
  outputCentsPer1M: number
}): IModelPricing {
  return {
    _id: 'test',
    provider: null,
    effectiveFrom: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...partial,
  } as unknown as IModelPricing
}

describe('lookupPricingFromRows', () => {
  const rows: IModelPricing[] = [
    priceRow({
      namePattern: 'openrouter:anthropic/claude-haiku-4-5',
      provider: 'openrouter',
      inputCentsPer1M: 100,
      outputCentsPer1M: 500,
    }),
    priceRow({
      namePattern: 'openrouter:anthropic/claude-haiku-4-5',
      provider: null,
      inputCentsPer1M: 99,
      outputCentsPer1M: 499,
    }),
    priceRow({
      namePattern: 'anthropic:claude-opus-4-7',
      provider: null,
      inputCentsPer1M: 1500,
      outputCentsPer1M: 7500,
    }),
  ]

  it('prefers exact-provider match over any-provider fallback', () => {
    // Two rows match `openrouter:anthropic/claude-haiku-4-5`: one
    // scoped to `provider: 'openrouter'`, one any-provider. The
    // exact-provider row must win so an operator who publishes a
    // specific per-adapter rate isn't shadowed by the broader one.
    const hit = lookupPricingFromRows(rows, 'openrouter', 'anthropic/claude-haiku-4-5')
    expect(hit?.inputCentsPer1M).toBe(100)
  })

  it('falls back to any-provider when no exact match exists', () => {
    const hit = lookupPricingFromRows(rows, 'anthropic', 'claude-opus-4-7')
    expect(hit?.inputCentsPer1M).toBe(1500)
  })

  it('returns null when neither exact nor any-provider matches', () => {
    expect(lookupPricingFromRows(rows, 'openai', 'gpt-99-unknown')).toBeNull()
  })
})

describe('computeRunCostCents', () => {
  const rows: IModelPricing[] = [
    priceRow({
      namePattern: 'openrouter:anthropic/claude-haiku-4-5',
      provider: null,
      inputCentsPer1M: 100,
      outputCentsPer1M: 500,
    }),
    priceRow({
      namePattern: 'anthropic:claude-opus-4-7',
      provider: null,
      inputCentsPer1M: 1500,
      outputCentsPer1M: 7500,
    }),
  ]

  describe('a seller-reported cost', () => {
    it('is used as-is, not recomputed from the rate card', () => {
      // The rate card would price this at 600¢. The seller said 137¢.
      // Recomputing here is the defect: a rollup rebuild would silently
      // replace a real charge with an estimate.
      const tokens: TokenRollupRow[] = [
        {
          modelSpec: 'openrouter:anthropic/claude-haiku-4-5',
          promptTokens: 1_000_000,
          completionTokens: 1_000_000,
          reportedCostCents: 137,
        },
      ]
      const out = computeRunCostCents(tokens, rows)
      expect(out.totalCostCents).toBe(137)
      expect(out.perModel[0].costCents).toBe(137)
      expect(out.perModel[0].costSource).toBe('reported')
    })

    it('survives a model the rate card has never heard of', () => {
      // Before this, an unpriced model contributed 0. A reported figure
      // needs no rate-card row at all.
      const tokens: TokenRollupRow[] = [
        {
          modelSpec: 'openrouter:someone/brand-new-model',
          promptTokens: 500,
          completionTokens: 100,
          reportedCostCents: 42,
        },
      ]
      const out = computeRunCostCents(tokens, rows)
      expect(out.perModel[0].costCents).toBe(42)
      expect(out.perModel[0].missingPricing).toBe(false)
      expect(out.perModel[0].costSource).toBe('reported')
    })

    it('rounds once, here, so sub-cent calls are not lost on the way in', () => {
      const tokens: TokenRollupRow[] = [
        { modelSpec: 'anthropic:claude-opus-4-7', promptTokens: 1, completionTokens: 1, reportedCostCents: 6.7 },
      ]
      expect(computeRunCostCents(tokens, rows).perModel[0].costCents).toBe(7)
    })

    it('falls back to the rate card when there is no reported figure', () => {
      const tokens: TokenRollupRow[] = [
        { modelSpec: 'openrouter:anthropic/claude-haiku-4-5', promptTokens: 1_000_000, completionTokens: 1_000_000 },
      ]
      const out = computeRunCostCents(tokens, rows)
      expect(out.perModel[0].costCents).toBe(600)
      expect(out.perModel[0].costSource).toBe('estimated')
    })
  })

  it('rounds per-model and sums for the total', () => {
    // 1,000,000 input + 1,000,000 output @ 100/500 = 100¢ + 500¢ = 600¢
    const tokens: TokenRollupRow[] = [
      { modelSpec: 'openrouter:anthropic/claude-haiku-4-5', promptTokens: 1_000_000, completionTokens: 1_000_000 },
    ]
    const { perModel, totalCostCents } = computeRunCostCents(tokens, rows)
    expect(perModel).toHaveLength(1)
    expect(perModel[0].costCents).toBe(600)
    expect(perModel[0].missingPricing).toBe(false)
    expect(totalCostCents).toBe(600)
  })

  it('prices a single-direction (input-only) row as tokens × inputRate, zero output cost', () => {
    // Embedding models bill on ONLY the input dimension — Slice A
    // admits them into the catalog as `inputCentsPer1M > 0,
    // outputCentsPer1M = 0`. The cost math must charge the input side
    // and contribute nothing for output. `text-embedding-3-small` at
    // 2¢/M input: 500,000 tokens → 500,000 × 2 / 1M = 1¢, output 0¢.
    const inputOnlyRows: IModelPricing[] = [
      priceRow({
        namePattern: 'openai:text-embedding-3-small',
        provider: null,
        inputCentsPer1M: 2,
        outputCentsPer1M: 0,
      }),
    ]
    // completionTokens deliberately non-zero to prove the 0 output
    // rate — not a happens-to-be-zero completion count — is what
    // zeroes the output contribution. Real embedding calls report
    // completionTokens = 0, but the invariant we lock in is "output
    // rate 0 → zero output cost regardless of completion tokens".
    const tokens: TokenRollupRow[] = [
      { modelSpec: 'openai:text-embedding-3-small', promptTokens: 500_000, completionTokens: 999_999 },
    ]
    const { perModel, totalCostCents } = computeRunCostCents(tokens, inputOnlyRows)
    expect(perModel).toHaveLength(1)
    expect(perModel[0].missingPricing).toBe(false)
    // 500,000 × 2¢/M = 1¢ input, 999,999 × 0¢/M = 0¢ output → 1¢ total.
    expect(perModel[0].costCents).toBe(1)
    expect(totalCostCents).toBe(1)
  })

  it('flags missingPricing for unknown models and contributes 0 to total', () => {
    const tokens: TokenRollupRow[] = [
      { modelSpec: 'openrouter:anthropic/claude-haiku-4-5', promptTokens: 1_000_000, completionTokens: 0 },
      { modelSpec: 'openai:gpt-99-unknown', promptTokens: 500_000, completionTokens: 500_000 },
    ]
    const { perModel, totalCostCents } = computeRunCostCents(tokens, rows)
    expect(perModel).toHaveLength(2)
    const known = perModel.find(p => p.modelSpec.includes('claude-haiku'))!
    const unknown = perModel.find(p => p.modelSpec.includes('gpt-99'))!
    expect(known.costCents).toBe(100)
    expect(known.missingPricing).toBe(false)
    expect(unknown.costCents).toBe(0)
    expect(unknown.missingPricing).toBe(true)
    // Only the known model contributes to the total — unknown's
    // tokens still appear on the perModel row for visibility but
    // don't fabricate a cost figure.
    expect(totalCostCents).toBe(100)
  })

  it('emits one warn per unique unknown model spec', () => {
    const warns: string[] = []
    const log = (level: 'warn', msg: string): void => {
      if (level === 'warn') warns.push(msg)
    }
    const tokens: TokenRollupRow[] = [
      { modelSpec: 'openai:gpt-99-unknown', promptTokens: 1000, completionTokens: 1000 },
      { modelSpec: 'openai:gpt-99-unknown', promptTokens: 2000, completionTokens: 2000 },
      { modelSpec: 'anthropic:claude-99-future', promptTokens: 500, completionTokens: 500 },
    ]
    // Three input rows, two unique unknown specs — expect exactly two
    // warns, each one mentioning its spec. The earlier version of
    // this test asserted via `Set([match()?.[0]]).size`, which would
    // pass even when `match` returned `undefined` (Set of one
    // undefined still has size 1) — false-positive on a regressed
    // warning format. The assertions below pin both the count and
    // the content. Both providers are known to `parseModelSpec`, so
    // the warn message is "no rate-card row" (not "failed to parse").
    computeRunCostCents(tokens, rows, log)
    expect(warns).toHaveLength(2)
    expect(warns.some(w => w.includes('openai/gpt-99-unknown'))).toBe(true)
    expect(warns.some(w => w.includes('anthropic/claude-99-future'))).toBe(true)
  })

  it('handles fractional cents by per-model rounding', () => {
    // 333,333 input @ 100¢/M = 33.3333¢ → rounds to 33¢
    // 333,333 output @ 500¢/M = 166.6665¢ → rounds to 167¢
    // Per-model sum BEFORE rounding: 33.3333 + 166.6665 = 199.9998 → 200¢
    // Sum-then-round is the implementation; verify the integer result.
    const tokens: TokenRollupRow[] = [
      { modelSpec: 'openrouter:anthropic/claude-haiku-4-5', promptTokens: 333_333, completionTokens: 333_333 },
    ]
    const { perModel, totalCostCents } = computeRunCostCents(tokens, rows)
    expect(perModel[0].costCents).toBe(200)
    expect(totalCostCents).toBe(200)
  })
})

describe('computeRunCostCents — cache tokens', () => {
  const rowsAnthropicDefaults: IModelPricing[] = [
    priceRow({
      namePattern: 'openrouter:anthropic/claude-haiku-4-5',
      provider: null,
      inputCentsPer1M: 100,
      outputCentsPer1M: 500,
      // No explicit cache rates — falls back to Anthropic defaults
      // (write 1.25× input = 125¢/M, read 0.1× input = 10¢/M).
    }),
  ]

  it('subtracts cacheReadTokens from promptTokens to avoid double-billing fresh-input', () => {
    // 1,000,000 prompt tokens total, of which 800,000 are cached reads.
    // Fresh input = 200,000 → 200,000 × 100¢/M = 20¢
    // Cache reads = 800,000 × 10¢/M = 8¢
    // Total = 28¢ (vs 100¢ if we'd billed the cached subset at full
    // input rate).
    const tokens: TokenRollupRow[] = [
      {
        modelSpec: 'openrouter:anthropic/claude-haiku-4-5',
        promptTokens: 1_000_000,
        completionTokens: 0,
        cacheReadTokens: 800_000,
      },
    ]
    const { perModel, totalCostCents } = computeRunCostCents(tokens, rowsAnthropicDefaults)
    expect(perModel[0].costCents).toBe(28)
    expect(perModel[0].cacheReadTokens).toBe(800_000)
    expect(totalCostCents).toBe(28)
  })

  it('applies the 1.25× default to cacheWriteTokens', () => {
    // 1,000,000 cache writes × 125¢/M = 125¢
    const tokens: TokenRollupRow[] = [
      {
        modelSpec: 'openrouter:anthropic/claude-haiku-4-5',
        promptTokens: 0,
        completionTokens: 0,
        cacheWriteTokens: 1_000_000,
      },
    ]
    const { perModel } = computeRunCostCents(tokens, rowsAnthropicDefaults)
    expect(perModel[0].costCents).toBe(125)
    expect(perModel[0].cacheWriteTokens).toBe(1_000_000)
  })

  it('honors explicit cache-rate overrides over the multiplier defaults', () => {
    // OpenAI-style overrides: cached reads at 0.5× (not Anthropic's
    // 0.1×). Confirms the explicit-field path wins.
    const overrideRows: IModelPricing[] = [
      priceRow({
        namePattern: 'openai:gpt-something',
        provider: null,
        inputCentsPer1M: 100,
        outputCentsPer1M: 500,
        cacheReadCentsPer1M: 50, // 0.5× input
      }),
    ]
    const tokens: TokenRollupRow[] = [
      { modelSpec: 'openai:gpt-something', promptTokens: 1_000_000, completionTokens: 0, cacheReadTokens: 1_000_000 },
    ]
    const { perModel } = computeRunCostCents(tokens, overrideRows)
    // 0 fresh + (1M × 50¢/M) = 50¢
    expect(perModel[0].costCents).toBe(50)
  })

  it('treats omitted cache token fields as 0', () => {
    // Same call shape as the original (no cache tokens) — sanity-check
    // that the new code path doesn't subtract or add anything when
    // cache fields are absent.
    const tokens: TokenRollupRow[] = [
      { modelSpec: 'openrouter:anthropic/claude-haiku-4-5', promptTokens: 1_000_000, completionTokens: 1_000_000 },
    ]
    const { perModel, totalCostCents } = computeRunCostCents(tokens, rowsAnthropicDefaults)
    expect(perModel[0].costCents).toBe(600)
    expect(perModel[0].cacheReadTokens).toBe(0)
    expect(perModel[0].cacheWriteTokens).toBe(0)
    expect(totalCostCents).toBe(600)
  })
})


/**
 * `computeArtifactCostCents` — what the auditor stamps on a score row.
 *
 * The contract that matters here is `undefined` vs `0`. Absent means "we could
 * not price this" and every surface renders it as a dash; `0` is a real price,
 * a free model. Collapsing them turns "unknown" into "free", which is exactly
 * the kind of quietly-wrong number this issue exists to remove.
 */
describe('computeArtifactCostCents', () => {
  const ROWS = [priceRow({ namePattern: 'openai:gpt-x', inputCentsPer1M: 100, outputCentsPer1M: 200 })]
  const TOKENS = { promptTokens: 1_000_000, completionTokens: 500_000 }

  it('prices the artifact from the rows it is given', () => {
    // 1e6 × 100/1e6 + 5e5 × 200/1e6 = 200 cents.
    expect(computeArtifactCostCents('openai:gpt-x', TOKENS, ROWS)).toBe(200)
  })

  it('returns undefined — not 0 — when the model has no rate card', () => {
    expect(computeArtifactCostCents('openai:unpriced', TOKENS, ROWS)).toBeUndefined()
  })

  it('returns undefined when there is no model or no tokens', () => {
    expect(computeArtifactCostCents(undefined, TOKENS, ROWS)).toBeUndefined()
    expect(computeArtifactCostCents(null, TOKENS, ROWS)).toBeUndefined()
    expect(computeArtifactCostCents('openai:gpt-x', undefined, ROWS)).toBeUndefined()
    expect(computeArtifactCostCents('openai:gpt-x', null, ROWS)).toBeUndefined()
  })

  it('returns undefined for a token object that counted nothing', () => {
    // The absent case wearing a present shape. Pricing it would yield a
    // true-looking 0, and the quality reports already treat zero tokens as
    // "nothing captured" — so a stamped 0 would disagree with the surface
    // that reads it.
    expect(computeArtifactCostCents('openai:gpt-x', { promptTokens: 0, completionTokens: 0 }, ROWS))
      .toBeUndefined()
  })

  it('still prices an artifact that only produced output', () => {
    // Zero prompt tokens is not "nothing measured" when there is completion.
    // 5e5 × 200/1e6 = 100 cents.
    expect(computeArtifactCostCents('openai:gpt-x', { promptTokens: 0, completionTokens: 500_000 }, ROWS))
      .toBe(100)
  })

  it('keeps a genuine zero from a free model', () => {
    const free = [priceRow({ namePattern: 'openai:free-x', inputCentsPer1M: 0, outputCentsPer1M: 0 })]
    expect(computeArtifactCostCents('openai:free-x', TOKENS, free)).toBe(0)
  })
})
