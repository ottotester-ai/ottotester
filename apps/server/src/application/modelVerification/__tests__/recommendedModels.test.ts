/**
 * Which model OttoCloud recommends for each agent. The OttoCloud
 * client, the supplier settings, the saved pass and availability are stood
 * in for, so each rule is checked on its own: OttoCloud customers only, the
 * pass only with sharing on, the order, the same-supplier limit, skipping
 * what the install cannot use, and one supplier's failure not hiding the
 * others.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ModelRecommendation, RecommendationsAnswer } from '@server/infrastructure/accounts/index.js'

const askRecommendations = vi.fn()
let scope: 'install' | 'organization' = 'install'
let accountKey: string | null = 'k-123'
vi.mock('@server/infrastructure/accounts/index.js', () => ({
  askRecommendations: (...a: unknown[]) => askRecommendations(...a),
  accountScope: () => scope,
  installAccount: () => (accountKey ? { credential: accountKey } : null),
}))
let suppliers: string[] = ['ottocloud', 'openrouter']
vi.mock('@server/infrastructure/llm/supplierSettings.js', () => ({ configuredSuppliers: () => suppliers }))
vi.mock('@server/infrastructure/llm/modelClients.js', async (importActual) => ({
  ...(await importActual<typeof import('@server/infrastructure/llm/modelClients.js')>()),
  billsOurAccount: (s: string) => s === 'ottocloud',
}))
const readPass = vi.fn()
vi.mock('@server/infrastructure/telemetry/pass.js', () => ({ readPass: () => readPass() }))
const unusable = new Set<string>()
vi.mock('../availability.js', () => ({
  modelAvailability: (spec: string) =>
    unusable.has(spec) ? { available: false, reason: 'noPrice', supplier: spec.split(':')[0] } : { available: true },
}))
vi.mock('../targets.js', () => ({ listVerificationTargets: () => [] }))
let policyOn = false
const excluded = new Set<string>()
vi.mock('@server/infrastructure/bi/originPolicyConfig.js', () => ({ isOriginPolicyActive: () => policyOn }))
vi.mock('@server/infrastructure/bi/modelVendorOrigin.js', () => ({ isExcludedOrigin: (s: string) => excluded.has(s) }))

const { recommendedModels, candidatesFor } = await import('../recommendedModels.js')

function rec(over: Partial<ModelRecommendation>): ModelRecommendation {
  return { supplier: 'openrouter', role: 'default', model: 'openrouter:a/default', basis: 'seeded', runs: 0, ...over }
}

/** What OttoCloud answers, per supplier. A supplier left out fails. */
let answers: Record<string, RecommendationsAnswer> = {}

const ON = { TELEMETRY_ENABLED: 'true' }
const OFF = { TELEMETRY_ENABLED: 'false' }
const PLANNER = { planner: 'openrouter:x/assigned' }

beforeEach(() => {
  vi.clearAllMocks()
  unusable.clear()
  excluded.clear()
  policyOn = false
  scope = 'install'
  accountKey = 'k-123'
  suppliers = ['ottocloud', 'openrouter']
  readPass.mockResolvedValue(null)
  answers = {
    openrouter: {
      kind: 'answered',
      recommendations: [
        rec({ role: 'default', model: 'openrouter:a/default' }),
        rec({ role: 'planner', model: 'openrouter:a/planner-seed' }),
      ],
    },
    openai: { kind: 'answered', recommendations: [rec({ supplier: 'openai', role: 'planner', model: 'openai:gpt-planner' })] },
  }
  askRecommendations.mockImplementation(async (supplier: string) => answers[supplier] ?? { kind: 'unreachable' })
})

describe('the order of candidates for one agent', () => {
  it('is the community pick, then the lab-tested pick, then the default', () => {
    const picks = [
      rec({ role: 'planner', model: 'openrouter:live/seed' }),
      rec({ role: 'planner', model: 'openrouter:live/community', basis: 'community', runs: 412 }),
      rec({ role: 'default', model: 'openrouter:live/default' }),
    ]
    expect(candidatesFor('planner', picks).map((c) => c.model)).toEqual([
      'openrouter:live/community',
      'openrouter:live/seed',
      'openrouter:live/default',
    ])
  })
})

describe('who may ask', () => {
  it('an install without OttoCloud asks nobody', async () => {
    suppliers = ['openrouter']
    expect(await recommendedModels(PLANNER, undefined, ON)).toEqual({ kind: 'notSetUp' })
    expect(askRecommendations).not.toHaveBeenCalled()
  })

  it('an inference install asks with its OttoCloud key', async () => {
    await recommendedModels(PLANNER, 'ignored', ON)
    expect(askRecommendations).toHaveBeenCalledWith('openrouter', { kind: 'key', key: 'k-123' }, null, ON)
  })

  it('the hosted install asks for the organization it is shown', async () => {
    scope = 'organization'
    accountKey = null
    await recommendedModels(PLANNER, 'org-1', ON)
    expect(askRecommendations).toHaveBeenCalledWith('openrouter', { kind: 'organization', orgId: 'org-1' }, null, ON)
  })

  it('the hosted install asks nobody without an organization', async () => {
    scope = 'organization'
    expect(await recommendedModels(PLANNER, undefined, ON)).toEqual({ kind: 'notSetUp' })
    expect(askRecommendations).not.toHaveBeenCalled()
  })

  it('asks with sharing off too, but without the pass', async () => {
    readPass.mockResolvedValue('a.b.c')
    await recommendedModels(PLANNER, undefined, OFF)
    expect(askRecommendations).toHaveBeenCalledWith('openrouter', expect.anything(), null, OFF)
    expect(readPass).not.toHaveBeenCalled()
  })

  it('presents the saved pass with sharing on', async () => {
    readPass.mockResolvedValue('a.b.c')
    await recommendedModels(PLANNER, undefined, ON)
    expect(askRecommendations).toHaveBeenCalledWith('openrouter', expect.anything(), 'a.b.c', ON)
  })

  it('asks once per supplier, not once per agent', async () => {
    await recommendedModels({ planner: 'openrouter:x/a', generator: 'openrouter:x/b', healer: 'openrouter:x/c' }, undefined, ON)
    expect(askRecommendations).toHaveBeenCalledTimes(1)
  })
})

describe('the recommendation for each agent', () => {
  it('takes the community pick first', async () => {
    answers.openrouter = {
      kind: 'answered',
      recommendations: [
        rec({ role: 'planner', model: 'openrouter:a/planner-seed' }),
        rec({ role: 'planner', model: 'openrouter:live/community', basis: 'community', runs: 412 }),
      ],
    }
    const out = await recommendedModels(PLANNER, undefined, ON)
    expect(out).toEqual({
      kind: 'answered',
      recommendations: { planner: { status: 'recommended', model: 'openrouter:live/community', basis: 'community', runs: 412 } },
    })
  })

  it('skips a pick the install cannot use, and goes on to the next', async () => {
    unusable.add('openrouter:a/planner-seed')
    const out = await recommendedModels(PLANNER, undefined, OFF)
    expect(out.kind === 'answered' && out.recommendations.planner).toMatchObject({ model: 'openrouter:a/default' })
  })

  it("skips a pick the deployment's origin rule forbids, as a run would", async () => {
    excluded.add('openrouter:a/planner-seed')
    policyOn = true
    const out = await recommendedModels(PLANNER, undefined, OFF)
    expect(out.kind === 'answered' && out.recommendations.planner).toMatchObject({ model: 'openrouter:a/default' })
  })

  it('says OttoCloud has none when no pick is usable', async () => {
    unusable.add('openrouter:a/planner-seed')
    unusable.add('openrouter:a/default')
    const out = await recommendedModels(PLANNER, undefined, OFF)
    expect(out).toEqual({ kind: 'answered', recommendations: { planner: { status: 'none' } } })
  })

  it('stays within the supplier of the assigned model', async () => {
    const out = await recommendedModels({ planner: 'openai:gpt-assigned', generator: 'openrouter:x/assigned' }, undefined, OFF)
    if (out.kind !== 'answered') throw new Error(out.kind)
    expect(out.recommendations.planner).toMatchObject({ model: 'openai:gpt-planner' })
    // No OpenRouter pick for the generator, so its supplier's default.
    expect(out.recommendations.generator).toMatchObject({ model: 'openrouter:a/default' })
  })
})

describe('when OttoCloud does not answer', () => {
  it('keeps the picks that arrived and marks agents on a failed supplier apart from "none"', async () => {
    const out = await recommendedModels({ planner: 'openrouter:x/assigned', generator: 'anthropic:claude' }, undefined, ON)
    expect(out).toEqual({
      kind: 'answered',
      recommendations: {
        planner: { status: 'recommended', model: 'openrouter:a/planner-seed', basis: 'seeded', runs: 0 },
        generator: { status: 'unavailable' },
      },
    })
  })

  it('says so when every supplier fails', async () => {
    answers = {}
    expect(await recommendedModels(PLANNER, undefined, ON)).toEqual({ kind: 'unreachable' })
  })

  it('says the organization has no account when OttoCloud says so', async () => {
    answers.openrouter = { kind: 'noAccount' }
    expect(await recommendedModels(PLANNER, undefined, ON)).toEqual({ kind: 'noAccount' })
  })
})
