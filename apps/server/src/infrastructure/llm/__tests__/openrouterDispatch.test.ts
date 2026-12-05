/**
 * OpenRouter dispatch tests.
 *
 * Pins two contracts:
 *
 *   1. `parseModelSpec('openrouter:anthropic/claude-3.5-sonnet')`
 *      returns `{ provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet' }`
 *      — the slash inside the model id is preserved by the
 *      first-colon-only split rule. The same rule already handles
 *      `google:gemini-2.0-flash:latest`; OpenRouter is just another
 *      consumer of the same parser.
 *
 *   2. `resolveModel('openrouter:...')` routes through
 *      `openrouterProvider.chat(...)` — the same chat-shaped path the
 *      OpenAI provider uses, not the bare callable. OpenRouter speaks
 *      the Chat Completions API; the bare callable on `@ai-sdk/openai`
 *      defaults to Responses, and OpenRouter follows the same shape
 *      convention.
 *
 * `resolveModel` isn't exported, so we exercise it indirectly via
 * `callLlm`. Same module-mocking shape as `resolveModel.test.ts` —
 * `vi.mock` is hoisted so the wrapper module sees stubbed factories
 * at evaluation time.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = {
  openrouterChat: vi.fn<(modelId: string) => string>((m) => `openrouter-chat:${m}`),
  openaiChat: vi.fn<(modelId: string) => string>((m) => `openai-chat:${m}`),
  anthropic: vi.fn<(modelId: string) => string>((m) => `anthropic:${m}`),
  google: vi.fn<(modelId: string) => string>((m) => `google:${m}`),
  generateText: vi.fn(),
}

// One mock where there were four. The client factory is
// the only thing that touches a provider SDK now, so a test stubs that
// instead; `providerImportGuard.test.ts` fails if a test reaches past it.
// Dispatching to the same per-supplier stubs keeps every assertion below
// saying exactly what it said before.
vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  // Spread the real module and override only the client builder. The
  // rest of it — the metadata lookup `usage.ts` reads, the naming
  // helpers — has no side effects and no business being stubbed.
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/llm/modelClients.js',
  )
  return {
    ...actual,
  chatModel: (supplier: string, modelId: string) =>
    supplier === 'openai'
      ? calls.openaiChat(modelId)
      : supplier === 'anthropic'
        ? calls.anthropic(modelId)
        : supplier === 'google'
          ? calls.google(modelId)
          : calls.openrouterChat(modelId),
  }
})

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    generateText: calls.generateText,
  }
})

const { callLlm, parseModelSpec } = await import('@server/infrastructure/llm/index.js')

describe('parseModelSpec — openrouter prefix', () => {
  it('parses openrouter:<provider>/<model> with the slash preserved in the model portion', () => {
    expect(parseModelSpec('openrouter:anthropic/claude-3.5-sonnet')).toEqual({
      provider: 'openrouter',
      model: 'anthropic/claude-3.5-sonnet',
    })
  })

  it('handles deeper paths in the model portion (e.g. provider/family/model)', () => {
    // OpenRouter's catalog historically used `<provider>/<model>`, but
    // future entries with extra path segments must also parse cleanly
    // — the first-colon-only split is what makes this work.
    expect(parseModelSpec('openrouter:openai/gpt-4o-mini')).toEqual({
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
    })
    expect(parseModelSpec('openrouter:meta-llama/llama-3.1-70b-instruct')).toEqual({
      provider: 'openrouter',
      model: 'meta-llama/llama-3.1-70b-instruct',
    })
  })

  it('throws when the openrouter prefix is followed by an empty model portion', () => {
    expect(() => parseModelSpec('openrouter:')).toThrowError(
      /Missing model id after provider prefix/,
    )
  })

  it('trims surrounding whitespace before parsing (env vars often carry trailing newlines)', () => {
    expect(parseModelSpec('  openrouter:anthropic/claude-3.5-sonnet  ')).toEqual({
      provider: 'openrouter',
      model: 'anthropic/claude-3.5-sonnet',
    })
  })

  it('lists openrouter in the unknown-provider error message', () => {
    try {
      parseModelSpec('mistral-direct:foo')
    } catch (err) {
      expect((err as Error).message).toContain('openrouter')
      return
    }
    throw new Error('parseModelSpec did not throw for unknown provider')
  })
})

describe('resolveModel — openrouter dispatch', () => {
  beforeEach(() => {
    calls.openrouterChat.mockClear()
    calls.openaiChat.mockClear()
    calls.anthropic.mockClear()
    calls.google.mockClear()
    calls.generateText.mockReset()
    calls.generateText.mockResolvedValue({
      toolCalls: [],
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      ...stepResponse(),
    })
  })

  it('openrouter:* dispatches through openrouterProvider.chat with the model id intact (slash preserved)', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openrouter:anthropic/claude-3.5-sonnet',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    expect(calls.openrouterChat).toHaveBeenCalledTimes(1)
    expect(calls.openrouterChat).toHaveBeenCalledWith('anthropic/claude-3.5-sonnet')
    // None of the other provider singletons should fire.
    expect(calls.openaiChat).not.toHaveBeenCalled()
    expect(calls.anthropic).not.toHaveBeenCalled()
    expect(calls.google).not.toHaveBeenCalled()
  })

  it('does not collide with the openai:* dispatch (regression guard)', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-4o-mini',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    expect(calls.openaiChat).toHaveBeenCalledTimes(1)
    expect(calls.openrouterChat).not.toHaveBeenCalled()
  })
})
