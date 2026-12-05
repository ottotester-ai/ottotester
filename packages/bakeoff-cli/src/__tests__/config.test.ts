import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError, getSeedToken, validateConfig, SEED_TOKEN_ENV } from '../config.js'

const good = () => ({
  otto: { baseUrl: 'http://localhost:3001', workspaceId: 'ws-1' },
  tests: [{ templateId: 'tpl_login', label: 'Login' }],
  sweep: {
    agents: ['planner', 'generator'],
    models: ['anthropic:claude-opus-4-8', 'openai:gpt-5.4-mini'],
    repeats: 3,
  },
  run: { concurrency: 2, maxTotalRuns: 60, maxSpendCents: 5000 },
  output: { dir: './out' },
})

describe('validateConfig', () => {
  it('accepts a valid config and normalizes it', () => {
    const c = validateConfig(good())
    expect(c.otto.baseUrl).toBe('http://localhost:3001')
    expect(c.tests[0]?.label).toBe('Login')
    expect(c.sweep.agents).toEqual(['planner', 'generator'])
    expect(c.sweep.models).toHaveLength(2)
    expect(c.sweep.repeats).toBe(3)
  })

  it('defaults a test label to its templateId', () => {
    const c = validateConfig({ ...good(), tests: [{ templateId: 'tpl_x' }] })
    expect(c.tests[0]?.label).toBe('tpl_x')
  })

  it.each([
    ['non-object', 42, /JSON object/],
    ['missing baseUrl', { ...good(), otto: {} }, /otto\.baseUrl is required/],
    ['bad baseUrl', { ...good(), otto: { baseUrl: 'not a url', workspaceId: 'ws-1' } }, /not a valid URL/],
    // Every route the CLI reaches is workspace-scoped, results
    // included, so a config without this cannot poll anything.
    ['missing workspaceId', { ...good(), otto: { baseUrl: 'http://localhost:3001' } }, /otto\.workspaceId is required/],
    ['empty tests', { ...good(), tests: [] }, /tests must be a non-empty array/],
    ['missing templateId', { ...good(), tests: [{ label: 'x' }] }, /templateId is required/],
    ['empty agents', { ...good(), sweep: { ...good().sweep, agents: [] } }, /sweep\.agents must be a non-empty/],
    ['unknown agent', { ...good(), sweep: { ...good().sweep, agents: ['nope'] } }, /must be one of/],
    ['auditor rejected', { ...good(), sweep: { ...good().sweep, agents: ['auditor'] } }, /auditor.*never sweeps/],
    ['duplicate agents', { ...good(), sweep: { ...good().sweep, agents: ['planner', 'planner'] } }, /agents contains duplicates/],
    ['empty models', { ...good(), sweep: { ...good().sweep, models: [] } }, /sweep\.models must be a non-empty/],
    ['whitespace model', { ...good(), sweep: { ...good().sweep, models: ['a b'] } }, /single token/],
    ['duplicate models', { ...good(), sweep: { ...good().sweep, models: ['m', 'm'] } }, /duplicates/],
    ['bad repeats', { ...good(), sweep: { ...good().sweep, repeats: 0 } }, /repeats must be an integer >= 1/],
    ['bad concurrency', { ...good(), run: { concurrency: 0 } }, /run\.concurrency must be an integer >= 1/],
    ['missing output.dir', { ...good(), output: {} }, /output\.dir is required/],
  ])('rejects %s', (_label, input, pattern) => {
    expect(() => validateConfig(input)).toThrow(ConfigError)
    expect(() => validateConfig(input)).toThrow(pattern as RegExp)
  })
})

describe('getSeedToken', () => {
  const saved = process.env[SEED_TOKEN_ENV]
  beforeEach(() => delete process.env[SEED_TOKEN_ENV])
  afterEach(() => {
    if (saved === undefined) delete process.env[SEED_TOKEN_ENV]
    else process.env[SEED_TOKEN_ENV] = saved
  })

  it('throws a ConfigError when the token env var is unset', () => {
    expect(() => getSeedToken()).toThrow(ConfigError)
  })

  it('returns the trimmed token when set', () => {
    process.env[SEED_TOKEN_ENV] = '  otto_pat_abc  '
    expect(getSeedToken()).toBe('otto_pat_abc')
  })
})
