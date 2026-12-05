/**
 * Integration test: the planner's system prompt is fetched from the
 * promptRepo at runtime. Two contracts are load-bearing:
 *
 * 1. Fallback path: when nothing is published in Mongo, the body
 *    served equals the code-bundled fallback registered at module
 *    load. This is the safety net for fresh dev environments + Mongo
 *    outages — a misregistered fallback would silently flip the
 *    runtime body to "(empty)".
 *
 * 2. Override path: when an operator publishes a new version, the
 *    next `buildPlannerSystemPrompt` call returns the operator's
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

const { buildPlannerSystemPrompt } = await import('@server/application/agents/prompts/planner.js')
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

describe('planner system prompt — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildPlannerSystemPrompt(undefined, 'Chromium')
    // Sentinel from the registered fallback body. If the fallback is
    // misregistered (e.g. registered against the wrong name), this
    // assertion fires loud.
    expect(out.body).toMatch(/You are a senior tester planning Playwright tests/)
    expect(out.body).toContain('planner_setup_page({ project: "Chromium" })')
    // Fallback metadata shape: version 0, versionId null. The
    // ActivePrompt contract — "Phoenix attribute writers should handle
    // that case (e.g., stamp 'fallback' as the version label)."
    expect(out.name).toBe('planner.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('carries the rule that preserves concrete URL identifiers in plan steps', async () => {
    // Without this rule the model abstracts `/opportunity/<uuid>` to
    // generic phrases ("Navigate to the opportunity page"), which the
    // generator cannot turn into a runnable `page.goto(...)` — confirmed
    // in Phoenix on the simpler.grants.gov run where the literal URL was
    // present in the user prompt and the plan still stripped it. If a
    // future edit reshuffles the constraints section, this lock catches
    // the regression before it ships to production.
    const out = await buildPlannerSystemPrompt(undefined, 'Chromium')
    expect(out.body).toContain('Preserve concrete URL identifiers')
    expect(out.body).toMatch(/abstract a specific path identifier/i)
  })

  it('plans the next step\'s observable for a data-entry step, not a value_equals echo', async () => {
    // A `value_equals` on the field the step just filled restates the
    // input, so the planned assertion still holds when the app ignored the
    // entry entirely — and the generator, following the plan, then writes
    // an assertion that cannot catch it.
    const out = await buildPlannerSystemPrompt(undefined, 'Chromium')
    expect(out.body).toContain('For data-entry steps')
    expect(out.body).toMatch(/only restates the input/)
    // The clause is narrowed, not banned: it stays correct when the app
    // produces the value rather than the test typing it.
    expect(out.body).toMatch(/computes or reformats/)
    // A data-entry step can be the last step, and "the next step" is then
    // undefined. The planner carries the same fallback as the shared rule.
    expect(out.body).toMatch(/LAST step, plan its own post-state observable/)
  })

  it('serves the operator-published body once a version is active', async () => {
    seed('planner.system', 'OPERATOR EDIT — call {{setupPageInvocation}} once.')
    const out = await buildPlannerSystemPrompt(undefined, 'Firefox')
    // The shared browser-observability fragment is appended, so the
    // published body is contained, not the whole string.
    expect(out.body).toContain('OPERATOR EDIT — call planner_setup_page({ project: "Firefox" }) once.')
    // The fallback's sentinel must NOT leak through.
    expect(out.body).not.toMatch(/You are a senior tester/)
    // Published metadata shape: version 1, versionId from the seeded row.
    // These are what the runner stamps on the agent span so a Phoenix
    // trace viewer can join from span → prompt version.
    expect(out.name).toBe('planner.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('planner.system-v1')
  })

  it('threads projectName through the {{setupPageInvocation}} token in the published body', async () => {
    seed('planner.system', 'Setup: {{setupPageInvocation}}.')
    expect((await buildPlannerSystemPrompt(undefined, 'WebKit')).body)
      .toContain('Setup: planner_setup_page({ project: "WebKit" }).')
    bustAllCache()
    expect((await buildPlannerSystemPrompt(undefined, 'Chromium')).body)
      .toContain('Setup: planner_setup_page({ project: "Chromium" }).')
  })

  it('preserves the application-context prefix in front of the fetched body', async () => {
    seed('planner.system', 'OPERATOR BODY')
    const out = await buildPlannerSystemPrompt(
      {
        applicationSummary: 'A trademark search system.',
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
