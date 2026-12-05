/**
 * `modelOverrides` — unit tests.
 *
 * Covers the four pieces the route layer composes for per-run model
 * overrides at `POST /api/runs`:
 *
 *   1. `validateModelOverrides` — wire-format check (allowed keys,
 *      non-empty string values, no whitespace / control chars, length
 *      cap, unknown-key rejection). Drives the 400 response.
 *   2. `isModelOverridesAllowed` — allows API-token requests and
 *      superadmins. Drives the 403 response.
 *   3. `mergeIntoAgentConfig` — folds `modelOverrides` into the
 *      existing `request.agentConfig` shape so the resolver chain
 *      picks them up unchanged. Includes the "preserve other agents
 *      and per-agent temperature" semantics.
 *   4. End-to-end precedence: a `modelOverrides` value beats every
 *      env-var layer. Verified via `resolveAgentConfig` to catch any
 *      future drift between the override surface and the resolver.
 *
 * Backward compat: separate cases pin that `validateModelOverrides`
 * returns `{ value: undefined }` for undefined / null / empty `{}`,
 * and `mergeIntoAgentConfig(existing, undefined)` returns `existing`
 * by reference — so the route's hot path adds zero allocation when
 * no overrides are sent (the common case for every UI-driven run
 * today).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  validateModelOverrides,
  isModelOverridesAllowed,
  mergeIntoAgentConfig,
  MODEL_OVERRIDE_AGENTS,
  type ModelOverrides,
} from '@server/application/agents/modelOverrides.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import type { TestRunRequest } from '@server/types/index.js'

const SAVED_ENV = { ...process.env }

beforeEach(() => {
  // Wipe every env var any test in this file touches so cases don't
  // leak state into each other. Same pattern as resolveAgentConfig.test.ts.
  for (const key of [
    'DEFAULT_MODEL', 'OPENAI_MODEL',
    'PLANNER_MODEL', 'GENERATOR_MODEL', 'HEALER_MODEL', 'AUDITOR_MODEL',
  ]) {
    delete process.env[key]
  }
})

afterEach(() => {
  process.env = { ...SAVED_ENV }
})

describe('validateModelOverrides — happy path', () => {
  it('returns { ok: true, value: undefined } for undefined input (no overrides sent)', () => {
    expect(validateModelOverrides(undefined)).toEqual({ ok: true, value: undefined })
  })

  it('returns { ok: true, value: undefined } for null input', () => {
    expect(validateModelOverrides(null)).toEqual({ ok: true, value: undefined })
  })

  it('returns { ok: true, value: undefined } for empty object', () => {
    expect(validateModelOverrides({})).toEqual({ ok: true, value: undefined })
  })

  it('accepts a fully-populated four-agent override', () => {
    const result = validateModelOverrides({
      planner: 'anthropic:claude-3-5-haiku-20241022',
      generator: 'openai:gpt-4o',
      healer: 'google:gemini-2.0-flash',
      auditor: 'openai:gpt-4o-mini',
    })
    expect(result).toEqual({
      ok: true,
      value: {
        planner: 'anthropic:claude-3-5-haiku-20241022',
        generator: 'openai:gpt-4o',
        healer: 'google:gemini-2.0-flash',
        auditor: 'openai:gpt-4o-mini',
      },
    })
  })

  it('accepts a partial override (just planner)', () => {
    const result = validateModelOverrides({ planner: 'openai:gpt-4o' })
    expect(result).toEqual({ ok: true, value: { planner: 'openai:gpt-4o' } })
  })

  it('trims whitespace around values', () => {
    const result = validateModelOverrides({ planner: '  openai:gpt-4o  ' })
    expect(result).toEqual({ ok: true, value: { planner: 'openai:gpt-4o' } })
  })

  it('accepts a bare model id (no provider prefix) — parsing happens downstream', () => {
    expect(validateModelOverrides({ planner: 'gpt-5.4-mini' })).toEqual({
      ok: true,
      value: { planner: 'gpt-5.4-mini' },
    })
  })

  it('treats explicit-undefined values the same as absent keys', () => {
    const result = validateModelOverrides({ planner: 'openai:gpt-4o', generator: undefined })
    expect(result).toEqual({ ok: true, value: { planner: 'openai:gpt-4o' } })
  })
})

describe('validateModelOverrides — rejection cases', () => {
  it('rejects non-object input (string)', () => {
    const r = validateModelOverrides('openai:gpt-4o')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/must be an object/i)
  })

  it('rejects non-object input (array)', () => {
    const r = validateModelOverrides(['openai:gpt-4o'])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/must be an object/i)
  })

  it('rejects unknown agent keys (catches typos like "auditer")', () => {
    const r = validateModelOverrides({ auditer: 'openai:gpt-4o' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/unknown agent 'auditer'/)
  })

  it('rejects agents from the wider agentConfig set that are not in modelOverrides scope', () => {
    // `extractor` and `scanner` exist on `agentConfig` but are
    // intentionally not part of the narrower override surface.
    const r = validateModelOverrides({ extractor: 'openai:gpt-4o' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/unknown agent 'extractor'/)
  })

  it('rejects non-string values', () => {
    const r = validateModelOverrides({ planner: 42 })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/must be a string/)
  })

  it('rejects null values', () => {
    const r = validateModelOverrides({ planner: null })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/must be a string/)
  })

  it('rejects empty string', () => {
    const r = validateModelOverrides({ planner: '' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/non-empty/)
  })

  it('rejects whitespace-only string', () => {
    const r = validateModelOverrides({ planner: '   ' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/non-empty/)
  })

  it('rejects strings with internal whitespace', () => {
    const r = validateModelOverrides({ planner: 'openai: gpt-4o' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/whitespace/)
  })

  it('rejects strings with control characters', () => {
    const r = validateModelOverrides({ planner: 'openai:gpt-4o\n' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/whitespace|control/)
  })

  it('rejects strings over the length cap', () => {
    const r = validateModelOverrides({ planner: 'x'.repeat(300) })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/maximum length/)
  })
})

describe('isModelOverridesAllowed — api-token or superadmin', () => {
  it('denies a plain request (no api-key, not superadmin)', () => {
    expect(isModelOverridesAllowed({})).toBe(false)
  })

  it('denies a regular interactive UI session', () => {
    expect(isModelOverridesAllowed({ user: { isSuperadmin: false } })).toBe(false)
  })

  it('allows any api-token-authed request (req._apiKeyId set)', () => {
    // The eval harness PAT and an operator token both auth this
    // way. The value of the id doesn't matter, only its presence.
    expect(isModelOverridesAllowed({ _apiKeyId: 'key-1' })).toBe(true)
  })

  it('allows a superadmin session', () => {
    expect(isModelOverridesAllowed({ user: { isSuperadmin: true } })).toBe(true)
  })

  it('no longer reads the retired ALLOW_RUN_MODEL_OVERRIDES env flag', () => {
    process.env.ALLOW_RUN_MODEL_OVERRIDES = 'true'
    expect(isModelOverridesAllowed({})).toBe(false)
  })
})

describe('mergeIntoAgentConfig — merge semantics', () => {
  it('returns existing unchanged when overrides is undefined', () => {
    const existing: TestRunRequest['agentConfig'] = { planner: { temperature: 0.5 } }
    expect(mergeIntoAgentConfig(existing, undefined)).toBe(existing)
  })

  it('returns undefined when both inputs are undefined', () => {
    expect(mergeIntoAgentConfig(undefined, undefined)).toBeUndefined()
  })

  it('returns existing unchanged when overrides is an empty object', () => {
    const existing: TestRunRequest['agentConfig'] = { planner: { temperature: 0.5 } }
    expect(mergeIntoAgentConfig(existing, {} as ModelOverrides)).toBe(existing)
  })

  it('creates agentConfig from scratch when none existed', () => {
    const merged = mergeIntoAgentConfig(undefined, { planner: 'openai:gpt-4o' })
    expect(merged).toEqual({ planner: { model: 'openai:gpt-4o' } })
  })

  it('writes only the overridden agents and leaves others untouched', () => {
    const existing: TestRunRequest['agentConfig'] = {
      planner: { temperature: 0.5 },
      extractor: { model: 'env-extractor', temperature: 0.2 },
    }
    const merged = mergeIntoAgentConfig(existing, { planner: 'openai:gpt-4o' })
    expect(merged).toEqual({
      planner: { temperature: 0.5, model: 'openai:gpt-4o' },
      extractor: { model: 'env-extractor', temperature: 0.2 },
    })
  })

  it('preserves per-agent temperature when overriding model', () => {
    const existing: TestRunRequest['agentConfig'] = { planner: { temperature: 0.5 } }
    const merged = mergeIntoAgentConfig(existing, { planner: 'openai:gpt-4o' })
    expect(merged?.planner).toEqual({ temperature: 0.5, model: 'openai:gpt-4o' })
  })

  it('supports partial overrides across multiple agents', () => {
    const merged = mergeIntoAgentConfig(undefined, {
      planner: 'openai:gpt-4o',
      auditor: 'anthropic:claude-3-5-haiku-20241022',
    })
    expect(merged).toEqual({
      planner: { model: 'openai:gpt-4o' },
      auditor: { model: 'anthropic:claude-3-5-haiku-20241022' },
    })
  })
})

describe('end-to-end precedence — modelOverrides beats every env layer', () => {
  // The route's job is to merge modelOverrides into request.agentConfig
  // and pass to the orchestrator. The orchestrator (and each agent
  // runner) calls resolveAgentConfig(agent, request). So the canonical
  // "did the override take?" check is: run the route's merge step, hand
  // the result to resolveAgentConfig, assert the override wins.

  it('overrides win over PLANNER_MODEL (per-agent env)', () => {
    process.env.PLANNER_MODEL = 'env-planner'
    const merged = mergeIntoAgentConfig(undefined, { planner: 'override-planner' })
    expect(resolveAgentConfig('planner', { agentConfig: merged }).model).toBe('override-planner')
  })

  it('overrides win over DEFAULT_MODEL (global env)', () => {
    process.env.DEFAULT_MODEL = 'env-default'
    const merged = mergeIntoAgentConfig(undefined, { planner: 'override-planner' })
    expect(resolveAgentConfig('planner', { agentConfig: merged }).model).toBe('override-planner')
  })

  it('overrides win over OPENAI_MODEL (legacy env)', () => {
    process.env.OPENAI_MODEL = 'env-legacy'
    const merged = mergeIntoAgentConfig(undefined, { planner: 'override-planner' })
    expect(resolveAgentConfig('planner', { agentConfig: merged }).model).toBe('override-planner')
  })

  it('partial overrides: planner overridden, generator falls through to env', () => {
    process.env.GENERATOR_MODEL = 'env-generator'
    process.env.DEFAULT_MODEL = 'env-default'
    const merged = mergeIntoAgentConfig(undefined, { planner: 'override-planner' })
    expect(resolveAgentConfig('planner', { agentConfig: merged }).model).toBe('override-planner')
    expect(resolveAgentConfig('generator', { agentConfig: merged }).model).toBe('env-generator')
    // Healer/auditor untouched — fall to DEFAULT_MODEL.
    expect(resolveAgentConfig('healer', { agentConfig: merged }).model).toBe('env-default')
    expect(resolveAgentConfig('auditor', { agentConfig: merged }).model).toBe('env-default')
  })

  it('no overrides + no env: falls all the way through to the hardcoded floor (backward compat)', () => {
    // The behavior before overrides existed. Runs without
    // modelOverrides resolve exactly as they did before.
    const merged = mergeIntoAgentConfig(undefined, undefined)
    expect(merged).toBeUndefined()
    // resolveAgentConfig works with `agentConfig: undefined`.
    const result = resolveAgentConfig('planner', { agentConfig: merged })
    expect(result.model).toBe('gpt-5.4-mini')
  })
})

describe('MODEL_OVERRIDE_AGENTS — locked set', () => {
  it('lists exactly planner, generator, healer, auditor in that order', () => {
    // Pin the set so a future "add scanner here" PR has to update this
    // test (and re-think the public surface) rather than slip a new
    // override target in silently.
    expect(MODEL_OVERRIDE_AGENTS).toEqual(['planner', 'generator', 'healer', 'auditor'])
  })
})
