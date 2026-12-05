/**
 * The analyzer is the only thing that decides what a lesson is.
 *
 * Three separate guarantees, and they fail in different ways.
 *
 * **The cap and the judge are structural.** Before this, each entry
 * point applied them itself, and most did not: the failure path applied
 * both, the heal path neither, the generation-plan path neither, and
 * the pattern catalog's candidates merged into the failure path's
 * result past both. The fix is one finalize step every entry point
 * returns through, so a new artifact type cannot opt out by forgetting
 * — which is exactly how the previous three came to differ.
 *
 * **The catalog is exempt from the judge, and nothing else.** A dozen
 * hand-written strings do not need an LLM verdict every time one
 * matches. Asserted explicitly so a future reader can tell the
 * exemption from an oversight, which is the distinction that was
 * missing last time.
 *
 * **The surprise test is a second question, not a reworded first one.**
 * The note that motivated it — "the username field is
 * input[name='username']" — passes the actionability question on the
 * merits. Only the second question rejects it.
 *
 * The LLM is mocked; every assertion here is about which candidates
 * survive which stage, and a real provider would add nondeterminism
 * without testing anything extra.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const hoisted = vi.hoisted(() => ({ callLlmMock: vi.fn() }))

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: (...args: unknown[]) => hoisted.callLlmMock(...args),
}))
vi.mock('@server/domain/prompts/promptRepository.js', () => ({
  getActive: async (name: string) => ({ name, version: 1, versionId: null, body: 'system' }),
  registerPromptDefault: () => {},
}))

const {
  extractFromFailures,
  extractFromHeals,
  extractFromGenerationPlans,
  resolveGeneratorObservationsEnabled,
} = await import('@server/domain/hints/extractor.js')

/** An extraction tool call carrying `n` hints for one source test. */
function llmReturns(n: number, prefix = 'hint') {
  return {
    toolCalls: [
      {
        toolName: 'done',
        args: {
          hints: Array.from({ length: n }, (_, i) => ({
            category: 'selector',
            description: `${prefix}-${i + 1}`,
            sourceTest: 'login',
          })),
        },
      },
    ],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

/** A judge verdict. Both questions must pass for a candidate to live. */
function judge(verdict: { actionable: boolean; surprising: boolean; rejectionReason?: string }) {
  return {
    toolCalls: [{ toolName: 'judge', args: verdict }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

const baseContext = {
  appName: 'app',
  variantId: 'v1',
  orgId: 'org-test',
  kind: 'gen-hints' as const,
  config: {
    model: 'openai:gpt-4o-mini',
    modelSource: 'per-agent-env' as const,
    temperatureSource: 'unset' as const,
  },
}

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
  process.env.HINT_ACTIONABILITY_GATE_ENABLED = 'true'
  process.env.ANALYZER_MAX_HINTS_PER_TEST = '3'
  delete process.env.HINT_GENERATOR_OBSERVATIONS
})

afterEach(() => {
  delete process.env.HINT_ACTIONABILITY_GATE_ENABLED
  delete process.env.ANALYZER_MAX_HINTS_PER_TEST
  delete process.env.HINT_GENERATOR_OBSERVATIONS
})

describe('the surprise question is separate from the actionability one', () => {
  it('rejects a hint that is perfectly actionable but obvious', async () => {
    // The whole reason the second question exists. A junior engineer
    // could write this line from the hint alone, so the first question
    // passes it; the agent had the page in front of it, so the second
    // does not.
    hoisted.callLlmMock
      .mockResolvedValueOnce(llmReturns(1))
      .mockResolvedValueOnce(judge({ actionable: true, surprising: false }))
      // The rejection triggers the one retry, which returns nothing.
      .mockResolvedValueOnce(llmReturns(0))

    const result = await extractFromFailures(
      [{ phase: 'execution', error: 'novel-shape failure', testName: 'login' }],
      baseContext,
    )
    expect(result.candidates).toHaveLength(0)
  })

  it('keeps a hint that passes both questions', async () => {
    hoisted.callLlmMock
      .mockResolvedValueOnce(llmReturns(1))
      .mockResolvedValueOnce(judge({ actionable: true, surprising: true }))

    const result = await extractFromFailures(
      [{ phase: 'execution', error: 'novel-shape failure', testName: 'login' }],
      baseContext,
    )
    expect(result.candidates).toHaveLength(1)
  })
})

describe('the cap and the judge reach every entry point', () => {
  it('caps and judges the heal path, which used to skip both', async () => {
    hoisted.callLlmMock
      .mockResolvedValueOnce(llmReturns(5))
      .mockResolvedValue(judge({ actionable: true, surprising: true }))

    const result = await extractFromHeals(
      [
        {
          testName: 'login',
          file: 'tests/login.spec.ts',
          originalError: 'expect(received).toBeTruthy()',
          healerClaimedFix: true,
          preHealCode: 'await expect(x).toBeTruthy()',
          postHealCode: 'await expect(x).toBeVisible()',
        } as never,
      ],
      baseContext,
    )
    // 5 emitted for one test, capped to 3.
    expect(result.candidates).toHaveLength(3)
    // A judge call fired per surviving candidate — 1 extraction + 3 judges.
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(4)
  })

  it('caps and judges the generation-plan path, which used to skip both', async () => {
    hoisted.callLlmMock
      .mockResolvedValueOnce(llmReturns(5))
      .mockResolvedValue(judge({ actionable: true, surprising: true }))

    const result = await extractFromGenerationPlans(
      [
        {
          file: 'tests/login.spec.ts',
          testName: 'login',
          plan: { summary: 's', items: [{ id: '1', category: 'selector', status: 'verified', hypothesis: 'h', approach: 'a' }] },
        } as never,
      ],
      baseContext,
    )
    expect(result.candidates).toHaveLength(3)
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(4)
  })
})

describe('the pattern catalog', () => {
  it('is capped like everything else', async () => {
    // Five identical timeout failures for one test all match the
    // catalog, so none reaches the LLM. They used to all survive.
    const timeouts = Array.from({ length: 5 }, () => ({
      phase: 'execution' as const,
      error: 'Timeout 30000ms exceeded',
      testName: 'login',
    }))
    const result = await extractFromFailures(timeouts, baseContext)
    expect(result.candidates).toHaveLength(3)
  })

  it('is never sent to the judge', async () => {
    // The exemption, asserted so it reads as a decision. Curation
    // happened once, when a person wrote the rule; re-judging the same
    // string on every match buys nothing.
    const timeouts = Array.from({ length: 2 }, () => ({
      phase: 'execution' as const,
      error: 'Timeout 30000ms exceeded',
      testName: 'login',
    }))
    await extractFromFailures(timeouts, baseContext)
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })
})

describe("the generator's observations", () => {
  const attemptWithObservations = {
    file: 'tests/login.spec.ts',
    testName: 'login',
    observations: [{ category: 'selector', description: 'the role dropdown is a custom component' }],
  }

  it('reach the analyzer even when the attempt has no plan', async () => {
    // The case the generator used to write directly: a test that passed
    // cleanly, with nothing worth publishing as a plan.
    hoisted.callLlmMock
      .mockResolvedValueOnce(llmReturns(1))
      .mockResolvedValue(judge({ actionable: true, surprising: true }))

    const result = await extractFromGenerationPlans([attemptWithObservations as never], baseContext)
    expect(result.candidates).toHaveLength(1)
  })

  it('are dropped when the route is switched off, without restoring a second writer', async () => {
    process.env.HINT_GENERATOR_OBSERVATIONS = 'false'
    const result = await extractFromGenerationPlans([attemptWithObservations as never], baseContext)
    // Nothing eligible, so no LLM call at all — and crucially the
    // observations are not stored some other way.
    expect(result.candidates).toHaveLength(0)
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
  })

  it('defaults to on', () => {
    expect(resolveGeneratorObservationsEnabled()).toBe(true)
  })
})

/**
 * A new artifact type cannot skip the seam by forgetting.
 *
 * A source assertion, which is normally the wrong tool. It earns its
 * place because the thing being protected is a property of the whole
 * module — every entry point returns through one step — and no single
 * behavioral test observes it. The behavioral tests above cover the
 * three entry points that exist today; this one covers the fourth,
 * whoever writes it. That fourth is not hypothetical: the heal path and
 * the generation-plan path each shipped without the cap or the judge,
 * years apart, and each looked correct on its own.
 */
describe('every extractor entry point returns through the finalize step', () => {
  it('names finalizeCandidates in each exported extractFrom* function', async () => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const { dirname, resolve } = await import('node:path')
    const here = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(resolve(here, '..', 'extractor.ts'), 'utf8')

    // Split on the exported entry points, then check each body.
    const names = [...src.matchAll(/export async function (extractFrom\w+)\(/g)].map(m => m[1])
    expect(names.length).toBeGreaterThanOrEqual(3)

    for (const name of names) {
      const start = src.indexOf(`export async function ${name}(`)
      const next = names
        .map(n => src.indexOf(`export async function ${n}(`))
        .filter(i => i > start)
        .sort((a, b) => a - b)[0]
      const body = src.slice(start, next === undefined ? src.length : next)
      expect(body, `${name} must return through finalizeCandidates`).toMatch(/finalizeCandidates\(/)
    }
  })
})
