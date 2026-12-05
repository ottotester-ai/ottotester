/**
 * `resolveModel` dispatch tests.
 *
 * Pins which supplier and model id each spec shape asks for: `openai:*`
 * routes to the OpenAI adapter, `anthropic:*` to Anthropic, `google:*` to
 * Google, and a bare model id still means OpenAI.
 *
 * **The call shape each supplier needs is no longer tested here.** Whether
 * a supplier is called through `.chat(...)` or as a plain callable moved
 * into the adapter table, and is pinned in
 * `modelClients.test.ts`. This file now asks the narrower question the
 * wrapper is responsible for: given a spec, which supplier.
 *
 * `resolveModel` isn't exported, so we exercise it indirectly via
 * `callLlm`. `generateText` and the client factory are stubbed at module
 * load (`vi.mock` is hoisted) so no real call escapes the test.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

// Capture what the wrapper asked the factory for. Reset between tests
// via `beforeEach`.
const calls = {
  chatModel: vi.fn<
    (supplier: string, modelId: string, config: { apiKey?: string; baseURL?: string }) => string
  >((supplier, modelId) => `${supplier}:${modelId}`),
  generateText: vi.fn(),
}

// Hoisted: vitest moves this above the imports so the module under test
// sees the stub at evaluation time. Mocking the factory rather than the
// SDK packages is what keeps the one-import-seam rule true in tests;
// `providerImportGuard.test.ts` enforces it.
vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  // Spread the real module and override only the client builder. The
  // rest of it — the metadata lookup `usage.ts` reads, the naming
  // helpers — has no side effects and no business being stubbed.
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/llm/modelClients.js',
  )
  return {
    ...actual,
  chatModel: calls.chatModel,
  }
})

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    generateText: calls.generateText,
  }
})

// Import AFTER the mocks so `infrastructure/llm/index.ts` resolves the
// stubbed factory.
const { callLlm } = await import('@server/infrastructure/llm/index.js')

describe('resolveModel — provider dispatch', () => {
  beforeEach(() => {
    calls.chatModel.mockClear()
    calls.generateText.mockReset()
    // Default: return a stub generateText result so callLlm doesn't
    // crash reading `result.toolCalls` / `result.usage` / `result.text`.
    calls.generateText.mockResolvedValue({
      toolCalls: [],
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      ...stepResponse(),
    })
  })

  it('openai:* asks for the OpenAI adapter', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-4o-mini',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    expect(calls.chatModel).toHaveBeenCalledTimes(1)
    expect(calls.chatModel).toHaveBeenCalledWith('openai', 'gpt-4o-mini', expect.anything())
  })

  it('anthropic:* asks for the Anthropic adapter', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'anthropic:claude-3-5-haiku-20241022',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    expect(calls.chatModel).toHaveBeenCalledTimes(1)
    expect(calls.chatModel).toHaveBeenCalledWith(
      'anthropic',
      'claude-3-5-haiku-20241022',
      expect.anything(),
    )
  })

  it('google:* asks for the Google adapter', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'google:gemini-2.0-flash',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    expect(calls.chatModel).toHaveBeenCalledTimes(1)
    expect(calls.chatModel).toHaveBeenCalledWith(
      'google',
      'gemini-2.0-flash',
      expect.anything(),
    )
  })

  it('a bare model id still means OpenAI (backwards compat)', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'gpt-4o',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    expect(calls.chatModel).toHaveBeenCalledTimes(1)
    expect(calls.chatModel).toHaveBeenCalledWith('openai', 'gpt-4o', expect.anything())
  })

  it('reads the settings for the supplier it picked, not for another', async () => {
    // The config argument is resolved per supplier. Passing the wrong
    // one would hand a call the wrong key with nothing to catch it.
    process.env.ANTHROPIC_BASE_URL = 'https://anthropic-proxy/v1'
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'anthropic:claude-3-5-haiku-20241022',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    delete process.env.ANTHROPIC_BASE_URL

    expect(calls.chatModel.mock.calls[0]![2]).toMatchObject({
      baseURL: 'https://anthropic-proxy/v1',
    })
  })

  it('throws on unknown provider prefix (no silent fallback)', async () => {
    await expect(
      callLlm({
        billing: { orgId: 'org-test' },
        model: 'mistral:large',
        systemPrompt: 's',
        userPrompt: 'u',
        tools: {},
      }),
    ).rejects.toThrowError(/Unknown provider in model spec/)
    // The factory should not be asked for anything when parsing fails.
    expect(calls.chatModel).not.toHaveBeenCalled()
  })
})

describe('callLlm — telemetry metadata threading', () => {
  // From review of the switch to Phoenix: PhoenixObservabilityProvider's
  // `buildTelemetryOptions` returns `isEnabled: this.enabled` (gated
  // on PHOENIX_ENDPOINT) so AI SDK can skip input/output serialization
  // when nothing will be exported. Tests set the env so the provider's
  // enabled-mode behavior is what's exercised.
  const savedEndpoint = process.env.PHOENIX_ENDPOINT
  beforeEach(() => {
    process.env.PHOENIX_ENDPOINT = 'http://phoenix.test:6006'
    calls.chatModel.mockClear()
    calls.generateText.mockReset()
    calls.generateText.mockResolvedValue({
      toolCalls: [],
      text: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      ...stepResponse(),
    })
  })
  afterAll(() => {
    if (savedEndpoint === undefined) delete process.env.PHOENIX_ENDPOINT
    else process.env.PHOENIX_ENDPOINT = savedEndpoint
  })

  // The run reaches each AI SDK span as the runtime-context key
  // `ottotester.run.id`, which the call names in `includeRuntimeContext`
  // so the span records it. Hierarchy is OTel parent ids alone.
  it('threads traceId into the runtime context, and tells telemetry to record it', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-4o-mini',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
      traceId: 'run-abc-123',
    })
    const opts = calls.generateText.mock.calls[0][0]
    expect(opts.telemetry?.isEnabled).toBe(true)
    expect(opts.telemetry?.includeRuntimeContext).toEqual({ 'ottotester.run.id': true })
    expect(opts.runtimeContext).toEqual({ 'ottotester.run.id': 'run-abc-123' })
    expect(Object.keys(opts).filter((k) => k.startsWith('experimental_'))).toEqual([])
  })

  it('omits ottotester.run.id when traceId is not supplied', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-4o-mini',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
    })
    const opts = calls.generateText.mock.calls[0][0]
    expect(opts.telemetry?.isEnabled).toBe(true)
    expect(opts.telemetry?.includeRuntimeContext).toBeUndefined()
    expect(opts.runtimeContext).toBeUndefined()
  })

  // Regression guard: the call-site label option `agent`
  // becomes the AI SDK `functionId`, which surfaces in Langfuse as the
  // generation span name. Pins the rename (was `phase`) and the
  // `agent[:kind]` convention by checking that whatever we pass lands
  // verbatim in `telemetry.functionId`.
  it('threads opts.agent into telemetry.functionId', async () => {
    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-4o-mini',
      systemPrompt: 's',
      userPrompt: 'u',
      tools: {},
      agent: 'agent:extractor:gen-hints',
    })
    const opts = calls.generateText.mock.calls[0][0]
    expect(opts.telemetry?.functionId).toBe('agent:extractor:gen-hints')
  })
})
