/**
 * `AgentRunner` prompt-cache breakpoint.
 *
 * Pins that `run()` marks the end of the system prompt (`messages[0]`,
 * shared by every run of the agent) and the end of the initial user
 * message (`messages[1]`, shared by the run's later turns) with the
 * Anthropic ephemeral cache option when (and only when) the resolved model
 * needs an explicit breakpoint and the kill switch is on. The marked option flows through `callLlm`
 * unchanged to the SDK, so we assert on what `generateText` actually
 * received (the full path: run → mark → gate → SDK), not just internal
 * state.
 *
 * Mirrors `agentRunnerDispatch.test.ts`: stub `generateText` so no real
 * LLM call escapes, drive `run()`, inspect the forwarded request.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = {
  generateText: vi.fn(),
}

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText }
})

const { AgentRunner } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

let runDir: string
const originalFlag = process.env.LLM_PROMPT_CACHE_ENABLED

function makeRunner(model: string) {
  return new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'planner',
    orgId: 'org-test',
    runDir,
    model,
  })
}

/** The `messages` array `generateText` received on the first call. */
function forwardedMessages(): Array<{ role: string; content: unknown; providerOptions?: unknown }> {
  return calls.generateText.mock.calls[0][0].messages
}

/** The system messages `generateText` received on the first call. */
function forwardedInstructions(): Array<{ role: string; content: unknown; providerOptions?: unknown }> {
  return calls.generateText.mock.calls[0][0].instructions
}

const EPHEMERAL = { anthropic: { cacheControl: { type: 'ephemeral' } } }

beforeEach(() => {
  calls.generateText.mockReset()
  // Single-iteration stub: no tool calls + finishReason 'stop' so the
  // runner exits after one model call.
  calls.generateText.mockResolvedValue({
    toolCalls: [],
    text: 'ok',
    finishReason: 'stop',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...stepResponse([]),
  })
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cache-'))
  // Default-on for the common case; the kill-switch test overrides.
  delete process.env.LLM_PROMPT_CACHE_ENABLED
})

afterEach(() => {
  if (originalFlag === undefined) delete process.env.LLM_PROMPT_CACHE_ENABLED
  else process.env.LLM_PROMPT_CACHE_ENABLED = originalFlag
  try {
    fs.rmSync(runDir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

describe('AgentRunner — prompt-cache breakpoint', () => {
  it('marks the system prompt and the first user message for a direct Anthropic model (flag default on)', async () => {
    const runner = makeRunner('anthropic:claude-3-5-sonnet-20241022')
    await runner.run('the task')
    const messages = forwardedMessages()
    expect(messages[0].providerOptions).toEqual(EPHEMERAL)
    // Content is untouched — caching is transparent to the model. The
    // system message went to `instructions`, so the task is first here.
    expect(forwardedInstructions()).toEqual([{ role: 'system', content: 'sys', providerOptions: EPHEMERAL }])
    expect(messages[0].content).toBe('the task')
  })

  it('marks the system prompt and the first user message for Anthropic via OpenRouter', async () => {
    const runner = makeRunner('openrouter:anthropic/claude-3.5-sonnet')
    await runner.run('the task')
    expect(forwardedInstructions()[0].providerOptions).toEqual(EPHEMERAL)
    expect(forwardedMessages()[0].providerOptions).toEqual(EPHEMERAL)
  })

  it('does NOT mark for OpenAI (auto-caches)', async () => {
    const runner = makeRunner('openai:gpt-4o-mini')
    await runner.run('the task')
    expect(forwardedMessages()[0].providerOptions).toBeUndefined()
    expect(forwardedInstructions()[0].providerOptions).toBeUndefined()
  })

  it('does NOT mark for a non-Anthropic OpenRouter sub-provider', async () => {
    const runner = makeRunner('openrouter:google/gemini-2.5-pro')
    await runner.run('the task')
    expect(forwardedMessages()[0].providerOptions).toBeUndefined()
    expect(forwardedInstructions()[0].providerOptions).toBeUndefined()
  })

  it('does NOT mark when the kill switch is off, even for Anthropic', async () => {
    process.env.LLM_PROMPT_CACHE_ENABLED = 'false'
    const runner = makeRunner('anthropic:claude-3-5-sonnet-20241022')
    await runner.run('the task')
    expect(forwardedMessages()[0].providerOptions).toBeUndefined()
    expect(forwardedInstructions()[0].providerOptions).toBeUndefined()
  })
})
