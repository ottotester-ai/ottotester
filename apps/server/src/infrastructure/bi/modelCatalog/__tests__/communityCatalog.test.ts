/**
 * Reading the community model list: which entries are read, how each value
 * maps, and which payloads are refused before anything is written.
 *
 * The sample is a trimmed copy of the real list, recorded 2026-10-25.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { CommunityCatalogError, readCommunityCatalog } from '../communityCatalog.js'

const SAMPLE = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'fixtures/communityCatalogSample.json'), 'utf8'),
) as Record<string, { models: Record<string, Record<string, unknown>> }>

const sample = () => structuredClone(SAMPLE)

/** A payload with every mapped supplier present and one model under the first. */
function minimal(entry: Record<string, unknown>): Record<string, unknown> {
  return {
    openai: { models: { m: { id: 'm', ...entry } } },
    anthropic: { models: {} },
    google: { models: {} },
    openrouter: { models: {} },
  }
}

describe('readCommunityCatalog', () => {
  it('maps the recorded sample by model key', () => {
    const { byKey, skipped, read } = readCommunityCatalog(sample())
    expect(read).toBe(7)
    // Two entries under a supplier we do not read.
    expect(skipped).toBe(2)
    expect(byKey.get('google:gemini-2-5-pro')).toEqual({
      toolCalling: true, reasoning: true, imageInput: true, maxInputTokens: 1048576,
    })
    // The same model from the maker and the reseller agrees on everything.
    expect(byKey.get('openai:gpt-4o-2024-08-06')).toEqual({
      toolCalling: true, reasoning: false, imageInput: true, maxInputTokens: 128000,
    })
  })

  it('leaves out a value two entries for one key disagree on', () => {
    // The maker says 200k context and the reseller says 1M.
    expect(readCommunityCatalog(sample()).byKey.get('anthropic:claude-sonnet-4-5')).toEqual({
      toolCalling: true, reasoning: true, imageInput: true,
    })
  })

  it('keeps a disagreement cleared when a third entry agrees with one side', () => {
    const p = minimal({ tool_call: true })
    ;(p.anthropic as { models: Record<string, unknown> }).models = { a: { id: 'x' } }
    ;(p.openrouter as { models: Record<string, unknown> }).models = {
      b: { id: 'openai/m', tool_call: false },
      c: { id: 'openai/m', tool_call: true },
    }
    expect(readCommunityCatalog(p).byKey.get('openai:m')).toEqual({})
  })

  it('reads a context size of 0 as unknown', () => {
    expect(readCommunityCatalog(sample()).byKey.get('openai:gpt-image-1')).toEqual({
      toolCalling: false, reasoning: false, imageInput: true,
    })
  })

  it.each([
    [{ modalities: { input: ['text', 'image'] }, attachment: false }, true],
    [{ modalities: { input: ['text'] }, attachment: true }, false],
    [{ attachment: true }, undefined],
    [{ modalities: { output: ['text'] } }, undefined],
  ])('takes images from the input list only: %j', (entry, expected) => {
    expect(readCommunityCatalog(minimal(entry)).byKey.get('openai:m')?.imageInput).toBe(expected)
  })

  it('reads a missing value as unknown and accepts the payload', () => {
    expect(readCommunityCatalog(minimal({ reasoning: true })).byKey.get('openai:m')).toEqual({ reasoning: true })
  })

  it('never checks a supplier outside the table', () => {
    const p = minimal({ tool_call: true })
    p.someoneElse = { models: { bad: { id: 7, tool_call: 'yes', limit: [] } } }
    p.alsoBroken = 'not an object'
    expect(readCommunityCatalog(p).byKey.get('openai:m')).toEqual({ toolCalling: true })
  })

  it.each([
    ['not an object', [], 'not a list of suppliers'],
    ['an empty object', {}, 'a supplier with no models'],
    ['a mapped supplier missing', (() => { const p = minimal({}); delete p.google; return p })(), 'a supplier with no models'],
    ['a mapped supplier with no models object', { ...minimal({}), google: { models: [] } }, 'a supplier with no models'],
    ['no models at all', { openai: { models: {} }, anthropic: { models: {} }, google: { models: {} }, openrouter: { models: {} } }, 'no models'],
    ['models only under other suppliers', { openai: { models: {} }, anthropic: { models: {} }, google: { models: {} }, openrouter: { models: {} }, other: { models: { a: { id: 'a' } } } }, 'no models'],
    ['models only under a supplier named like a built-in', { openai: { models: {} }, anthropic: { models: {} }, google: { models: {} }, openrouter: { models: {} }, constructor: { models: { a: { id: 'a' } } } }, 'no models'],
    ['a model with no id', { ...minimal({}), anthropic: { models: { x: { tool_call: true } } } }, 'no id'],
    ['tool_call "yes"', minimal({ tool_call: 'yes' }), 'invalid tool-calling value'],
    ['reasoning 1', minimal({ reasoning: 1 }), 'invalid reasoning value'],
    ['modalities null', minimal({ modalities: null }), 'invalid input types'],
    ['modalities.input not strings', minimal({ modalities: { input: [1] } }), 'invalid input types'],
    ['limit []', minimal({ limit: [] }), 'invalid size limits'],
    ['context "big"', minimal({ limit: { context: 'big' } }), 'invalid context size'],
    ['context -1', minimal({ limit: { context: -1 } }), 'invalid context size'],
  ])('refuses %s', (_label, payload, reason) => {
    let caught: unknown
    try { readCommunityCatalog(payload) } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(CommunityCatalogError)
    expect((caught as Error).message).toContain(reason)
  })

  it('never puts a raw value in the reason', () => {
    try {
      readCommunityCatalog(minimal({ tool_call: 'SECRET-VALUE' }))
    } catch (err) {
      expect((err as Error).message).not.toContain('SECRET-VALUE')
      return
    }
    throw new Error('expected a refusal')
  })
})
