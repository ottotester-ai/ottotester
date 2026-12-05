/**
 * Integration test: the generator's system prompt is fetched from the
 * promptRepo at runtime. Mirrors the planner runtime test
 * shape. Two contracts are load-bearing:
 *
 * 1. Fallback path: when nothing is published in Mongo, the body
 *    served equals the code-bundled fallback registered at module
 *    load. This is the safety net for fresh dev environments + Mongo
 *    outages — a misregistered fallback would silently flip the
 *    runtime body to "(empty)".
 *
 * 2. Override path: when an operator publishes a new version, the
 *    next `buildGeneratorSystemPrompt` call returns the operator's
 *    body interpolated with `{{setupPageInvocation}}`. This is the
 *    whole point of runtime prompts — edits flow to the LLM without a deploy.
 *
 * Mongoose models are mocked at the module boundary so the test
 * doesn't need a live Mongo. The mongoose `connection.readyState` is
 * pinned to 1 ("connected") so the repo's not-connected short-circuit
 * doesn't fire and the mocked Prompt / PromptVersion paths are hit.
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

const { buildGeneratorSystemPrompt } = await import('@server/application/agents/prompts/generator.js')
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

describe('generator system prompt — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildGeneratorSystemPrompt(undefined, 'Chromium')
    // Sentinel from the registered fallback body. If the fallback is
    // misregistered (e.g. registered against the wrong name), this
    // assertion fires loud.
    expect(out.body).toMatch(/You are a Playwright Test Generator/)
    expect(out.body).toContain('generator_setup_page({ plan: "<this test\'s steps>", project: "Chromium" })')
    // The fixture-spec guidance MUST require a durable authenticated
    // signal before saving storageState — and explicitly forbid saving on
    // an OAuth callback URL — or generated login fixtures snapshot the
    // logged-out mid-redirect state and every dependent test runs unauthed.
    expect(out.body).toContain('authenticated-ONLY element')
    // Both OAuth callback params are named (position-agnostic — `state`
    // is typically the SECOND param, `&state=`, not `?state=`).
    expect(out.body).toContain('code=')
    expect(out.body).toContain('state=')
    // Fallback metadata shape: version 0, versionId null. The
    // ActivePrompt contract — "Phoenix attribute writers should handle
    // that case (e.g., stamp 'fallback' as the version label)."
    expect(out.name).toBe('generator.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body once a version is active', async () => {
    seed('generator.system', 'OPERATOR EDIT — call {{setupPageInvocation}} to set up.')
    const out = await buildGeneratorSystemPrompt(undefined, 'Firefox')
    // Starts-with rather than equals: the shared Playwright
    // code rules are composed AFTER the body. The contract this test
    // guards is unchanged — the operator's body is served with its
    // token interpolated and nothing prepended.
    expect(out.body.startsWith('OPERATOR EDIT — call generator_setup_page({ plan: "<this test\'s steps>", project: "Firefox" }) to set up.')).toBe(true)
    // The fallback's sentinel must NOT leak through.
    expect(out.body).not.toMatch(/You are a Playwright Test Generator/)
    // Published metadata shape: version 1, versionId from the seeded row.
    // These are what the runner stamps on the agent span so a Phoenix
    // trace viewer can join from span → prompt version.
    expect(out.name).toBe('generator.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('generator.system-v1')
  })

  // A copy edited while the generator still held its own browser rules
  // uses three tokens that now point at the shared block. It must still
  // build, and so must going back to it after a newer edit.
  it('builds a copy that still uses the old browser-rule tokens, and a rollback to it', async () => {
    const old = 'Setup: {{setupPageInvocation}}.\n{{snapshotRule}}\nThen you {{assertAfterActionRule}}\n# Element References\n{{toolReplyRule}}'
    seed('generator.system', old)
    const first = (await buildGeneratorSystemPrompt(undefined, 'Chromium')).body
    expect(first).toContain('- **Snapshots:** see "When to take a snapshot" in "Using the browser tools" below.')
    expect(first).toContain('Then you must perform that action and see the resulting page')
    expect(first).toContain(`See "What each tool's reply shows" and "Refs and selectors" in "Using the browser tools" below.`)
    expect(first).toContain('## Using the browser tools')
    expect(first).not.toMatch(/\{\{/)
    bustAllCache()
    seed('generator.system', 'A newer edit: {{setupPageInvocation}}.')
    expect((await buildGeneratorSystemPrompt(undefined, 'Chromium')).body).toMatch(/^A newer edit/)
    bustAllCache()
    seed('generator.system', old)
    expect((await buildGeneratorSystemPrompt(undefined, 'Chromium')).body).toBe(first)
  })

  it('threads projectName through the {{setupPageInvocation}} token in the published body', async () => {
    seed('generator.system', 'Setup: {{setupPageInvocation}}.')
    // startsWith: the shared code-rules block follows the body.
    // What this test guards — the token resolves to the passed project
    // name, per call — is unaffected.
    expect((await buildGeneratorSystemPrompt(undefined, 'WebKit')).body)
      .toMatch(/^Setup: generator_setup_page\({ plan: "<this test's steps>", project: "WebKit" }\)\./)
    bustAllCache()
    expect((await buildGeneratorSystemPrompt(undefined, 'Chromium')).body)
      .toMatch(/^Setup: generator_setup_page\({ plan: "<this test's steps>", project: "Chromium" }\)\./)
    bustAllCache()
    expect((await buildGeneratorSystemPrompt(undefined, 'Firefox')).body)
      .toMatch(/^Setup: generator_setup_page\({ plan: "<this test's steps>", project: "Firefox" }\)\./)
  })

  it('preserves the application-context prefix in front of the fetched body', async () => {
    seed('generator.system', 'OPERATOR BODY')
    const out = await buildGeneratorSystemPrompt(
      {
        applicationDomain: 'trademark clearance',
        applicationUsageContext: 'Used by IP attorneys.',
      },
      'Chromium',
    )
    expect(out.body.startsWith('# Application Context')).toBe(true)
    expect(out.body).toContain('OPERATOR BODY')
    // Context block comes before the operator body.
    expect(out.body.indexOf('# Application Context')).toBeLessThan(out.body.indexOf('OPERATOR BODY'))
  })
})
