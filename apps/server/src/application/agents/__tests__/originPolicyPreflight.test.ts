/**
 * Seeing which agents a policy would refuse, before it takes effect.
 *
 * The policy arrives with a deploy and applies immediately. As shipped, five
 * of the seven default assignments route through excluded-country makers — so
 * switching it on without checking first stops most of the pipeline at model
 * resolution. This is the check.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { preflightOriginPolicy } from '@server/application/agents/originPolicyPreflight.js'
import {
  EXCLUDE_ADVERSARY_MODELS_ENV,
  } from '@server/application/agents/modelOriginPolicy.js'

const ENV_KEYS = [EXCLUDE_ADVERSARY_MODELS_ENV, 'PLANNER_MODEL', 'GENERATOR_MODEL', 'DEFAULT_MODEL'] as const
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k] }
  // A permitted floor, so only the agents set below show up as refused.
  process.env.DEFAULT_MODEL = 'anthropic:claude-opus-4-7'
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('preflightOriginPolicy', () => {
  it('reports nothing refused when no policy is configured', () => {
    // Accurate rather than evasive: an unset policy refuses nothing, so an
    // empty list is the true answer and not a "could not check".
    process.env.PLANNER_MODEL = 'openrouter:deepseek/deepseek-v4-pro'
    const out = preflightOriginPolicy()
    expect(out.policy).toBe(false)
    expect(out.refused).toEqual([])
  })

  it('names each agent the policy would refuse, and why', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
    process.env.PLANNER_MODEL = 'openrouter:qwen/qwen3-max'

    const { refused } = preflightOriginPolicy()
    const planner = refused.find(r => r.agent === 'planner')

    expect(planner).toBeDefined()
    expect(planner!.modelSpec).toBe('openrouter:qwen/qwen3-max')
    expect(planner!.maker).toBe('Alibaba')
    expect(planner!.country).toBe('China')
  })

  it('leaves out agents whose model is allowed', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
    process.env.PLANNER_MODEL = 'openrouter:qwen/qwen3-max'
    process.env.GENERATOR_MODEL = 'anthropic:claude-opus-4-7'

    const { refused } = preflightOriginPolicy()
    expect(refused.map(r => r.agent)).toContain('planner')
    expect(refused.map(r => r.agent)).not.toContain('generator')
  })

  it('reports an unplaceable maker as Unknown rather than guessing a country', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
    process.env.PLANNER_MODEL = 'openrouter:brand-new-lab/model'

    const planner = preflightOriginPolicy().refused.find(r => r.agent === 'planner')!
    expect(planner.country).toBe('Unknown')
  })

  it('does not throw on an agent it would refuse', () => {
    // This answers "what would happen". A refused agent is data here, not an
    // error — throwing would make the report useless for the case it exists
    // for.
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
    process.env.PLANNER_MODEL = 'openrouter:qwen/qwen3-max'
    expect(() => preflightOriginPolicy()).not.toThrow()
  })
})
