/**
 * targets — verification target enumeration. Read-only;
 * no provider calls. Verifies the catalog exposes the seven agent
 * LLMs + the embedding model, with the right env chains. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { listVerificationTargets, findVerificationTarget } from '../targets.js'

describe('listVerificationTargets', () => {
  beforeEach(() => {
    // Clean baseline — strip per-agent and default model overrides
    // so the resolver bottoms at the hardcoded fallback (the targets
    // module surfaces whichever spec the resolver returns, but stability
    // of the test doesn't depend on a specific spec).
    delete process.env.DEFAULT_MODEL
    delete process.env.PLANNER_MODEL
    delete process.env.GENERATOR_MODEL
    delete process.env.HEALER_MODEL
    delete process.env.EXTRACTOR_MODEL
    delete process.env.AUDITOR_MODEL
    delete process.env.SCANNER_MODEL
    delete process.env.CANDIDATE_PROPOSER_MODEL
    delete process.env.EMBEDDING_MODEL
    delete process.env.HINT_EMBEDDING_MODEL
  })

  afterEach(() => {
    // The shared env is restored across suites by vitest's per-suite
    // process isolation; we don't need a deeper teardown.
  })

  it('exposes one row per AdminAgentName plus the embedding entry', () => {
    const targets = listVerificationTargets()
    const ids = targets.map((t) => t.targetId).sort()
    expect(ids).toEqual(
      [
        'agent:analyzer',
        'agent:auditor',
        'agent:dedupJudge',
        'agent:generator',
        'agent:healer',
        'agent:planner',
        'agent:proposer',
        'agent:refiner',
        'agent:scanner',
        'embedding',
      ].sort(),
    )
  })

  it('embedding target carries expectedDimensions + the embed env chain', () => {
    const targets = listVerificationTargets()
    const embed = targets.find((t) => t.targetId === 'embedding')
    expect(embed).toBeDefined()
    expect(embed?.kind).toBe('embedding')
    if (embed?.kind === 'embedding') {
      expect(embed.expectedDimensions).toBeGreaterThan(0)
      expect(embed.apiKeyEnvChain[0]).toBe('DEFAULT_EMBEDDING_API_KEY')
      expect(embed.modelEnvChain[0]).toBe('EMBEDDING_MODEL')
      // With no EMBEDDING_MODEL set, the bundled local model serves it: it is
      // marked served-locally, and its key chain is only the embedding-specific
      // names, never the supplier's own key (which the local call never reads).
      expect(embed.servedLocally).toBe(true)
      expect(embed.apiKeyEnvChain).not.toContain('OPENAI_API_KEY')
      expect(embed.apiKeyEnvChain).not.toContain('MODEL_API_KEY_OPENAI')
      // The base-URL chain is likewise only the embedding-specific names; the
      // bundled model uses its local container URL, not a supplier fallback.
      expect(embed.baseUrlEnvChain).toContain('DEFAULT_EMBEDDING_BASE_URL')
      expect(embed.baseUrlEnvChain).not.toContain('MODEL_BASE_URL_OPENAI')
      expect(embed.baseUrlEnvChain).not.toContain('OPENAI_BASE_URL')
    }
  })

  describe('the embedding target names the supplier that will serve it', () => {
    // It used to say `openai` and list the direct settings whatever the
    // call path did. Once the supplier could follow the keys, an
    // install holding one aggregator key saw a screen naming a supplier
    // it was not using and settings it was not reading.
    //
    // These cases name a hosted model on purpose. The default
    // model now runs on this machine and pins its own supplier, so the
    // keys have no say and there is nothing here to get wrong. The
    // screen still has to be right for somebody who chose a model a
    // supplier sells, which is what these check.
    const saved = { ...process.env }
    beforeEach(() => {
      delete process.env.EMBEDDING_PROVIDER
      delete process.env.DEFAULT_EMBEDDING_API_KEY
      delete process.env.OPENAI_EMBEDDING_API_KEY
      delete process.env.OPENAI_API_KEY
      delete process.env.OPENROUTER_API_KEY
      process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
    })
    afterEach(() => {
      process.env = { ...saved }
    })

    function embeddingTarget() {
      const found = listVerificationTargets().find((t) => t.targetId === 'embedding')
      if (found?.kind !== 'embedding') throw new Error('no embedding target')
      return found
    }

    it('names the direct provider and its settings when a direct key is set', () => {
      process.env.OPENAI_API_KEY = 'sk-direct'

      const embed = embeddingTarget()
      expect(embed.provider).toBe('openai')
      // Hosted model (EMBEDDING_MODEL is a supplier model here): not served
      // locally, and the chain includes the supplier's own key.
      expect(embed.servedLocally).toBe(false)
      expect(embed.apiKeyEnvChain[0]).toBe('DEFAULT_EMBEDDING_API_KEY')
      expect(embed.apiKeyEnvChain).toContain('OPENAI_API_KEY')
      expect(embed.baseUrlEnvChain.length).toBeGreaterThan(0)
    })

    it('names the aggregator and its settings when that is the only key', () => {
      process.env.OPENROUTER_API_KEY = 'sk-aggregator'

      const embed = embeddingTarget()
      expect(embed.provider).toBe('openrouter')
      expect(embed.modelSpec.startsWith('openrouter:')).toBe(true)
      expect(embed.apiKeyEnvChain).toContain('OPENROUTER_API_KEY')
      // No base-URL setting exists on that lane, so naming three the call
      // will never read would send a reader to check the wrong thing.
      expect(embed.baseUrlEnvChain).toEqual([])
    })

    it('follows an explicit setting over the keys', () => {
      process.env.OPENAI_API_KEY = 'sk-direct'
      process.env.EMBEDDING_PROVIDER = 'openrouter'

      expect(embeddingTarget().provider).toBe('openrouter')
    })
  })

  it('the refiner target names the proposer env var in its model chain', () => {
    // The refiner inherits the proposer's model when REFINER_MODEL is unset,
    // so its fix-message chain must point an operator at the proposer's env
    // var too — not just REFINER_MODEL / DEFAULT_MODEL.
    const refiner = listVerificationTargets().find((t) => t.targetId === 'agent:refiner')
    expect(refiner?.modelEnvChain).toEqual([
      'REFINER_MODEL',
      'CANDIDATE_PROPOSER_MODEL',
      'DEFAULT_MODEL',
    ])
  })

  it('every agent target carries provider + model + env chains', () => {
    const targets = listVerificationTargets()
    for (const t of targets.filter((x) => x.kind === 'agent')) {
      expect(t.provider).toBeTruthy()
      expect(t.model).toBeTruthy()
      expect(t.modelSpec).toBeTruthy()
      expect(t.apiKeyEnvChain.length).toBeGreaterThanOrEqual(0)
      expect(t.modelEnvChain[0]).toMatch(/_MODEL$/)
    }
  })

  it('respects the per-agent env override when set', () => {
    process.env.PLANNER_MODEL = 'anthropic:claude-3-5-haiku-20241022'
    const targets = listVerificationTargets()
    const planner = targets.find((t) => t.targetId === 'agent:planner')
    expect(planner?.provider).toBe('anthropic')
    expect(planner?.model).toBe('claude-3-5-haiku-20241022')
    expect(planner?.kind === 'agent' && planner.modelSource).toBe('per-agent-env')
  })

  it("says a model came from the Assignments page, and an inheriting agent carries its parent's source", async () => {
    const { _setCachedAppSettingsForTests } = await import('@server/db/models/AppSettings.js')
    _setCachedAppSettingsForTests({ agentModels: { planner: { provider: 'openai', model: 'gpt-4o-mini' } } })
    try {
      const targets = listVerificationTargets()
      const source = (id: string) => {
        const t = targets.find((x) => x.targetId === id)
        return t?.kind === 'agent' ? t.modelSource : undefined
      }
      expect(source('agent:planner')).toBe('app-settings')
      // The Deduper has no model of its own here, so it runs the planner's.
      expect(source('agent:dedupJudge')).toBe('app-settings')
    } finally {
      _setCachedAppSettingsForTests(null)
    }
  })
})

describe('findVerificationTarget', () => {
  it('returns undefined for an unknown id', () => {
    expect(findVerificationTarget('agent:nonsense')).toBeUndefined()
  })

  it('returns the matching target for a known id', () => {
    const target = findVerificationTarget('embedding')
    expect(target).toBeDefined()
    expect(target?.kind).toBe('embedding')
  })
})
