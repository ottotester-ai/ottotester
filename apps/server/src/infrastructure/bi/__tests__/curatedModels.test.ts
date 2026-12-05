/**
 * Derived-Frontier rule. The load-bearing case is the "o1 problem":
 * an OLD reasoning model can outprice the current flagship, so ranking by
 * price alone picks the wrong model — the context-window (current-generation)
 * gate is what fixes it. These tests pin each gate.
 */
import { describe, it, expect } from 'vitest'
import {
  deriveFrontierSet,
  collectionsForRow,
  type FrontierInputRow,
} from '@server/infrastructure/bi/curatedModels.js'

// Fixed "now" so deprecation math is deterministic.
const NOW = Date.parse('2026-07-27T00:00:00Z')

/** A frontier-eligible row by default; override the field under test. */
function row(p: Partial<FrontierInputRow> & { namePattern: string }): FrontierInputRow {
  return {
    reasoning: true,
    imageInput: true,
    maxInputTokens: 1_000_000,
    inputCentsPer1M: 500, // $5/M
    outputCentsPer1M: 3000, // $30/M  → blended 1125
    ...p,
  }
}

describe('deriveFrontierSet', () => {
  it('includes a current-gen flagship (reasoning + vision, big context, top price)', () => {
    const set = deriveFrontierSet([row({ namePattern: 'openai:gpt-5.6' })], NOW)
    expect(set.has('openai:gpt-5.6')).toBe(true)
  })

  it('drops an OLD-but-expensive reasoning model on the context gate — the o1 case', () => {
    // o1 reasons + sees images and is PRICIER than the flagship, but its 200k
    // context marks it prior-generation. A price ranking would pick o1 and
    // drop gpt-5.6; the context gate must do the opposite.
    const set = deriveFrontierSet(
      [
        row({ namePattern: 'openai:gpt-5.6', maxInputTokens: 1_000_000, inputCentsPer1M: 500, outputCentsPer1M: 3000 }),
        row({ namePattern: 'openai:o1', maxInputTokens: 200_000, inputCentsPer1M: 1500, outputCentsPer1M: 6000 }),
      ],
      NOW,
    )
    expect(set.has('openai:gpt-5.6')).toBe(true)
    expect(set.has('openai:o1')).toBe(false)
  })

  it('drops a cheap same-generation variant (below the price band)', () => {
    const set = deriveFrontierSet(
      [
        row({ namePattern: 'openai:gpt-5.6', inputCentsPer1M: 500, outputCentsPer1M: 3000 }), // blended 1125
        row({ namePattern: 'openai:gpt-5.6-cheapo', inputCentsPer1M: 100, outputCentsPer1M: 200 }), // blended 125 << 562.5
      ],
      NOW,
    )
    expect(set.has('openai:gpt-5.6')).toBe(true)
    expect(set.has('openai:gpt-5.6-cheapo')).toBe(false)
  })

  it('drops efficiency-tier names (flash/lite/mini/nano) even when priced high', () => {
    const set = deriveFrontierSet(
      [
        row({ namePattern: 'google:gemini-3-pro', inputCentsPer1M: 200, outputCentsPer1M: 800 }),
        row({ namePattern: 'google:gemini-3.5-flash', inputCentsPer1M: 200, outputCentsPer1M: 800 }), // same price
      ],
      NOW,
    )
    expect(set.has('google:gemini-3-pro')).toBe(true)
    expect(set.has('google:gemini-3.5-flash')).toBe(false)
  })

  it('collapses aliases (dated snapshot / -latest / -customtools), keeping the canonical row', () => {
    const set = deriveFrontierSet(
      [
        row({ namePattern: 'anthropic:claude-opus-4-7' }),
        row({ namePattern: 'anthropic:claude-opus-4-7-20260416' }), // dated snapshot
        row({ namePattern: 'google:gemini-3.1-pro-preview' }),
        row({ namePattern: 'google:gemini-pro-latest' }), // rolling alias
        row({ namePattern: 'google:gemini-3.1-pro-preview-customtools' }), // tooling variant
      ],
      NOW,
    )
    expect(set.has('anthropic:claude-opus-4-7')).toBe(true)
    expect(set.has('anthropic:claude-opus-4-7-20260416')).toBe(false)
    expect(set.has('google:gemini-3.1-pro-preview')).toBe(true)
    expect(set.has('google:gemini-pro-latest')).toBe(false)
    expect(set.has('google:gemini-3.1-pro-preview-customtools')).toBe(false)
  })

  it('requires reasoning AND vision', () => {
    const set = deriveFrontierSet(
      [
        row({ namePattern: 'openai:no-reason', reasoning: false }),
        row({ namePattern: 'openai:no-vision', imageInput: false }),
      ],
      NOW,
    )
    expect(set.size).toBe(0)
  })

  it('drops retired models (past deprecation) but keeps future deprecations', () => {
    const set = deriveFrontierSet(
      [
        row({ namePattern: 'openai:retired', deprecationDate: '2026-01-01' }), // past
        row({ namePattern: 'openai:current', deprecationDate: '2027-01-01' }), // future
      ],
      NOW,
    )
    expect(set.has('openai:retired')).toBe(false)
    expect(set.has('openai:current')).toBe(true)
  })

  it('drops OpenRouter passthroughs (the direct-provider row carries the flagship)', () => {
    const set = deriveFrontierSet([row({ namePattern: 'openrouter:anthropic/claude-opus-4-7' })], NOW)
    expect(set.size).toBe(0)
  })

  it('bands per provider independently — a cheaper provider still gets its flagship', () => {
    const set = deriveFrontierSet(
      [
        row({ namePattern: 'openai:gpt-5.6', inputCentsPer1M: 500, outputCentsPer1M: 3000 }), // blended 1125
        row({ namePattern: 'google:gemini-3-pro', inputCentsPer1M: 100, outputCentsPer1M: 500 }), // blended 200
      ],
      NOW,
    )
    // Google's model is far cheaper than OpenAI's but is still the top of ITS
    // provider band, so it's Frontier.
    expect(set.has('openai:gpt-5.6')).toBe(true)
    expect(set.has('google:gemini-3-pro')).toBe(true)
  })
})

describe('collectionsForRow', () => {
  it('tags Otto Curated (static) and Frontier (derived) membership', () => {
    const frontier = new Set(['openai:gpt-5.6'])
    // A curated shortlist member not in the frontier set → curated only.
    expect(collectionsForRow('anthropic:claude-opus-4-7', frontier)).toEqual(['otto-curated'])
    // A frontier member not in the curated list → frontier only.
    expect(collectionsForRow('openai:gpt-5.6', frontier)).toEqual(['frontier'])
    // Neither.
    expect(collectionsForRow('openai:whatever', frontier)).toEqual([])
  })

  it("gives a reseller's copy of a model the maker's chips, whatever its version spelling", () => {
    const frontier = new Set(['openai:gpt-5.6'])
    expect(collectionsForRow('ottocloud:anthropic/claude-haiku-4-5', frontier)).toEqual(['otto-curated'])
    expect(collectionsForRow('ottocloud:openai/gpt-5-4-mini', frontier)).toEqual(['otto-curated'])
    expect(collectionsForRow('openrouter:openai/gpt-5.6', frontier)).toEqual(['frontier'])
    // A direct supplier is never read as a reseller: no maker in its id.
    expect(collectionsForRow('openai:gpt-5-4-mini', frontier)).toEqual(['otto-curated'])
    expect(collectionsForRow('ottocloud:anthropic/claude-unknown', frontier)).toEqual([])
  })
})
