/**
 * HintExtractor — pure-function unit tests (ADR-0007).
 *
 * Locks the contract for the two stateless extraction methods:
 *   - `extractFromFailures` runs pattern-match first, then routes the
 *     unmatched residue through the LLM.
 *   - `extractFromHeals` skips pattern-match (no heal-side catalog)
 *     and sends every verified heal through the LLM.
 *   - LLM call failures degrade gracefully to `[]`, not thrown errors —
 *     a clean call returning zero hints stays a non-error path.
 *
 * `callLlm` is mocked at file scope — `vi.spyOn` against ESM
 * exports doesn't work in this codebase.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ACTIONABILITY_JUDGE_SYSTEM_PROMPT } from '@server/domain/hints/hintSpec.js'
import { DEFAULT_UNTRUSTED_TEXT } from '@server/application/agents/prompts/untrustedText.js'

const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
  fetchAnalyzerContextMock: vi.fn(),
}))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: hoisted.callLlmMock,
}))

// `extractFromFailures` calls
// `fetchHintsForAnalyzerContext` before building the user prompt. Mock
// it at file scope and default to `[]` so the existing test cases —
// which don't care about the analyzer-context block — see the
// prompt shape without that block. Tests that DO exercise it
// (`extractFromFailures > analyzer-context …`) override the mock per
// case via `mockResolvedValueOnce`.
//
// Why mock the helper and not `MongoHintRetriever` directly: the
// helper owns the env-knob resolution + query-string construction, so
// mocking it lets us assert end-to-end "prompt got the right block"
// without spinning real env state or duplicating the retriever
// instantiation in the test harness.
vi.mock('@server/domain/hints/analyzerContext.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/hints/analyzerContext.js')>(
    '@server/domain/hints/analyzerContext.js',
  )
  return {
    ...actual,
    fetchHintsForAnalyzerContext: hoisted.fetchAnalyzerContextMock,
  }
})

import { extractFromFailures, extractFromHeals, extractFromGenerationPlans, groupBySourceTest, ExtractorNoAnswerError } from '@server/domain/hints/extractor.js'
import type { FailureItem } from '@server/domain/hints/runtimeTracker.js'
import type { HealAttempt } from '@server/application/agents/healer.js'
import type { GeneratorAttempt } from '@server/application/agents/generator.js'
import type { Plan } from '@server/application/agents/plan.js'

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
  // Default the analyzer-context fetch to `[]` so tests that don't
  // care about it see the plain user-prompt shape. Per-test
  // overrides in the analyzer-context suite below stack on top via
  // `mockResolvedValueOnce` / `mockImplementationOnce`.
  hoisted.fetchAnalyzerContextMock.mockReset()
  hoisted.fetchAnalyzerContextMock.mockResolvedValue([])
  // Disable the actionability gate by default for the existing
  // test suite. The gate fires one judge `callLlm` per LLM-derived
  // candidate, which would invalidate the `toHaveBeenCalledTimes(1)`
  // assertions every existing test relies on. The dedicated gate +
  // retry suite (`extraction discipline > actionability gate + retry loop`)
  // re-enables it explicitly via per-test env writes.
  process.env.HINT_ACTIONABILITY_GATE_ENABLED = 'false'
})

afterEach(() => {
  delete process.env.HINT_ACTIONABILITY_GATE_ENABLED
})

/** Build a synthetic LLM result whose forced `done` toolCall returns
 * the supplied analyzer-shaped hints. Mirrors what `callLlm` returns
 * after AI SDK has parsed the tool args via the zod schema.
 *
 * Emissions optionally carry the structured fields. The
 * helper accepts the legacy `description` shape (back-compat with the
 * older tests) and synthesizes a `reasoning` field by default so
 * the AgentExecution-row write path has a value to record. Callers
 * who specifically want to test the "no reasoning emitted" path pass
 * `reasoning: null` explicitly. */
function llmReturns(
  hints: Array<{
    category: string
    description?: string
    insight?: string
    sourceTest: string
    antipattern?: string
    antiPatternStructured?: string
    element?: string
    selector?: string
    evidenceCitation?: Record<string, number | string>
    generalizabilityScope?: string
  }>,
  options: { reasoning?: string | null } = {},
) {
  // Default `reasoning` to a short non-empty string so the
  // AgentExecution-row capture path has something to record. Tests
  // that explicitly want "no reasoning" pass `reasoning: null`.
  const reasoning =
    options.reasoning === null
      ? undefined
      : (options.reasoning ?? 'Brief test reasoning string.')
  return {
    toolCalls: [
      {
        toolName: 'done',
        args: {
          ...(reasoning !== undefined ? { reasoning } : {}),
          hints,
          summary: 'test',
        },
      },
    ],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

describe('extractFromFailures', () => {
  // `kind: 'gen-hints'` mirrors the mid-run generator call site
  // It seeds the AI SDK telemetry label
  // `agent:extractor:gen-hints` — asserted directly on the mocked
  // callLlm options below. `config` carries the resolved model
  // + temperature the production caller would pass — the unit tests
  // here use a fixed stub so they don't depend on env state.
  const baseContext = {
    appName: 'TestApp',
    // variantId is required on `ExtractionContext` so
    // the analyzer-context retrieval has a scope to query against.
    // The tests in this file mock `MongoHintRetriever.query` to return
    // `[]` (see file-scope vi.mock below) so the value here is
    // load-bearing only as a string the mock can inspect, not as a
    // foreign key against any real Mongo collection.
    variantId: 'v-test',
    orgId: 'org-test',
    kind: 'gen-hints' as const,
    config: { model: 'openai:gpt-4o-mini', modelSource: 'per-agent-env' as const, temperatureSource: 'unset' as const },
  }

  it('returns empty result when given no failures and does not call the LLM', async () => {
    const result = await extractFromFailures([], baseContext)
    expect(result.candidates).toEqual([])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('routes pattern-matched failures through the matcher and skips the LLM for those', async () => {
    // Both failures match patternMatcher rules — the LLM should never
    // see them. (See patternMatcher.ts for the catalog.) Categories
    // are mapped through `PATTERN_CATEGORY_MAP` in the extractor to
    // `syntax` is its own category; it used to collapse
    // onto `structure`, which made it indistinguishable from the generic
    // advice that category had filled with.
    // Pattern-matched candidates inherit their source test from the
    // originating `FailureItem.testName`.
    const failures: FailureItem[] = [
      { phase: 'generation', error: "Unexpected token 'const'", testName: 'login' },
      { phase: 'execution', error: 'Timeout 30000ms exceeded', testName: 'checkout' },
    ]

    const result = await extractFromFailures(failures, baseContext)
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(result.candidates.length).toBe(2)
    expect(result.candidates[0].candidate.category).toBe('syntax')
    expect(result.candidates[1].candidate.category).toBe('timing')
    expect(result.candidates[0].candidate.pattern).toBeTruthy()
    // Per-test provenance lifts to the wrapper so callers can group
    // before calling `upsertHints`.
    expect(result.candidates[0].sourceTestName).toBe('login')
    expect(result.candidates[1].sourceTestName).toBe('checkout')
  })

  it('routes non-pattern-matched failures through the LLM and merges results', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(
      llmReturns([
        {
          category: 'selector',
          description: 'Use getByRole over CSS selectors',
          sourceTest: 'login',
          element: 'login button',
          selector: 'getByRole("button", { name: "Log in" })',
        },
      ]),
    )

    const failures: FailureItem[] = [
      // Pattern match — bypasses the LLM. Category is `syntax`.
      { phase: 'generation', error: "Unexpected token 'const'" },
      // Novel — goes to LLM.
      { phase: 'execution', error: 'Some unique-shape failure that never matches a regex', testName: 'login' },
    ]
    const result = await extractFromFailures(failures, baseContext)

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    // Two candidates: one pattern + one LLM.
    expect(result.candidates).toHaveLength(2)
    expect(result.candidates.some(c => c.candidate.category === 'syntax')).toBe(true)
    expect(result.candidates.some(c => c.candidate.category === 'selector' && c.candidate.element === 'login button')).toBe(true)
    // The LLM-derived candidate carries the analyzer's `sourceTest`
    // through to the wrapper.
    const llmDerived = result.candidates.find(c => c.candidate.category === 'selector')
    expect(llmDerived?.sourceTestName).toBe('login')
  })

  it('passes the analyzer system prompt (not the heal-analysis prompt) for failure-side calls', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    await extractFromFailures(
      [{ phase: 'execution', error: 'novel failure with no pattern match' }],
      baseContext,
    )
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    const call = hoisted.callLlmMock.mock.calls[0][0]
    // Failure-side prompt uses the analyzer rubric — distinct from the
    // heal-side rubric, which talks about "successful test fixes".
    expect(call.systemPrompt).toContain('Playwright Test Analyzer')
    expect(call.systemPrompt).not.toContain('successful test fixes')
    // AI SDK telemetry label is composed from `context.kind`
    // (`gen-hints` for the mid-run generator call site, which the
    // baseContext mocks here) — failure-vs-heal internal function
    // choice no longer leaks into the label.
    expect(call.agent).toBe('agent:extractor:gen-hints')
    expect(call.toolChoice).toEqual({ toolName: 'done' })
  })

  it('returns empty candidates when the LLM throws (degrades gracefully)', async () => {
    const exploded = new Error('LLM exploded')
    hoisted.callLlmMock.mockRejectedValueOnce(exploded)
    const logs: string[] = []
    const result = await extractFromFailures(
      [{ phase: 'execution', error: 'novel failure' }],
      { ...baseContext, log: (_level: string, msg: string) => { logs.push(msg) } },
    )
    expect(result.candidates).toEqual([])
    // Handed back for the caller's fixed line; the supplier's words aren't logged.
    expect(result.failedWith).toBe(exploded)
    expect(logs.join('\n')).not.toContain('LLM exploded')
  })

  it('returns empty candidates when the LLM returns no done tool call', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })
    const result = await extractFromFailures(
      [{ phase: 'execution', error: 'novel failure' }],
      baseContext,
    )
    expect(result.candidates).toEqual([])
    // Handed back like a failed call, so learning says it didn't run.
    expect(result.failedWith).toBeInstanceOf(ExtractorNoAnswerError)
  })

  // Pre-extraction analyzer-context wiring.
  //
  // `fetchHintsForAnalyzerContext` is mocked at file scope (see
  // hoisted.fetchAnalyzerContextMock); the production resolver / env
  // knobs are exercised in `analyzerContext.test.ts`. The tests here
  // verify the extractor's wiring: when does it call the helper, what
  // does it pass, and does the returned hint set make it into the user
  // prompt with the load-bearing "do not restate" framing.
  describe('analyzer-context', () => {
    it('renders the existing-hints block in the user prompt when retrieval returns hints', async () => {
      hoisted.fetchAnalyzerContextMock.mockResolvedValueOnce([
        { category: 'selector', pattern: 'prefer getByRole("button") over getByText for buttons' },
        { category: 'timing', pattern: 'wait for navigation before asserting URL changes' },
        { category: 'assertion', element: 'transactions table', pattern: 'use toHaveCount over toBeVisible for grids' },
      ])
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))

      await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      // Load-bearing block header — the analyzer self-filter only fires
      // when the LLM reads this section, so the phrasing is contract.
      expect(call.userPrompt).toContain('Existing hints for this variant — do not restate:')
      expect(call.userPrompt).toContain('[selector] prefer getByRole')
      expect(call.userPrompt).toContain('[timing] wait for navigation')
      expect(call.userPrompt).toContain('[assertion] use toHaveCount')
      // Load-bearing instruction — weaker phrasing regressed in early
      // local tests. If a future edit softens this, the tests catch it
      // before it ships.
      expect(call.userPrompt).toMatch(/Only emit a hint when your insight is genuinely novel/i)
    })

    it('omits the existing-hints block when retrieval returns []', async () => {
      hoisted.fetchAnalyzerContextMock.mockResolvedValueOnce([])
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))

      await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure' }],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      // Prompt is byte-for-byte identical to its shape without the block —
      // header missing, no "do not restate" instruction. Empty corpus
      // (or kill switch off, or retriever failure — all return []) all
      // collapse to this same fallback.
      expect(call.userPrompt).not.toContain('do not restate')
      expect(call.userPrompt).not.toContain('Existing hints')
    })

    it('skips analyzer-context retrieval when all failures are pattern-matched (no LLM-bound work)', async () => {
      // Both failures match the pattern catalog → llmInput.length === 0
      // → the function returns early without building a prompt. The
      // analyzer-context fetch is wasteful in that case (no prompt to
      // economize on, no LLM call to bound the token spend of) so the
      // extractor short-circuits BEFORE calling the helper.
      const result = await extractFromFailures(
        [
          { phase: 'generation', error: "Unexpected token 'const'" },
          { phase: 'execution', error: 'Timeout 30000ms exceeded' },
        ],
        baseContext,
      )
      expect(result.candidates.length).toBe(2)
      expect(hoisted.callLlmMock).not.toHaveBeenCalled()
      expect(hoisted.fetchAnalyzerContextMock).not.toHaveBeenCalled()
    })

    it('passes only the LLM-bound failures (not pattern-matched ones) and the variantId to the retrieval helper', async () => {
      hoisted.fetchAnalyzerContextMock.mockResolvedValueOnce([])
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))

      await extractFromFailures(
        [
          // Pattern-matched — bypasses LLM, should be excluded from the
          // retrieval query (it never reaches the LLM, no token spend
          // to economize on for this one).
          { phase: 'generation', error: "Unexpected token 'const'", testName: 'login' },
          // Novel — goes to LLM, included in the retrieval query.
          { phase: 'execution', error: 'Some unique-shape failure that never matches a regex', testName: 'checkout' },
        ],
        baseContext,
      )
      expect(hoisted.fetchAnalyzerContextMock).toHaveBeenCalledTimes(1)
      const args = hoisted.fetchAnalyzerContextMock.mock.calls[0][0]
      expect(args.variantId).toBe('v-test')
      // The pattern-matched failure ("Unexpected token") should NOT be
      // in the failure batch passed to retrieval. The novel one should.
      expect(args.failures).toHaveLength(1)
      expect(args.failures[0].error).toContain('unique-shape failure')
      expect(args.failures[0].testName).toBe('checkout')
    })

    it('still produces a usable prompt when retrieval returns empty (graceful degradation seam)', async () => {
      // The helper's contract is to swallow its own retrieval errors
      // and return `[]` — the swallow itself is tested directly in
      // `analyzerContext.test.ts`. From the extractor's seat the
      // observable shape of "retrieval failed" is identical to "corpus
      // had nothing relevant": both arrive as `[]`. This test pins the
      // extractor's downstream behavior against that shape — when the
      // helper hands back `[]`, the extractor still builds the prompt
      // (sans "do not restate" block) and calls the LLM. That's the
      // load-bearing guarantee: a fragile embedding API must not break
      // hint extraction.
      hoisted.fetchAnalyzerContextMock.mockResolvedValueOnce([])
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))

      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure' }],
        baseContext,
      )
      expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
      const call = hoisted.callLlmMock.mock.calls[0][0]
      // Confirms the no-block fallback rendered correctly (no header,
      // no "do not restate" instruction) — same shape as the
      // prompt without analyzer context.
      expect(call.userPrompt).not.toContain('do not restate')
      expect(result.candidates).toEqual([])
    })
  })

  // Richer analyzer input. Three orthogonal pieces feed into
  // the user prompt + LLM call:
  //   • sibling-failure correlation (computed inside the extractor over
  //     the drained batch),
  //   • trace neighborhood (loaded upstream by `loadFailureGrounding`
  //     and arrives on `FailureItem.traceNeighborhood`),
  //   • failure screenshot (loaded upstream by `loadFailureGrounding`
  //     and arrives on `FailureItem.screenshot`; threaded into
  //     `callLlm` as `userImageAttachments`).
  //
  // These tests lock the extractor's wiring discipline — that each
  // piece reaches the prompt / call site when present, and that
  // absence doesn't change the plain call shape.
  describe('richer input', () => {
    it('renders sibling-correlation block in user prompt when batch has same-fingerprint failures', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      const failures: FailureItem[] = [
        { phase: 'execution', error: 'Element ambiguous: resolved to 7 elements', testName: 'test-focal', file: 'tests/search/focal.spec.ts' },
        { phase: 'execution', error: 'Element ambiguous: resolved to 12 elements', testName: 'test-s1', file: 'tests/search/s1.spec.ts' },
        { phase: 'execution', error: 'Element ambiguous: resolved to 3 elements', testName: 'test-s2', file: 'tests/search/s2.spec.ts' },
      ]
      await extractFromFailures(failures, baseContext)
      expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
      const call = hoisted.callLlmMock.mock.calls[0][0]
      expect(call.userPrompt).toContain('Sibling failures in this run')
      // At least one focal sees 2 siblings; siblings see each other
      // (1 sibling each → both render the block too).
      expect(call.userPrompt).toMatch(/Sibling failures in this run.*2 other tests/)
      expect(call.userPrompt).toContain('tests/search')
    })

    it('does not render sibling block when failure is unique', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      await extractFromFailures(
        [{ phase: 'execution', error: 'Unique error nobody else hit', testName: 'lone-test' }],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      expect(call.userPrompt).not.toContain('Sibling failures in this run')
    })

    it('respects ANALYZER_SIBLINGS_ENABLED=false', async () => {
      const saved = process.env.ANALYZER_SIBLINGS_ENABLED
      process.env.ANALYZER_SIBLINGS_ENABLED = 'false'
      try {
        hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
        await extractFromFailures(
          [
            { phase: 'execution', error: 'Same error', testName: 'a' },
            { phase: 'execution', error: 'Same error', testName: 'b' },
            { phase: 'execution', error: 'Same error', testName: 'c' },
          ],
          baseContext,
        )
        const call = hoisted.callLlmMock.mock.calls[0][0]
        expect(call.userPrompt).not.toContain('Sibling failures in this run')
      } finally {
        if (saved === undefined) delete process.env.ANALYZER_SIBLINGS_ENABLED
        else process.env.ANALYZER_SIBLINGS_ENABLED = saved
      }
    })

    it('renders the trace-neighborhood block when failure carries traceNeighborhood', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      await extractFromFailures(
        [
          {
            phase: 'execution',
            error: 'novel failure with trace',
            testName: 'with-trace',
            traceNeighborhood: [
              { action: 'Page.goto', arg: 'https://x', timestampMs: -2000 },
              { action: 'Locator.click', selector: 'button.search', timestampMs: -1000 },
            ],
          },
        ],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      expect(call.userPrompt).toContain('Actions leading up to failure')
      expect(call.userPrompt).toContain('Page.goto')
      expect(call.userPrompt).toContain('Locator.click')
      // Footer anchor lands on its own line, NOT tagged to the last
      // returned action (which itself preceded the failure).
      expect(call.userPrompt).toContain('↑ failed immediately after the last action above')
    })

    it('renders the network-log block when failure carries networkLog (pass-through regression)', async () => {
      // Regression test for the pass-through wiring on
      // `extractor.ts:580` — the line that copies `f.networkLog`
      // onto the prompt-context object. A review once
      // caught that the same gap existed for `consoleLog` (no
      // pass-through, no test), so retro-locking the network log's
      // wiring here closes the symmetry. Without this test, a
      // future refactor could drop the line and only manual
      // testing would surface it.
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      await extractFromFailures(
        [
          {
            phase: 'execution',
            error: 'novel failure with network log',
            testName: 'with-network',
            networkLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                { method: 'GET', url: '/api/items', status: 500, durationMs: 89, relativeMs: -400, pending: false },
              ],
            },
          },
        ],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      expect(call.userPrompt).toContain('Network activity around failure')
      expect(call.userPrompt).toContain('/api/items')
      expect(call.userPrompt).toContain('500')
    })

    it('renders the console-log block when failure carries consoleLog', async () => {
      // The load-bearing wiring test for the console log — proves the
      // `FailureItem → prompt-context` pass-through carries
      // `consoleLog` through. Without `extractor.ts`'s
      // `...(f.consoleLog ? { consoleLog: f.consoleLog } : {})`
      // line the block never renders in production even though
      // the analyzer prompt builder's own unit tests cover the
      // render correctly. A review once caught
      // exactly this gap.
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      await extractFromFailures(
        [
          {
            phase: 'execution',
            error: 'novel failure with console log',
            testName: 'with-console',
            consoleLog: {
              isGap: false,
              gapWindowSeconds: 3,
              entries: [
                {
                  kind: 'pageError',
                  errorName: 'TypeError',
                  message: 'Cannot read properties of null',
                  source: 'app.js:42',
                  relativeMs: -200,
                },
                {
                  kind: 'console-warn',
                  message: 'Deprecated API usage',
                  relativeMs: -500,
                },
              ],
            },
          },
        ],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      expect(call.userPrompt).toContain('Console activity around failure')
      expect(call.userPrompt).toContain('TypeError: Cannot read properties of null')
      expect(call.userPrompt).toContain('Deprecated API usage')
    })

    it('renders the console-log gap one-liner alone when isGap is true and entries empty', async () => {
      // Companion to the test above — exercises the gap-only variant
      // through the same pass-through path. Pins that the `isGap`
      // case is just as load-bearing as the entries case.
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      await extractFromFailures(
        [
          {
            phase: 'execution',
            error: 'quiet failure',
            testName: 'with-console-gap',
            consoleLog: { isGap: true, gapWindowSeconds: 3, entries: [] },
          },
        ],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      expect(call.userPrompt).toMatch(/Console:.*no error\/warning output in the 3s before failure/)
    })

    it('attaches screenshot bytes as image content when failure carries a screenshot', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      await extractFromFailures(
        [
          {
            phase: 'execution',
            error: 'novel failure with screenshot',
            testName: 'with-screenshot',
            screenshot: { bytes: Buffer.from('pngdata'), mediaType: 'image/png' },
          },
        ],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      expect(call.userImageAttachments).toBeDefined()
      expect(call.userImageAttachments).toHaveLength(1)
      expect(call.userImageAttachments[0].mediaType).toBe('image/png')
      expect(call.userImageAttachments[0].image.toString('utf-8')).toBe('pngdata')
      // Text prompt notes the attachment so the analyzer reasons about
      // visual evidence existing even on the text rendering.
      expect(call.userPrompt).toContain('Failure screenshot')
    })

    it('does NOT attach userImageAttachments when no failure has a screenshot', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure no screenshot', testName: 'plain' }],
        baseContext,
      )
      const call = hoisted.callLlmMock.mock.calls[0][0]
      // Either undefined or absent — both signal "no multimodal route".
      expect(call.userImageAttachments).toBeUndefined()
      expect(call.userPrompt).not.toContain('Failure screenshot')
    })
  })

  // Per-test analyzer hint emission cap. The prompt-level
  // instruction is exercised in the analyzer prompt suite; this suite
  // pins the post-extraction trim's wiring inside `extractFromFailures`:
  // LLM output gets trimmed before the merge with pattern-matched
  // candidates, env override is respected, pattern-matched candidates
  // bypass the cap entirely.
  describe('per-test hint cap', () => {
    let savedCap: string | undefined
    beforeEach(() => {
      savedCap = process.env.ANALYZER_MAX_HINTS_PER_TEST
      delete process.env.ANALYZER_MAX_HINTS_PER_TEST
    })
    afterEach(() => {
      if (savedCap === undefined) delete process.env.ANALYZER_MAX_HINTS_PER_TEST
      else process.env.ANALYZER_MAX_HINTS_PER_TEST = savedCap
    })

    it('trims a single test\'s LLM output to the default cap (3) and drops the rest silently', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns([
          { category: 'selector', description: 'h-1', sourceTest: 'login' },
          { category: 'selector', description: 'h-2', sourceTest: 'login' },
          { category: 'selector', description: 'h-3', sourceTest: 'login' },
          { category: 'selector', description: 'h-4', sourceTest: 'login' },
          { category: 'selector', description: 'h-5', sourceTest: 'login' },
        ]),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      expect(result.candidates).toHaveLength(3)
      // Within-trim ordering preserved — the first 3 in emit order
      // survive (analyzer's emit order = priority order).
      expect(result.candidates.map(r => r.candidate.pattern)).toEqual(['h-1', 'h-2', 'h-3'])
    })

    it('trims each test independently in a multi-test batch (3 tests × 5 hints → 9 final)', async () => {
      const hints = (test: string) =>
        Array.from({ length: 5 }, (_, i) => ({
          category: 'selector',
          description: `${test}-${i + 1}`,
          sourceTest: test,
        }))
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns([...hints('login'), ...hints('checkout'), ...hints('search')]),
      )
      const result = await extractFromFailures(
        [
          { phase: 'execution', error: 'novel-1', testName: 'login' },
          { phase: 'execution', error: 'novel-2', testName: 'checkout' },
          { phase: 'execution', error: 'novel-3', testName: 'search' },
        ],
        baseContext,
      )
      expect(result.candidates).toHaveLength(9)
      const byTest = (name: string) => result.candidates.filter(r => r.sourceTestName === name)
      expect(byTest('login')).toHaveLength(3)
      expect(byTest('checkout')).toHaveLength(3)
      expect(byTest('search')).toHaveLength(3)
    })

    it('passes both hints through unchanged when the test emits fewer than the cap', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns([
          { category: 'selector', description: 'only-1', sourceTest: 'login' },
          { category: 'timing', description: 'only-2', sourceTest: 'login' },
        ]),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel', testName: 'login' }],
        baseContext,
      )
      expect(result.candidates).toHaveLength(2)
    })

    it('respects ANALYZER_MAX_HINTS_PER_TEST=5 — cap floats up to the override', async () => {
      process.env.ANALYZER_MAX_HINTS_PER_TEST = '5'
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns(
          Array.from({ length: 7 }, (_, i) => ({
            category: 'selector',
            description: `h-${i + 1}`,
            sourceTest: 'login',
          })),
        ),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel', testName: 'login' }],
        baseContext,
      )
      // Cap raised to 5 → only the trailing 2 get dropped.
      expect(result.candidates).toHaveLength(5)
    })

    it('out-of-range ANALYZER_MAX_HINTS_PER_TEST falls back to default 3 (operator-misconfig guard)', async () => {
      process.env.ANALYZER_MAX_HINTS_PER_TEST = '100'  // > sanity cap of 20
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns(
          Array.from({ length: 5 }, (_, i) => ({
            category: 'selector',
            description: `h-${i + 1}`,
            sourceTest: 'login',
          })),
        ),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel', testName: 'login' }],
        baseContext,
      )
      // Fallback to 3 — the misconfigured env doesn't quietly disable
      // the cap.
      expect(result.candidates).toHaveLength(3)
    })

    it('applies the cap to catalog candidates as well as LLM output', async () => {
      // The catalog used to bypass the cap: its candidates were merged
      // into the result at the `return`, past the trim and past the
      // gate. Every producer now goes through one finalize step, so
      // the cap now applies to the COMBINED set for a test, not to each
      // producer separately — the contract is 3 per test, not 3 each.
      // Catalog candidates are concatenated first, so a curated rule
      // takes the slot over an LLM emission.
      //
      // The catalog is still exempt from the JUDGE — a dozen hand-
      // written strings do not need an LLM verdict each time one
      // matches — and that exemption is asserted separately.
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns(
          Array.from({ length: 5 }, (_, i) => ({
            category: 'selector',
            description: `llm-${i + 1}`,
            sourceTest: 'login',
          })),
        ),
      )
      const result = await extractFromFailures(
        [
          // Each of these matches the "Timeout 30000ms exceeded" pattern
          // (see patternMatcher.ts) → pattern candidate, bypasses LLM.
          { phase: 'execution', error: 'Timeout 30000ms exceeded', testName: 'login' },
          { phase: 'execution', error: 'Timeout 30000ms exceeded', testName: 'login' },
          { phase: 'execution', error: 'Timeout 30000ms exceeded', testName: 'login' },
          { phase: 'execution', error: 'Timeout 30000ms exceeded', testName: 'login' },
          { phase: 'execution', error: 'Timeout 30000ms exceeded', testName: 'login' },
          // Novel → goes to LLM → trimmed.
          { phase: 'execution', error: 'novel-shape failure', testName: 'login' },
        ],
        baseContext,
      )
      // 3 for the test, total, across both producers.
      expect(result.candidates).toHaveLength(3)
      // The catalog took all three: it is concatenated first and there
      // were five of them, so no LLM emission reached a slot.
      const patternMatched = result.candidates.filter(r => r.candidate.category === 'timing' && !r.candidate.element)
      expect(patternMatched).toHaveLength(3)
      const llmDerived = result.candidates.filter(r => r.candidate.pattern?.startsWith('llm-'))
      expect(llmDerived).toHaveLength(0)
    })
  })
})

describe('extractFromHeals', () => {
  // `kind: 'gen-hints'` here too — both extractor entry points share
  // the same `ExtractionContext` and both callers (mid-run generator,
  // end-of-pipeline orchestrator) pass the same `kind` value for the
  // failure-side and heal-side calls they make. The base test context
  // models the mid-run shape; a separate assertion in the orchestrator
  // path would use `residual-hints`.
  const baseContext = {
    appName: 'TestApp',
    // variantId is required on `ExtractionContext` so
    // the analyzer-context retrieval has a scope to query against.
    // The tests in this file mock `MongoHintRetriever.query` to return
    // `[]` (see file-scope vi.mock below) so the value here is
    // load-bearing only as a string the mock can inspect, not as a
    // foreign key against any real Mongo collection.
    variantId: 'v-test',
    orgId: 'org-test',
    kind: 'gen-hints' as const,
    config: { model: 'openai:gpt-4o-mini', modelSource: 'per-agent-env' as const, temperatureSource: 'unset' as const },
  }

  function makeHeal(overrides: Partial<HealAttempt> = {}): HealAttempt {
    return {
      file: 'tests/x.spec.ts',
      testName: 'login flow',
      preHealCode: 'await page.click(".btn")',
      postHealCode: 'await page.getByRole("button", { name: "Log in" }).click()',
      healerClaimedFix: true,
      changesDescription: 'switched from CSS to getByRole',
      originalError: 'click failed: locator strict mode violation',
      ...overrides,
    }
  }

  it('returns empty candidates for empty input', async () => {
    const r = await extractFromHeals([], baseContext)
    expect(r.candidates).toEqual([])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('returns empty candidates when no heal carries a verified fix', async () => {
    const heals = [makeHeal({ healerClaimedFix: false }), makeHeal({ postHealCode: null })]
    const r = await extractFromHeals(heals, baseContext)
    expect(r.candidates).toEqual([])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('routes verified heals through the LLM with the heal-side system prompt', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(
      llmReturns([
        {
          category: 'selector',
          description: 'Prefer getByRole for buttons',
          sourceTest: 'login flow',
        },
      ]),
    )

    const result = await extractFromHeals([makeHeal()], baseContext)
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0].candidate.category).toBe('selector')
    expect(result.candidates[0].candidate.pattern).toBe('Prefer getByRole for buttons')
    expect(result.candidates[0].sourceTestName).toBe('login flow')

    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.systemPrompt).toContain('successful test fixes')
    // Heal-side LLM call uses the same `agent:extractor:<kind>`
    // label as the failure-side, derived from `context.kind`. The
    // baseContext models the mid-run generator caller, so the kind is
    // `'gen-hints'` here.
    expect(call.agent).toBe('agent:extractor:gen-hints')
    expect(call.toolChoice).toEqual({ toolName: 'done' })
  })

  it('forwards application context + agent prompt to the system prompt builder', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    await extractFromHeals([makeHeal()], {
      appName: 'TestApp',
      variantId: 'v-test',
      orgId: 'org-test',
      kind: 'gen-hints',
      config: { model: 'openai:gpt-4o-mini', modelSource: 'per-agent-env' as const, temperatureSource: 'unset' as const },
      applicationContext: {
        applicationDomain: 'patent search',
        applicationUsageContext: 'attorneys filing patents',
      },
      agentPromptText: 'Do not assert against social-login UI',
    })
    const call = hoisted.callLlmMock.mock.calls[0][0]
    // Application-context block prepends.
    expect(call.systemPrompt).toContain('Application Context')
    expect(call.systemPrompt).toContain('patent search')
    // Agent-Prompt wrapper present.
    expect(call.systemPrompt).toContain('Do not assert against social-login UI')
    expect(call.systemPrompt).toContain('Constraint check')
  })

  it('returns empty candidates when the LLM throws (degrades gracefully)', async () => {
    const exploded = new Error('LLM exploded')
    hoisted.callLlmMock.mockRejectedValueOnce(exploded)
    const r = await extractFromHeals([makeHeal()], baseContext)
    expect(r.candidates).toEqual([])
    expect(r.failedWith).toBe(exploded)
  })

  it('renders the healer plan into the user prompt when present, with status/category tagging', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    // The heal.plan field carries the CANONICAL plan
    // (verifier output); items use the canonical vocabulary
    // {verified, failed, abandoned}. The healAnalysis prompt now
    // instructs the LLM to treat `'verified'` items as the primary
    // positive signal (the verifier ratified them against the
    // post-loop Playwright run).
    const planned: HealAttempt = makeHeal({
      plan: {
        summary: 'fix strict-mode violation on Closed pill',
        items: [
          {
            id: 'p1',
            category: 'selector',
            hypothesis: 'getByText("Closed") matches every status cell',
            approach: 'scope to filter region',
            status: 'verified',
            outcomeNotes: 'verifier ratified after the post-loop Playwright run passed',
          },
        ],
      },
    })
    await extractFromHeals([planned], baseContext)
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.userPrompt).toContain("Healer's plan")
    expect(call.userPrompt).toContain('[verified/selector]')
    expect(call.userPrompt).toContain('scope to filter region')
  })

  it('omits the plan block when no heal carries one (legacy diff-only path stays intact)', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    await extractFromHeals([makeHeal()], baseContext)
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.userPrompt).not.toContain("Healer's plan")
  })
})

describe('extractFromGenerationPlans', () => {
  const baseContext = {
    appName: 'TestApp',
    // variantId is required on `ExtractionContext` so
    // the analyzer-context retrieval has a scope to query against.
    // The tests in this file mock `MongoHintRetriever.query` to return
    // `[]` (see file-scope vi.mock below) so the value here is
    // load-bearing only as a string the mock can inspect, not as a
    // foreign key against any real Mongo collection.
    variantId: 'v-test',
    orgId: 'org-test',
    kind: 'gen-hints' as const,
    config: { model: 'openai:gpt-4o-mini', modelSource: 'per-agent-env' as const, temperatureSource: 'unset' as const },
  }

  function makePlan(overrides: Partial<Plan> = {}): Plan {
    return {
      summary: 'write a Playwright test for "View account transactions"',
      items: [
        {
          id: 'p1',
          category: 'selector',
          hypothesis: 'transactions table renders as rows',
          approach: "use getByRole('row')",
          status: 'verified',
          outcomeNotes: 'rows resolved cleanly during exploration',
        },
      ],
      ...overrides,
    }
  }

  function makeAttempt(overrides: Partial<GeneratorAttempt> = {}): GeneratorAttempt {
    return {
      file: 'tests/view-account-transactions.spec.ts',
      testName: 'View account transactions',
      testCaseId: 'tc-1',
      plan: makePlan(),
      ...overrides,
    }
  }

  it('returns empty candidates for empty input', async () => {
    const r = await extractFromGenerationPlans([], baseContext)
    expect(r.candidates).toEqual([])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('returns empty candidates and skips the LLM when no attempt carries a plan', async () => {
    const attempts = [makeAttempt({ plan: undefined })]
    const r = await extractFromGenerationPlans(attempts, baseContext)
    expect(r.candidates).toEqual([])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('returns empty candidates when no plan has any verified items (skips attempts with only failed/abandoned)', async () => {
    // Canonical plans (post-verifier) carry only {verified, failed,
    // abandoned}. `pending` and `tried` are agent-emitted-only.
    const attempts = [
      makeAttempt({ plan: makePlan({ items: [
        { id: 'a', category: 'selector', hypothesis: 'h', approach: 'a', status: 'failed', outcomeNotes: 'edit rejected' },
      ] }) }),
      makeAttempt({ plan: makePlan({ items: [
        { id: 'b', category: 'selector', hypothesis: 'h', approach: 'a', status: 'abandoned', outcomeNotes: 'out of scope' },
      ] }) }),
    ]
    const r = await extractFromGenerationPlans(attempts, baseContext)
    expect(r.candidates).toEqual([])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('routes plans with at least one verified item through the LLM with the plan-side prompt', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(
      llmReturns([
        {
          category: 'selector',
          description: "Use getByRole('row') for table rows on this app",
          sourceTest: 'View account transactions',
        },
      ]),
    )
    const result = await extractFromGenerationPlans([makeAttempt()], baseContext)
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0].candidate.category).toBe('selector')
    expect(result.candidates[0].sourceTestName).toBe('View account transactions')

    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.systemPrompt).toContain('successful test generation runs')
    expect(call.userPrompt).toContain('Verified items')
    expect(call.userPrompt).toContain("use getByRole('row')")
    expect(call.agent).toBe('agent:extractor:gen-hints')
    expect(call.toolChoice).toEqual({ toolName: 'done' })
  })

  it('renders verified-and-failed items separately in the prompt so the LLM can pair them as pattern/antipattern', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    await extractFromGenerationPlans(
      [makeAttempt({ plan: makePlan({ items: [
        { id: 'fail-1', category: 'selector', hypothesis: 'try .tr', approach: 'page.locator(".tr")', status: 'failed', outcomeNotes: 'resolved 0 elements' },
        { id: 'win-1', category: 'selector', hypothesis: 'switch to role-based', approach: "page.getByRole('row')", status: 'verified' },
      ] }) })],
      baseContext,
    )
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.userPrompt).toContain('Verified items')
    expect(call.userPrompt).toContain('Failed items')
    expect(call.userPrompt).toContain('try .tr')
    expect(call.userPrompt).toContain('switch to role-based')
  })

  it('returns empty candidates when the LLM throws (degrades gracefully)', async () => {
    const exploded = new Error('LLM exploded')
    hoisted.callLlmMock.mockRejectedValueOnce(exploded)
    const r = await extractFromGenerationPlans([makeAttempt()], baseContext)
    expect(r.candidates).toEqual([])
    expect(r.failedWith).toBe(exploded)
  })
})

describe('groupBySourceTest', () => {
  it('groups candidates by sourceTestName, preserving insertion order', () => {
    const groups = groupBySourceTest([
      { candidate: { category: 'selector', pattern: 'a' }, sourceTestName: 'login' },
      { candidate: { category: 'timing', pattern: 'b' }, sourceTestName: 'checkout' },
      { candidate: { category: 'assertion', pattern: 'c' }, sourceTestName: 'login' },
    ])
    expect([...groups.keys()]).toEqual(['login', 'checkout'])
    expect(groups.get('login')).toHaveLength(2)
    expect(groups.get('checkout')).toHaveLength(1)
  })

  it('places candidates without a sourceTestName into the undefined bucket', () => {
    const groups = groupBySourceTest([
      { candidate: { category: 'selector', pattern: 'a' }, sourceTestName: 'login' },
      { candidate: { category: 'timing', pattern: 'b' } },
    ])
    expect(groups.get('login')).toHaveLength(1)
    expect(groups.get(undefined)).toHaveLength(1)
  })
})

// ── Tightened extraction discipline ───────────────────────────────────
//
// Structured-extraction shape (insight / evidenceCitation /
// generalizabilityScope / antiPatternStructured) reaches HintCandidate,
// reasoning surfaces on the public return + executionRecord, and the
// actionability-gate retry loop fires once on rejection and not twice
// (bounded). Back-compat: older emissions (description-only) still
// flow through with their `description` lifted to `pattern`.
describe('extraction discipline', () => {
  const baseContext = {
    appName: 'TestApp',
    variantId: 'v-test',
    orgId: 'org-test',
    kind: 'gen-hints' as const,
    config: { model: 'openai:gpt-4o-mini', modelSource: 'per-agent-env' as const, temperatureSource: 'unset' as const },
  }

  describe('reasoning capture', () => {
    it('surfaces the analyzer\'s reasoning on the public return', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns(
          [{ category: 'selector', insight: 'use getByRole', sourceTest: 'login' }],
          { reasoning: 'The failure points to a CSS selector ambiguity; the role-based locator resolves cleanly per the page snapshot.' },
        ),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      expect(result.reasoning).toBe(
        'The failure points to a CSS selector ambiguity; the role-based locator resolves cleanly per the page snapshot.',
      )
      expect(result.executionRecord?.reasoning).toBe(result.reasoning)
    })

    it('omits reasoning when the analyzer emission skips the field', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns(
          [{ category: 'selector', insight: 'use getByRole', sourceTest: 'login' }],
          { reasoning: null },
        ),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      expect(result.reasoning).toBeUndefined()
    })

    it('records iterationsConsumed=1 on the executionRecord when no retry fires', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns(
          [{ category: 'selector', insight: 'use getByRole', sourceTest: 'login' }],
        ),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel', testName: 'login' }],
        baseContext,
      )
      expect(result.executionRecord?.iterationsConsumed).toBe(1)
    })

    it('records prompt name + version + null versionId on the executionRecord (fallback prompt)', async () => {
      // No prompt is published in test setup, so the analyzer's
      // `promptRepo.getActive` returns the code-bundled fallback
      // (version: 0, versionId: null). The executionRecord mirrors
      // those — confirms the BI write path will carry the legitimate
      // "fallback served" signal.
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns([{ category: 'selector', insight: 'use getByRole', sourceTest: 'login' }]),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel', testName: 'login' }],
        baseContext,
      )
      expect(result.executionRecord?.promptName).toBe('analyzer.failure_extraction.system')
      expect(result.executionRecord?.promptVersion).toBe(0)
      expect(result.executionRecord?.promptVersionId).toBeNull()
    })
  })

  describe('structured extraction shape', () => {
    it('threads structured fields (insight, evidenceCitation, scope, antiPatternStructured) onto the HintCandidate', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns([
          {
            category: 'selector',
            insight: "use getByRole('button', { name: 'Submit' }) instead of .submit-btn",
            antiPatternStructured: 'do not use .submit-btn — strict-mode resolves to three siblings',
            evidenceCitation: { failureIndex: 1, line: 42 },
            generalizabilityScope: 'this-application',
            sourceTest: 'login',
          },
        ]),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      expect(result.candidates).toHaveLength(1)
      const c = result.candidates[0].candidate
      expect(c.insight).toBe("use getByRole('button', { name: 'Submit' }) instead of .submit-btn")
      expect(c.antiPatternStructured).toBe('do not use .submit-btn — strict-mode resolves to three siblings')
      expect(c.evidenceCitation).toEqual({ failureIndex: 1, line: 42 })
      expect(c.generalizabilityScope).toBe('this-application')
    })

    it('derives the legacy `pattern` from insight ONLY and the legacy `antipattern` from antiPatternStructured (separate fields, no duplication)', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns([
          {
            category: 'selector',
            insight: 'use getByRole over CSS',
            antiPatternStructured: 'do not use CSS selectors for buttons',
            evidenceCitation: { failureIndex: 1 },
            generalizabilityScope: 'framework-wide',
            sourceTest: 'login',
          },
        ]),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      // `pattern` is the lexical-index input + the formatter's main
      // text. It carries the insight only. Antipattern stays on its
      // own field so the formatter's `(avoid: ...)` suffix and the
      // embed-text builder's `Antipattern:` line render it WITHOUT
      // double-counting.
      expect(result.candidates[0].candidate.pattern).toBe('use getByRole over CSS')
      // `antipattern` (legacy) mirrors the structured antipattern so
      // the formatter's "(avoid: ...)" suffix renders unchanged for
      // older readers.
      expect(result.candidates[0].candidate.antipattern).toBe('do not use CSS selectors for buttons')
    })

    it('falls back to legacy `description` when the analyzer emits the older shape (no `insight`)', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(
        llmReturns([
          {
            category: 'selector',
            description: 'legacy free-form advice with no structured fields',
            sourceTest: 'login',
          },
        ]),
      )
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      // The older shape lifts `description` into `pattern` exactly as
      // it did before. `insight`/etc. are undefined.
      expect(result.candidates[0].candidate.pattern).toBe(
        'legacy free-form advice with no structured fields',
      )
      expect(result.candidates[0].candidate.insight).toBeUndefined()
    })
  })

  describe('actionability gate + retry loop', () => {
    beforeEach(() => {
      // Re-enable the gate for this suite (the top-level beforeEach
      // turns it off so the rest of the file keeps its
      // `toHaveBeenCalledTimes(1)` assertions).
      process.env.HINT_ACTIONABILITY_GATE_ENABLED = 'true'
    })
    afterEach(() => {
      process.env.HINT_ACTIONABILITY_GATE_ENABLED = 'false'
    })

    /** Build a synthetic actionability-judge tool call.
     *
     * `surprising` defaults to true: the judge answers two
     * questions now, and these cases were written to exercise the
     * actionability one. A case that wants the surprise test passes it
     * explicitly. */
    function judgeReturns(verdict: {
      actionable: boolean
      surprising?: boolean
      rejectionReason?: string
    }) {
      return {
        toolCalls: [{ toolName: 'judge', args: { surprising: true, ...verdict } }],
        text: '',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      }
    }

    it('passes hints through unchanged when every judge verdict is "actionable"', async () => {
      // Mock order: 1 extraction call → 1 judge call (for the single
      // accepted candidate) → no retry.
      hoisted.callLlmMock
        .mockResolvedValueOnce(
          llmReturns([{ category: 'selector', insight: 'use getByRole', sourceTest: 'login' }]),
        )
        .mockResolvedValueOnce(judgeReturns({ actionable: true }))

      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      expect(result.candidates).toHaveLength(1)
      expect(result.executionRecord?.iterationsConsumed).toBe(1)
      // 1 extraction + 1 judge = 2 total LLM calls.
      expect(hoisted.callLlmMock).toHaveBeenCalledTimes(2)
      // The judge reads hint text, so it gets its rubric and then the
      // shared rule about outside text.
      const judgeSystem = hoisted.callLlmMock.mock.calls[1][0].systemPrompt as string
      expect(judgeSystem.startsWith(ACTIONABILITY_JUDGE_SYSTEM_PROMPT)).toBe(true)
      expect(judgeSystem.endsWith(DEFAULT_UNTRUSTED_TEXT)).toBe(true)
    })

    it('triggers ONE retry with the rejection reason addendum when a hint fails the gate', async () => {
      hoisted.callLlmMock
        // Extraction pass 1: one vague hint.
        .mockResolvedValueOnce(
          llmReturns([{ category: 'selector', insight: 'use better selectors', sourceTest: 'login' }]),
        )
        // Judge pass 1: rejected.
        .mockResolvedValueOnce(
          judgeReturns({ actionable: false, rejectionReason: 'no specific selector named' }),
        )
        // Extraction pass 2 (retry): same hint, more specific now.
        .mockResolvedValueOnce(
          llmReturns([{ category: 'selector', insight: "use getByRole('button', { name: 'Submit' })", sourceTest: 'login' }]),
        )
        // Judge pass 2: accepted.
        .mockResolvedValueOnce(judgeReturns({ actionable: true }))

      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      // Second-pass output replaces the first-pass output (analyzer
      // told to re-emit, not append).
      expect(result.candidates).toHaveLength(1)
      expect(result.candidates[0].candidate.insight).toContain('getByRole')
      expect(result.executionRecord?.iterationsConsumed).toBe(2)
      // 2 extractions + 2 judges = 4 LLM calls.
      expect(hoisted.callLlmMock).toHaveBeenCalledTimes(4)

      // Retry addendum includes the rejection reason verbatim — the
      // load-bearing thing the analyzer reads on the second pass.
      const retryExtraction = hoisted.callLlmMock.mock.calls[2][0]
      expect(retryExtraction.userPrompt).toContain('actionability gate')
      expect(retryExtraction.userPrompt).toContain('no specific selector named')
    })

    it("hands back the retry's failure, so learning that came to nothing says so", async () => {
      const exploded = new Error('retry exploded')
      hoisted.callLlmMock
        .mockResolvedValueOnce(llmReturns([{ category: 'selector', insight: 'use better selectors', sourceTest: 'login' }]))
        .mockResolvedValueOnce(judgeReturns({ actionable: false, rejectionReason: 'no specific selector named' }))
        .mockRejectedValueOnce(exploded)

      const result = await extractFromFailures([{ phase: 'execution', error: 'novel failure', testName: 'login' }], baseContext)

      expect(result.candidates).toEqual([])
      expect(result.failedWith).toBe(exploded)
    })

    it('does NOT trigger a SECOND retry when the second-pass hints also fail (bounded loop)', async () => {
      hoisted.callLlmMock
        // Extraction pass 1: vague hint.
        .mockResolvedValueOnce(
          llmReturns([{ category: 'selector', insight: 'use better selectors', sourceTest: 'login' }]),
        )
        // Judge pass 1: rejected.
        .mockResolvedValueOnce(
          judgeReturns({ actionable: false, rejectionReason: 'no specific selector' }),
        )
        // Extraction pass 2: still vague.
        .mockResolvedValueOnce(
          llmReturns([{ category: 'selector', insight: 'use better selectors still', sourceTest: 'login' }]),
        )
        // Judge pass 2: rejected again — but no third extraction call.
        .mockResolvedValueOnce(
          judgeReturns({ actionable: false, rejectionReason: 'still not specific' }),
        )

      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      // Second-pass rejection silently drops the candidate. No third
      // extraction call.
      expect(result.candidates).toEqual([])
      expect(result.executionRecord?.iterationsConsumed).toBe(2)
      expect(hoisted.callLlmMock).toHaveBeenCalledTimes(4)
    })

    it('does NOT retry when the first pass returned zero candidates', async () => {
      hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
      const result = await extractFromFailures(
        [{ phase: 'execution', error: 'novel failure', testName: 'login' }],
        baseContext,
      )
      expect(result.candidates).toEqual([])
      expect(result.executionRecord?.iterationsConsumed).toBe(1)
      // One extraction call only — no judge call (zero candidates
      // to judge) and no retry.
      expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    })
  })
})

describe('extractFromFailures — image capability gate', () => {
  const ctx = {
    appName: 'TestApp',
    variantId: 'v-test',
    orgId: 'org-test',
    kind: 'gen-hints' as const,
    config: {
      model: 'openai:gpt-4o-mini',
      modelSource: 'per-agent-env' as const,
      temperatureSource: 'unset' as const,
    },
  }
  // A novel (non-pattern-matched) failure carrying a screenshot, so it
  // reaches the LLM call whose `userImageAttachments` we inspect.
  const failureWithShot: FailureItem[] = [
    {
      phase: 'execution',
      error: 'novel unmatched failure that reaches the analyzer',
      testName: 'login',
      screenshot: { bytes: Buffer.from('img-bytes'), mediaType: 'image/png' },
    },
  ]

  it('sends failure screenshots when the extractor model reads images', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    await extractFromFailures(failureWithShot, { ...ctx, imageInputSupported: true })
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.userImageAttachments).toHaveLength(1)
    expect(call.userImageAttachments[0].mediaType).toBe('image/png')
  })

  it('skips screenshots and logs a reason when the model cannot read images', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    const log = vi.fn()
    await extractFromFailures(failureWithShot, { ...ctx, imageInputSupported: false, log })
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.userImageAttachments).toBeUndefined()
    expect(log).toHaveBeenCalledWith(
      'debug',
      expect.stringMatching(/skipped 1 failure screenshot.*can't read images/),
    )
  })

  it('preserves legacy behavior (sends screenshots) when capability is unspecified', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns([]))
    await extractFromFailures(failureWithShot, ctx)
    const call = hoisted.callLlmMock.mock.calls[0][0]
    expect(call.userImageAttachments).toHaveLength(1)
  })
})
