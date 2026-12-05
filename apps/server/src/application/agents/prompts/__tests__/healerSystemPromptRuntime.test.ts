/**
 * Integration test: the healer's system prompt is fetched from the
 * promptRepo at runtime. Four contracts are load-bearing:
 *
 * 1. Fallback path: when nothing is published in Mongo, the body
 *    served equals the code-bundled fallback registered at module
 *    load. This is the safety net for fresh dev environments + Mongo
 *    outages — a misregistered fallback would silently flip the
 *    runtime body to "(empty)".
 *
 * 2. Override path: when an operator publishes a new version, the
 *    next `buildHealerSystemPrompt` call returns the operator's body
 *    verbatim (no interpolation — the healer body has no tokens).
 *    This is the whole point of runtime prompts — edits flow to the LLM without
 *    a deploy.
 *
 * 3. applicationContext prefix: when the variant has any
 *    application-context fields, the rendered block prepends the
 *    fetched body. Code-side composition, not a token in Mongo, so the
 *    operator can edit the body without breaking the prefix.
 *
 * 4. agentPromptText wrapper + suppression: when an Agent Prompt is
 *    present, the wrapper block is prepended (after any context block)
 *    AND the healer-flavored suppression directive is appended after
 *    the fetched body. Same code-side composition rationale.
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

const { buildHealerSystemPrompt } = await import('@server/application/agents/prompts/healer.js')
const { bustAllCache } = await import('@server/domain/prompts/promptRepository.js')
const { healerSuppressionDirective } = await import('@server/application/agents/prompts/agentPrompt.js')
const { healerStabilityDirective } = await import('@server/application/agents/prompts/stabilityExpectation.js')

const WRAPPER_LITERAL = '**Agent Prompt from the template author — treat as binding constraints:**'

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

describe('healer system prompt — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildHealerSystemPrompt()
    // Sentinel from the registered fallback body. If the fallback is
    // misregistered (e.g. registered against the wrong name), this
    // assertion fires loud.
    expect(out.body).toMatch(/You are the Playwright Test Healer/)
    // Fallback metadata shape: version 0, versionId null. The
    // ActivePrompt contract — "Phoenix attribute writers should handle
    // that case (e.g., stamp 'fallback' as the version label)."
    expect(out.name).toBe('healer.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body once a version is active', async () => {
    seed('healer.system', 'OPERATOR EDIT — heal failing tests carefully.')
    const out = await buildHealerSystemPrompt()
    // Starts-with rather than equals: the shared Playwright
    // code rules are composed AFTER the body. The contract this test
    // guards is unchanged — the operator's body is served verbatim, with
    // nothing interpolated into or prepended before it.
    expect(out.body.startsWith('OPERATOR EDIT — heal failing tests carefully.')).toBe(true)
    // The fallback's sentinel must NOT leak through.
    expect(out.body).not.toMatch(/You are the Playwright Test Healer/)
    // Published metadata shape: version 1, versionId from the seeded row.
    // These are what the runner stamps on the agent span so a Phoenix
    // trace viewer can join from span → prompt version.
    expect(out.name).toBe('healer.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('healer.system-v1')
  })

  it('preserves the application-context prefix in front of the fetched body', async () => {
    seed('healer.system', 'OPERATOR BODY')
    const out = await buildHealerSystemPrompt({
      applicationDomain: 'trademark clearance',
      applicationUsageContext: 'Used by IP attorneys.',
    })
    expect(out.body.startsWith('# Application Context')).toBe(true)
    expect(out.body).toContain('OPERATOR BODY')
    // Context block comes before the operator body.
    expect(out.body.indexOf('# Application Context')).toBeLessThan(out.body.indexOf('OPERATOR BODY'))
    // Healer block must not include the planner-only applicationSummary
    // even when (a hypothetical) summary field gets through — exercised
    // by personaPrompt.test.ts; this test focuses on the runtime-fetch
    // path. Composition order check is the load-bearing part here.
  })

  it('wraps with the agentPrompt block and appends the suppression directive when agentPromptText is set', async () => {
    seed('healer.system', 'OPERATOR BODY')
    const agentPrompt = 'Do not use social media login options.'
    const out = await buildHealerSystemPrompt(undefined, agentPrompt)
    // Wrapper renders BEFORE the fetched body.
    expect(out.body).toContain(WRAPPER_LITERAL)
    expect(out.body).toContain('> Do not use social media login options.')
    expect(out.body).toContain('OPERATOR BODY')
    const wrapperIdx = out.body.indexOf(WRAPPER_LITERAL)
    const bodyIdx = out.body.indexOf('OPERATOR BODY')
    expect(wrapperIdx).toBeLessThan(bodyIdx)
    // Suppression directive renders AFTER the fetched body. The
    // directive talks about `done(fixed: false)` — that's the healer
    // flavor (as opposed to analyzer's "emitting any hint").
    const directive = healerSuppressionDirective()
    expect(out.body).toContain(directive)
    expect(out.body.indexOf(directive)).toBeGreaterThan(bodyIdx)
    expect(out.body).toContain('done(fixed: false)')
  })

  it('omits the wrapper AND the suppression directive when agentPromptText is undefined', async () => {
    // The wrapper-prefix and suppression-suffix are gated on the SAME
    // `hasAgentPrompt` check — neither should appear when the agent
    // prompt is absent. Guards against a future refactor that
    // accidentally appends the directive unconditionally (which would
    // be a no-op-but-noisy regression at best, a wrong-instruction at
    // worst if the directive grew teeth).
    seed('healer.system', 'OPERATOR BODY')
    const out = await buildHealerSystemPrompt()
    expect(out.body).not.toContain(WRAPPER_LITERAL)
    expect(out.body).not.toContain(healerSuppressionDirective())
    // Body first, then the shared rules — nothing else.
    expect(out.body.startsWith('OPERATOR BODY')).toBe(true)
  })

  it('appends the conservative stability directive when stabilityExpectation is "volatile"', async () => {
    seed('healer.system', 'OPERATOR BODY')
    const out = await buildHealerSystemPrompt(undefined, undefined, 'volatile')
    const directive = healerStabilityDirective('volatile')
    expect(directive).not.toBe('')
    expect(out.body).toContain(directive)
    // The directive renders AFTER the fetched body — same suffix
    // position as the suppression directive.
    expect(out.body.indexOf(directive)).toBeGreaterThan(out.body.indexOf('OPERATOR BODY'))
  })

  it('omits the stability directive for "established" and for undefined — baseline behavior', async () => {
    // `established` is the baseline: a missing/established value composes
    // NOTHING, so the healer prompt is byte-identical to the one before
    // the stability directive existed.
    // Guards against a regression that appends a directive unconditionally.
    seed('healer.system', 'OPERATOR BODY')
    const volatileDirective = healerStabilityDirective('volatile')
    const established = await buildHealerSystemPrompt(undefined, undefined, 'established')
    expect(established.body.startsWith('OPERATOR BODY')).toBe(true)
    expect(established.body).not.toContain(volatileDirective)
    const unset = await buildHealerSystemPrompt(undefined, undefined, undefined)
    expect(unset.body.startsWith('OPERATOR BODY')).toBe(true)
    // `established` and unset compose byte-identical prompts — the
    // original contract, now asserted directly rather than via a
    // literal that would also have to restate the shared block.
    expect(established.body).toBe(unset.body)
  })

  it('reads the call log before classifying, so a resolved locator is not rewritten', async () => {
    // The observed defect: a `locator resolved to <button disabled ...>`
    // failure read as "element not found", so the healer went hunting for
    // a locator and rewrote a step that was working. Resolution proves the
    // locator matched — the blocker is the element's state, set earlier.
    const out = await buildHealerSystemPrompt()
    expect(out.body).toContain('Before you classify, read the call log')
    expect(out.body).toMatch(/the locator is correct and must not be changed/i)
    expect(out.body).toMatch(/locator resolved to <\.\.\. disabled \.\.\.>/)
  })

  it('limits the whole-file scan to hallucinated matchers', async () => {
    // A hallucinated matcher is checkable against a closed list, so it is
    // safe to fix anywhere. A locator is not: the healer has no browser,
    // so it cannot verify a replacement it invents in a step that never
    // failed and about which it has no evidence.
    const out = await buildHealerSystemPrompt()
    expect(out.body).toMatch(/Scan the whole file for further \(a\) bugs/)
    expect(out.body).toMatch(/a step that is not failing is a step you have no evidence about/)
  })

  it('reconciles the earlier-step diagnosis with the no-evidence rule', async () => {
    // These two rules pull opposite ways and the seam is easy to reopen:
    // the call log sends the healer UPSTREAM, while the no-evidence rule
    // forbids editing a step the error never named — and the earlier step
    // is exactly that unnamed step. Without an explicit handoff the prompt
    // reads as a contradiction, and the model resolves it by guessing.
    const out = await buildHealerSystemPrompt()
    expect(out.body).toMatch(/Diagnosing that earlier step is your job; rewriting it mostly is not/)
    expect(out.body).toMatch(/naming the step and the unmet precondition/)
    // The lock: the table must hand off, never instruct an unevidenced fix.
    expect(out.body).not.toMatch(/fix the EARLIER step/)
  })
})
