/**
 * The answer reserve reaches every call.
 *
 * `thinkingBudget.test.ts` pins the per-provider shapes. Those can all be
 * right while the gate never applies them, which is the regression this
 * file exists to catch — and it is the shape of failure this codebase
 * keeps paying for: a value that is computed correctly and then not
 * carried.
 *
 * Separate file rather than appended to `llm.gate.test.ts` because
 * `vi.mock` factories hoist above every import, and that file imports the
 * gate statically. Same hoisted-mocks pattern the agent-runner truncation
 * tests use.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = vi.hoisted(() => ({ generateText: vi.fn() }))

// The client factory stands in for four SDK mocks. These
// tests only need `resolveModel` to hand back something cheap; the
// sentinel keeps the same `supplier:model` shape it used to produce.
vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  // Spread the real module and override only the client builder. The
  // rest of it — the metadata lookup `usage.ts` reads, the naming
  // helpers — has no side effects and no business being stubbed.
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/llm/modelClients.js',
  )
  return {
    ...actual,
  chatModel: (supplier: string, modelId: string) => `${supplier}:${modelId}`,
  }
})
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText }
})

const { callLlm, setModelReasoningResolver, resetModelReasoningResolver } = await import(
  '@server/infrastructure/llm/index.js'
)

/** What `generateText` was handed on the last call. */
function sent(): Record<string, unknown> {
  return calls.generateText.mock.calls.at(-1)![0] as Record<string, unknown>
}

function thinking(): Record<string, unknown> | undefined {
  return sent().providerOptions as Record<string, unknown> | undefined
}

beforeEach(() => {
  calls.generateText.mockReset().mockResolvedValue({
    text: 'ok', toolCalls: [], finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...stepResponse([]),
  })
  resetModelReasoningResolver()
  delete process.env.THINKING_ANSWER_RESERVE
})
afterEach(() => {
  resetModelReasoningResolver()
  delete process.env.THINKING_ANSWER_RESERVE
})

const ask = (extra: Record<string, unknown> = {}) =>
  callLlm({ model: 'openrouter:some/model', userPrompt: 'go', systemPrompt: 'sys', ...extra, billing: { orgId: 'org-test' } })

describe('every call gets room to answer', () => {
  it('reserves by default, with nothing configured', async () => {
    await ask()
    expect(thinking()).toEqual({ openrouter: { reasoning: { max_tokens: 32_768 - 8_192 } } })
  })

  it('reserves even when nobody set the capability resolver', async () => {
    // `callLlm` is imported directly by tests and by callers like the
    // scanner, not only after `index.ts` has run. An unset port must not
    // silently disable the guard.
    await ask()
    expect(thinking()).toBeDefined()
  })

  it('reserves for a judge, which never opts into anything', async () => {
    // The whole reason this lives in the gate: a judge that returns
    // nothing is worse than one that thinks less.
    await ask({ agent: 'agent:auditor:gen-quality' })
    expect(thinking()).toBeDefined()
  })

  it('derives the budget from the ceiling the call was actually given', async () => {
    await ask({ maxOutputTokens: 20_000 })
    expect(thinking()).toEqual({ openrouter: { reasoning: { max_tokens: 20_000 - 8_192 } } })
  })

  it('reserves on a call through OttoCloud, the same as through OpenRouter', async () => {
    // Limits do not differ by supplier. This call used to go out with no
    // reserve at all, and a planner call through OttoCloud then wrote the
    // whole 32,768-token ceiling and failed its run.
    await ask({ model: 'ottocloud:openai/gpt-5-mini' })
    expect(thinking()).toEqual({ openrouter: { reasoning: { max_tokens: 32_768 - 8_192 } } })
  })
})

describe('when the catalog has an opinion', () => {
  it('says nothing for a model it positively reports as not reasoning', async () => {
    setModelReasoningResolver(async () => false)
    await ask()
    expect(thinking()).toBeUndefined()
  })

  it('still reserves for a model it is merely silent about', async () => {
    // Silence is not a no. 490 of 736 catalog rows say yes on neither
    // reasoning flag, so a design that protects only vouched-for models
    // leaves real reasoning models exposed.
    setModelReasoningResolver(async () => undefined)
    await ask()
    expect(thinking()).toBeDefined()
  })

  it('reserves when the lookup itself fails', async () => {
    // A capability lookup that throws must not fail the call, and must
    // not quietly remove the guard either.
    setModelReasoningResolver(async () => { throw new Error('catalog down') })
    await ask()
    expect(thinking()).toBeDefined()
  })
})

describe('asking to think less', () => {
  it('shrinks the budget, and never drops the reserve to do it', async () => {
    // The defect both reviewers caught: preferring the effort word here
    // removed the hard reserve for the generator, healer and planner, the
    // three agents that set this and the ones the failure was observed on.
    await ask({ thinkingLevel: 'low' })
    const budget = ((thinking()!.openrouter as Record<string, { max_tokens: number }>)
      .reasoning).max_tokens
    expect(budget).toBeLessThan(32_768 - 8_192)
    expect(32_768 - budget).toBeGreaterThanOrEqual(8_192)
  })

  it('reports what it did, once, to the caller that asked to be told', async () => {
    const log = vi.fn()
    await ask({ thinkingLevel: 'low', log })
    expect(log).toHaveBeenCalledOnce()
    expect(String(log.mock.calls[0]![0])).toMatch(/thinking/i)
  })
})

describe('OpenAI reasoning effort and tools reach the call correctly', () => {
  // The options can be computed right and still fail to reach the provider,
  // which is the failure this file exists to catch. Here: an OpenAI call that
  // carries tools must send no reasoning_effort (some reasoning models refuse
  // the combination on Chat Completions), while one without tools still does.
  it('omits reasoning_effort when an OpenAI call carries tools', async () => {
    await ask({ model: 'openai:some/model', thinkingLevel: 'low', tools: { probe: {} } })
    // OpenAI has no answer-reserve budget, so with effort dropped there is
    // nothing left to send.
    expect(thinking()).toBeUndefined()
  })

  it('sends reasoning_effort when an OpenAI call has no tools', async () => {
    await ask({ model: 'openai:some/model', thinkingLevel: 'low' })
    expect(thinking()).toEqual({ openai: { reasoningEffort: 'low' } })
  })

  it('treats an empty tool set as no tools, so effort is still sent', async () => {
    await ask({ model: 'openai:some/model', thinkingLevel: 'low', tools: {} })
    expect(thinking()).toEqual({ openai: { reasoningEffort: 'low' } })
  })
})

describe('the off switch', () => {
  it('sends no provider options at all', async () => {
    process.env.THINKING_ANSWER_RESERVE = 'off'
    await ask()
    expect(thinking()).toBeUndefined()
  })

  it('falls back to the default rather than failing on a nonsense value', async () => {
    process.env.THINKING_ANSWER_RESERVE = 'banana'
    await ask()
    expect(thinking()).toEqual({ openrouter: { reasoning: { max_tokens: 32_768 - 8_192 } } })
  })
})

describe('a caller with its own provider options', () => {
  it('keeps them, and wins on a collision', async () => {
    await ask({ providerOptions: { openrouter: { transforms: ['x'] } } })
    expect(thinking()).toEqual({ openrouter: { transforms: ['x'] } })
  })
})
