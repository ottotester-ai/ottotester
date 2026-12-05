/**
 * `callLlm` gate-capability tests.
 *
 * The gate now wraps BOTH `generateText` (text/tool mode) and
 * `generateObject` (structured mode), accepts the agent-loop call shape
 * (`messages` / `abortSignal` / `maxOutputTokens` / `stopWhen`), exposes
 * the richer result the agent loop consumes (`toolCallId` /
 * `responseMessages` / `finishReason`), normalizes usage cross-provider,
 * and persists through an injected `LlmUsageSink` exactly once. No caller
 * is migrated yet — these tests pin the gate's new surface directly.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { tool } from 'ai'
import { MockLanguageModelV4, finish, v4Usage } from './_mockModel.js'
import { z } from 'zod'

import { callLlm } from '@server/infrastructure/llm/index.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'

function mockModel(opts: {
  content: Array<Record<string, unknown>>
  finishReason?: ReturnType<typeof finish>
  usage?: ReturnType<typeof v4Usage>
  providerMetadata?: Record<string, unknown>
}) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: opts.content as never,
      finishReason: opts.finishReason ?? finish('stop'),
      usage: opts.usage ?? v4Usage(100, 20),
      ...(opts.providerMetadata ? { providerMetadata: opts.providerMetadata as never } : {}),
      warnings: [],
    }),
  })
}

const doneTool = tool({ description: 'done', inputSchema: z.object({ ok: z.boolean() }) })

describe('callLlm gate', () => {
  it('messages mode: accepts a multi-turn array and exposes toolCallId + finishReason + responseMessages', async () => {
    const model = mockModel({
      content: [{ type: 'tool-call', toolCallId: 'tc_1', toolName: 'done', input: JSON.stringify({ ok: true }) }],
      finishReason: finish('tool-calls'),
    })
    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'go' },
      ],
      tools: { done: doneTool },
    })
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0].toolCallId).toBe('tc_1') // the highest-risk parity field
    expect(result.toolCalls[0].args).toEqual({ ok: true })
    expect(result.finishReason).toBe('tool-calls')
    // The turn the agent loop appends to its history: in AI SDK 7 it comes
    // from `responseMessages`, not the final step's `response.messages`.
    expect(result.responseMessages).toEqual([
      expect.objectContaining({
        role: 'assistant',
        content: [expect.objectContaining({ type: 'tool-call', toolCallId: 'tc_1', toolName: 'done', input: { ok: true } })],
      }),
    ])
  })

  it('normalizes usage cross-provider — back-compat trio + cache-read breakdown', async () => {
    const model = mockModel({
      content: [{ type: 'text', text: 'hi' }],
      usage: v4Usage(1000, 50, { cacheRead: 800 }),
    })
    const result = await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    // Trio (back-compat — existing readers).
    expect(result.usage.promptTokens).toBe(1000)
    expect(result.usage.completionTokens).toBe(50)
    expect(result.usage.totalTokens).toBe(1050)
    // Normalized breakdown.
    expect(result.usage.inputTokens).toBe(1000)
    expect(result.usage.cacheReadTokens).toBe(800)
    expect(result.usage.cacheWriteTokens).toBe(0)
  })

  it('reads cache reads and writes from the usage details, whoever the supplier', async () => {
    const model = mockModel({
      content: [{ type: 'text', text: 'hi' }],
      usage: v4Usage(2000, 30, { cacheRead: 1500, cacheWrite: 300 }),
    })
    const result = await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    expect(result.usage.cacheReadTokens).toBe(1500)
    expect(result.usage.cacheWriteTokens).toBe(300)
  })

  it('persists usage through the sink exactly once', async () => {
    const sink: LlmUsageSink = { record: vi.fn() }
    const model = mockModel({ content: [{ type: 'text', text: 'hi' }] })
    await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, usageSink: sink, agent: 'agent:test', billing: { orgId: 'org-test' } })
    expect(sink.record).toHaveBeenCalledTimes(1)
    const entry = (sink.record as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(entry.usage.promptTokens).toBe(100)
    expect(entry.agent).toBe('agent:test')
  })

  it('no sink → still normalizes usage, no throw, nothing persisted', async () => {
    const model = mockModel({ content: [{ type: 'text', text: 'hi' }] })
    const result = await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    expect(result.usage.totalTokens).toBe(120)
  })

  it('records nothing when the provider call throws (record only on a usage-bearing response)', async () => {
    const sink: LlmUsageSink = { record: vi.fn() }
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error('provider boom')
      },
    })
    await expect(
      callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, usageSink: sink, billing: { orgId: 'org-test' } }),
    ).rejects.toThrow(/boom/)
    expect(sink.record).not.toHaveBeenCalled()
  })

  it('throws when neither messages nor userPrompt is supplied', async () => {
    const model = mockModel({ content: [{ type: 'text', text: 'x' }] })
    await expect(
      callLlm({ model, systemPrompt: 's', tools: {}, billing: { orgId: 'org-test' } }),
    ).rejects.toThrow(/messages.*userPrompt|userPrompt/)
  })

  it('throws when both messages and systemPrompt/userPrompt are supplied (no silent ignore)', async () => {
    const model = mockModel({ content: [{ type: 'text', text: 'x' }] })
    await expect(
      callLlm({
        billing: { orgId: 'org-test' },
        model,
        messages: [{ role: 'user', content: 'go' }],
        userPrompt: 'also-this',
        tools: {},
      }),
    ).rejects.toThrow(/not both/)
  })

  it('a sink that throws does not fail the LLM call (best-effort contract)', async () => {
    const sink: LlmUsageSink = {
      record: () => {
        throw new Error('sink boom')
      },
    }
    const model = mockModel({ content: [{ type: 'text', text: 'hi' }] })
    const result = await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, usageSink: sink, billing: { orgId: 'org-test' } })
    expect(result.usage.totalTokens).toBe(120) // call succeeded despite the sink throwing
  })

  it('structured mode: routes through generateObject and returns the parsed object', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text', text: JSON.stringify({ ok: true, n: 7 }) }],
        finishReason: finish('stop'),
        usage: v4Usage(30, 10),
        warnings: [],
      }),
    })
    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model,
      systemPrompt: 's',
      userPrompt: 'extract',
      schema: z.object({ ok: z.boolean(), n: z.number() }),
    })
    expect(result.object).toEqual({ ok: true, n: 7 })
    expect(result.toolCalls).toHaveLength(0)
    expect(result.usage.promptTokens).toBe(30)
  })

  it('structured mode: the model receives the strict form, and a null reads back as left out', async () => {
    // Asserted on what the MODEL was handed, not on what the gate was asked
    // for: an optional field sent as optional is the request OpenAI refuses.
    let sentSchema: Record<string, any> | undefined
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        sentSchema = (options.responseFormat as { schema?: Record<string, any> }).schema
        return {
          content: [{ type: 'text', text: JSON.stringify({ name: 'x', note: null }) }],
          finishReason: finish('stop'),
          usage: v4Usage(1, 1),
          warnings: [],
        }
      },
    })
    const result = await callLlm({
      billing: { orgId: 'org-test' },
      model,
      systemPrompt: 's',
      userPrompt: 'extract',
      schema: z.object({ name: z.string(), note: z.string().optional() }),
    })
    expect(sentSchema?.required).toEqual(['name', 'note'])
    expect(sentSchema?.properties.note).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] })
    expect(result.object).toStrictEqual({ name: 'x' })
  })
})

/**
 * Output ceiling.
 *
 * The ceiling used to live in the agent runner alone, which left every other
 * caller — the auditor judge, the candidate proposer, the dedup judge —
 * unbounded. It now lives here, in the gate's shared options, so "every LLM
 * call is capped" is a property of the gate rather than a convention each
 * call site has to remember.
 *
 * These assert on what the MODEL actually received, not on what the gate was
 * asked for: a default that never reaches the provider is the failure this
 * change exists to prevent.
 */
describe('callLlm — output ceiling', () => {
  const CEILING_DEFAULT = 32_768

  /** Captures the options the SDK hands the provider. */
  function capturingModel() {
    const seen: Array<Record<string, unknown>> = []
    const model = new MockLanguageModelV4({
      doGenerate: async (options: Record<string, unknown>) => {
        seen.push(options)
        return {
          content: [{ type: 'text', text: 'ok' }] as never,
          finishReason: finish('stop'),
          usage: v4Usage(10, 5),
          warnings: [],
        }
      },
    })
    return { model, seen }
  }

  const originalEnv = process.env.MAX_COMPLETION_TOKENS
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.MAX_COMPLETION_TOKENS
    else process.env.MAX_COMPLETION_TOKENS = originalEnv
  })

  it('applies the default when the caller sets no ceiling', async () => {
    delete process.env.MAX_COMPLETION_TOKENS
    const { model, seen } = capturingModel()
    await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    expect(seen[0]!.maxOutputTokens).toBe(CEILING_DEFAULT)
  })

  it('never overrides a caller that capped itself', async () => {
    // The gate is a shared seam. A caller with a deliberate reason to cap
    // lower — a cheap liveness probe, say — must keep its own value.
    delete process.env.MAX_COMPLETION_TOKENS
    const { model, seen } = capturingModel()
    await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, maxOutputTokens: 16, billing: { orgId: 'org-test' } })
    expect(seen[0]!.maxOutputTokens).toBe(16)
  })

  it('applies the default to STRUCTURED calls too, not just text/tool calls', async () => {
    // The proposer path goes through `generateObject`. If the default lived
    // anywhere but the shared options object this would silently stay
    // uncapped, and "every LLM call" would be false.
    delete process.env.MAX_COMPLETION_TOKENS
    const seen: Array<Record<string, unknown>> = []
    const model = new MockLanguageModelV4({
      doGenerate: async (options: Record<string, unknown>) => {
        seen.push(options)
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] as never,
          finishReason: finish('stop'),
          usage: v4Usage(10, 5),
          warnings: [],
        }
      },
    })
    await callLlm({ model, systemPrompt: 's', userPrompt: 'u', schema: z.object({ ok: z.boolean() }), billing: { orgId: 'org-test' } })
    expect(seen[0]!.maxOutputTokens).toBe(CEILING_DEFAULT)
  })

  it('honors a valid environment override', async () => {
    process.env.MAX_COMPLETION_TOKENS = '4096'
    const { model, seen } = capturingModel()
    await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    expect(seen[0]!.maxOutputTokens).toBe(4096)
  })

  // A typo in an env var must not disable the ceiling or fail every call —
  // same posture as the gate timeout, which also falls back rather than
  // treating a bad value as "off".
  for (const [label, raw] of [
    ['empty', ''],
    ['non-numeric', 'lots'],
    ['zero', '0'],
    ['negative', '-1'],
    ['fractional', '1234.5'],
  ] as const) {
    it(`falls back to the default on a ${label} value`, async () => {
      process.env.MAX_COMPLETION_TOKENS = raw
      const { model, seen } = capturingModel()
      await callLlm({ model, systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
      expect(seen[0]!.maxOutputTokens).toBe(CEILING_DEFAULT)
    })
  }
})
