/**
 * Tests for the model-capability resolver.
 *
 * The catalog read (`getMetricsRepository().listModelPricing`) is mocked;
 * the spec→row matching (`lookupPricingFromRows`) and spec parsing
 * (`parseModelSpec`) run for real, so this exercises the actual matcher
 * the cost lookup uses. Pins the fail-safe contract: unknown / unmatched /
 * unparseable / BI-error all resolve to `imageInput: false`, never throw.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  listModelPricing: vi.fn<() => Promise<unknown[]>>(),
}))

vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({ listModelPricing: hoisted.listModelPricing }),
}))

import {
  getModelCapabilities,
  inputRoomChars,
  invalidateModelCapabilitiesCache,
  resolveEffectiveCapability,
} from '@server/application/agents/getModelCapabilities.js'

/** Minimal catalog row — only the fields the matcher + resolver read. */
function row(namePattern: string, imageInput: boolean | undefined) {
  return { namePattern, provider: null, imageInput, inputCentsPer1M: 1, outputCentsPer1M: 1 }
}

beforeEach(() => {
  hoisted.listModelPricing.mockReset()
  invalidateModelCapabilitiesCache()
})

describe('getModelCapabilities', () => {
  it('returns imageInput:true for a known vision model', async () => {
    hoisted.listModelPricing.mockResolvedValue([row('openai:gpt-4o', true)])
    expect(await getModelCapabilities('openai:gpt-4o')).toEqual({ imageInput: true })
  })

  it('returns imageInput:false for a known text-only model', async () => {
    hoisted.listModelPricing.mockResolvedValue([row('openai:gpt-3.5-turbo', false)])
    expect(await getModelCapabilities('openai:gpt-3.5-turbo')).toEqual({ imageInput: false })
  })

  it('returns false when the model has no catalog row (unknown → fail-safe)', async () => {
    hoisted.listModelPricing.mockResolvedValue([row('openai:gpt-4o', true)])
    expect(await getModelCapabilities('anthropic:claude-x')).toEqual({ imageInput: false })
  })

  it('returns false when the matched row has no imageInput value', async () => {
    hoisted.listModelPricing.mockResolvedValue([row('openai:gpt-4o', undefined)])
    expect(await getModelCapabilities('openai:gpt-4o')).toEqual({ imageInput: false })
  })

  it('returns false (never throws) for an unparseable spec', async () => {
    hoisted.listModelPricing.mockResolvedValue([])
    // A colon with an unknown provider makes parseModelSpec throw.
    expect(await getModelCapabilities('bogusprovider:model')).toEqual({ imageInput: false })
  })

  it('returns false (never throws) when the BI read fails', async () => {
    hoisted.listModelPricing.mockRejectedValue(new Error('bi down'))
    expect(await getModelCapabilities('openai:gpt-4o')).toEqual({ imageInput: false })
  })

  it('caches the catalog read across calls', async () => {
    hoisted.listModelPricing.mockResolvedValue([row('openai:gpt-4o', true)])
    await getModelCapabilities('openai:gpt-4o')
    await getModelCapabilities('openai:gpt-4o')
    expect(hoisted.listModelPricing).toHaveBeenCalledTimes(1)
  })
})

describe('tri-state capabilities', () => {
  /** Row carrying the tri-state fields. Separate from `row()` above so the
   * original vision tests keep asserting the exact shape they always did. */
  function capRow(namePattern: string, caps: Record<string, unknown>) {
    return { namePattern, provider: null, inputCentsPer1M: 1, outputCentsPer1M: 1, ...caps }
  }

  it('never collapses unknown tool-calling into false', async () => {
    // The whole point of the tri-state. `imageInput` legitimately fails safe
    // to `false` (skipping a screenshot is harmless), but the capability gate
    // blocks an agent on a positively-reported `false` — so flattening unknown
    // the same way would block runs against models that work fine.
    hoisted.listModelPricing.mockResolvedValue([capRow('openai:silent', {})])
    const caps = await getModelCapabilities('openai:silent')
    expect(caps.toolCalling).toBeUndefined()
    expect(caps.toolCalling).not.toBe(false)
    // ...while the image gate still fails safe.
    expect(caps.imageInput).toBe(false)
  })

  it('surfaces a known-unsupported tool-calling value as false, distinct from unknown', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      capRow('openai:no-tools', { toolCallingUpstream: false }),
    ])
    expect((await getModelCapabilities('openai:no-tools')).toolCalling).toBe(false)
  })

  it('leaves the tri-state fields unknown on an unmatched model or a BI failure', async () => {
    // Both fail-safe paths must yield unknown, not false — otherwise a
    // transient BI read error would block every agent in the run.
    hoisted.listModelPricing.mockResolvedValue([])
    expect((await getModelCapabilities('openai:absent')).toolCalling).toBeUndefined()

    invalidateModelCapabilitiesCache()
    hoisted.listModelPricing.mockRejectedValue(new Error('bi down'))
    const onError = await getModelCapabilities('openai:whatever')
    expect(onError.toolCalling).toBeUndefined()
    expect(onError.imageInput).toBe(false)
  })

  it('prefers the operator override over the upstream value, including an override of false', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      capRow('openai:corrected', { toolCallingUpstream: false, toolCallingOverride: true }),
      capRow('openai:vetoed', { toolCallingUpstream: true, toolCallingOverride: false }),
    ])
    expect((await getModelCapabilities('openai:corrected')).toolCalling).toBe(true)
    // `??` not `||`: an override of `false` is a real assertion that this
    // model genuinely cannot, and `||` would silently discard it.
    expect((await getModelCapabilities('openai:vetoed')).toolCalling).toBe(false)
  })

  it('exposes structured output and reasoning reducibility without an override pair', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      capRow('openai:m', {
        structuredOutputUpstream: true,
        reasoningEffortReducibleUpstream: false,
      }),
    ])
    const caps = await getModelCapabilities('openai:m')
    expect(caps.structuredOutput).toBe(true)
    // Reasoning reducibility is advisory (never gates), so it is upstream-only
    // by design — an override would change a badge and nothing else.
    expect(caps.reasoningEffortReducible).toBe(false)
  })
})

describe('resolveEffectiveCapability', () => {
  it('is the single definition of override-beats-upstream', () => {
    // Exported so the capability gate and the model picker agree with the
    // runtime exactly. A disagreement means the UI calls a model fine while the
    // runtime refuses it.
    expect(resolveEffectiveCapability(true, undefined)).toBe(true)
    expect(resolveEffectiveCapability(false, undefined)).toBe(false)
    expect(resolveEffectiveCapability(undefined, undefined)).toBeUndefined()
    expect(resolveEffectiveCapability(false, true)).toBe(true)
    expect(resolveEffectiveCapability(true, false)).toBe(false)
    // No upstream at all, operator asserts it works.
    expect(resolveEffectiveCapability(undefined, true)).toBe(true)
  })
})

describe('filling gaps from the same model at other suppliers', () => {
  const base = { provider: null, inputCentsPer1M: 1, outputCentsPer1M: 1 }

  it('fills tool calling, reasoning and context size for a run from a live sibling', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openai:gpt-4o' },
      { ...base, namePattern: 'openrouter:openai/gpt-4o', toolCallingUpstream: true, reasoning: false, maxInputTokens: 128000 },
    ])
    const caps = await getModelCapabilities('openai:gpt-4o')
    expect(caps).toMatchObject({ toolCalling: true, reasoning: false, maxInputTokens: 128000 })
    // With no override, the value before the override is the same.
    expect(caps.toolCallingUpstream).toBe(true)
  })

  it('fills images from a sibling, and keeps unknown images off for a run', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openai:gpt-4o' },
      { ...base, namePattern: 'openrouter:openai/gpt-4o', imageInput: true },
      { ...base, namePattern: 'anthropic:claude-x' },
    ])
    expect((await getModelCapabilities('openai:gpt-4o')).imageInput).toBe(true)
    expect((await getModelCapabilities('anthropic:claude-x')).imageInput).toBe(false)
  })

  it('keeps the row\'s own value and an admin override over any sibling', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openai:gpt-4o', toolCallingUpstream: false },
      { ...base, namePattern: 'openai:gpt-4o-mini', imageInputOverride: false },
      { ...base, namePattern: 'openrouter:openai/gpt-4o', toolCallingUpstream: true },
      { ...base, namePattern: 'openrouter:openai/gpt-4o-mini', imageInput: true },
    ])
    expect((await getModelCapabilities('openai:gpt-4o')).toolCalling).toBe(false)
    expect((await getModelCapabilities('openai:gpt-4o-mini')).imageInput).toBe(false)
  })

  it('ignores retired siblings and siblings\' overrides, and leaves disagreement unknown', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openai:gpt-4o' },
      { ...base, namePattern: 'openrouter:openai/gpt-4o', toolCallingUpstream: true, _retiredAt: new Date() },
      { ...base, namePattern: 'ottocloud:openai/gpt-4o', toolCallingOverride: true, maxInputTokens: 64000 },
      { ...base, namePattern: 'openrouter:openai/gpt-4o:extended', maxInputTokens: 1 },
      { ...base, namePattern: 'openrouter:OpenAI/GPT-4o', maxInputTokens: 128000 },
    ])
    const caps = await getModelCapabilities('openai:gpt-4o')
    expect(caps.toolCalling).toBeUndefined()
    // 64000 and 128000 disagree; the `:extended` row is a different key.
    expect(caps.maxInputTokens).toBeUndefined()
  })

  it('fills a gap from the community list before any sibling', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openai:gpt-4o', toolCallingCommunity: true, imageInputCommunity: true, reasoningCommunity: false, maxInputTokensCommunity: 128000 },
      { ...base, namePattern: 'openrouter:openai/gpt-4o', toolCallingUpstream: false, maxInputTokens: 64000 },
    ])
    expect(await getModelCapabilities('openai:gpt-4o')).toMatchObject({
      toolCalling: true, imageInput: true, reasoning: false, maxInputTokens: 128000,
    })
  })

  it("keeps the row's own source and an admin override over the community list", async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openai:gpt-4o', toolCallingUpstream: false, toolCallingCommunity: true, maxInputTokens: 1000, maxInputTokensCommunity: 2000 },
      { ...base, namePattern: 'openai:gpt-4o-mini', toolCallingOverride: false, imageInputOverride: false, toolCallingCommunity: true, imageInputCommunity: true },
    ])
    expect(await getModelCapabilities('openai:gpt-4o')).toMatchObject({ toolCalling: false, maxInputTokens: 1000 })
    const mini = await getModelCapabilities('openai:gpt-4o-mini')
    expect(mini).toMatchObject({ toolCalling: false, imageInput: false })
    // With the override taken out, the community value is what was overridden.
    expect(mini.toolCallingUpstream).toBe(true)
  })

  it("reports a sibling's \"no\" as the value an override overrode", async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openai:gpt-4o', toolCallingOverride: true },
      { ...base, namePattern: 'openrouter:openai/gpt-4o', toolCallingUpstream: false },
    ])
    const caps = await getModelCapabilities('openai:gpt-4o')
    expect(caps.toolCalling).toBe(true)
    expect(caps.toolCallingUpstream).toBe(false)
  })

  it('never lets a router borrow a model\'s details', async () => {
    hoisted.listModelPricing.mockResolvedValue([
      { ...base, namePattern: 'openrouter:openrouter/auto' },
      { ...base, namePattern: 'openrouter:auto' },
      { ...base, namePattern: 'openai:auto', toolCallingUpstream: true },
    ])
    expect((await getModelCapabilities('openrouter:openrouter/auto')).toolCalling).toBeUndefined()
    expect((await getModelCapabilities('openrouter:auto')).toolCalling).toBeUndefined()
  })
})

describe('inputRoomChars', () => {
  const before = process.env.MAX_COMPLETION_TOKENS
  afterEach(() => {
    if (before === undefined) delete process.env.MAX_COMPLETION_TOKENS
    else process.env.MAX_COMPLETION_TOKENS = before
  })
  const takes = (maxInputTokens?: number) => hoisted.listModelPricing.mockResolvedValue([{ ...row('openai:gpt-4o', true), ...(maxInputTokens ? { maxInputTokens } : {}) }])

  it("is what the model takes less its answer, at two and a half characters a token", async () => {
    delete process.env.MAX_COMPLETION_TOKENS
    takes(128_000)
    expect(await inputRoomChars('openai:gpt-4o', 1)).toBe(238_080)
    process.env.MAX_COMPLETION_TOKENS = '28000'
    expect(await inputRoomChars('openai:gpt-4o', 1)).toBe(250_000)
    process.env.MAX_COMPLETION_TOKENS = '127999'
    expect(await inputRoomChars('openai:gpt-4o', 1)).toBe(2)
  })

  it('takes a model of no known size, or one no lookup finds, for the size given', async () => {
    delete process.env.MAX_COMPLETION_TOKENS
    takes()
    expect(await inputRoomChars('openai:gpt-4o', 128_000)).toBe(238_080)
    invalidateModelCapabilitiesCache()
    hoisted.listModelPricing.mockRejectedValue(new Error('down'))
    expect(await inputRoomChars('openai:gpt-4o', 128_000)).toBe(238_080)
    expect(await inputRoomChars('not a model', 128_000)).toBe(238_080)
  })

  it('is 0 or less when the answer alone fills the model', async () => {
    delete process.env.MAX_COMPLETION_TOKENS
    takes(32_768)
    expect(await inputRoomChars('openai:gpt-4o', 128_000)).toBe(0)
    invalidateModelCapabilitiesCache()
    takes(8_192)
    expect(await inputRoomChars('openai:gpt-4o', 128_000)).toBeLessThan(0)
  })
})
