/**
 * `modelKeyOf`: one name per model across suppliers. Uses the real adapter
 * table to say which suppliers resell, so a supplier that changes how it
 * names models shows up here.
 */
import { describe, expect, it } from 'vitest'
import { modelKeyOf } from '@server/infrastructure/llm/modelSpec.js'
import { prefixResellsOtherMakers } from '@server/infrastructure/llm/modelClients.js'

const key = (spec: string) => modelKeyOf(spec, prefixResellsOtherMakers)

describe('modelKeyOf', () => {
  it('gives the same key for one model bought three ways', () => {
    expect(key('openai:gpt-4o')).toBe('openai:gpt-4o')
    expect(key('openrouter:openai/gpt-4o')).toBe('openai:gpt-4o')
    expect(key('ottocloud:openai/gpt-4o')).toBe('openai:gpt-4o')
  })

  it('treats dots and dashes alike, and ignores case', () => {
    expect(key('anthropic:claude-sonnet-4.5')).toBe(key('openrouter:anthropic/claude-sonnet-4-5'))
    expect(key('openrouter:Anthropic/Claude-Sonnet-4.5')).toBe('anthropic:claude-sonnet-4-5')
  })

  it('classifies a supplier by its lower-case name', () => {
    expect(key('OpenRouter:openai/gpt-4o')).toBe('openai:gpt-4o')
    // A reseller named as the maker, in any case, is still a router.
    expect(key('openrouter:OpenRouter/auto')).toBe('openrouter:OpenRouter/auto')
  })

  it('reads a bare id as the bare-spec supplier, as parseModelSpec does', () => {
    expect(key('gpt-4o')).toBe('openai:gpt-4o')
  })

  it('keeps dated and undated names apart', () => {
    expect(key('anthropic:claude-sonnet-4-5')).not.toBe(key('anthropic:claude-sonnet-4-5-20250929'))
  })

  it('gives a router name its own key, so it borrows nothing', () => {
    expect(key('openrouter:auto')).toBe('openrouter:auto')
    expect(key('openrouter:~anthropic/claude-sonnet-latest')).toBe('openrouter:~anthropic/claude-sonnet-latest')
    // The "maker" here is itself a reseller: still a router, not a model.
    expect(key('openrouter:openrouter/auto')).toBe('openrouter:openrouter/auto')
    expect(key('openrouter:/x')).toBe('openrouter:/x')
  })

  it('treats an unknown prefix as a supplier that makes its own models', () => {
    expect(key('mistral:mistral-large-2.1')).toBe('mistral:mistral-large-2-1')
  })

  it('never throws, even on input parseModelSpec refuses', () => {
    expect(() => key('openai:')).not.toThrow()
    expect(() => key('')).not.toThrow()
  })
})
