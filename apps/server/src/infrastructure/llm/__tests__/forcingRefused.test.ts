/**
 * The "forcing refused" supplier fix, through the real adapters and the real
 * gate, against a stand-in supplier.
 *
 * The aggregator's refusal is the body a real call got back for Claude
 * Sonnet 5.5 with a forced tool, kept in `fixtures/` with its request id
 * replaced and the list of earlier routing attempts left out. The gateway's
 * refusal uses its own "not accepted" code.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { tool } from 'ai'
import { z } from 'zod'
import { context as otelContext, trace as otelTrace } from '@opentelemetry/api'
import { readFileSync } from 'node:fs'
import { __resetModelClients } from '../modelClients.js'
import { callLlm, resetModelReasoningResolver } from '../index.js'

const AGGREGATOR = 'http://aggregator.test/api/v1'
const GATEWAY = 'http://gateway.test/v1'
const TOUCHED = [
  'MODEL_BASE_URL_OPENROUTER', 'MODEL_API_KEY_OPENROUTER',
  'MODEL_BASE_URL_OTTOCLOUD', 'MODEL_API_KEY_OTTOCLOUD',
  'CALL_NOTE_SIGNING_KEY', 'MAX_LLM_CALL_SECONDS',
]

const AGGREGATOR_REFUSAL = readFileSync(
  new URL('./fixtures/openrouterForcingRefused.json', import.meta.url), 'utf8',
)
const GATEWAY_REFUSAL = JSON.stringify({
  error: { code: 'request_not_accepted', message: 'The model could not take this request as sent.' },
})

type Reply = { status: number; body: string } | 'hang'

const toolReply = (name: string, args: Record<string, unknown>): Reply => ({
  status: 200,
  body: JSON.stringify({
    id: 'gen-1', object: 'chat.completion', created: 0, model: 'm',
    choices: [{
      index: 0,
      message: {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }),
})

/** A stand-in supplier that answers in order and keeps every request body. */
function standIn(...replies: Reply[]) {
  const bodies: Record<string, any>[] = []
  vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    const reply = replies[Math.min(bodies.length - 1, replies.length - 1)]!
    if (reply === 'hang') {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new Error('aborted')))
      })
    }
    return new Response(reply.body, { status: reply.status, headers: { 'content-type': 'application/json' } })
  }))
  return { bodies }
}

const submit = tool({ description: 'Submit the result.', inputSchema: z.object({ score: z.number() }) })
const other = tool({ description: 'Something else.', inputSchema: z.object({}) })

function forced(model: string, extra: Record<string, unknown> = {}) {
  return callLlm({
    model,
    systemPrompt: 'You grade things.',
    userPrompt: 'Grade this.',
    tools: { submit, other },
    toolChoice: { toolName: 'submit' },
    billing: { orgId: 'org-test' },
    ...extra,
  })
}

let saved: Record<string, string | undefined> = {}
beforeEach(() => {
  saved = {}
  for (const k of TOUCHED) { saved[k] = process.env[k]; delete process.env[k] }
  process.env['MODEL_BASE_URL_OPENROUTER'] = AGGREGATOR
  process.env['MODEL_API_KEY_OPENROUTER'] = 'test-key'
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

describe.each([
  { name: 'the aggregator', model: 'openrouter:anthropic/claude-sonnet-5.5', refusal: AGGREGATOR_REFUSAL, supplier: 'OpenRouter' },
  { name: 'the gateway', model: 'ottocloud:anthropic/claude-sonnet-5.5', refusal: GATEWAY_REFUSAL, supplier: 'OttoCloud' },
])('$name refuses a forced call', ({ model, refusal, supplier }) => {
  it('sends it once more with auto, the same single tool, and the added line, and returns the tool call', async () => {
    const { bodies } = standIn({ status: 400, body: refusal }, toolReply('submit', { score: 3 }))
    const lines: string[] = []
    const result = await forced(model, { log: (m: string) => lines.push(m) })

    expect(bodies).toHaveLength(2)
    expect(bodies[0]!.tool_choice).toBe('required')
    expect(bodies[1]!.tool_choice).toBe('auto')
    expect(bodies[1]!.tools).toEqual(bodies[0]!.tools)
    expect(bodies[1]!.tools.map((t: any) => t.function.name)).toEqual(['submit'])
    const textOf = (content: unknown): string =>
      typeof content === 'string' ? content : (content as Array<{ text: string }>).map(p => p.text).join('')
    const systemOf = (b: Record<string, any>) => b.messages.filter((m: any) => m.role === 'system').map((m: any) => textOf(m.content))
    expect(systemOf(bodies[0]!)).toEqual(['You grade things.'])
    expect(systemOf(bodies[1]!)).toEqual(['You grade things.', 'Answer by calling the tool "submit". Do not answer in prose.'])
    expect(result.toolCalls).toEqual([expect.objectContaining({ toolName: 'submit', args: { score: 3 } })])

    // One fixed line naming the fix, the supplier and the model, with no reply text.
    expect(lines.filter(l => l.startsWith('[supplier fix]'))).toEqual([
      `[supplier fix] forcing refused: ${supplier} refused a forced tool call for anthropic/claude-sonnet-5.5; sent once more without forcing.`,
    ])
  })

  it('resends once per call: an SDK retry after a 500 on the resend goes out unforced', async () => {
    const { bodies } = standIn(
      { status: 400, body: refusal },
      { status: 500, body: JSON.stringify({ error: { message: 'busy' } }) },
      toolReply('submit', { score: 2 }),
    )
    const lines: string[] = []
    const result = await forced(model, { log: (m: string) => lines.push(m) })
    expect(bodies.map(b => b.tool_choice)).toEqual(['required', 'auto', 'auto'])
    expect(lines.filter(l => l.startsWith('[supplier fix]'))).toHaveLength(1)
    expect(result.toolCalls).toEqual([expect.objectContaining({ toolName: 'submit', args: { score: 2 } })])
  })

  it('puts one event on the trace', async () => {
    standIn({ status: 400, body: refusal }, toolReply('submit', { score: 3 }))
    const events: Array<{ name: string; attrs: unknown }> = []
    const span = {
      addEvent: (name: string, attrs: unknown) => { events.push({ name, attrs }); return span },
      isRecording: () => true,
      spanContext: () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 1 }),
      setAttribute: () => span, setAttributes: () => span, setStatus: () => span,
      updateName: () => span, end: () => {}, recordException: () => {}, addLink: () => span, addLinks: () => span,
    }
    const spy = vi.spyOn(otelTrace, 'getActiveSpan').mockReturnValue(span as never)
    try {
      await otelContext.with(otelContext.active(), () => forced(model))
    } finally {
      spy.mockRestore()
    }
    expect(events.filter(e => e.name === 'supplierFix')).toEqual([
      { name: 'supplierFix', attrs: { fix: 'forcing refused', supplier, model: 'anthropic/claude-sonnet-5.5' } },
    ])
  })

  it('makes no resend when the call times out during the first request', async () => {
    process.env['MAX_LLM_CALL_SECONDS'] = '1'
    const { bodies } = standIn('hang', toolReply('submit', { score: 3 }))
    await expect(forced(model)).rejects.toThrow()
    expect(bodies).toHaveLength(1)
  })

  it('makes no resend when the caller cancels during the first request', async () => {
    const { bodies } = standIn('hang', toolReply('submit', { score: 3 }))
    const controller = new AbortController()
    const call = forced(model, { abortSignal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    await expect(call).rejects.toThrow()
    expect(bodies).toHaveLength(1)
  })

  it.each([
    { what: 'a 400 with another reason', reply: { status: 400, body: JSON.stringify({ error: { code: 'invalid_prompt', message: 'Prompt too long.' } }) } },
    { what: 'a 429', reply: { status: 429, body: refusal } },
    { what: 'a 500', reply: { status: 500, body: refusal } },
  ])('makes no auto resend on $what, and reports the error as before', async ({ reply }) => {
    const { bodies } = standIn(reply)
    await expect(forced(model, { maxRetries: 0 })).rejects.toThrow()
    expect(bodies.every(b => b.tool_choice === 'required')).toBe(true)
  })

  it('leaves an unforced call alone', async () => {
    const { bodies } = standIn({ status: 400, body: refusal })
    await expect(callLlm({
      model, userPrompt: 'go', tools: { submit }, billing: { orgId: 'org-test' },
    })).rejects.toThrow()
    expect(bodies).toHaveLength(1)
  })
})

describe('a supplier that accepts the forced call', () => {
  it.each([
    'openrouter:anthropic/claude-sonnet-5.5',
    'ottocloud:anthropic/claude-sonnet-5.5',
  ])('%s gets exactly one request, with the choice required', async (model) => {
    const { bodies } = standIn(toolReply('submit', { score: 1 }))
    const lines: string[] = []
    const result = await forced(model, { log: (m: string) => lines.push(m) })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]!.tool_choice).toBe('required')
    expect(result.toolCalls).toHaveLength(1)
    expect(lines.filter(l => l.startsWith('[supplier fix]'))).toEqual([])
  })
})
