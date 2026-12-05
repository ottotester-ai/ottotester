/**
 * Integration test: the scanner's THREE user prompts are fetched
 * from the promptRepo at runtime. Mirrors the system-
 * prompt test next door — same mock infrastructure, same three
 * contracts per chunk:
 *
 *   1. Fallback path: when nothing is published in Mongo, the body
 *      served equals the code-bundled fallback registered at module
 *      load (with tokens substituted).
 *
 *   2. Override path: when an operator publishes a new version, the
 *      next build call returns the operator's body — the whole point
 *      of runtime prompts — edits flow to the LLM without a deploy.
 *
 *   3. Version metadata flow-through: the `ComposedPrompt` returned
 *      from the builder carries name / version / versionId so the
 *      runner can stamp them on the per-call sub-span via
 *      `recordPromptVersionOnActiveSpan(prompt, 'user')` for trace ↔
 *      prompt-version joins in Phoenix.
 *
 * Plus token interpolation per chunk and the retry composition
 * contract:
 *
 *   - `scanner.classify.user`: {{url}} + {{visibleText}}, with the
 *     `(empty — …)` fallback substituted code-side when visibleText
 *     is empty.
 *   - `scanner.classify_with_search.user`: ONLY the extra appended
 *     prose ({{snippets}} token, with `(no results)` fallback when
 *     the snippet array is empty). The retry builder composes the
 *     full body as `scanner.classify.user` + '\n\n' + extra so an
 *     operator editing the classify prompt sees the change ripple
 *     into the retry — proven by the composition test below.
 *   - `scanner.usage_context.user`: {{contextLines}} built code-side
 *     from the input dict (URL, domain, summary, optional page
 *     content lines).
 *
 * Mongoose models are mocked at the module boundary so the test
 * doesn't need a live Mongo. The mongoose `connection.readyState` is
 * pinned to 1 ("connected") so the repo's not-connected short-
 * circuit doesn't fire and the mocked Prompt / PromptVersion paths
 * are hit. Same mock shape the system-prompt test uses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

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
  buildScanLlmPrompt,
  buildScanLlmRetryPrompt,
  buildUsageContextLlmPrompt,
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

// ── scanner.classify.user ──────────────────────────────────────────

describe('scanner.classify.user — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published, with tokens substituted', async () => {
    const out = await buildScanLlmPrompt('https://example.com/app', 'Hello world page content.')
    // Sentinel phrases from the registered fallback body. Misregistration
    // (wrong name) would silently flip the body to '(empty)' — these
    // assertions fire loud.
    expect(out.body).toMatch(/applicationSummary/)
    expect(out.body).toMatch(/applicationDomain/)
    // Both tokens substituted.
    expect(out.body).toMatch(/URL: https:\/\/example\.com\/app/)
    expect(out.body).toMatch(/Hello world page content\./)
    // No literal {{...}} markers leaked through.
    expect(out.body).not.toMatch(/\{\{/)
    // Fallback metadata shape: version 0, versionId null. The
    // ActivePrompt contract — Phoenix attribute writers handle it
    // (e.g., stamp 'fallback' as the version label).
    expect(out.name).toBe('scanner.classify.user')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it("substitutes the '(empty — page content not extractable…)' fallback when visibleText is empty", async () => {
    const out = await buildScanLlmPrompt('https://example.com/app', '')
    expect(out.body).toMatch(/\(empty — page content not extractable from the initial HTML\)/)
    // The fallback string is substituted, NOT a literal `{{visibleText}}`.
    expect(out.body).not.toMatch(/\{\{visibleText\}\}/)
  })

  it('serves the operator-published body once a version is active, interpolating the same tokens', async () => {
    seed(
      'scanner.classify.user',
      'OPERATOR EDIT classify body. URL={{url}} visibleText={{visibleText}}',
    )
    const out = await buildScanLlmPrompt('https://x.test/', 'page')
    // The page's text arrives in the quoting format the shared rule names.
    expect(out.body).toBe('OPERATOR EDIT classify body. URL=https://x.test/ visibleText=<<<OUTSIDE TEXT: page text>>>\npage\n<<<END OUTSIDE TEXT: page text>>>')
    // Published metadata: version 1 + versionId from the seeded row.
    expect(out.name).toBe('scanner.classify.user')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('scanner.classify.user-v1')
  })

  it("does not leak the fallback's wording after an operator publishes", async () => {
    seed('scanner.classify.user', 'OPERATOR EDIT — url={{url}} text={{visibleText}}')
    const out = await buildScanLlmPrompt('https://x.test/', 'page')
    // Distinctive phrase from the fallback must NOT survive the override.
    expect(out.body).not.toMatch(/applicationSummary/)
  })
})

// ── scanner.classify_with_search.user ──────────────────────────────

describe('scanner.classify_with_search.user — runtime fetch + composition', () => {
  it('composes classify body + extra prose when nothing is published, with snippets interpolated', async () => {
    const results = [
      { title: 'Example App', url: 'https://example.com', snippet: 'A web application for testing.' },
      { title: 'Other Source', url: 'https://other.test', snippet: 'Another mention of the app.' },
    ]
    const out = await buildScanLlmRetryPrompt('https://example.com/', 'sparse SPA shell', results)
    // Classify base is present (proves DRY composition, not duplication).
    expect(out.body).toMatch(/applicationSummary/)
    expect(out.body).toMatch(/URL: https:\/\/example\.com\//)
    expect(out.body).toMatch(/sparse SPA shell/)
    // Extra retry prose is present.
    expect(out.body).toMatch(/first attempt to classify this app from page text alone was inconclusive/)
    // Snippets are formatted and interpolated.
    expect(out.body).toMatch(/1\. Example App \(https:\/\/example\.com\)/)
    expect(out.body).toMatch(/A web application for testing\./)
    expect(out.body).toMatch(/2\. Other Source/)
    // No literal {{...}} markers leaked.
    expect(out.body).not.toMatch(/\{\{/)
    // Concatenation order: classify body comes first, then '\n\n', then extra.
    const classifyIdx = out.body.indexOf('applicationSummary')
    const extraIdx = out.body.indexOf('first attempt to classify')
    expect(classifyIdx).toBeLessThan(extraIdx)
    // Metadata reflects the retry chunk (the primary one for this call).
    expect(out.name).toBe('scanner.classify_with_search.user')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it("substitutes '(no results)' for {{snippets}} when the search-result array is empty", async () => {
    const out = await buildScanLlmRetryPrompt('https://x.test/', 'page', [])
    expect(out.body).toMatch(/Search results:\n\(no results\)/)
    expect(out.body).not.toMatch(/\{\{snippets\}\}/)
  })

  it('serves the operator-published EXTRA prose once a version is active, still composed after classify', async () => {
    seed(
      'scanner.classify_with_search.user',
      'OPERATOR RETRY EDIT — snippets follow: {{snippets}}',
    )
    const results = [{ title: 'T', url: 'https://t.test', snippet: 'snip' }]
    const out = await buildScanLlmRetryPrompt('https://x.test/', 'page', results)
    // Classify base still present (operator only edited the retry chunk).
    expect(out.body).toMatch(/applicationSummary/)
    // Operator's retry text is present with snippets interpolated.
    expect(out.body).toMatch(/OPERATOR RETRY EDIT — snippets follow: <<<OUTSIDE TEXT: search results>>>\n1\. T \(https:\/\/t\.test\)\n {3}snip\n<<<END OUTSIDE TEXT: search results>>>/)
    // Old retry wording is gone.
    expect(out.body).not.toMatch(/first attempt to classify/)
    // Metadata reflects the retry chunk's published version.
    expect(out.name).toBe('scanner.classify_with_search.user')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('scanner.classify_with_search.user-v1')
  })

  it('flows operator edits to scanner.classify.user into the retry output (composition, not duplication)', async () => {
    // The whole point of holding only the extra prose in the retry
    // chunk: editing the classify prompt's body MUST affect both the
    // standalone classify call AND the retry call. If the retry held a
    // duplicated copy, operators would have to remember to edit both
    // rows in lockstep — a known footgun this composition avoids.
    seed(
      'scanner.classify.user',
      'OPERATOR CLASSIFY EDIT — url={{url}} text={{visibleText}}',
    )
    const out = await buildScanLlmRetryPrompt('https://x.test/', 'page', [
      { title: 'T', url: 'https://t.test', snippet: 'snip' },
    ])
    // Edited classify text shows up in the retry output.
    expect(out.body).toMatch(/OPERATOR CLASSIFY EDIT — url=https:\/\/x\.test\/ text=<<<OUTSIDE TEXT: page text>>>\npage\n/)
    // Default extra retry prose still appended (we only edited the
    // classify chunk, not the retry chunk).
    expect(out.body).toMatch(/first attempt to classify this app from page text alone was inconclusive/)
    // Old classify wording is gone.
    expect(out.body).not.toMatch(/applicationSummary/)
  })

  it('resolves the two chunks independently — only the published one switches', async () => {
    // Distinct Mongo rows: seeding only one chunk must NOT bleed
    // through to the other. Guards against a regression where the two
    // builders accidentally share a name.
    seed('scanner.classify.user', 'CLASSIFY-ONLY EDIT — {{url}} / {{visibleText}}')
    const out = await buildScanLlmRetryPrompt('https://x.test/', 'page', [])
    // Classify chunk is the edited body.
    expect(out.body).toMatch(/CLASSIFY-ONLY EDIT — https:\/\/x\.test\/ \/ <<<OUTSIDE TEXT: page text>>>\npage\n/)
    // Retry chunk is still the registered fallback.
    expect(out.body).toMatch(/first attempt to classify this app from page text alone was inconclusive/)
  })

  it('exposes BOTH chunk metadata on the ComposedPrompt — primary + additionalSources', async () => {
    // Multi-chunk composed prompts must surface every source so the
    // runner can stamp a Phoenix `prompt` event per chunk version.
    // Single-source builders leave `additionalSources` undefined; the
    // retry MUST populate it with the classify chunk's identifying
    // triple so a trace records both chunk versions that contributed.
    seed('scanner.classify.user', 'classify body — {{url}} {{visibleText}}')
    seed('scanner.classify_with_search.user', 'retry extra — {{snippets}}')
    const out = await buildScanLlmRetryPrompt('https://x.test/', 'p', [])

    // Primary (the retry chunk — semantically the operator-tuned
    // chunk for retry-specific behavior).
    expect(out.name).toBe('scanner.classify_with_search.user')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('scanner.classify_with_search.user-v1')

    // Secondary (the classify chunk — also contributed to body).
    expect(out.additionalSources).toBeDefined()
    expect(out.additionalSources).toHaveLength(1)
    expect(out.additionalSources?.[0]).toEqual({
      name: 'scanner.classify.user',
      version: 1,
      versionId: 'scanner.classify.user-v1',
    })
  })

  it('fallback path also exposes additionalSources (both chunks resolved from registered defaults)', async () => {
    // Even when neither chunk is published in Mongo, the additionalSources
    // contract holds — version 0 + versionId null for both, but the
    // primary + secondary triples are still both present so the runner
    // can stamp one event per source uniformly regardless of whether
    // an operator has published an override.
    const out = await buildScanLlmRetryPrompt('https://x.test/', 'p', [])
    expect(out.name).toBe('scanner.classify_with_search.user')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
    expect(out.additionalSources).toBeDefined()
    expect(out.additionalSources?.[0]).toEqual({
      name: 'scanner.classify.user',
      version: 0,
      versionId: null,
    })
  })
})

// ── scanner.usage_context.user ─────────────────────────────────────

describe('scanner.usage_context.user — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published, with contextLines substituted', async () => {
    const out = await buildUsageContextLlmPrompt({
      url: 'https://example.com/',
      applicationSummary: 'A grants management portal for state agencies.',
      applicationDomain: 'grant management system',
      cleanedText: 'Welcome to GrantsApp.',
    })
    // Sentinel phrase from the fallback.
    expect(out.body).toMatch(/expert QA strategist and product analyst/)
    // All four contextLines parts substituted.
    expect(out.body).toMatch(/- URL: https:\/\/example\.com\//)
    expect(out.body).toMatch(/<<<OUTSIDE TEXT: previous scan result>>>\nApplication domain: grant management system/)
    expect(out.body).toMatch(/Application summary: A grants management portal for state agencies\.\n<<<END OUTSIDE TEXT: previous scan result>>>/)
    expect(out.body).toMatch(/Page content \(truncated\):\n<<<OUTSIDE TEXT: page text>>>\nWelcome to GrantsApp\./)
    // No literal {{...}} markers leaked.
    expect(out.body).not.toMatch(/\{\{/)
    expect(out.name).toBe('scanner.usage_context.user')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('substitutes (unknown) / (none) fallbacks when domain / summary are empty, omits page-content block when cleanedText is absent', async () => {
    const out = await buildUsageContextLlmPrompt({
      url: 'https://x.test/',
      applicationSummary: '',
      applicationDomain: '',
    })
    expect(out.body).toMatch(/Application domain: \(unknown\)/)
    expect(out.body).toMatch(/Application summary: \(none\)/)
    // No page-content block when cleanedText is undefined.
    expect(out.body).not.toMatch(/Page content \(truncated\):/)
  })

  it('serves the operator-published body once a version is active, with contextLines interpolated', async () => {
    seed(
      'scanner.usage_context.user',
      'OPERATOR USAGE EDIT — context:\n{{contextLines}}\nend.',
    )
    const out = await buildUsageContextLlmPrompt({
      url: 'https://x.test/',
      applicationSummary: 'sum',
      applicationDomain: 'dom',
    })
    expect(out.body).toBe(
      'OPERATOR USAGE EDIT — context:\n- URL: https://x.test/\n<<<OUTSIDE TEXT: previous scan result>>>\nApplication domain: dom\nApplication summary: sum\n<<<END OUTSIDE TEXT: previous scan result>>>\nend.',
    )
    expect(out.name).toBe('scanner.usage_context.user')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('scanner.usage_context.user-v1')
  })

  it("does not leak the fallback's wording after an operator publishes", async () => {
    seed('scanner.usage_context.user', 'OPERATOR EDIT — {{contextLines}}')
    const out = await buildUsageContextLlmPrompt({
      url: 'https://x.test/',
      applicationSummary: '',
      applicationDomain: '',
    })
    // The fallback's distinctive phrase must NOT survive the override.
    expect(out.body).not.toMatch(/expert QA strategist/)
  })

  it('switches back to the published body after cache bust when a new version lands', async () => {
    // Cold start → fallback. Operator publishes; cache must be busted
    // (mirrors publishVersion's behavior) before the next read picks up
    // the new body. Same regression guard the system-prompt test uses.
    const initial = await buildUsageContextLlmPrompt({
      url: 'https://x.test/',
      applicationSummary: '',
      applicationDomain: '',
    })
    expect(initial.body).toMatch(/expert QA strategist/)
    seed('scanner.usage_context.user', 'OPERATOR EDIT — {{contextLines}}')
    bustAllCache()
    const updated = await buildUsageContextLlmPrompt({
      url: 'https://x.test/',
      applicationSummary: '',
      applicationDomain: '',
    })
    expect(updated.body).toMatch(/^OPERATOR EDIT — /)
    expect(updated.version).toBe(1)
    expect(updated.versionId).toBe('scanner.usage_context.user-v1')
  })
})
