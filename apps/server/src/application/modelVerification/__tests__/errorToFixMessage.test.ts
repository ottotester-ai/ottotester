/**
 * errorToFixMessage — pure-function unit tests. Verify each
 * of the six error classes produces a plain-language message that
 * names the env var to check (not the SDK exception) and matches the
 * plain-language vocabulary rules in CLAUDE.md. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { errorToFixMessage } from '../errorToFixMessage.js'
import type {
  AgentTarget,
  EmbeddingTarget,
} from '../targets.js'

const PLANNER_TARGET: AgentTarget = {
  kind: 'agent',
  targetId: 'agent:planner',
  displayName: 'Planner',
  agentName: 'planner',
  provider: 'openai',
  model: 'gpt-4o-mini',
  modelSpec: 'openai:gpt-4o-mini',
  apiKeyEnvChain: ['OPENAI_API_KEY'],
  apiKeyPreview: 'sk-a…Z9k2',
  apiKeyEnvUsed: 'OPENAI_API_KEY',
  baseUrlEnvChain: ['OPENAI_BASE_URL'],
  modelEnvChain: ['PLANNER_MODEL', 'DEFAULT_MODEL'],
  modelSource: 'per-agent-env',
}

const EMBED_TARGET: EmbeddingTarget = {
  kind: 'embedding',
  targetId: 'embedding',
  displayName: 'Embedding model',
  provider: 'openai',
  model: 'text-embedding-3-small',
  modelSpec: 'openai:text-embedding-3-small',
  servedLocally: false,
  expectedDimensions: 1536,
  apiKeyEnvChain: [
    'DEFAULT_EMBEDDING_API_KEY',
    'OPENAI_EMBEDDING_API_KEY',
    'OPENAI_API_KEY',
  ],
  apiKeyPreview: null,
  apiKeyEnvUsed: null,
  baseUrlEnvChain: [
    'DEFAULT_EMBEDDING_BASE_URL',
    'OPENAI_EMBEDDING_BASE_URL',
    'OPENAI_BASE_URL',
  ],
  modelEnvChain: ['EMBEDDING_MODEL', 'HINT_EMBEDDING_MODEL'],
}

describe('errorToFixMessage', () => {
  describe('auth class', () => {
    it('names the API key env var and the provider', () => {
      const msg = errorToFixMessage({
        target: PLANNER_TARGET,
        classification: {
          errorClass: 'auth',
          rawMessage: 'Incorrect API key',
        },
      })
      expect(msg).toContain('OPENAI_API_KEY')
      expect(msg).toContain('OpenAI')
      expect(msg).toContain('rejected')
    })

    it('renders an env chain with canonical-first, fallback-after', () => {
      const msg = errorToFixMessage({
        target: EMBED_TARGET,
        classification: {
          errorClass: 'auth',
          rawMessage: 'Incorrect API key',
        },
      })
      expect(msg).toContain('DEFAULT_EMBEDDING_API_KEY')
      expect(msg).toContain('or OPENAI_EMBEDDING_API_KEY')
    })
  })

  describe('network class', () => {
    afterEach(() => {
      delete process.env.OPENAI_BASE_URL
      delete process.env.DEFAULT_EMBEDDING_BASE_URL
    })

    it('names the base URL env var', () => {
      const msg = errorToFixMessage({
        target: PLANNER_TARGET,
        classification: { errorClass: 'network', rawMessage: 'ENOTFOUND' },
      })
      expect(msg).toContain('OPENAI_BASE_URL')
    })

    it('falls back to default hostname when no base URL env is set', () => {
      const msg = errorToFixMessage({
        target: PLANNER_TARGET,
        classification: { errorClass: 'network', rawMessage: 'ENOTFOUND' },
      })
      expect(msg).toContain('api.openai.com')
    })

    it('extracts hostname from a set base URL env var', () => {
      process.env.OPENAI_BASE_URL = 'https://my-proxy.example.com/v1'
      const msg = errorToFixMessage({
        target: PLANNER_TARGET,
        classification: { errorClass: 'network', rawMessage: 'ENOTFOUND' },
      })
      expect(msg).toContain('my-proxy.example.com')
    })

    it('walks past a malformed canonical URL to a valid fallback in the chain', () => {
      // The embedding chain has three base-URL slots — a malformed
      // canonical value must NOT mask a valid fallback.
      process.env.DEFAULT_EMBEDDING_BASE_URL = 'not a url'
      process.env.OPENAI_BASE_URL = 'https://valid-proxy.example.org/v1'
      const msg = errorToFixMessage({
        target: EMBED_TARGET,
        classification: { errorClass: 'network', rawMessage: 'ENOTFOUND' },
      })
      expect(msg).toContain('valid-proxy.example.org')
    })
  })

  describe('modelNotFound class', () => {
    it('names the model env var and the offending model id', () => {
      const msg = errorToFixMessage({
        target: PLANNER_TARGET,
        classification: {
          errorClass: 'modelNotFound',
          rawMessage: 'The model `gpt-fake` does not exist',
        },
      })
      expect(msg).toContain('PLANNER_MODEL')
      expect(msg).toContain('"gpt-4o-mini"')
      expect(msg).toContain('OpenAI')
    })

    it('sends a model picked on the Assignments page back there, naming no settings line', () => {
      const msg = errorToFixMessage({
        target: { ...PLANNER_TARGET, modelSource: 'app-settings' },
        classification: { errorClass: 'modelNotFound', rawMessage: 'model not found' },
      })
      expect(msg).toBe(
        `OpenAI doesn't offer "gpt-4o-mini", so the planner won't run. Pick another model under Global Admin > AI Models > Assignments.`,
      )
      expect(msg).not.toContain('_MODEL')
    })

    it('says only to pick another model when shown on the Assignments page itself', () => {
      const msg = errorToFixMessage({
        target: { ...PLANNER_TARGET, modelSource: 'app-settings' },
        classification: { errorClass: 'modelNotFound', rawMessage: 'model not found' },
        onAssignmentsPage: true,
      })
      expect(msg).toBe(`OpenAI doesn't offer "gpt-4o-mini", so the planner won't run. Pick another model.`)
    })
  })

  describe('quota class', () => {
    it('points at the provider dashboard, no env var', () => {
      const msg = errorToFixMessage({
        target: PLANNER_TARGET,
        classification: { errorClass: 'quota', rawMessage: 'rate limit' },
      })
      expect(msg).toContain('OpenAI')
      expect(msg).toContain('dashboard')
      expect(msg).toContain('over its limit')
    })
  })

  describe('dimMismatch class', () => {
    it('names the dim mismatch numerically and the env var to update', () => {
      const msg = errorToFixMessage({
        target: EMBED_TARGET,
        classification: {
          errorClass: 'dimMismatch',
          rawMessage: 'Returned 512 dimensions; expected 1536.',
        },
        observedDimensions: 512,
      })
      expect(msg).toContain('512')
      expect(msg).toContain('1536')
      expect(msg).toContain('EMBEDDING_DIMENSIONS')
    })

    it('handles a missing observed count defensively', () => {
      const msg = errorToFixMessage({
        target: EMBED_TARGET,
        classification: {
          errorClass: 'dimMismatch',
          rawMessage: 'Returned wrong dimensions.',
        },
      })
      expect(msg).toContain('EMBEDDING_DIMENSIONS')
    })
  })

  describe('unknown class', () => {
    it('prefixes the raw message with "Provider returned:"', () => {
      const msg = errorToFixMessage({
        target: PLANNER_TARGET,
        classification: {
          errorClass: 'unknown',
          rawMessage: 'Something nobody expected',
        },
      })
      expect(msg).toBe('Provider returned: Something nobody expected')
    })
  })

  describe('plain-language sweep', () => {
    // Banned words from CLAUDE.md's plain-language list that should
    // NEVER appear in a fix message. Each test asserts none of the
    // banned words appear in any class's output.
    // Word-boundary patterns to avoid false positives — `'mode'`
    // appears inside `model`, `'schema'` inside `schematic`, etc. The
    // `\b` boundaries in each regex catch the banned word as a
    // standalone token only.
    const BANNED_PATTERNS: RegExp[] = [
      /\bbind\b/i,
      /\bbinding\b/i,
      /\bpool\b/i,
      /\borphan\b/i,
      /\bpersist\b/i,
      /\binvoke\b/i,
      /\bdispatch\b/i,
      /\bmutate\b/i,
      /\bmode\b/i,
      /\bmatrix\b/i,
      /\bschema\b/i,
    ]

    function allMessagesForTarget(target: typeof PLANNER_TARGET | typeof EMBED_TARGET): string[] {
      return [
        errorToFixMessage({
          target,
          classification: { errorClass: 'auth', rawMessage: '' },
        }),
        errorToFixMessage({
          target,
          classification: { errorClass: 'network', rawMessage: '' },
        }),
        errorToFixMessage({
          target,
          classification: { errorClass: 'modelNotFound', rawMessage: '' },
        }),
        errorToFixMessage({
          target,
          classification: { errorClass: 'quota', rawMessage: '' },
        }),
        errorToFixMessage({
          target,
          classification: { errorClass: 'unknown', rawMessage: 'x' },
        }),
      ]
    }

    it('the agent fix-message map produces no banned-vocabulary strings', () => {
      const messages = allMessagesForTarget(PLANNER_TARGET)
      for (const message of messages) {
        for (const pattern of BANNED_PATTERNS) {
          expect(message).not.toMatch(pattern)
        }
      }
    })

    it('the embedding fix-message map produces no banned-vocabulary strings', () => {
      const messages = [
        ...allMessagesForTarget(EMBED_TARGET),
        errorToFixMessage({
          target: EMBED_TARGET,
          classification: { errorClass: 'dimMismatch', rawMessage: 'x' },
          observedDimensions: 512,
        }),
      ]
      for (const message of messages) {
        for (const pattern of BANNED_PATTERNS) {
          expect(message).not.toMatch(pattern)
        }
      }
    })
  })
})
