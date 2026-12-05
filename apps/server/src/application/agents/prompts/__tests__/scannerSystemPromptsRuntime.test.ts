/**
 * Integration test: the scanner's THREE system prompts are fetched
 * from the promptRepo at runtime. The scanner makes
 * three distinct LLM calls (Call 1 no-search, Call 1 retry with
 * Tavily snippets, Call 2 usage-context) and each owns a separate
 * Mongo row so operators can edit them independently — the three-call
 * architecture is deliberate per `scanner.ts`'s module header (a
 * single multi-field JSON output diluted the usage-context's anti-UI
 * guards). All three chunks share the same three contracts:
 *
 *   1. Fallback path: when nothing is published in Mongo, the body
 *      served equals the code-bundled fallback registered at module
 *      load. Misregistration (wrong name) would silently flip the
 *      runtime body to "(empty)" — these assertions fire loud.
 *
 *   2. Override path: when an operator publishes a new version, the
 *      next build call returns the operator's body verbatim. This is
 *      the whole point of runtime prompts — edits flow to the LLM without a
 *      deploy.
 *
 *   3. Version metadata flow-through: the `ComposedPrompt` returned
 *      from the builder carries name / version / versionId so the
 *      runner can stamp them on the agent (sub)span for trace ↔
 *      prompt-version joins in Phoenix.
 *
 * All three chunks are tiny zero-token one-liners — no `{{...}}`
 * interpolation, no applicationContext prefix — so the per-chunk
 * suite is symmetric. Each is exercised in its own describe block to
 * make a misregistration fail with a chunk-scoped name in the test
 * output.
 *
 * Mongoose models are mocked at the module boundary so the test
 * doesn't need a live Mongo. The mongoose `connection.readyState` is
 * pinned to 1 ("connected") so the repo's not-connected short-circuit
 * doesn't fire and the mocked Prompt / PromptVersion paths are hit.
 *
 * All three chunks are exercised in the same file because they share
 * the same mock infrastructure and the cases are symmetric —
 * duplicating the boilerplate across three files would buy nothing.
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
  buildScannerClassifySystemPrompt,
  buildScannerClassifyWithSearchSystemPrompt,
  buildScannerUsageContextSystemPrompt,
} = await import('@server/application/agents/prompts/scanner.js')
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

// ── scanner.classify.system ────────────────────────────────────────

describe('scanner.classify.system — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildScannerClassifySystemPrompt()
    // Sentinel from the registered fallback body. If the fallback is
    // misregistered (e.g. registered against the wrong name), this
    // assertion fires loud.
    expect(withoutUntrustedRule(out.body)).toBe(
      'You are a web application classifier. Use the submitScan tool to return structured results.',
    )
    // Fallback metadata shape: version 0, versionId null. The
    // ActivePrompt contract — Phoenix attribute writers should handle
    // that case (e.g., stamp 'fallback' as the version label).
    expect(out.name).toBe('scanner.classify.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body once a version is active', async () => {
    seed('scanner.classify.system', 'OPERATOR EDIT — classify the app via submitScan.')
    const out = await buildScannerClassifySystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe('OPERATOR EDIT — classify the app via submitScan.')
    // Published metadata shape: version 1, versionId from the seeded
    // row. These are what the runner stamps on the per-call sub-span
    // (`scan-call-1`) so a Phoenix trace viewer can join from span →
    // prompt version.
    expect(out.name).toBe('scanner.classify.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('scanner.classify.system-v1')
  })

  it("does not leak the fallback's wording after an operator publishes", async () => {
    seed('scanner.classify.system', 'OPERATOR EDIT')
    const out = await buildScannerClassifySystemPrompt()
    // The fallback's distinctive phrase must NOT survive the override.
    expect(out.body).not.toMatch(/structured results/i)
  })
})

// ── scanner.classify_with_search.system ────────────────────────────

describe('scanner.classify_with_search.system — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildScannerClassifyWithSearchSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe(
      'You are a web application classifier. Use the submitScan tool to return structured results, grounded in the supplied search snippets.',
    )
    expect(out.name).toBe('scanner.classify_with_search.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body once a version is active', async () => {
    seed(
      'scanner.classify_with_search.system',
      'OPERATOR EDIT — classify with snippet grounding.',
    )
    const out = await buildScannerClassifyWithSearchSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe('OPERATOR EDIT — classify with snippet grounding.')
    expect(out.name).toBe('scanner.classify_with_search.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('scanner.classify_with_search.system-v1')
  })

  it('resolves independently from scanner.classify.system (different chunks → different active versions)', async () => {
    // Distinct rows for the two classify chunks: seeding only the
    // no-search variant must NOT bleed through to the with-search
    // variant. Guards against a regression where the two builders
    // accidentally share a Mongo row name.
    seed('scanner.classify.system', 'NO-SEARCH OPERATOR EDIT')
    const out = await buildScannerClassifyWithSearchSystemPrompt()
    expect(out.body).toMatch(/grounded in the supplied search snippets/)
    expect(out.body).not.toBe('NO-SEARCH OPERATOR EDIT')
  })
})

// ── scanner.usage_context.system ───────────────────────────────────

describe('scanner.usage_context.system — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildScannerUsageContextSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe(
      'You are an expert QA strategist and product analyst. Use the submitContext tool to return the usage-context prose.',
    )
    expect(out.name).toBe('scanner.usage_context.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body once a version is active', async () => {
    seed(
      'scanner.usage_context.system',
      'OPERATOR EDIT — emit the usage-context prose via submitContext.',
    )
    const out = await buildScannerUsageContextSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe('OPERATOR EDIT — emit the usage-context prose via submitContext.')
    expect(out.name).toBe('scanner.usage_context.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('scanner.usage_context.system-v1')
  })

  it('switches back to the published body after cache bust when a new version lands', async () => {
    // Cold start → fallback. Then operator publishes; cache must be
    // busted (mirrors publishVersion's behavior) before the next read
    // picks up the new body. Guards against a regression where a
    // stale in-process cache entry shadows a freshly-published
    // version on the next read.
    const initial = await buildScannerUsageContextSystemPrompt()
    expect(initial.body).toMatch(/expert QA strategist and product analyst/)
    seed('scanner.usage_context.system', 'OPERATOR EDIT — second iteration.')
    bustAllCache()
    const updated = await buildScannerUsageContextSystemPrompt()
    expect(withoutUntrustedRule(updated.body)).toBe('OPERATOR EDIT — second iteration.')
    expect(updated.version).toBe(1)
    expect(updated.versionId).toBe('scanner.usage_context.system-v1')
  })
})
