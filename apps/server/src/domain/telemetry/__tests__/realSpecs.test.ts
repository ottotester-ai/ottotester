/**
 * Every distinct model spec this install has actually recorded.
 *
 * The unit tests cover shapes I chose. This covers the values that exist,
 * which is where the four refusals were found in the first place: three
 * direct-supplier specs with no maker segment, and one floating pin.
 *
 * The list is a snapshot, deliberately. A new supplier or a new naming
 * convention should fail here and be looked at, not silently normalized
 * into something the receiver refuses at three in the morning.
 */
import { describe, it, expect } from 'vitest'
import { toPoolModel } from '../modelName.js'

const resells = (s: string) => s === 'openrouter' || s === 'ottocloud'
const CONTRACT = /^[a-z0-9.-]+\/[a-z0-9.:-]+$/

/** Snapshot of `db.agentExecution.distinct('agentModel')`, 2026-09-08. */
const REAL_SPECS = [
  'anthropic:claude-opus-4-6',
  'openai:gpt-5-mini',
  'openai:gpt-5.6-luna',
  'openrouter:~deepseek/deepseek-v4-flash-latest',
  'openrouter:anthropic/claude-haiku-4-5',
  'openrouter:anthropic/claude-haiku-4.5',
  'openrouter:anthropic/claude-sonnet-4-7',
  'openrouter:deepseek/deepseek-v3.2',
  'openrouter:deepseek/deepseek-v4-flash-0731',
  'openrouter:dots-studio/dots-3-note-preview:free',
  'openrouter:google/gemini-2.5-pro',
  'openrouter:google/gemma-4-26b-a4b-it:free',
  'openrouter:minimax/minimax-m2.5',
  'openrouter:mistralai/devstral-2512',
  'openrouter:moonshotai/kimi-k2.7-code',
  'openrouter:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'openrouter:openai/gpt-oss-120b',
  'openrouter:qwen/qwen3-235b-a22b-2507',
  'openrouter:stepfun/step-3.7-flash',
  'openrouter:thinkingmachines/inkling:free',
  'openrouter:x-ai/grok-4.6',
  'openrouter:z-ai/glm-5.2:free',
]

describe('every spec this install has recorded', () => {
  it('produces a name the receiver accepts', () => {
    const refused = REAL_SPECS.map((s) => ({ s, r: toPoolModel(s, resells) }))
      .filter(({ r }) => r.model === null || !CONTRACT.test(r.model))
    expect(refused, `these would be 400s: ${JSON.stringify(refused)}`).toEqual([])
  })

  it('never produces the pair the receiver refuses', () => {
    for (const s of REAL_SPECS) {
      const r = toPoolModel(s, resells)
      expect(r.model === null && r.modelFloats, `contradiction for ${s}`).toBeFalsy()
    }
  })

  it('finds exactly the one floating pin, and does not invent others', () => {
    const floating = REAL_SPECS.filter((s) => toPoolModel(s, resells).modelFloats)
    expect(floating).toEqual(['openrouter:~deepseek/deepseek-v4-flash-latest'])
  })
})
