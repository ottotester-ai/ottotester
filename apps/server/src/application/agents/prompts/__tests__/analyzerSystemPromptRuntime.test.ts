/**
 * Integration test: the analyzer's TWO system prompts are fetched
 * from the promptRepo at runtime. The analyzer has two
 * distinct extraction modes — failure-side and generation-plan-side —
 * and each owns a separate Mongo row so operators can edit them
 * independently. Both share the same four contracts:
 *
 *   1. Fallback path: when nothing is published in Mongo, the body
 *      served equals the code-bundled fallback registered at module
 *      load. Misregistration (wrong name) would silently flip the
 *      runtime body to "(empty)" — this assertion fires loud.
 *
 *   2. Override path: when an operator publishes a new version, the
 *      next build call returns the operator's body. This is the whole
 *      point of runtime prompts — edits flow to the LLM without a deploy.
 *
 *   3. Application-context prefix preservation: when the variant
 *      carries a non-empty applicationContext, the rendered context
 *      block sits at the top of the composed body, before the
 *      operator-published (or fallback) body.
 *
 *   4. Agent-Prompt wrap + suppression suffix: when the variant has
 *      a non-empty Agent Prompt, the wrapper block is appended after
 *      the context prefix (and before the body), and the suppression
 *      directive is appended at the very end.
 *
 * Mongoose models are mocked at the module boundary so the test
 * doesn't need a live Mongo. The mongoose `connection.readyState` is
 * pinned to 1 ("connected") so the repo's not-connected short-circuit
 * doesn't fire and the mocked Prompt / PromptVersion paths are hit.
 *
 * Both chunks are exercised in the same file because they share the
 * same mock infrastructure and the cases are symmetric — duplicating
 * the boilerplate across two files would buy nothing.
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

const { buildAnalyzerSystemPrompt } = await import('@server/application/agents/prompts/analyzer.js')
const { buildGenerationPlanAnalysisSystemPrompt } = await import('@server/application/agents/prompts/generationPlanAnalysis.js')
const { bustAllCache } = await import('@server/domain/prompts/promptRepository.js')
const { analyzerSuppressionDirective } = await import('@server/application/agents/prompts/agentPrompt.js')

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

// ── analyzer.failure_extraction.system ────────────────────────────

describe('analyzer failure-extraction system prompt — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildAnalyzerSystemPrompt()
    // Sentinel from the registered fallback body. If the fallback is
    // misregistered (e.g. registered against the wrong name), this
    // assertion fires loud.
    expect(out.body).toMatch(/You are a Playwright Test Analyzer/)
    expect(out.body).toMatch(/extract actionable hints/i)
    // Fallback metadata shape: version 0, versionId null. The
    // ActivePrompt contract — "Phoenix attribute writers should handle
    // that case (e.g., stamp 'fallback' as the version label)."
    expect(out.name).toBe('analyzer.failure_extraction.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body once a version is active', async () => {
    seed('analyzer.failure_extraction.system', 'OPERATOR EDIT — analyze failures and emit hints.')
    const out = await buildAnalyzerSystemPrompt()
    // Operator body replaces the registered fallback for the editable
    // chunk. The reasoning-first directive still composes on
    // top — it's code-side, not operator-editable — so the published
    // body lands as a SUBSTRING after the directive rather than as
    // the entire body (before that directive, the contract was
    // full-string equality).
    expect(out.body).toContain('OPERATOR EDIT — analyze failures and emit hints.')
    // The fallback's sentinel must NOT leak through — operator-edited
    // body fully replaces the registered default's body chunk.
    expect(out.body).not.toMatch(/You are a Playwright Test Analyzer/)
    // Published metadata shape: version 1, versionId from the seeded row.
    // These are what the extractor's caller stamps on the agent span so
    // a Phoenix viewer can join from span → prompt version.
    expect(out.name).toBe('analyzer.failure_extraction.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('analyzer.failure_extraction.system-v1')
  })

  it('preserves the application-context prefix in front of the fetched body', async () => {
    seed('analyzer.failure_extraction.system', 'OPERATOR BODY')
    const out = await buildAnalyzerSystemPrompt({
      applicationDomain: 'trademark clearance',
      applicationUsageContext: 'Used by IP attorneys.',
    })
    expect(out.body.startsWith('# Application Context')).toBe(true)
    expect(out.body).toContain('trademark clearance')
    expect(out.body).toContain('OPERATOR BODY')
    // Context block comes BEFORE the operator body — same ordering
    // the legacy compiled-in builder produced.
    expect(out.body.indexOf('# Application Context')).toBeLessThan(out.body.indexOf('OPERATOR BODY'))
  })

  it('interpolates {{maxHintsPerTest}} into the fallback body using the env-resolved cap', async () => {
    // No env override → default cap 3 should appear in the rendered
    // body where the registered fallback's "Per-Test Hint Budget" block
    // references the token.
    const saved = process.env.ANALYZER_MAX_HINTS_PER_TEST
    delete process.env.ANALYZER_MAX_HINTS_PER_TEST
    try {
      const out = await buildAnalyzerSystemPrompt()
      // Token must be fully substituted — leaving `{{maxHintsPerTest}}`
      // as a literal in the prompt would ship a half-rendered template
      // to the LLM.
      expect(out.body).not.toContain('{{maxHintsPerTest}}')
      // Default cap appears verbatim in the "Per-Test Hint Budget" block.
      expect(out.body).toMatch(/at most 3 hints/i)
    } finally {
      if (saved === undefined) delete process.env.ANALYZER_MAX_HINTS_PER_TEST
      else process.env.ANALYZER_MAX_HINTS_PER_TEST = saved
    }
  })

  it('honors an ANALYZER_MAX_HINTS_PER_TEST override in the interpolated body', async () => {
    const saved = process.env.ANALYZER_MAX_HINTS_PER_TEST
    process.env.ANALYZER_MAX_HINTS_PER_TEST = '7'
    try {
      const out = await buildAnalyzerSystemPrompt()
      expect(out.body).toMatch(/at most 7 hints/i)
      // Confirm the default 3 doesn't accidentally co-appear (we'd
      // have a stale-interpolation bug if it did).
      expect(out.body).not.toMatch(/at most 3 hints/i)
    } finally {
      if (saved === undefined) delete process.env.ANALYZER_MAX_HINTS_PER_TEST
      else process.env.ANALYZER_MAX_HINTS_PER_TEST = saved
    }
  })

  it('serves the operator-published body unchanged when it omits the token (interpolate tolerates unused-tokens)', async () => {
    // An operator who removes the per-test cap reference from their
    // edit shouldn't break the build path — `interpolate` ignores
    // tokens passed in but not referenced. The post-extraction trim
    // remains the safety net.
    seed('analyzer.failure_extraction.system', 'OPERATOR EDIT — no token here.')
    const out = await buildAnalyzerSystemPrompt()
    expect(out.body).toContain('OPERATOR EDIT — no token here.')
    expect(out.body).not.toContain('{{')
  })

  it('wraps the body with the Agent-Prompt block + suppression suffix when agentPromptText is set', async () => {
    seed('analyzer.failure_extraction.system', 'OPERATOR BODY')
    const out = await buildAnalyzerSystemPrompt(undefined, 'Do not assert against social-login UI')
    // Wrapper block sits before the body, suppression suffix at the
    // very end. Same threading the pre-migration builder produced.
    expect(out.body).toContain(WRAPPER_LITERAL)
    expect(out.body).toContain('> Do not assert against social-login UI')
    expect(out.body).toContain(analyzerSuppressionDirective())
    const wrapperIdx = out.body.indexOf(WRAPPER_LITERAL)
    const bodyIdx = out.body.indexOf('OPERATOR BODY')
    const directiveIdx = out.body.indexOf(analyzerSuppressionDirective())
    expect(wrapperIdx).toBeGreaterThanOrEqual(0)
    expect(bodyIdx).toBeGreaterThan(wrapperIdx)
    expect(directiveIdx).toBeGreaterThan(bodyIdx)
  })

  // ── reasoning-first directive composition ───────────────────────
  it('composes the reasoning-first directive BEFORE the agent rubric (fallback body)', async () => {
    const out = await buildAnalyzerSystemPrompt()
    expect(out.body).toContain('Reasoning-first output discipline')
    // Directive sits before the registered fallback body's first
    // recognizable rubric heading. If a future edit re-orders the
    // composition, this fires.
    const directiveIdx = out.body.indexOf('Reasoning-first output discipline')
    const rubricIdx = out.body.indexOf('Categories of Hints')
    expect(directiveIdx).toBeGreaterThanOrEqual(0)
    expect(rubricIdx).toBeGreaterThanOrEqual(0)
    expect(directiveIdx).toBeLessThan(rubricIdx)
  })

  it('composes the reasoning-first directive even for operator-published bodies', async () => {
    seed('analyzer.failure_extraction.system', 'OPERATOR BODY')
    const out = await buildAnalyzerSystemPrompt()
    // Reasoning-first is code-side (not operator-editable) — it
    // composes on top of whatever the operator publishes.
    expect(out.body).toContain('Reasoning-first output discipline')
    expect(out.body).toContain('OPERATOR BODY')
    expect(out.body.indexOf('Reasoning-first output discipline'))
      .toBeLessThan(out.body.indexOf('OPERATOR BODY'))
  })

  // ── structured-extraction guidance in the fallback body ────────
  it('includes the structured-extraction discipline block + actionability bar in the fallback prompt', async () => {
    const out = await buildAnalyzerSystemPrompt()
    expect(out.body).toContain('Structured Extraction Discipline')
    expect(out.body).toContain('insight')
    expect(out.body).toContain('evidenceCitation')
    expect(out.body).toContain('generalizabilityScope')
    expect(out.body).toContain('antiPatternStructured')
    expect(out.body).toMatch(/Actionability bar/i)
  })
})

// ── analyzer.generation_plan_extraction.system ────────────────────

describe('analyzer generation-plan-extraction system prompt — runtime fetch via promptRepo', () => {
  it('returns the registered code-bundled fallback when nothing is published in Mongo', async () => {
    const out = await buildGenerationPlanAnalysisSystemPrompt()
    // Sentinel from the registered fallback body — distinct from the
    // failure-extraction body. If the registrations swapped names,
    // this would fail.
    expect(out.body).toMatch(/successful test generation runs/i)
    expect(out.body).toMatch(/verified items become positive hints/i)
    expect(out.name).toBe('analyzer.generation_plan_extraction.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })

  it('serves the operator-published body once a version is active', async () => {
    seed('analyzer.generation_plan_extraction.system', 'OPERATOR PLAN-EXTRACTION EDIT')
    const out = await buildGenerationPlanAnalysisSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe('OPERATOR PLAN-EXTRACTION EDIT')
    expect(out.body).not.toMatch(/successful test generation runs/i)
    expect(out.name).toBe('analyzer.generation_plan_extraction.system')
    expect(out.version).toBe(1)
    expect(out.versionId).toBe('analyzer.generation_plan_extraction.system-v1')
  })

  it('preserves the application-context prefix in front of the fetched body', async () => {
    seed('analyzer.generation_plan_extraction.system', 'OPERATOR PLAN BODY')
    const out = await buildGenerationPlanAnalysisSystemPrompt({
      applicationDomain: 'patent search',
      applicationUsageContext: 'attorneys filing patents',
    })
    expect(out.body.startsWith('# Application Context')).toBe(true)
    expect(out.body).toContain('patent search')
    expect(out.body).toContain('OPERATOR PLAN BODY')
    expect(out.body.indexOf('# Application Context')).toBeLessThan(out.body.indexOf('OPERATOR PLAN BODY'))
  })

  it('wraps the body with the Agent-Prompt block + suppression suffix when agentPromptText is set', async () => {
    seed('analyzer.generation_plan_extraction.system', 'OPERATOR PLAN BODY')
    const out = await buildGenerationPlanAnalysisSystemPrompt(undefined, 'Do not extract OAuth-related hints')
    expect(out.body).toContain(WRAPPER_LITERAL)
    expect(out.body).toContain('> Do not extract OAuth-related hints')
    expect(out.body).toContain(analyzerSuppressionDirective())
    const wrapperIdx = out.body.indexOf(WRAPPER_LITERAL)
    const bodyIdx = out.body.indexOf('OPERATOR PLAN BODY')
    const directiveIdx = out.body.indexOf(analyzerSuppressionDirective())
    expect(wrapperIdx).toBeGreaterThanOrEqual(0)
    expect(bodyIdx).toBeGreaterThan(wrapperIdx)
    expect(directiveIdx).toBeGreaterThan(bodyIdx)
  })
})
