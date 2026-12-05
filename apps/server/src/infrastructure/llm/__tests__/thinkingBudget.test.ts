/**
 * What each provider is told about thinking.
 *
 * The shapes differ per provider and a wrong key is accepted silently by
 * some and rejected by others, so each one is pinned separately rather
 * than through a shared assertion that would hide a mismatch.
 */
import { describe, it, expect } from 'vitest'
import { buildThinkingOptions } from '../thinkingBudget.js'

const CEILING = 32_768
const RESERVE = 8_192
const base = { maxOutputTokens: CEILING, answerReserveTokens: RESERVE }

describe('the reserve, per provider', () => {
  it('caps OpenRouter with a token budget below the ceiling', () => {
    expect(buildThinkingOptions({ ...base, provider: 'openrouter' }))
      .toEqual({ openrouter: { reasoning: { max_tokens: CEILING - RESERVE } } })
  })

  it('caps OttoCloud with the same budget, in the form its client sends', () => {
    // OttoCloud is called through the aggregator's client, which reads its
    // options under the aggregator's key. The gateway passes the budget on
    // to whichever service it routes to.
    expect(buildThinkingOptions({ ...base, provider: 'ottocloud' }))
      .toEqual({ openrouter: { reasoning: { max_tokens: CEILING - RESERVE } } })
  })

  it('caps Anthropic with its own budget key', () => {
    expect(buildThinkingOptions({ ...base, provider: 'anthropic' }))
      .toEqual({ anthropic: { thinking: { type: 'enabled', budgetTokens: CEILING - RESERVE } } })
  })

  it('caps Google with its own budget key', () => {
    expect(buildThinkingOptions({ ...base, provider: 'google' }))
      .toEqual({ google: { thinkingConfig: { thinkingBudget: CEILING - RESERVE } } })
  })

  it('says nothing to OpenAI, which has no thinking budget', () => {
    // Its surface is `reasoningEffort` and `maxCompletionTokens`. Lowering
    // the ceiling to make room would truncate more often, not less, which
    // is the failure being fixed.
    expect(buildThinkingOptions({ ...base, provider: 'openai' })).toBeUndefined()
  })

  it('says nothing to a provider it has no shape for', () => {
    // Guessing a key risks an option the provider rejects, and a rejected
    // call is worse than an uncapped one.
    expect(buildThinkingOptions({ ...base, provider: 'someone-else' })).toBeUndefined()
  })

  it('always leaves room to answer', () => {
    for (const provider of ['openrouter', 'ottocloud', 'anthropic', 'google']) {
      const out = buildThinkingOptions({ ...base, provider })!
      const budget = JSON.stringify(out).match(/(\d{4,})/)![1]
      expect(Number(budget)).toBeLessThan(CEILING)
      expect(CEILING - Number(budget)).toBe(RESERVE)
    }
  })
})

describe('asking for less thinking', () => {
  it('shrinks the budget on OpenRouter rather than switching to the effort word', () => {
    // Its type is a union of `max_tokens` OR `effort`, so this is a real
    // choice. The budget wins: it is a guarantee, while an effort dial is
    // only a request. Sending `effort` here would drop the hard reserve
    // for the three agents that ask to think less, which are the exact
    // ones observed spending a whole ceiling on it.
    const out = buildThinkingOptions({ ...base, provider: 'openrouter', level: 'low' })!
    const budget = (out.openrouter.reasoning as { max_tokens: number }).max_tokens
    expect(budget).toBeLessThan(CEILING - RESERVE)
    expect(budget).toBeGreaterThan(0)
    expect(JSON.stringify(out)).not.toContain('effort')
  })

  it('still leaves the answer room intact when asked to think less', () => {
    // The guarantee has to survive the second mechanism. This is the
    // property both reviewers found missing.
    for (const provider of ['openrouter', 'anthropic', 'google']) {
      const out = buildThinkingOptions({ ...base, provider, level: 'low' })!
      const budget = Number(JSON.stringify(out).match(/(\d{3,})/)![1])
      expect(CEILING - budget).toBeGreaterThanOrEqual(RESERVE)
    }
  })

  it('uses the effort word on OpenAI, its only lever', () => {
    expect(buildThinkingOptions({ ...base, provider: 'openai', level: 'low' }))
      .toEqual({ openai: { reasoningEffort: 'low' } })
  })

  it('omits the effort word on OpenAI when the call carries tools', () => {
    // Some OpenAI reasoning models refuse reasoning_effort combined with
    // function tools on the Chat Completions API this adapter pins. Dropping
    // the advisory effort for a tools call keeps the call working.
    expect(buildThinkingOptions({ ...base, provider: 'openai', level: 'low', hasTools: true }))
      .toBeUndefined()
  })

  it('keeps the effort word on OpenAI for a call with no tools', () => {
    expect(buildThinkingOptions({ ...base, provider: 'openai', level: 'low', hasTools: false }))
      .toEqual({ openai: { reasoningEffort: 'low' } })
  })

  it('a tools call does not stop the budget providers from capping', () => {
    // hasTools is an OpenAI concern; the budget providers ignore it.
    expect(buildThinkingOptions({ ...base, provider: 'openrouter', level: 'low', hasTools: true }))
      .toBeDefined()
  })

  it('shrinks the budget on providers with no effort dial', () => {
    const out = buildThinkingOptions({ ...base, provider: 'anthropic', level: 'low' })!
    const budget = (out.anthropic.thinking as { budgetTokens: number }).budgetTokens
    expect(budget).toBeLessThan(CEILING - RESERVE)
    expect(budget).toBeGreaterThan(0)
  })
})

describe('reserves that make no sense', () => {
  it('says nothing when the reserve is zero, which is the off switch', () => {
    expect(buildThinkingOptions({ ...base, provider: 'openrouter', answerReserveTokens: 0 }))
      .toBeUndefined()
  })

  it('says nothing when the reserve would leave no room to think', () => {
    // A budget of zero forbids thinking outright on a model built around
    // it, which is worse than not asking.
    expect(buildThinkingOptions({ ...base, provider: 'openrouter', answerReserveTokens: CEILING }))
      .toBeUndefined()
    expect(buildThinkingOptions({ ...base, provider: 'openrouter', answerReserveTokens: CEILING + 1 }))
      .toBeUndefined()
  })

  it('says nothing on a budget provider when the reserve is zero, even with a level', () => {
    // On OpenRouter the level is expressed AS the budget, so no budget
    // means nothing to say. The gate treats `off` as a kill switch for
    // both mechanisms; this is the mapping half of that.
    expect(buildThinkingOptions({ ...base, provider: 'openrouter', answerReserveTokens: 0, level: 'low' }))
      .toBeUndefined()
  })
})
