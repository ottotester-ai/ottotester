/**
 * `AgentRunner` provider dispatch.
 *
 * Pins that `AgentRunner.runIteration` routes its `generateText` call
 * through the wrapper's `resolveModel`, so multi-turn agents (planner,
 * generator, healer) honor `provider:model` specs the same way
 * single-shot `callLlm` consumers do.
 *
 * The runner used to import `openaiProvider` directly and call
 * `.chat(modelId)` — that locked every multi-turn agent to OpenAI even
 * when callers passed `anthropic:...` / `google:...` specs. The fix
 * was to swap that direct provider call for `resolveModel(modelId)`,
 * which dispatches by `provider:` prefix.
 *
 * Mirrors the pattern in `infrastructure/llm/__tests__/resolveModel.test.ts`:
 * stub the AI SDK provider factories at module load (`vi.mock` is
 * hoisted), drive the runner with each provider spec, and assert which
 * factory got invoked. Stubs `generateText` so no real LLM call escapes
 * the test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

// Capture the model arg that each provider factory received so the
// tests can assert WHICH provider got called for each spec shape.
// Reset between tests via `beforeEach`.
const calls = {
  openaiChat: vi.fn<(modelId: string) => string>((m) => `openai-chat:${m}`),
  anthropic: vi.fn<(modelId: string) => string>((m) => `anthropic:${m}`),
  google: vi.fn<(modelId: string) => string>((m) => `google:${m}`),
  generateText: vi.fn(),
}

// Hoisted: vitest moves this above the imports so the module under test
// sees the stub at evaluation time. One mock where there were three:
// the client factory is the only thing that touches a
// provider SDK, and `providerImportGuard.test.ts` fails if a test reaches
// past it. Dispatching to the same per-supplier stubs keeps every
// assertion below saying what it said before.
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
    supplier === 'anthropic'
      ? calls.anthropic(modelId)
      : supplier === 'google'
        ? calls.google(modelId)
        : calls.openaiChat(modelId),
  }
})

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    generateText: calls.generateText,
  }
})

// Import AFTER the mocks so the module-level singletons in
// `infrastructure/llm/index.ts` capture our stubbed factories.
const { AgentRunner } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

let runDir: string

function makeRunner(model: string) {
  return new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'planner',
    orgId: 'org-test',
    runDir,
    model,
    // No tools — the runner will see `finishReason: 'stop'` and
    // complete after one iteration without entering the tool-dispatch
    // path. That keeps the test surface to the one assertion we care
    // about: which provider factory got called.
  })
}

beforeEach(() => {
  calls.openaiChat.mockClear()
  calls.anthropic.mockClear()
  calls.google.mockClear()
  calls.generateText.mockReset()
  // Single-iteration stub: no tool calls + `finishReason: 'stop'` so
  // the runner exits after one model call. `response.messages` is the
  // shape AI SDK's `generateText` returns — empty array is fine, the
  // runner just iterates it.
  calls.generateText.mockResolvedValue({
    toolCalls: [],
    text: 'ok',
    finishReason: 'stop',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...stepResponse([]),
  })
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-dispatch-'))
})

afterEach(() => {
  // Best-effort cleanup so the suite doesn't leak `agent-dispatch-*`
  // tmp directories on CI runners or local dev machines. Matches the
  // pattern in `generatorRetry.test.ts`.
  try {
    fs.rmSync(runDir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

describe('AgentRunner — telemetry metadata threading', () => {
  // `functionId` shape is `agent:<name>` (matching the `agent[:kind]`
  // convention every other callLlm site uses). The run reaches the AI SDK
  // span as the runtime-context key `ottotester.run.id`.
  it('sets functionId: agent:<name> and threads runId through the runtime context', async () => {
    const runner = new AgentRunner({
      tokenTracker: new TokenTracker(),
      systemPrompt: 'sys',
      agentName: 'generator',
      orgId: 'org-test',
      runDir,
      model: 'openai:gpt-4o-mini',
      traceId: 'run-abc-123',
    })
    await runner.run('user message')
    const opts = calls.generateText.mock.calls[0][0]
    expect(opts.telemetry?.functionId).toBe('agent:generator')
    expect(opts.runtimeContext).toEqual({ 'ottotester.run.id': 'run-abc-123' })
  })
})

describe('AgentRunner — provider dispatch via resolveModel', () => {
  it("openai:* dispatches through openaiProvider.chat (not the bare callable)", async () => {
    const runner = makeRunner('openai:gpt-4o-mini')
    await runner.run('user message')
    expect(calls.openaiChat).toHaveBeenCalledTimes(1)
    expect(calls.openaiChat).toHaveBeenCalledWith('gpt-4o-mini')
    expect(calls.anthropic).not.toHaveBeenCalled()
    expect(calls.google).not.toHaveBeenCalled()
  })

  it('anthropic:* dispatches through anthropicProvider as a plain callable', async () => {
    const runner = makeRunner('anthropic:claude-3-5-haiku-20241022')
    await runner.run('user message')
    expect(calls.anthropic).toHaveBeenCalledTimes(1)
    expect(calls.anthropic).toHaveBeenCalledWith('claude-3-5-haiku-20241022')
    expect(calls.openaiChat).not.toHaveBeenCalled()
    expect(calls.google).not.toHaveBeenCalled()
  })

  it('google:* dispatches through googleProvider as a plain callable', async () => {
    const runner = makeRunner('google:gemini-2.0-flash')
    await runner.run('user message')
    expect(calls.google).toHaveBeenCalledTimes(1)
    expect(calls.google).toHaveBeenCalledWith('gemini-2.0-flash')
    expect(calls.openaiChat).not.toHaveBeenCalled()
    expect(calls.anthropic).not.toHaveBeenCalled()
  })

  it('bare model id (no prefix) dispatches through openaiProvider.chat (backwards compat)', async () => {
    const runner = makeRunner('gpt-4o')
    await runner.run('user message')
    expect(calls.openaiChat).toHaveBeenCalledTimes(1)
    expect(calls.openaiChat).toHaveBeenCalledWith('gpt-4o')
    expect(calls.anthropic).not.toHaveBeenCalled()
    expect(calls.google).not.toHaveBeenCalled()
  })
})
