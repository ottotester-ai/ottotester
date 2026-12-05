/**
 * Unit tests for `parseModelSpec`.
 *
 * The parser is the heart of the wrapper's multi-provider routing —
 * `resolveModel` dispatches on its output. The cases below pin the
 * contract that the auditor and any later per-agent
 * `XXX_MODEL` env var consumers will rely on:
 *
 *   - Bare model ids stay backwards-compatible (route through OpenAI).
 *   - Three providers (`openai`, `anthropic`, `google`) parse cleanly.
 *   - Unknown / malformed specs throw fast with actionable messages.
 *   - Model ids containing colons (some Google ids do, e.g.
 *     `gemini-2.0-flash:latest`) survive the parse — we split on the
 *     FIRST colon only, not every colon.
 */
import { describe, it, expect } from 'vitest'

import { parseModelSpec } from '@server/infrastructure/llm/index.js'

describe('parseModelSpec', () => {
  it('parses bare model id as openai default (backwards compat)', () => {
    expect(parseModelSpec('gpt-4o')).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
    })
  })

  it('parses openai:model spec', () => {
    expect(parseModelSpec('openai:gpt-4o-mini')).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
    })
  })

  it('parses anthropic:model spec', () => {
    expect(parseModelSpec('anthropic:claude-3-5-haiku-20241022')).toEqual({
      provider: 'anthropic',
      model: 'claude-3-5-haiku-20241022',
    })
  })

  it('parses google:model spec', () => {
    expect(parseModelSpec('google:gemini-2.0-flash')).toEqual({
      provider: 'google',
      model: 'gemini-2.0-flash',
    })
  })

  it('parses ottocloud:model spec, preserving the maker/name slash', () => {
    expect(parseModelSpec('ottocloud:anthropic/claude-sonnet-4')).toEqual({
      provider: 'ottocloud',
      model: 'anthropic/claude-sonnet-4',
    })
  })

  it('throws on unknown provider prefix', () => {
    expect(() => parseModelSpec('mistral:large')).toThrowError(
      /Unknown provider in model spec 'mistral:large'/,
    )
  })

  it('throws on common-typo provider prefix (no silent OpenAI fallback)', () => {
    // The typo case is the whole reason we throw instead of falling
    // back: `'opnai:gpt-4o'` should NOT silently work as OpenAI.
    expect(() => parseModelSpec('opnai:gpt-4o')).toThrowError(
      /Unknown provider in model spec 'opnai:gpt-4o'/,
    )
  })

  it('throws on missing model id after provider prefix', () => {
    expect(() => parseModelSpec('openai:')).toThrowError(
      /Missing model id after provider prefix in 'openai:'/,
    )
  })

  it('handles model ids containing colons by splitting on the FIRST colon only', () => {
    // Concrete case: some Google model ids carry a tag suffix like
    // `:latest`. Splitting on every colon would corrupt the model
    // id; splitting on the first colon preserves it.
    expect(parseModelSpec('google:gemini-2.0-flash:latest')).toEqual({
      provider: 'google',
      model: 'gemini-2.0-flash:latest',
    })
  })

  it('trims surrounding whitespace before parsing (env-var values often carry a trailing newline)', () => {
    expect(parseModelSpec('  openai:gpt-4o-mini  ')).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
    })
    // Bare model id with whitespace should also trim cleanly.
    expect(parseModelSpec('\tgpt-4o\n')).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
    })
  })

  it('throws on empty / whitespace-only spec', () => {
    expect(() => parseModelSpec('')).toThrowError(/empty or whitespace-only/)
    expect(() => parseModelSpec('   ')).toThrowError(/empty or whitespace-only/)
  })

  it('lists all supported providers in the unknown-provider error message', () => {
    // The error message is the first thing a developer sees when
    // their config has a typo. Make sure it tells them which
    // prefixes ARE valid, so they don't have to grep for it.
    try {
      parseModelSpec('mistral:large')
    } catch (err) {
      const message = (err as Error).message
      expect(message).toContain('openai')
      expect(message).toContain('anthropic')
      expect(message).toContain('google')
      // openrouter joins the supported list.
      expect(message).toContain('openrouter')
      // ottocloud joins the supported list.
      expect(message).toContain('ottocloud')
      return
    }
    throw new Error('parseModelSpec did not throw for unknown provider')
  })
})
