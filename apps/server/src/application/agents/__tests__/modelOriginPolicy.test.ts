/**
 * Refusing models built in excluded countries.
 *
 * The catalog hides them; this refuses to run them. The two things
 * most worth pinning are the ones that fail quietly:
 *
 *   - **A typo must stop the boot.** If an unrecognized policy value were
 *     ignored, a deployment would look restricted and enforce nothing — the
 *     worst outcome available on a setting that exists to satisfy an external
 *     requirement.
 *   - **The message must not leak the configuration.** It names the agent, the
 *     model and the reason, so an operator knows which assignment to change,
 *     and says nothing about how the deployment is configured.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  isOriginPolicyActive,
  assertModelOriginAllowed,
  ModelOriginRefusedError,
  EXCLUDE_ADVERSARY_MODELS_ENV,
} from '@server/application/agents/modelOriginPolicy.js'

let saved: string | undefined

beforeEach(() => {
  saved = process.env[EXCLUDE_ADVERSARY_MODELS_ENV]
  delete process.env[EXCLUDE_ADVERSARY_MODELS_ENV]
})

afterEach(() => {
  if (saved === undefined) delete process.env[EXCLUDE_ADVERSARY_MODELS_ENV]
  else process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = saved
})

describe('reading the policy', () => {
  it('is off when unset', () => {
    expect(isOriginPolicyActive()).toBe(false)
  })

  it('is off when empty or whitespace, matching how this repo reads env vars', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = '   '
    expect(isOriginPolicyActive()).toBe(false)
  })

  it('accepts the one policy that exists', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
    expect(isOriginPolicyActive()).toBe(true)
  })

  it('THROWS on an unrecognized value rather than ignoring it', () => {
    // The whole reason for a named preset over a country list. Silently
    // ignoring this would leave the deployment unenforced while looking
    // otherwise, and nobody would find out until an audit.
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'foriegn-adversaries' // typo, on purpose
    expect(() => isOriginPolicyActive()).toThrow(/not a yes or a no/i)
  })

  it('names the accepted values in that error, so the fix is obvious', () => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'no-china'
    expect(() => isOriginPolicyActive()).toThrow(/true or false/i)
  })
})

describe('with no policy configured', () => {
  it('allows every model, including ones the filter would hide', () => {
    // Opt-in. An unconfigured deployment behaves exactly as before.
    for (const spec of ['openrouter:qwen/qwen3-max', 'openrouter:unclassified/thing', 'openai:gpt-5']) {
      expect(() => assertModelOriginAllowed('planner', spec)).not.toThrow()
    }
  })
})

describe('with the policy on', () => {
  beforeEach(() => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
  })

  it('allows a model from an allied country', () => {
    expect(() => assertModelOriginAllowed('planner', 'anthropic:claude-opus-4-7')).not.toThrow()
    expect(() => assertModelOriginAllowed('planner', 'mistral:mistral-large')).not.toThrow()
  })

  it('refuses one from an excluded country', () => {
    expect(() => assertModelOriginAllowed('generator', 'openrouter:deepseek/deepseek-v4-pro'))
      .toThrow(ModelOriginRefusedError)
  })

  it('refuses one whose maker it could not place', () => {
    // Fails closed, same rule as the filter.
    expect(() => assertModelOriginAllowed('healer', 'openrouter:brand-new-lab/model'))
      .toThrow(ModelOriginRefusedError)
  })

  it('carries the agent and model on the error, not just in the text', () => {
    // So a caller can present this as a configuration problem rather than
    // scraping a sentence.
    try {
      assertModelOriginAllowed('scanner', 'openrouter:minimax/minimax-m2')
      throw new Error('should have refused')
    } catch (e) {
      const err = e as ModelOriginRefusedError
      expect(err).toBeInstanceOf(ModelOriginRefusedError)
      expect(err.agent).toBe('scanner')
      expect(err.modelSpec).toBe('openrouter:minimax/minimax-m2')
    }
  })
})

describe('what the refusal says', () => {
  beforeEach(() => {
    process.env[EXCLUDE_ADVERSARY_MODELS_ENV] = 'true'
  })

  function messageFor(agent: string, spec: string): string {
    try {
      assertModelOriginAllowed(agent, spec)
      return ''
    } catch (e) {
      return (e as Error).message
    }
  }

  it('names the agent, the model and the country in plain words', () => {
    const m = messageFor('planner', 'openrouter:qwen/qwen3-max')
    expect(m).toContain('planner')
    expect(m).toContain('openrouter:qwen/qwen3-max')
    expect(m).toContain('Alibaba')
    expect(m).toContain('China')
    expect(m).toMatch(/pick a different model/i)
  })

  it('is honest about an unknown maker rather than implying a country', () => {
    // We are not claiming this maker is in an excluded country — only that we
    // could not establish where they are. Saying otherwise would be a false
    // accusation an operator could reasonably dispute.
    const m = messageFor('healer', 'openrouter:brand-new-lab/model')
    expect(m).toMatch(/could not determine which country/i)
    expect(m).not.toMatch(/China|Russia|foreign adversar/i)
  })

  it('never leaks the policy value or the environment it came from', () => {
    const m = messageFor('planner', 'openrouter:qwen/qwen3-max')
    expect(m).not.toContain(EXCLUDE_ADVERSARY_MODELS_ENV)
    expect(m).not.toMatch(/env|environment variable|deploy config/i)
  })

  it('does not use compliance vocabulary it cannot support', () => {
    // Same discipline as the catalog control: this refuses a model, it does
    // not certify the ones it allows.
    const m = messageFor('planner', 'openrouter:qwen/qwen3-max')
    for (const word of [/approved/i, /authori[sz]ed/i, /certified/i, /compliant/i, /FedRAMP/i]) {
      expect(m).not.toMatch(word)
    }
  })
})
