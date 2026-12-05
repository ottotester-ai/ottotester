/**
 * The model price and list jobs read Off on an install with no key for the
 * supplier they serve, in words naming that key, and turn back on by
 * themselves once it is set.
 *
 * The real job definitions and the real settings checks: only the
 * environment changes between cases, the way it does between installs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/domain/scheduledJobs/index.js', () => ({
  findByJobId: vi.fn(),
  hasRunWithOutcome: vi.fn(),
}))

const { getRegisteredJob, listRegisteredJobs } = await import('../jobRegistry.js')
await import('../jobs/modelPricingRefreshJob.js')
const { CATALOG_SOURCES } = await import('@server/infrastructure/bi/index.js')

const off = (jobId: string) => getRegisteredJob(jobId)!.whenOff?.() ?? null

const saved = { ...process.env }

beforeEach(() => {
  for (const k of Object.keys(process.env)) {
    if (
      k.startsWith('MODEL_API_KEY_') || k.startsWith('MODEL_BASE_URL_') ||
      k.startsWith('ACCOUNT_') || k.startsWith('EMBEDDING')
    ) {
      delete process.env[k]
    }
  }
  delete process.env.OPENAI_API_KEY
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  delete process.env.OPENROUTER_API_KEY
})

afterEach(() => {
  process.env = { ...saved }
})

describe('the model price list (rate card)', () => {
  it('is off until the install has a key for a supplier it prices, and names them', () => {
    expect(off('modelPricingRefresh')).toEqual({
      reason: 'Off until this install has an OpenAI, Anthropic or Google key.',
      turnsOnWhen: 'It turns on by itself once the key is set and the server restarts.',
    })
  })

  it('applies once any one of those keys is set', () => {
    process.env.MODEL_API_KEY_ANTHROPIC = 'sk-ant-test'
    expect(off('modelPricingRefresh')).toBeNull()
  })
})

describe('the OpenRouter price list', () => {
  it('is off until the install has an OpenRouter key', () => {
    expect(off('openrouterPricingRefresh')?.reason).toBe('Off until this install has an OpenRouter key.')
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-test'
    expect(off('openrouterPricingRefresh')).toBeNull()
  })
})

describe('the OttoCloud price list', () => {
  it('is off until the install itself is connected to OttoCloud', () => {
    expect(off('ottocloudPricingRefresh')).toEqual({
      reason: 'Off until this install is connected to OttoCloud.',
      turnsOnWhen: 'It turns on by itself once this install is connected and the server restarts.',
    })
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://cloud.example.test/v1'
    process.env.MODEL_API_KEY_OTTOCLOUD = 'oc-test'
    expect(off('ottocloudPricingRefresh')).toBeNull()
  })

  it.each([
    ['its own key', 'MODEL_BASE_URL_OTTOCLOUD', 'https://cloud.example.test/v1'],
    ["OttoCloud's address", 'MODEL_API_KEY_OTTOCLOUD', 'oc-server-own'],
  ])('is off on a hosted server missing %s, and names both settings', (_missing, present, value) => {
    process.env.ACCOUNT_SCOPE = 'organization'
    process.env[present] = value
    expect(off('ottocloudPricingRefresh')).toEqual({
      reason: "Off until this server has its own OttoCloud key and OttoCloud's address. Each organization's AI calls are billed to its own account either way.",
      turnsOnWhen: 'It turns on by itself once both are set and the server restarts.',
    })
  })

  it('turns on for a hosted server once it has its own key', () => {
    process.env.ACCOUNT_SCOPE = 'organization'
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://cloud.example.test/v1'
    process.env.MODEL_API_KEY_OTTOCLOUD = 'oc-server-own'
    expect(off('ottocloudPricingRefresh')).toBeNull()
  })
})

describe('each supplier model list', () => {
  it.each([
    ['openaiModelList', 'MODEL_API_KEY_OPENAI', 'Off until this install has an OpenAI key.'],
    ['anthropicModelList', 'MODEL_API_KEY_ANTHROPIC', 'Off until this install has an Anthropic key.'],
    ['googleModelList', 'MODEL_API_KEY_GOOGLE', 'Off until this install has a Google key.'],
    ['openrouterModelList', 'MODEL_API_KEY_OPENROUTER', 'Off until this install has an OpenRouter key.'],
  ])('%s is off until %s is set', (jobId, setting, reason) => {
    expect(off(jobId)?.reason).toBe(reason)
    process.env[setting] = 'key-test'
    expect(off(jobId)).toBeNull()
  })
})

describe('every source that can be off says why', () => {
  it('gives each price list with an on/off check its Off words', () => {
    for (const source of CATALOG_SOURCES.filter(s => s.enabled)) {
      expect(source.whenOff, `${source.id} has enabled() but no whenOff`).toBeDefined()
    }
  })

  it('leaves the model details job, which needs no key, always on', () => {
    const details = listRegisteredJobs().find(j => j.displayName === 'Model details refresh')
    expect(details?.whenOff).toBeUndefined()
  })
})
