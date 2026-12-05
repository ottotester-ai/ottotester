/**
 * How a picker describes a model that is no longer offered.
 *
 * Retirement hides a model from the catalog but does not delete it, so an
 * agent assigned one keeps running. The pickers already had wording for a
 * current value missing from the catalog — "not in the model catalog" — which
 * is equally true of a typo and tells an operator nothing about what happened
 * or whether to care.
 */
import { describe, it, expect } from 'vitest'
import { retiredByPattern, retiredOptionSuffix } from '@/lib/retiredModelLabel'
import type { RetiredModelSummary } from '@/lib/api'

const retired = (namePattern: string, reason: RetiredModelSummary['reason']): RetiredModelSummary =>
  ({ namePattern, reason, retiredAt: '2026-08-01T00:00:00Z' })

describe('retiredOptionSuffix', () => {
  it('says the upstream dropped it, for a delisted model', () => {
    expect(retiredOptionSuffix(retired('openrouter:gone', 'delisted')))
      .toBe('no longer offered by OpenRouter')
  })

  it('says the cost cannot be tracked, for one with no fixed price', () => {
    // The distinction worth making: this model still runs. What is broken is
    // that its spend cannot be counted, which is the reason to change it.
    const s = retiredOptionSuffix(retired('openrouter:auto', 'noFixedPrice'))
    expect(s).toMatch(/no longer priced/i)
    expect(s).toMatch(/cost cannot be tracked/i)
  })

  it('keeps the old wording for a model that was never in the catalog', () => {
    // A typo or a hand-set spec is not a retirement, and must not be described
    // as one — that would send an operator looking for an upstream change that
    // never happened.
    expect(retiredOptionSuffix(undefined)).toBe('not in the model catalog')
  })

  it('never claims a retired model stopped working', () => {
    // It did not. Nothing is deleted, the price still resolves, and the agent
    // still runs it — the wording must not imply an outage.
    for (const reason of ['delisted', 'noFixedPrice'] as const) {
      const s = retiredOptionSuffix(retired('m', reason))
      expect(s).not.toMatch(/broken|failed|unavailable|error|cannot run/i)
    }
  })
})

describe('retiredByPattern', () => {
  it('indexes by model spec', () => {
    const idx = retiredByPattern([retired('openrouter:a', 'delisted'), retired('openrouter:b', 'noFixedPrice')])
    expect(idx.get('openrouter:b')?.reason).toBe('noFixedPrice')
  })

  it('returns nothing for a live model, so it falls back to the generic wording', () => {
    const idx = retiredByPattern([retired('openrouter:a', 'delisted')])
    expect(retiredOptionSuffix(idx.get('openai:gpt-5'))).toBe('not in the model catalog')
  })

  it('is empty when the backend sent no retired list at all', () => {
    // An older backend simply omits it; every label falls back rather than the
    // page failing.
    expect(retiredByPattern([]).size).toBe(0)
  })
})
