/**
 * preflightAgents — unit tests.
 *
 * Pins the whitelist semantics: only `per-run` and `per-agent-env`
 * pass; everything else fails with a reason that names the offending
 * agent + the env var the operator should set. Each branch of the
 * `ResolvedAgentModelSource` union gets a dedicated case so a future
 * refactor can't quietly invert a source label.
 */
import { beforeEach, afterEach, describe, expect, it } from 'vitest'

import {
  AGENTS,
  ALLOWED_SOURCES,
  preflightAgents,
} from '@server/application/agents/preflightAgents.js'
import { __resetResolverDeprecationWarn } from '@server/application/agents/resolveAgentConfig.js'

const ENV_KEYS = [
  'DEFAULT_MODEL',
  'OPENAI_MODEL',
  'PLANNER_MODEL',
  'GENERATOR_MODEL',
  'HEALER_MODEL',
  'EXTRACTOR_MODEL',
  'SCANNER_MODEL',
  'AUDITOR_MODEL',
]

const SAVED_ENV = { ...process.env }

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k]
  __resetResolverDeprecationWarn()
})

afterEach(() => {
  process.env = { ...SAVED_ENV }
  __resetResolverDeprecationWarn()
})

function fourRoleConfig() {
  return {
    planner: { model: 'anthropic:claude-3-5-sonnet-20241022' },
    generator: { model: 'anthropic:claude-3-5-haiku-20241022' },
    healer: { model: 'anthropic:claude-3-5-sonnet-20241022' },
    auditor: { model: 'anthropic:claude-3-5-haiku-20241022' },
  } as const
}

describe('preflightAgents', () => {
  it('ALLOWED_SOURCES is exactly {per-run, per-agent-env}', () => {
    expect([...ALLOWED_SOURCES].sort()).toEqual(['per-agent-env', 'per-run'])
  })

  it('passes when 4 roles are per-run AND scanner/extractor have per-agent env', () => {
    process.env.SCANNER_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const result = preflightAgents(fourRoleConfig())
    expect(result.ok).toBe(true)
    expect(result.failures).toHaveLength(0)
    const sources = new Map(result.perAgent.map((p) => [p.agent, p.resolved.modelSource]))
    expect(sources.get('planner')).toBe('per-run')
    expect(sources.get('generator')).toBe('per-run')
    expect(sources.get('healer')).toBe('per-run')
    expect(sources.get('auditor')).toBe('per-run')
    expect(sources.get('scanner')).toBe('per-agent-env')
    expect(sources.get('extractor')).toBe('per-agent-env')
  })

  it('fails when scanner has no SCANNER_MODEL set (would fall to hardcoded)', () => {
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const result = preflightAgents(fourRoleConfig())
    expect(result.ok).toBe(false)
    expect(result.failures.map((f) => f.agent)).toEqual(['scanner'])
    expect(result.failures[0].source).toBe('hardcoded')
    expect(result.failures[0].reason).toMatch(/SCANNER_MODEL/)
  })

  it('fails with default-env source when only DEFAULT_MODEL is set for scanner', () => {
    process.env.DEFAULT_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const result = preflightAgents(fourRoleConfig())
    expect(result.ok).toBe(false)
    const scannerFail = result.failures.find((f) => f.agent === 'scanner')
    expect(scannerFail?.source).toBe('default-env')
    expect(scannerFail?.reason).toMatch(/DEFAULT_MODEL/)
  })

  it('fails with legacy-env source when only OPENAI_MODEL is set for scanner', () => {
    process.env.OPENAI_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const result = preflightAgents(fourRoleConfig())
    expect(result.ok).toBe(false)
    const scannerFail = result.failures.find((f) => f.agent === 'scanner')
    expect(scannerFail?.source).toBe('legacy-env')
    expect(scannerFail?.reason).toMatch(/OPENAI_MODEL/)
  })

  it('fails for every agent when called with undefined agentConfig AND no env', () => {
    const result = preflightAgents(undefined)
    expect(result.ok).toBe(false)
    expect(result.failures).toHaveLength(AGENTS.length)
    for (const f of result.failures) expect(f.source).toBe('hardcoded')
  })

  it('a config that forgets one role surfaces that role as failing', () => {
    process.env.SCANNER_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const result = preflightAgents({
      // planner: deliberately omitted
      generator: { model: 'openai:gpt-4o-mini' },
      healer: { model: 'openai:gpt-4o-mini' },
      auditor: { model: 'openai:gpt-4o-mini' },
    })
    expect(result.ok).toBe(false)
    expect(result.failures.map((f) => f.agent)).toEqual(['planner'])
    expect(result.failures[0].source).toBe('hardcoded')
  })

  it('reports every agent in `perAgent` regardless of pass/fail', () => {
    process.env.SCANNER_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const result = preflightAgents(fourRoleConfig())
    expect(result.perAgent.map((p) => p.agent).sort()).toEqual([...AGENTS].sort())
  })

  it('extractor passes via per-agent env when not in the supplied agentConfig', () => {
    process.env.SCANNER_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const result = preflightAgents(fourRoleConfig())
    const extractor = result.perAgent.find((p) => p.agent === 'extractor')!
    expect(extractor.ok).toBe(true)
    expect(extractor.resolved.modelSource).toBe('per-agent-env')
  })
})
