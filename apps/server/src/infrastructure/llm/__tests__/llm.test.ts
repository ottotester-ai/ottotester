/**
 * LLM wrapper tests.
 *
 * Pins the contract that the parallel migration agents will conform to:
 *
 *   1. `callLlm` accepts a pre-resolved AI SDK `LanguageModel` via the
 *      `model` option (so test mocks bypass real OpenAI clients).
 *   2. `toolChoice: { toolName }` forces the model to call that tool;
 *      the wrapper sends that tool alone with the choice `required`,
 *      never a named choice, which some local model servers refuse.
 *   3. The returned `toolCalls` array has args already JSON-parsed.
 *   4. The returned `usage` exposes the legacy `{ promptTokens,
 *      completionTokens, totalTokens }` trio that `TokenTracker` reads,
 *      mapped from AI SDK's `inputTokens / outputTokens / totalTokens`.
 *
 * No real network calls. The smoke test
 * (`llm.smoke.test.ts.skip`-style, opt-in via `RUN_LLM_SMOKE=1`) is
 * separate.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { tool } from 'ai'
import { MockLanguageModelV4, finish, v4Usage } from './_mockModel.js'
import { z } from 'zod'

import { callLlm } from '@server/infrastructure/llm/index.js'
import { chatModel } from '@server/infrastructure/llm/modelClients.js'

/** Minimal v2 mock-result helper. AI SDK v5 ships against
 * `LanguageModelV2`; the `doGenerate` callback returns the shape
 * below and the SDK normalizes to the `generateText` result we
 * read at the wrapper layer. v5's `usage` is a flat object (vs
 * v6/v3's nested input/output token details) — the wrapper test
 * reads through that flatness directly. */
function mockToolCallResult(toolName: string, args: object) {
  return {
    content: [
      {
        type: 'tool-call' as const,
        toolCallId: 'call_test_1',
        toolName,
        input: JSON.stringify(args),
      },
    ],
    finishReason: finish('tool-calls'),
    usage: v4Usage(100, 20),
    warnings: [],
  }
}

const sampleDoneTool = tool({
  description: 'Submit extracted hints from analysis.',
  inputSchema: z.object({
    hints: z.array(
      z.object({
        category: z.enum(['selector', 'timing', 'navigation', 'interaction', 'assertion', 'structure']),
        description: z.string(),
        sourceTest: z.string(),
      }),
    ),
    summary: z.string(),
  }),
})

const sampleNoteTool = tool({
  description: 'Leave a note.',
  inputSchema: z.object({ note: z.string() }),
})

describe('callLlm — wrapper contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('extracts a forced tool call with args already JSON-parsed', async () => {
    const args = {
      hints: [
        {
          category: 'selector' as const,
          description: 'Use form-anchored locator',
          sourceTest: 'login-as-subscriber',
        },
      ],
      summary: 'one selector hint extracted',
    }

    const mockModel = new MockLanguageModelV4({
      doGenerate: async () => mockToolCallResult('done', args),
    })

    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model: mockModel,
      systemPrompt: 'system test',
      userPrompt: 'user test',
      tools: { done: sampleDoneTool },
      toolChoice: { toolName: 'done' },
    })

    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].toolName).toBe('done')
    // Args already JSON-decoded — wrapper hides the AI SDK-internal
    // string representation. Call sites read .args as a typed object.
    expect(result.toolCalls[0].args).toEqual(args)
  })

  it('sends a forced tool alone, with its definition unchanged, and the choice required', async () => {
    let seen: { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>; toolChoice?: unknown } = {}
    const mockModel = new MockLanguageModelV4({
      doGenerate: async (options) => {
        seen = options as typeof seen
        return mockToolCallResult('done', { hints: [], summary: 'none' })
      },
    })

    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model: mockModel,
      systemPrompt: 'system test',
      userPrompt: 'user test',
      tools: { done: sampleDoneTool, note: sampleNoteTool },
      toolChoice: { toolName: 'done' },
    })

    expect(seen.tools?.map(t => t.name)).toEqual(['done'])
    expect(seen.tools?.[0].description).toBe('Submit extracted hints from analysis.')
    expect(seen.tools?.[0].inputSchema).toMatchObject({ properties: { hints: { type: 'array' }, summary: { type: 'string' } } })
    expect(seen.toolChoice).toEqual({ type: 'required' })
    expect(result.toolCalls[0]).toMatchObject({ toolName: 'done', args: { hints: [], summary: 'none' } })
  })

  it('sends every tool and leaves the choice to the model when no tool is forced', async () => {
    let seen: { tools?: Array<{ name: string }>; toolChoice?: unknown } = {}
    const mockModel = new MockLanguageModelV4({
      doGenerate: async (options) => {
        seen = options as typeof seen
        return mockToolCallResult('note', { note: 'hello' })
      },
    })

    await callLlm({
      billing: { orgId: 'org-test' },
      model: mockModel,
      systemPrompt: 'system test',
      userPrompt: 'user test',
      tools: { done: sampleDoneTool, note: sampleNoteTool },
    })

    expect(seen.tools?.map(t => t.name)).toEqual(['done', 'note'])
    expect(seen.toolChoice).not.toEqual({ type: 'required' })
  })

  it('asks an OpenAI-compatible server for tool_choice "required" and one tool, which LM Studio accepts', async () => {
    let body: { tool_choice?: unknown; tools?: Array<{ function: { name: string } }> } = {}
    // A local server is reached by pointing the OpenAI supplier at it, so
    // the request goes out the way the OpenAI client builds it.
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 0,
        model: 'local-model',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'done', arguments: JSON.stringify({ hints: [], summary: 'none' }) } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model: chatModel('openai', 'local-model', { apiKey: 'test-key', baseURL: 'http://lmstudio.test/v1' }),
      systemPrompt: 'system test',
      userPrompt: 'user test',
      tools: { done: sampleDoneTool, note: sampleNoteTool },
      toolChoice: { toolName: 'done' },
    })

    expect(body.tool_choice).toBe('required')
    expect(body.tools?.map(t => t.function.name)).toEqual(['done'])
    expect(result.toolCalls[0]).toMatchObject({ toolName: 'done', args: { hints: [], summary: 'none' } })
  })

  it('maps AI SDK usage to TokenTracker-shaped usage', async () => {
    const mockModel = new MockLanguageModelV4({
      doGenerate: async () =>
        mockToolCallResult('done', { hints: [], summary: 'no hints' }),
    })

    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model: mockModel,
      systemPrompt: 's',
      userPrompt: 'u',
      tools: { done: sampleDoneTool },
      toolChoice: { toolName: 'done' },
    })

    // The AI SDK's `generateText` flattens the lower-level
    // input/output token *details* into top-level numbers. The
    // wrapper preserves only the trio TokenTracker reads today —
    // nothing more leaks into call sites.
    expect(result.usage.promptTokens).toBe(100)
    expect(result.usage.completionTokens).toBe(20)
    expect(result.usage.totalTokens).toBe(120)
  })

  it('returns empty toolCalls and the residual text when the model emits text instead of a tool call', async () => {
    const mockModel = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text' as const, text: 'plain answer' }],
        finishReason: finish('stop'),
        usage: v4Usage(10, 5),
        warnings: [],
      }),
    })

    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model: mockModel,
      systemPrompt: 's',
      userPrompt: 'u',
      tools: { done: sampleDoneTool },
      // No toolChoice — model decides; here it chose text.
    })

    expect(result.toolCalls).toHaveLength(0)
    expect(result.text).toBe('plain answer')
  })

  it('honors temperature override', async () => {
    let captured: { temperature?: number } = {}
    const mockModel = new MockLanguageModelV4({
      doGenerate: async (opts) => {
        captured.temperature = opts.temperature
        return mockToolCallResult('done', { hints: [], summary: '' })
      },
    })

    await callLlm({
      billing: { orgId: 'org-test' },
      model: mockModel,
      systemPrompt: 's',
      userPrompt: 'u',
      tools: { done: sampleDoneTool },
      toolChoice: { toolName: 'done' },
      temperature: 0.7,
    })

    expect(captured.temperature).toBe(0.7)
  })
})
