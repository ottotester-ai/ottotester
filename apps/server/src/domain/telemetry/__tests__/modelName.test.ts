/**
 * Turning a stored model spec into what the pool stores.
 *
 * Every case here is a real value from this repository's BI database, or
 * a shape the receiver explicitly refuses. The contract holds `model` to
 * `^[a-z0-9.-]+/[a-z0-9.:-]+$`, so a name that does not match is not a
 * cosmetic problem, it is a 400 on a record that cannot be resent.
 */
import { describe, it, expect } from 'vitest'
import { toPoolModel } from '../modelName.js'

/** The only supplier in this engine that sells models it did not make. */
const resells = (s: string) => s === 'openrouter' || s === 'ottocloud'

/** The pattern the receiver actually applies. Asserted against directly
 * so a change here fails locally rather than as a 400 in production. */
const CONTRACT = /^[a-z0-9.-]+\/[a-z0-9.:-]+$/

describe('a reseller already names the maker', () => {
  it('keeps the name as it stands', () => {
    const r = toPoolModel('openrouter:z-ai/glm-4.7-flash', resells)
    expect(r).toEqual({ model: 'z-ai/glm-4.7-flash', modelFloats: false })
    expect(r.model).toMatch(CONTRACT)
  })

  it('keeps a free-tier suffix, which the pattern allows', () => {
    const r = toPoolModel('openrouter:z-ai/glm-5.2:free', resells)
    expect(r.model).toBe('z-ai/glm-5.2:free')
    expect(r.model).toMatch(CONTRACT)
  })
})

describe('a maker selling its own model does not repeat itself', () => {
  it('uses the supplier as the maker', () => {
    // Three real values needed this. Without it they have no slash and
    // the receiver refuses them.
    for (const [spec, expected] of [
      ['anthropic:claude-opus-4-6', 'anthropic/claude-opus-4-6'],
      ['openai:gpt-5-mini', 'openai/gpt-5-mini'],
      ['openai:gpt-5.6-luna', 'openai/gpt-5.6-luna'],
    ]) {
      const r = toPoolModel(spec, resells)
      expect(r.model).toBe(expected)
      expect(r.model).toMatch(CONTRACT)
    }
  })
})

describe('a marked name is a moving target, not a different name', () => {
  it('lifts the marker into the flag and leaves a name the pattern accepts', () => {
    // The real value, on 189 generator executions here. Sending it raw
    // is a 400; stripping it without the flag stores a moving target as
    // though it were fixed, which no migration can repair later.
    const r = toPoolModel('openrouter:~deepseek/deepseek-v4-flash-latest', resells)
    expect(r).toEqual({ model: 'deepseek/deepseek-v4-flash-latest', modelFloats: true })
    expect(r.model).toMatch(CONTRACT)
  })

  it('never leaves the marker in the stored name', () => {
    expect(toPoolModel('openrouter:~z-ai/glm-4.7', resells).model).not.toContain('~')
  })

  it('marks a direct supplier too, if it ever does this', () => {
    // No direct supplier writes one today. The rule is about the marker,
    // not about who wrote it, and a rule that only works for the
    // supplier we happened to test is the hole worth avoiding.
    const r = toPoolModel('anthropic:~claude-opus-latest', resells)
    expect(r).toEqual({ model: 'anthropic/claude-opus-latest', modelFloats: true })
  })
})

describe('nothing to attribute', () => {
  // The receiver refuses `model: null` with `modelFloats: true`, saying
  // there is no model to float. Roughly five percent of generator runs
  // land here, so this is the ordinary case rather than the odd one.
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['no supplier prefix', 'gpt-5-mini'],
    ['nothing after the prefix', 'openai:'],
    ['a marker and nothing else', 'openrouter:~'],
  ])('is null with the flag false: %s', (_label, spec) => {
    const r = toPoolModel(spec, resells)
    expect(r.model).toBeNull()
    expect(r.modelFloats).toBe(false)
  })

  it('cannot produce the pair the receiver refuses', () => {
    // The trap otto-cloud named: a normalizer that read the marker
    // before settling the model would carry a stale true into exactly
    // these records. Asserted across everything above rather than by
    // reading the code.
    for (const spec of [null, undefined, '', '   ', 'gpt-5-mini', 'openai:', 'openrouter:~']) {
      const r = toPoolModel(spec, resells)
      expect(r.model === null && r.modelFloats === true).toBe(false)
    }
  })
})

describe('the agent and the judge are normalized independently', () => {
  it('a floating agent and a fixed judge do not affect each other', () => {
    // Codex found this hole on the receiving side: every test there
    // floated the agent and fixed the judge, so a judge flag forced to
    // false would have passed all of them. The same hole is available
    // here, so both crossings are asserted.
    const agent = toPoolModel('openrouter:~deepseek/deepseek-v4-flash-latest', resells)
    const judge = toPoolModel('openrouter:google/gemini-2.5-pro', resells)
    expect(agent.modelFloats).toBe(true)
    expect(judge.modelFloats).toBe(false)
  })

  it('a fixed agent and a floating judge, which is the inverse', () => {
    const agent = toPoolModel('openrouter:google/gemini-2.5-pro', resells)
    const judge = toPoolModel('openrouter:~google/gemini-latest', resells)
    expect(agent.modelFloats).toBe(false)
    expect(judge.modelFloats).toBe(true)
  })

  it('both floating', () => {
    expect(toPoolModel('openrouter:~a/b', resells).modelFloats).toBe(true)
    expect(toPoolModel('openrouter:~c/d', resells).modelFloats).toBe(true)
  })
})

describe('every real value in this install', () => {
  it('produces a name the receiver accepts, or an honest null', () => {
    // The 60 distinct specs, reduced to their distinct shapes. Before
    // this normalizer, 4 of them were 400s.
    const real = [
      'openrouter:anthropic/claude-haiku-4.5',
      'openrouter:z-ai/glm-4.7-flash',
      'openrouter:deepseek/deepseek-v4-flash-0731',
      'openrouter:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      'openrouter:x-ai/grok-4.6',
      'openrouter:~deepseek/deepseek-v4-flash-latest',
      'anthropic:claude-opus-4-6',
      'openai:gpt-5-mini',
      'openai:gpt-5.6-luna',
    ]
    for (const spec of real) {
      const r = toPoolModel(spec, resells)
      expect(r.model, `${spec} produced null`).not.toBeNull()
      expect(r.model, `${spec} -> ${r.model}`).toMatch(CONTRACT)
    }
  })
})
