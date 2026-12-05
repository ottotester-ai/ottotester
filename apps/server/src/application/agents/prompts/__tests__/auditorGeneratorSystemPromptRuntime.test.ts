/**
 * Integration test: the generator-stage auditor's system prompt is
 * fetched from the promptRepo at runtime. Two contracts
 * are load-bearing:
 *
 * 1. Fallback path: when nothing is published in Mongo, the body
 *    served equals the code-bundled fallback registered at module
 *    load (`DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT`). This is the
 *    safety net for fresh dev environments + Mongo outages — a
 *    misregistered fallback would silently flip the runtime body to
 *    "(empty)".
 *
 * 2. Override path: when an operator publishes a new version, the next
 *    `buildGeneratorJudgeSystemPrompt` call returns the operator's
 *    body verbatim. This is the whole point of runtime prompts — edits flow to
 *    the LLM without a deploy.
 *
 * The rubric body is purely static (zero interpolation tokens, zero
 * conditional prefixes/suffixes), so no interpolation or
 * applicationContext tests are appropriate here — both contracts
 * would never fire on this chunk by design.
 *
 * Mongoose models are mocked at the module boundary so the test
 * doesn't need a live Mongo. The mongoose `connection.readyState` is
 * pinned to 1 ("connected") so the repo's not-connected short-circuit
 * doesn't fire and the mocked Prompt / PromptVersion paths are hit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { withoutUntrustedRule } from './_untrustedRule.js'

const state = vi.hoisted(() => ({
  prompts: new Map<string, Record<string, unknown>>(),
  versions: new Map<string, Record<string, unknown>>(),
  promptByName: new Map<string, string>(),
}))

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: { ...actual.default, connection: { readyState: 1 } },
    connection: { readyState: 1 },
  }
})

vi.mock('@server/db/models/Prompt.js', () => ({
  Prompt: {
    findOne: (q: Record<string, unknown>) => ({
      lean: async () => {
        if (typeof q.name === 'string') {
          const id = state.promptByName.get(q.name)
          return id ? state.prompts.get(id) ?? null : null
        }
        return null
      },
    }),
  },
  PROMPT_TYPES: ['planner', 'generator', 'healer', 'analyzer', 'auditor', 'scanner'] as const,
}))

vi.mock('@server/db/models/PromptVersion.js', () => ({
  PromptVersion: {
    findById: (id: string) => ({
      lean: async () => state.versions.get(id) ?? null,
    }),
  },
}))

const {
  buildGeneratorJudgeSystemPrompt,
  DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT,
} = await import('@server/application/agents/auditor/stages/generator.prompt.js')
const { bustAllCache } = await import('@server/domain/prompts/promptRepository.js')

function seed(name: string, body: string): void {
  const versionId = `${name}-v1`
  const promptId = `${name}-prompt`
  state.versions.set(versionId, { _id: versionId, body, version: 1, promptId })
  state.prompts.set(promptId, { _id: promptId, name, activeVersionId: versionId, nextVersion: 2 })
  state.promptByName.set(name, promptId)
}

beforeEach(() => {
  state.prompts.clear()
  state.versions.clear()
  state.promptByName.clear()
  bustAllCache()
})

describe('auditor.generator.system — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildGeneratorJudgeSystemPrompt()
    // The body must equal the registered fallback verbatim. A
    // misregistered fallback (wrong name in registerPromptDefault)
    // would surface as "(empty)" / undefined here.
    expect(withoutUntrustedRule(out.body)).toBe(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT)
    // Sentinels from the locked rubric — if the fallback registration
    // is broken AND the constant is also corrupted, these still catch
    // the regression.
    expect(out.body).toMatch(/You are a strict reviewer of generated Playwright test scripts/)
    expect(out.body).toContain('score five quality dimensions on a uniform 0–4 scale')
    // Fallback metadata shape: version 0, versionId null. The
    // ActivePrompt contract — Phoenix attribute writers should handle
    // that case (e.g., stamp 'fallback' as the version label).
    expect(out.name).toBe('auditor.generator.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body verbatim once a version is active', async () => {
    seed('auditor.generator.system', 'OPERATOR EDIT — new auditor rubric body.')
    const out = await buildGeneratorJudgeSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe('OPERATOR EDIT — new auditor rubric body.')
    // The fallback's sentinel must NOT leak through.
    expect(out.body).not.toMatch(/You are a strict reviewer/)
    // Published metadata shape: version 1, versionId from the seeded
    // row. These are what the runner stamps on the agent span so a
    // Phoenix trace viewer can join from span → prompt version.
    expect(out.name).toBe('auditor.generator.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('auditor.generator.system-v1')
  })

  it('switches back to the published body after cache bust when a new version lands', async () => {
    // Cold start → fallback. Then operator publishes; cache must be
    // busted (mirrors publishVersion's behavior) before the next read
    // picks up the new body. This guards against a regression where
    // a stale in-process cache entry shadows a freshly-published
    // version on the next read.
    const initial = await buildGeneratorJudgeSystemPrompt()
    expect(withoutUntrustedRule(initial.body)).toBe(DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT)
    seed('auditor.generator.system', 'OPERATOR EDIT — second iteration.')
    bustAllCache()
    const updated = await buildGeneratorJudgeSystemPrompt()
    expect(withoutUntrustedRule(updated.body)).toBe('OPERATOR EDIT — second iteration.')
    expect(updated.version).toBe(1)
    expect(updated.versionId).toBe('auditor.generator.system-v1')
  })
})
