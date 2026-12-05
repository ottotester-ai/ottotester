/**
 * The origin policy applies to every way a model can be chosen.
 *
 * `modelOriginPolicy.test.ts` pins the predicate and the message. Those can be
 * perfectly right while the check sits somewhere a resolution path routes
 * around — which is the regression this file exists to catch, and the reason
 * the check lives in `resolveAgentConfig` rather than at each call site.
 *
 * The per-run override is the one that matters most. It is the highest-priority
 * tier, it is caller-supplied at request time, and a policy that any request
 * can opt out of by passing a model is not a policy.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Mocked so the test can see WHETHER discovery fired, which is the whole
// question here. The real helper writes to Mongo.
const ensureModelPricedMock = vi.hoisted(() => vi.fn(async () => 'exists' as const))
vi.mock('@server/infrastructure/bi/pricing.js', async () => ({
  ...(await vi.importActual<typeof import('@server/infrastructure/bi/pricing.js')>(
    '@server/infrastructure/bi/pricing.js',
  )),
  ensureModelPriced: ensureModelPricedMock,
}))
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import {
  ModelOriginRefusedError,
  EXCLUDE_ADVERSARY_MODELS_ENV,
  } from '@server/application/agents/modelOriginPolicy.js'
import type { TestRunRequest } from '@server/types/index.js'

const EXCLUDED = 'openrouter:deepseek/deepseek-v4-pro'
const ALLOWED = 'anthropic:claude-opus-4-7'

// Every var any test here touches. `GENERATOR_MODEL` was missing initially,
// so a pre-existing value would not have been restored and the delete/restore
// discipline leaked across the suite (caught in review).
const ENV_KEYS = [
  EXCLUDE_ADVERSARY_MODELS_ENV, 'PLANNER_MODEL', 'GENERATOR_MODEL', 'DEFAULT_MODEL', 'OPENAI_MODEL',
] as const
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k] }
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

const req = (model?: string): TestRunRequest =>
  (model ? { agentConfig: { planner: { model } } } : {}) as unknown as TestRunRequest

describe('with no policy configured', () => {
  it('resolves an excluded model exactly as before', () => {
    // Opt-in: an unconfigured deployment must be byte-identical to today.
    process.env.PLANNER_MODEL = EXCLUDED
    expect(resolveAgentConfig('planner', req()).model).toBe(EXCLUDED)
  })
})

describe('with the policy on, every resolution tier is refused', () => {
  beforeEach(() => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
  })

  it('refuses a PER-RUN override', () => {
    // The highest-priority tier and the only caller-supplied one. If this were
    // missed, any request could opt out of the policy by naming a model.
    process.env.PLANNER_MODEL = ALLOWED
    expect(() => resolveAgentConfig('planner', req(EXCLUDED))).toThrow(ModelOriginRefusedError)
  })

  it('refuses a per-agent ENV var', () => {
    process.env.PLANNER_MODEL = EXCLUDED
    expect(() => resolveAgentConfig('planner', req())).toThrow(ModelOriginRefusedError)
  })

  it('refuses the global DEFAULT_MODEL fallback', () => {
    process.env.DEFAULT_MODEL = EXCLUDED
    expect(() => resolveAgentConfig('planner', req())).toThrow(ModelOriginRefusedError)
  })

  it('refuses an org-tier assignment', () => {
    expect(() => resolveAgentConfig('planner', req(), {
      planner: { provider: 'openrouter', model: 'deepseek/deepseek-v4-pro' },
    } as never)).toThrow(ModelOriginRefusedError)
  })

  it('names the agent that was refused, whichever tier supplied the model', () => {
    process.env.GENERATOR_MODEL = EXCLUDED
    try {
      resolveAgentConfig('generator', req())
      throw new Error('should have refused')
    } catch (e) {
      expect((e as ModelOriginRefusedError).agent).toBe('generator')
    }
  })

  it('still resolves an allowed model normally', () => {
    // The policy refuses; it does not disturb anything else about resolution.
    process.env.PLANNER_MODEL = ALLOWED
    const cfg = resolveAgentConfig('planner', req())
    expect(cfg.model).toBe(ALLOWED)
    expect(cfg.modelSource).toBeTruthy()
  })

  it('never substitutes a permitted model for a refused one', () => {
    // Silent substitution would change cost, quality and the compliance answer
    // with nobody told — the worst outcome available on this setting.
    process.env.PLANNER_MODEL = EXCLUDED
    process.env.DEFAULT_MODEL = ALLOWED
    expect(() => resolveAgentConfig('planner', req())).toThrow(ModelOriginRefusedError)
  })
})

/**
 * Refusing a model must not also record it.
 *
 * The shipped order fired discovery fourteen lines before the refusal, so
 * every refused resolution inserted a row for the very model the deployment is
 * not supposed to have. The purge is pointless while the resolver keeps
 * re-adding them.
 */
describe('refusing a model writes nothing to the catalog', () => {
  beforeEach(() => ensureModelPricedMock.mockClear())

  it('does not fire discovery for a model the policy refuses', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
    process.env.PLANNER_MODEL = EXCLUDED

    expect(() => resolveAgentConfig('planner', req())).toThrow(ModelOriginRefusedError)
    expect(ensureModelPricedMock).not.toHaveBeenCalled()
  })

  it('still fires discovery for a model it allows', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
    process.env.PLANNER_MODEL = ALLOWED

    resolveAgentConfig('planner', req())
    expect(ensureModelPricedMock).toHaveBeenCalledTimes(1)
  })
})
