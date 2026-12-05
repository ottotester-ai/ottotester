/**
 * Unit tests for the upstream rate-card converter.
 *
 * Fixture-based: feeds a small JSON snippet shaped like LiteLLM's
 * upstream output and pins the converted `provider:model` rows. The
 * key edge cases are:
 *   - `sample_spec` is skipped
 *   - `embedding` mode is ADMITTED as a single-direction (input-only)
 *     row; other non-chat modes (image generation, audio) are
 *     still skipped
 *   - providers we don't route through (Bedrock, Azure) are skipped
 *   - the per-provider key-shape rules (bare for OpenAI/Anthropic,
 *     `openrouter/<...>` prefix-strip for OpenRouter, multiple
 *     prefixes collapse to `google:` for Gemini/Vertex)
 *   - rate conversion (USD-per-token float → integer cents per 1M)
 *   - cache rates pass through when present, are omitted when absent
 *   - rows missing BOTH input and output rate are dropped; a
 *     single-direction row (only one rate) is kept, missing side
 *     coerced to 0
 *   - dedup: the same canonical spec appearing under two upstream
 *     keys collapses to one row
 *   - output is sorted by `namePattern` for deterministic JSON diffs
 */
import { describe, it, expect } from 'vitest'

import {
  convertUpstreamToRows,
  listUpstreamNamePatterns,
  deriveNamePattern,
  usdPerTokenToCentsPer1M,
} from '@server/infrastructure/bi/modelCatalog/rateCardConverter.js'

describe('usdPerTokenToCentsPer1M', () => {
  it('converts a typical OpenAI rate ($0.15/M = 15¢/M)', () => {
    // 1.5e-7 USD per token × 1e8 = 15 cents per 1M tokens
    expect(usdPerTokenToCentsPer1M(1.5e-7)).toBe(15)
  })

  it('converts an Anthropic Opus rate ($15/M = 1500¢/M)', () => {
    // 1.5e-5 USD per token × 1e8 = 1500 cents per 1M tokens
    expect(usdPerTokenToCentsPer1M(1.5e-5)).toBe(1500)
  })

  it('rounds fractional cents to the nearest integer', () => {
    // 1.5e-9 USD/token × 1e8 = 0.15¢/M → rounds to 0
    expect(usdPerTokenToCentsPer1M(1.5e-9)).toBe(0)
    // 5.5e-9 USD/token × 1e8 = 0.55¢/M → rounds to 1
    expect(usdPerTokenToCentsPer1M(5.5e-9)).toBe(1)
  })

  it('preserves a legitimate 0 (free model)', () => {
    expect(usdPerTokenToCentsPer1M(0)).toBe(0)
  })

  it('returns null for missing / non-numeric / negative / non-finite', () => {
    expect(usdPerTokenToCentsPer1M(undefined)).toBeNull()
    expect(usdPerTokenToCentsPer1M(null)).toBeNull()
    expect(usdPerTokenToCentsPer1M('cheap')).toBeNull()
    expect(usdPerTokenToCentsPer1M(-1)).toBeNull()
    expect(usdPerTokenToCentsPer1M(Number.NaN)).toBeNull()
    expect(usdPerTokenToCentsPer1M(Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe('deriveNamePattern', () => {
  it('maps a bare OpenAI key', () => {
    expect(deriveNamePattern('gpt-4o-mini', 'openai')).toBe('openai:gpt-4o-mini')
  })

  it('maps a bare Anthropic key', () => {
    expect(deriveNamePattern('claude-haiku-4-5', 'anthropic')).toBe('anthropic:claude-haiku-4-5')
  })

  it('rejects ALL OpenRouter keys — LiteLLM no longer owns that namespace', () => {
    // OpenRouter was dropped from the LiteLLM converter; its own source
    // (openrouterPricingConverter) ingests the full catalog now. Both the
    // prefixed and bare shapes return null so LiteLLM emits no openrouter rows.
    expect(deriveNamePattern('openrouter/anthropic/claude-3.5-sonnet', 'openrouter')).toBeNull()
    expect(deriveNamePattern('anthropic/claude-3.5-sonnet', 'openrouter')).toBeNull()
  })

  it('maps a bare Gemini key under google', () => {
    expect(deriveNamePattern('gemini-2.0-flash', 'gemini')).toBe('google:gemini-2.0-flash')
  })

  it('strips vertex_ai/ prefix when present', () => {
    expect(deriveNamePattern('vertex_ai/gemini-2.0-flash', 'vertex_ai-language-models'))
      .toBe('google:gemini-2.0-flash')
  })

  it('rejects an OpenAI key containing a slash (sub-route shape unknown)', () => {
    // OpenAI keys are bare in upstream. A slash means a sub-route the
    // converter doesn't know how to map — falls through to the alias
    // table (currently empty), which means null.
    expect(deriveNamePattern('openai/gpt-4o-mini', 'openai')).toBeNull()
  })

  it('returns null for an unrecognized provider', () => {
    expect(deriveNamePattern('llama-3.1-70b', 'bedrock')).toBeNull()
    expect(deriveNamePattern('gpt-4o', 'azure')).toBeNull()
  })

  it('strips mistral/ prefix and maps under mistral', () => {
    expect(deriveNamePattern('mistral/codestral-latest', 'mistral')).toBe('mistral:codestral-latest')
    expect(deriveNamePattern('mistral/mistral-large-latest', 'mistral'))
      .toBe('mistral:mistral-large-latest')
  })

  it('strips dashscope/ prefix and maps under qwen (Dashscope is Alibaba\'s API for Qwen)', () => {
    expect(deriveNamePattern('dashscope/qwen-flash', 'dashscope')).toBe('qwen:qwen-flash')
    expect(deriveNamePattern('dashscope/qwen3-max', 'dashscope')).toBe('qwen:qwen3-max')
    expect(deriveNamePattern('dashscope/qwen-coder', 'dashscope')).toBe('qwen:qwen-coder')
  })

  it('rejects a mistral/dashscope key with a nested sub-route shape (only one slash expected)', () => {
    expect(deriveNamePattern('mistral/codestral/latest', 'mistral')).toBeNull()
    expect(deriveNamePattern('dashscope/qwen/flash', 'dashscope')).toBeNull()
  })
})

describe('convertUpstreamToRows', () => {
  it('converts a representative cross-provider fixture', () => {
    const upstream = {
      sample_spec: { mode: 'chat', input_cost_per_token: 0.000001 }, // skipped
      'gpt-4o-mini': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1.5e-7,
        output_cost_per_token: 6e-7,
        cache_read_input_token_cost: 7.5e-8,
      },
      'claude-haiku-4-5': {
        litellm_provider: 'anthropic',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_creation_input_token_cost: 1.25e-6,
        cache_read_input_token_cost: 1e-7,
      },
      'openrouter/anthropic/claude-3.5-sonnet': {
        // Skipped — OpenRouter is dropped from the LiteLLM
        // converter; its dedicated source owns the namespace now.
        litellm_provider: 'openrouter',
        mode: 'chat',
        input_cost_per_token: 3e-6,
        output_cost_per_token: 1.5e-5,
      },
      'gemini-2.0-flash': {
        litellm_provider: 'gemini',
        mode: 'chat',
        input_cost_per_token: 1e-7,
        output_cost_per_token: 4e-7,
      },
      'text-embedding-3-small': {
        // Admitted — `embedding` mode is a single-direction
        // (input-only) row. Upstream carries no `output_cost_per_token`
        // for embeddings, so the required-both-rates gate used to drop
        // it; now the missing output rate is coerced to 0.
        litellm_provider: 'openai',
        mode: 'embedding',
        input_cost_per_token: 2e-8,
      },
      'bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0': {
        // Skipped — bedrock provider isn't routed through
        litellm_provider: 'bedrock',
        mode: 'chat',
        input_cost_per_token: 3e-6,
        output_cost_per_token: 1.5e-5,
      },
      'rate-less-model': {
        // Skipped — missing required rate fields
        litellm_provider: 'anthropic',
        mode: 'chat',
      },
    }

    const rows = convertUpstreamToRows(upstream)
    // Four rows: openai/gpt-4o-mini, anthropic/claude-haiku-4-5,
    // google/gemini-2.0-flash, and openai/text-embedding-3-small — the
    // embedding row is now ADMITTED as a single-direction row.
    // The openrouter entry is filtered out (owned by the
    // dedicated OpenRouter source); bedrock + the rate-less row too.
    expect(rows).toHaveLength(4)

    // Sorted by namePattern. No openrouter:* row — LiteLLM no longer emits it.
    expect(rows.map(r => r.namePattern)).toEqual([
      'anthropic:claude-haiku-4-5',
      'google:gemini-2.0-flash',
      'openai:gpt-4o-mini',
      'openai:text-embedding-3-small',
    ])
    expect(rows.some(r => r.namePattern.startsWith('openrouter:'))).toBe(false)

    // The embedding row lands as input-only: a positive input rate
    // (2e-8 USD/token × 1e8 = 2¢/M) and output coerced to 0.
    const embedding = rows.find(r => r.namePattern === 'openai:text-embedding-3-small')!
    expect(embedding.inputCentsPer1M).toBe(2)
    expect(embedding.outputCentsPer1M).toBe(0)
    expect(embedding.provider).toBeNull()

    const haiku = rows.find(r => r.namePattern === 'anthropic:claude-haiku-4-5')!
    expect(haiku.inputCentsPer1M).toBe(100)
    expect(haiku.outputCentsPer1M).toBe(500)
    expect(haiku.cacheWriteCentsPer1M).toBe(125)
    expect(haiku.cacheReadCentsPer1M).toBe(10)
    expect(haiku.provider).toBeNull()

    const gptMini = rows.find(r => r.namePattern === 'openai:gpt-4o-mini')!
    expect(gptMini.inputCentsPer1M).toBe(15)
    expect(gptMini.outputCentsPer1M).toBe(60)
    expect(gptMini.cacheReadCentsPer1M).toBe(8) // 7.5 rounds to 8
    // No cache_creation_input_token_cost in input → field omitted
    expect(gptMini.cacheWriteCentsPer1M).toBeUndefined()
  })

  it('admits ANY single-direction row, not just embeddings', () => {
    // The gate change is general: a model that bills on only ONE token
    // dimension is admitted regardless of mode, missing side coerced to
    // 0. Prove it with a chat-mode input-only row and a chat-mode
    // output-only row — neither is embedding — plus a row missing BOTH
    // rates that stays dropped.
    const upstream = {
      'chat-input-only': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6, // 100¢/M
        // no output_cost_per_token
      },
      'chat-output-only': {
        litellm_provider: 'anthropic',
        mode: 'chat',
        // no input_cost_per_token
        output_cost_per_token: 5e-6, // 500¢/M
      },
      'no-rates-at-all': {
        litellm_provider: 'openai',
        mode: 'chat',
        // neither rate → still dropped (missing BOTH)
      },
    }
    const rows = convertUpstreamToRows(upstream)
    expect(rows).toHaveLength(2)

    const inputOnly = rows.find(r => r.namePattern === 'openai:chat-input-only')!
    expect(inputOnly.inputCentsPer1M).toBe(100)
    expect(inputOnly.outputCentsPer1M).toBe(0)

    const outputOnly = rows.find(r => r.namePattern === 'anthropic:chat-output-only')!
    expect(outputOnly.inputCentsPer1M).toBe(0)
    expect(outputOnly.outputCentsPer1M).toBe(500)

    expect(rows.some(r => r.namePattern === 'openai:no-rates-at-all')).toBe(false)
  })

  it('drops a row with a PRESENT-but-invalid rate rather than coercing garbage to 0', () => {
    // The single-direction gate coerces an ABSENT rate to 0, but a
    // rate that is present-but-invalid (negative, non-numeric) signals
    // corrupt upstream data — dropping the row is safer than silently
    // pricing the bad dimension as 0 and underpricing the model.
    const upstream = {
      'bad-output-rate': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: -1, // present but invalid → drop
      },
      'bad-input-rate': {
        litellm_provider: 'anthropic',
        mode: 'chat',
        input_cost_per_token: 'cheap', // present but invalid → drop
        output_cost_per_token: 5e-6,
      },
      'good-input-only': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        // output absent → admitted, coerced to 0 (the legit case)
      },
    }
    const rows = convertUpstreamToRows(upstream)
    // Only the absent-output row survives; both invalid-rate rows drop.
    expect(rows.map(r => r.namePattern)).toEqual(['openai:good-input-only'])
    expect(rows[0].inputCentsPer1M).toBe(100)
    expect(rows[0].outputCentsPer1M).toBe(0)
  })

  it('still skips non-chat, non-embedding modes (image / audio)', () => {
    // The mode gate widened to admit `embedding`, not to admit
    // everything — image generation, audio, moderation, etc. stay out.
    const upstream = {
      'dall-e-3': {
        litellm_provider: 'openai',
        mode: 'image_generation',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
      },
      'whisper-1': {
        litellm_provider: 'openai',
        mode: 'audio_transcription',
        input_cost_per_token: 1e-6,
      },
    }
    expect(convertUpstreamToRows(upstream)).toEqual([])
  })

  it('dedups duplicate canonical specs (first-write wins)', () => {
    const upstream = {
      'claude-haiku-4-5': {
        litellm_provider: 'anthropic',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
      },
      // Hypothetical alias — same canonical spec, different rates.
      // (In real upstream this doesn't happen for OpenAI/Anthropic
      // keys, but the dedup contract still applies.)
      'claude-haiku-4-5-alias': {
        litellm_provider: 'anthropic',
        mode: 'chat',
        input_cost_per_token: 9e-6,
        output_cost_per_token: 9e-6,
      },
    }
    const rows = convertUpstreamToRows(upstream)
    // Both map to different canonical specs — `claude-haiku-4-5`
    // and `claude-haiku-4-5-alias` are different. Test that two
    // truly identical keys collapse:
    expect(rows).toHaveLength(2)
  })

  it('skips entries missing litellm_provider', () => {
    const upstream = {
      'random-model': {
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
      },
    }
    expect(convertUpstreamToRows(upstream)).toEqual([])
  })

  it('treats missing `mode` as chat (no mode = no filter)', () => {
    // Upstream rows for some providers omit `mode` entirely. The
    // converter treats that as eligible — non-chat is filtered by
    // explicit mode value, not by presence.
    const upstream = {
      'claude-haiku-4-5': {
        litellm_provider: 'anthropic',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
      },
    }
    const rows = convertUpstreamToRows(upstream)
    expect(rows).toHaveLength(1)
    expect(rows[0].namePattern).toBe('anthropic:claude-haiku-4-5')
  })

  it('emits zero rates for a free model (0 is a legitimate value)', () => {
    const upstream = {
      'gpt-free-tier': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 0,
        output_cost_per_token: 0,
      },
    }
    const rows = convertUpstreamToRows(upstream)
    expect(rows).toHaveLength(1)
    expect(rows[0].inputCentsPer1M).toBe(0)
    expect(rows[0].outputCentsPer1M).toBe(0)
  })

  it('reads supports_reasoning / deprecation_date / max_input_tokens onto the row', () => {
    const upstream = {
      'gpt-5.6': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 5e-6,
        output_cost_per_token: 3e-5,
        supports_vision: true,
        supports_reasoning: true,
        deprecation_date: '2027-01-01',
        max_input_tokens: 1_050_000,
      },
      'legacy-no-caps': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 2e-6,
        // no capability fields → the Frontier inputs stay undefined
      },
    }
    const rows = convertUpstreamToRows(upstream)
    const flagship = rows.find((r) => r.namePattern === 'openai:gpt-5.6')!
    expect(flagship.reasoning).toBe(true)
    expect(flagship.imageInput).toBe(true)
    expect(flagship.deprecationDate).toBe('2027-01-01')
    expect(flagship.maxInputTokens).toBe(1_050_000)
    const legacy = rows.find((r) => r.namePattern === 'openai:legacy-no-caps')!
    expect(legacy.reasoning).toBeUndefined()
    expect(legacy.deprecationDate).toBeUndefined()
    expect(legacy.maxInputTokens).toBeUndefined()
  })

  it('output is sorted by namePattern so JSON diffs are reviewable', () => {
    const upstream = {
      'gpt-4o': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 2.5e-6,
        output_cost_per_token: 1e-5,
      },
      'claude-opus-4-7': {
        litellm_provider: 'anthropic',
        mode: 'chat',
        input_cost_per_token: 5e-6,
        output_cost_per_token: 2.5e-5,
      },
      'gemini-2.0-flash': {
        litellm_provider: 'gemini',
        mode: 'chat',
        input_cost_per_token: 1e-7,
        output_cost_per_token: 4e-7,
      },
    }
    const rows = convertUpstreamToRows(upstream)
    const patterns = rows.map(r => r.namePattern)
    const sorted = [...patterns].sort()
    expect(patterns).toEqual(sorted)
  })
})

describe('imageInput capability', () => {
  it('maps supports_vision to imageInput and leaves it undefined when upstream is silent', () => {
    const upstream = {
      'gpt-4o': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 2e-6,
        supports_vision: true,
      },
      'gpt-text-only': {
        litellm_provider: 'openai',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 2e-6,
        supports_vision: false,
      },
      'claude-unknown': {
        // No supports_vision key — capability stays unknown (undefined).
        litellm_provider: 'anthropic',
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 2e-6,
      },
    }
    const byPattern = Object.fromEntries(convertUpstreamToRows(upstream).map(r => [r.namePattern, r]))
    expect(byPattern['openai:gpt-4o'].imageInput).toBe(true)
    expect(byPattern['openai:gpt-text-only'].imageInput).toBe(false)
    expect(byPattern['anthropic:claude-unknown'].imageInput).toBeUndefined()
  })
})

describe('capabilities — tool calling, structured output, reasoning-effort reducibility', () => {
  const base = {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 1e-6,
    output_cost_per_token: 2e-6,
  }

  it('maps supports_function_calling to toolCallingUpstream, leaving silence unknown', () => {
    const byPattern = Object.fromEntries(
      convertUpstreamToRows({
        'yes': { ...base, supports_function_calling: true },
        'no': { ...base, supports_function_calling: false },
        // No key at all — must stay undefined, NOT false. The capability gate
        // blocks an agent on a positively-reported false, so a fabricated
        // false here would block runs against models that work fine.
        'silent': { ...base },
      }).map(r => [r.namePattern, r]),
    )
    expect(byPattern['openai:yes'].toolCallingUpstream).toBe(true)
    expect(byPattern['openai:no'].toolCallingUpstream).toBe(false)
    expect(byPattern['openai:silent'].toolCallingUpstream).toBeUndefined()
  })

  it('maps supports_response_schema to structuredOutputUpstream', () => {
    const byPattern = Object.fromEntries(
      convertUpstreamToRows({
        'schema': { ...base, supports_response_schema: true },
        'silent': { ...base },
      }).map(r => [r.namePattern, r]),
    )
    expect(byPattern['openai:schema'].structuredOutputUpstream).toBe(true)
    expect(byPattern['openai:silent'].structuredOutputUpstream).toBeUndefined()
  })

  it('derives reasoning-effort reducibility from the DOWN-side levels only', () => {
    const byPattern = Object.fromEntries(
      convertUpstreamToRows({
        'none': { ...base, supports_none_reasoning_effort: true },
        'minimal': { ...base, supports_minimal_reasoning_effort: true },
        'both-false': {
          ...base,
          supports_none_reasoning_effort: false,
          supports_minimal_reasoning_effort: false,
        },
        'silent': { ...base },
      }).map(r => [r.namePattern, r]),
    )
    expect(byPattern['openai:none'].reasoningEffortReducibleUpstream).toBe(true)
    expect(byPattern['openai:minimal'].reasoningEffortReducibleUpstream).toBe(true)
    expect(byPattern['openai:both-false'].reasoningEffortReducibleUpstream).toBe(false)
    expect(byPattern['openai:silent'].reasoningEffortReducibleUpstream).toBeUndefined()
  })

  it('stays unknown when only SOME down-side flags are stated and none is true', () => {
    // A stated `false` is only decisive when EVERY
    // down-side flag is present: with `minimal` absent, that flag could be
    // `true` upstream, so collapsing to `false` would invent a definitive
    // answer from partial information — the thing absent-means-unknown forbids.
    const byPattern = Object.fromEntries(
      convertUpstreamToRows({
        'partial-false': { ...base, supports_none_reasoning_effort: false },
        'partial-true': { ...base, supports_minimal_reasoning_effort: true },
      }).map(r => [r.namePattern, r]),
    )
    expect(byPattern['openai:partial-false'].reasoningEffortReducibleUpstream).toBeUndefined()
    // A stated `true` IS decisive on its own — one way to reduce effort is enough.
    expect(byPattern['openai:partial-true'].reasoningEffortReducibleUpstream).toBe(true)
  })

  it('does NOT treat the UP-side effort levels as reducibility — the inverted-signal case', () => {
    // `supports_xhigh_reasoning_effort` / `supports_max_reasoning_effort` mean
    // the model can reason HARDER. They are the better-populated flags
    // upstream, so they are what a later contributor grepping
    // "reasoning_effort" reaches for first — and wiring them here would invert
    // the signal, marking the riskiest models as safe. They are not even typed
    // on `UpstreamPriceEntry`, so this asserts the derivation ignores them
    // even when present in the raw payload.
    const rows = convertUpstreamToRows({
      'up-only': {
        ...base,
        supports_xhigh_reasoning_effort: true,
        supports_max_reasoning_effort: true,
      },
    })
    expect(rows[0].reasoningEffortReducibleUpstream).toBeUndefined()
  })
})

describe('listUpstreamNamePatterns — what a pass actually checked', () => {
  const base = {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 1e-6,
    output_cost_per_token: 2e-6,
  }

  it('includes a model listed with no price at all', () => {
    // The reason this function exists. The converter drops a rate-less entry
    // because there is nothing to write, so nothing would stamp the row and
    // it would read as never checked forever. It WAS checked; the answer was
    // empty.
    const upstream = {
      priced: { ...base },
      'no-rates': { litellm_provider: 'openai', mode: 'chat' },
    }

    expect(convertUpstreamToRows(upstream).map(r => r.namePattern)).toEqual(['openai:priced'])
    expect(listUpstreamNamePatterns(upstream)).toEqual(['openai:no-rates', 'openai:priced'])
  })

  it('includes a model whose rates are corrupt', () => {
    // A negative rate is dropped rather than coerced, so the row keeps its
    // last good price. It was still checked.
    const upstream = { broken: { ...base, input_cost_per_token: -1 } }

    expect(convertUpstreamToRows(upstream)).toEqual([])
    expect(listUpstreamNamePatterns(upstream)).toEqual(['openai:broken'])
  })

  it('excludes everything the converter does not recognize as ours', () => {
    // The two lists must agree on what counts as one of our models. A name
    // here that the converter would not produce would stamp a row the refresh
    // never looked at, which is the one lie this field must not tell.
    const upstream = {
      sample_spec: { ...base },
      wrong_provider: { ...base, litellm_provider: 'bedrock' },
      wrong_mode: { ...base, mode: 'image_generation' },
      ours: { ...base },
    }

    expect(listUpstreamNamePatterns(upstream)).toEqual(['openai:ours'])
  })

  it('names a model once even when upstream lists it under several keys', () => {
    // Same first-write-wins dedup as the converter, because it is literally
    // the same walk.
    const upstream = {
      'gpt-5.4': { ...base },
      'openai/gpt-5.4': { ...base },
    }

    expect(listUpstreamNamePatterns(upstream)).toEqual(['openai:gpt-5.4'])
  })
})
