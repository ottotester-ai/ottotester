/**
 * What a call through OttoCloud actually puts on the wire, and what it reads
 * back.
 *
 * `thinkingBudget.test.ts` pins the options the gate hands over, and
 * `modelClients.test.ts` pins which client is built. Both can be right while
 * the budget never reaches the request, because the client drops options it
 * does not read. That is the gap this file closes: it runs the real gate and
 * the real client against a stand-in gateway and reads the request body.
 *
 * The reasoning case drives the SDK's own tool loop rather than the gate,
 * because sending a turn's reasoning back is the SDK's step, not the gate's.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { generateText, stepCountIs, tool } from 'ai'
import { z } from 'zod'
import { chatModel, __resetModelClients } from '../modelClients.js'
import { callLlm, resetModelReasoningResolver, setModelReasoningResolver } from '../index.js'

const GATEWAY = 'http://gateway.test/v1'
const TOUCHED = ['MODEL_BASE_URL_OTTOCLOUD', 'MODEL_API_KEY_OTTOCLOUD', 'CALL_NOTE_SIGNING_KEY', 'THINKING_ANSWER_RESERVE']

/** One gateway answer: the message it returns, plus anything extra. */
interface Answer {
  message: Record<string, unknown>
  finishReason?: string
  usage?: Record<string, unknown>
  headers?: Record<string, string>
}

const text = (content: string): Answer => ({ message: { role: 'assistant', content } })

/** A stand-in gateway that answers in order and keeps every request body. */
function standInGateway(...answers: Answer[]) {
  const bodies: Record<string, unknown>[] = []
  const fetchMock = vi.fn(async (_input: unknown, init?: Parameters<typeof globalThis.fetch>[1]) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    const answer = answers[Math.min(bodies.length - 1, answers.length - 1)]!
    return new Response(
      JSON.stringify({
        id: `gen-${bodies.length}`,
        object: 'chat.completion',
        created: 0,
        model: 'openai/gpt-5-mini',
        choices: [{ index: 0, message: answer.message, finish_reason: answer.finishReason ?? 'stop' }],
        usage: answer.usage ?? { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json', ...answer.headers } },
    )
  })
  vi.stubGlobal('fetch', fetchMock)
  return { bodies }
}

let saved: Record<string, string | undefined> = {}

beforeEach(() => {
  saved = {}
  for (const k of TOUCHED) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  process.env['MODEL_BASE_URL_OTTOCLOUD'] = GATEWAY
  process.env['MODEL_API_KEY_OTTOCLOUD'] = 'occ-test-key'
  __resetModelClients()
  resetModelReasoningResolver()
})

afterEach(() => {
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  __resetModelClients()
  resetModelReasoningResolver()
  vi.unstubAllGlobals()
})

const ask = (extra: Record<string, unknown> = {}) =>
  callLlm({
    model: 'ottocloud:openai/gpt-5-mini',
    systemPrompt: 'sys',
    userPrompt: 'go',
    billing: { orgId: 'org-test' },
    ...extra,
  })

describe('the thinking budget reaches the gateway', () => {
  it('sends the budget and the output ceiling, with the default settings', async () => {
    const { bodies } = standInGateway(text('ok'))
    await ask()
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.model).toBe('openai/gpt-5-mini')
    expect(bodies[0]!.max_tokens).toBe(32_768)
    expect(bodies[0]!.reasoning).toEqual({ max_tokens: 32_768 - 8_192 })
  })

  it('sends no budget when the reserve is switched off', async () => {
    process.env['THINKING_ANSWER_RESERVE'] = 'off'
    const { bodies } = standInGateway(text('ok'))
    await ask()
    expect(bodies[0]).not.toHaveProperty('reasoning')
    expect(bodies[0]!.max_tokens).toBe(32_768)
  })

  it('sends no budget for a model the catalog says does not reason', async () => {
    setModelReasoningResolver(async () => false)
    const { bodies } = standInGateway(text('ok'))
    await ask()
    expect(bodies[0]).not.toHaveProperty('reasoning')
  })
})

describe('what is read back', () => {
  it("records the gateway's charge from its header, not a cost in the body", async () => {
    // The client reads `usage.cost` from the body as the aggregator's cost.
    // A gateway response must never be read that way: the header is what we
    // are billed.
    standInGateway({
      message: { role: 'assistant', content: 'ok' },
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.0166 },
      headers: { 'x-ottocloud-charge-cents': '5' },
    })
    const result = await ask()
    expect(result.usage.reportedCostCents).toBe(5)
  })

  it('sends a schema call with its JSON schema and reads the answer', async () => {
    const { bodies } = standInGateway(text('{"score":1}'))
    const result = await ask({ schema: z.object({ score: z.number() }) })
    const format = bodies[0]!.response_format as { type: string; json_schema?: { schema?: unknown } }
    expect(format.type).toBe('json_schema')
    expect(format.json_schema?.schema).toBeDefined()
    expect(result.object).toEqual({ score: 1 })
  })
})

describe("a model's reasoning goes back on the next step", () => {
  it('sends the signed reasoning back exactly once', async () => {
    // A model thinking with tools refuses its next step unless the reasoning
    // it sent comes back unchanged. Duplicated counts as changed.
    const details = [{ type: 'reasoning.text', text: 'look first', signature: 'sig-1', format: 'anthropic-claude-v1', index: 0 }]
    const { bodies } = standInGateway(
      {
        message: {
          role: 'assistant',
          content: null,
          reasoning: 'look first',
          reasoning_details: details,
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'look', arguments: '{}' } }],
        },
        finishReason: 'tool_calls',
      },
      text('done'),
    )

    await generateText({
      model: chatModel('ottocloud', 'anthropic/claude-sonnet-4', { apiKey: 'occ-test-key', baseURL: GATEWAY }),
      prompt: 'go',
      tools: { look: tool({ inputSchema: z.object({}), execute: async () => 'seen' }) },
      stopWhen: stepCountIs(2),
    })

    expect(bodies).toHaveLength(2)
    const messages = bodies[1]!.messages as Array<Record<string, unknown>>
    const assistant = messages.filter((m) => m.role === 'assistant')
    expect(assistant).toHaveLength(1)
    expect(assistant[0]!.reasoning_details).toEqual(details)
  })
})
