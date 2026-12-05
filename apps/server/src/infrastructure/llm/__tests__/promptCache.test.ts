/**
 * Unit tests for the request-side prompt-cache strategy.
 *
 * Pins the two decisions this module owns:
 *   - `providerNeedsExplicitCache` — true ONLY for Anthropic, direct
 *     (`anthropic:*`) or via OpenRouter (`openrouter:anthropic/*`). The
 *     OpenRouter sub-provider case is the one a naive `provider ===
 *     'anthropic'` check would miss — and it's the documented production
 *     path — so it gets explicit coverage.
 *   - `isPromptCacheEnabled` — the default-ON kill switch (positive-flag
 *     convention: unset → on, only `false` turns it off).
 */
import { describe, it, expect, afterEach } from 'vitest'
import {
  providerNeedsExplicitCache,
  isPromptCacheEnabled,
  promptCacheBreakpointFor,
} from '../promptCache.js'

/** The breakpoint shape the maker's adapter entry declares. It
 * moved out of `promptCache` when the shape became the supplier's. */
const EXPECTED_BREAKPOINT = { anthropic: { cacheControl: { type: 'ephemeral' } } }

describe('promptCacheBreakpointFor (the agnostic accessor)', () => {
  it('returns the breakpoint for providers that need an explicit one (Anthropic, direct + via OpenRouter)', () => {
    expect(promptCacheBreakpointFor('anthropic:claude-3-5-haiku-20241022')).toEqual(EXPECTED_BREAKPOINT)
    expect(promptCacheBreakpointFor('openrouter:anthropic/claude-haiku-4.5')).toEqual(EXPECTED_BREAKPOINT)
  })

  it('returns undefined for auto-cache providers (no caller-visible provider name)', () => {
    expect(promptCacheBreakpointFor('openai:gpt-5.4-mini')).toBeUndefined()
    expect(promptCacheBreakpointFor('google:gemini-3-flash-preview')).toBeUndefined()
    expect(promptCacheBreakpointFor('openrouter:moonshotai/kimi-k2-thinking')).toBeUndefined()
  })

  it('returns undefined (no throw) on an unusable spec', () => {
    expect(promptCacheBreakpointFor('')).toBeUndefined()
    expect(promptCacheBreakpointFor('not a spec')).toBeUndefined()
  })
})

describe('providerNeedsExplicitCache', () => {
  it('is true for direct Anthropic specs', () => {
    expect(providerNeedsExplicitCache('anthropic:claude-3-5-sonnet-20241022')).toBe(true)
    expect(providerNeedsExplicitCache('anthropic:claude-3-5-haiku-20241022')).toBe(true)
  })

  it('is true for Anthropic routed through OpenRouter (the sub-provider case)', () => {
    expect(providerNeedsExplicitCache('openrouter:anthropic/claude-3.5-sonnet')).toBe(true)
    expect(providerNeedsExplicitCache('openrouter:anthropic/claude-3-opus')).toBe(true)
  })

  it('is false for non-Anthropic OpenRouter sub-providers', () => {
    expect(providerNeedsExplicitCache('openrouter:openai/gpt-4o')).toBe(false)
    expect(providerNeedsExplicitCache('openrouter:google/gemini-2.5-pro')).toBe(false)
  })

  it('is false for OpenAI / Google / bare specs (they auto-cache)', () => {
    expect(providerNeedsExplicitCache('openai:gpt-4o-mini')).toBe(false)
    expect(providerNeedsExplicitCache('google:gemini-2.0-flash')).toBe(false)
    expect(providerNeedsExplicitCache('gpt-4o')).toBe(false)
  })

  it('is false (never throws) for a malformed/empty spec', () => {
    expect(providerNeedsExplicitCache('')).toBe(false)
    expect(providerNeedsExplicitCache('   ')).toBe(false)
    expect(providerNeedsExplicitCache('notaprovider:foo')).toBe(false)
  })
})

describe('isPromptCacheEnabled', () => {
  const original = process.env.LLM_PROMPT_CACHE_ENABLED
  afterEach(() => {
    if (original === undefined) delete process.env.LLM_PROMPT_CACHE_ENABLED
    else process.env.LLM_PROMPT_CACHE_ENABLED = original
  })

  it('defaults to on when unset', () => {
    delete process.env.LLM_PROMPT_CACHE_ENABLED
    expect(isPromptCacheEnabled()).toBe(true)
  })

  it('is off only for the literal "false" (case-insensitive)', () => {
    process.env.LLM_PROMPT_CACHE_ENABLED = 'false'
    expect(isPromptCacheEnabled()).toBe(false)
    process.env.LLM_PROMPT_CACHE_ENABLED = 'FALSE'
    expect(isPromptCacheEnabled()).toBe(false)
    process.env.LLM_PROMPT_CACHE_ENABLED = '  false  '
    expect(isPromptCacheEnabled()).toBe(false)
  })

  it('is on for any other value (true, 1, empty)', () => {
    process.env.LLM_PROMPT_CACHE_ENABLED = 'true'
    expect(isPromptCacheEnabled()).toBe(true)
    process.env.LLM_PROMPT_CACHE_ENABLED = '1'
    expect(isPromptCacheEnabled()).toBe(true)
    process.env.LLM_PROMPT_CACHE_ENABLED = ''
    expect(isPromptCacheEnabled()).toBe(true)
  })
})

describe('EXPECTED_BREAKPOINT', () => {
  it('is the Anthropic ephemeral cache-control shape both providers honor', () => {
    expect(EXPECTED_BREAKPOINT).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral' } },
    })
  })
})
