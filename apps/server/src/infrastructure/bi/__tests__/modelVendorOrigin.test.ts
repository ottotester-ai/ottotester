/**
 * Working out who built a model, and whether that matters.
 *
 * Two things can go quietly wrong here and both would produce a filter that
 * looks like it works:
 *
 *   - An **alias slip**. The same company appears under several slugs in the
 *     live catalog — `mistral` and `mistralai`, `meta` and `meta-llama`,
 *     `bytedance` and `bytedance-seed`, plus OpenRouter's `~` variants. Map one
 *     and miss the other and an excluded maker walks through under its second
 *     name, with nothing to notice.
 *   - **Failing open on unknown.** The map trails upstream by construction.
 *     While compiling it, `meituan` — a Chinese company — was missed and landed
 *     in the unknown bucket; under a fail-open rule it would have read as
 *     cleared.
 */
import { describe, it, expect } from 'vitest'
import {
  originOf,
  isExcludedOrigin,
  EXCLUDED_COUNTRIES,
  COUNTRY_LABEL,
} from '@server/infrastructure/bi/modelVendorOrigin.js'

describe('reading the maker out of an identifier', () => {
  it('takes the first path segment for an OpenRouter model', () => {
    // The serving path is OpenRouter; the MAKER is Alibaba. Conflating them is
    // the whole confusion this module exists to remove.
    expect(originOf('openrouter:qwen/qwen3-max'))
      .toEqual({ maker: 'qwen', makerLabel: 'Alibaba', country: 'CN' })
  })

  it('takes the provider itself for a direct model', () => {
    expect(originOf('anthropic:claude-opus-4-7'))
      .toEqual({ maker: 'anthropic', makerLabel: 'Anthropic', country: 'US' })
  })

  it('strips OpenRouter’s ~ routing-variant prefix', () => {
    expect(originOf('openrouter:~anthropic/claude-opus-4.7'))
      .toEqual({ maker: 'anthropic', makerLabel: 'Anthropic', country: 'US' })
  })

  it('splits on the FIRST colon, so a model id containing one survives', () => {
    // Model ids do contain colons. A naive split would truncate them and
    // change which maker was read.
    expect(originOf('openrouter:qwen/qwen2.5:free').maker).toBe('qwen')
  })

  it('reads a bare model name as OpenAI, matching what will actually be called', () => {
    // Not a guess. `parseModelSpec` defines a spec with no provider prefix as
    // OpenAI's, and the hardcoded resolution floor is written that way — so
    // calling it unknown would have this module disagree with the runtime
    // about the same string, and refuse a request that was about to go to
    // OpenAI in California.
    expect(originOf('gpt-4o')).toEqual({ maker: 'openai', makerLabel: 'OpenAI', country: 'US' })
    expect(originOf('gpt-5.4-mini').country).toBe('US')
  })

  it('treats a leading colon or empty maker as unknown', () => {
    expect(originOf(':model').maker).toBeNull()
    expect(originOf('openrouter:/model').maker).toBeNull()
  })
})

describe('aliases', () => {
  // Each pair below is one that actually appears in the live catalog under
  // both spellings.
  it.each([
    ['openrouter:mistralai/mistral-large', 'mistral:mistral-large'],
    ['openrouter:meta-llama/llama-3.3-70b', 'openrouter:meta/llama-4'],
    ['openrouter:bytedance-seed/seed-oss', 'openrouter:bytedance/doubao'],
    ['openrouter:stepfun-ai/step3', 'openrouter:stepfun/step2'],
    ['openrouter:~google/gemini-3-pro', 'google:gemini-3-pro'],
  ])('resolves %s and %s to the same maker and country', (a, b) => {
    expect(originOf(a).maker).toBe(originOf(b).maker)
    expect(originOf(a).country).toBe(originOf(b).country)
  })

  it('does not let an excluded maker hide behind its second spelling', () => {
    // The failure this guards is silent — the row simply passes the filter.
    expect(isExcludedOrigin('openrouter:bytedance-seed/seed-oss')).toBe(true)
    expect(isExcludedOrigin('openrouter:bytedance/doubao')).toBe(true)
  })
})

describe('what the filter hides', () => {
  it('hides makers in a country on the 15 CFR list', () => {
    for (const spec of [
      'openrouter:qwen/qwen3-max',
      'openrouter:deepseek/deepseek-v4-pro',
      'openrouter:moonshotai/kimi-k2',
      'openrouter:minimax/minimax-m2',
      'openrouter:tencent/hy3',
      'openrouter:z-ai/glm-4.6',
      'openrouter:meituan/longcat',
    ]) {
      expect(isExcludedOrigin(spec), spec).toBe(true)
    }
  })

  it('keeps US and allied makers', () => {
    for (const spec of [
      'openai:gpt-5.4-mini',
      'anthropic:claude-opus-4-7',
      'google:gemini-3-flash-preview',
      'mistral:mistral-large',
      'openrouter:cohere/command-r',
      'openrouter:ai21/jamba-large',
    ]) {
      expect(isExcludedOrigin(spec), spec).toBe(false)
    }
  })

  it('hides a maker nobody has classified', () => {
    // Fail closed. The map trails upstream by construction, so the gap has to
    // default to hidden — `meituan` sat in this bucket until it was noticed.
    expect(isExcludedOrigin('openrouter:some-new-lab/model-v1')).toBe(true)
    expect(originOf('openrouter:some-new-lab/model-v1').country).toBe('unknown')
  })

  it('does not hide a bare identifier, since that call goes to OpenAI', () => {
    expect(isExcludedOrigin('gpt-4o')).toBe(false)
  })

  it('still hides a malformed identifier with no provider at all', () => {
    // A leading colon is not "bare with a default" — it is broken, and there
    // is nothing to fall back to.
    expect(isExcludedOrigin(':model')).toBe(true)
  })
})

describe('the maker’s display name', () => {
  it('names the company, not the product line', () => {
    // The screen shows "Alibaba · China". `qwen` is Alibaba's model
    // family, and on a screen answering "where is this from" the company is
    // the useful name.
    expect(originOf('openrouter:qwen/qwen3-max').makerLabel).toBe('Alibaba')
    expect(originOf('openrouter:z-ai/glm-4.6').makerLabel).toBe('Zhipu AI')
    expect(originOf('mistral:mistral-large').makerLabel).toBe('Mistral AI')
  })

  it('falls back to the slug when that already IS the company name', () => {
    expect(originOf('openrouter:deepseek/deepseek-v4').makerLabel).toBe('DeepSeek')
    expect(originOf('openrouter:brand-new-lab/m').makerLabel).toBe('brand-new-lab')
  })

  it('is null exactly when the maker is', () => {
    // A malformed spec, not a bare one — a bare spec now resolves to OpenAI.
    expect(originOf(':model').maker).toBeNull()
    expect(originOf(':model').makerLabel).toBeNull()
  })
})

describe('the excluded set', () => {
  it('is the WHOLE 15 CFR § 791.4 designation, not just the ones with makers today', () => {
    // A first draft carried only China and Russia, on the reasoning that the
    // others have no model makers — which quietly turned a citation into a
    // guess, and left the code disagreeing with its own comment and with the
    // operator-facing tooltip. Cuba, Iran, North Korea and
    // Venezuela are in the regulation, so they are in the set.
    for (const c of ['CN', 'CU', 'IR', 'KP', 'RU', 'VE'] as const) {
      expect(EXCLUDED_COUNTRIES.has(c), c).toBe(true)
    }
    expect(EXCLUDED_COUNTRIES.size).toBe(6)
  })

  it('does not exclude an ally', () => {
    expect(EXCLUDED_COUNTRIES.has('FR')).toBe(false)
    expect(EXCLUDED_COUNTRIES.has('US')).toBe(false)
  })

  it('has a label for every country it can report', () => {
    // The tooltip renders these. A country in the set with no label would show
    // as a blank in an operator-facing list of what is being hidden.
    for (const c of EXCLUDED_COUNTRIES) {
      expect(COUNTRY_LABEL[c], c).toBeTruthy()
    }
  })
})
