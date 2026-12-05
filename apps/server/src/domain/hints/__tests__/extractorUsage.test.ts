/**
 * The hint extractor records the usage of its own call and its judge's
 * call in the sink it is given, through the real model gate, and hands
 * that sink to the analyzer-context embed. Only the supplier's replies
 * are faked, at `fetch`; the analyzer-context lookup, which needs a
 * database, stands in by recording one embed through the sink it gets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatModel } from '@server/infrastructure/llm/modelClients.js'

vi.mock('@server/domain/hints/analyzerContext.js', async importActual => ({
  ...(await importActual<typeof import('@server/domain/hints/analyzerContext.js')>()),
  fetchHintsForAnalyzerContext: async (input: { usageSink?: { record: (e: unknown) => void } }) => {
    input.usageSink?.record({ usage: { promptTokens: 30, completionTokens: 0, totalTokens: 30, inputTokens: 30, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, agent: 'embedding' })
    return []
  },
}))

const { extractFromFailures } = await import('@server/domain/hints/extractor.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

/** A chat reply that calls `tool` with `args`, at a known token count. */
function toolReply(tool: string, args: unknown, promptTokens: number) {
  return new Response(JSON.stringify({
    id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'gpt-5.4-mini',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `call-${tool}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] } }],
    usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => { process.env.HINT_ACTIONABILITY_GATE_ENABLED = 'true' })
afterEach(() => {
  delete process.env.HINT_ACTIONABILITY_GATE_ENABLED
  vi.unstubAllGlobals()
})

describe('the hint extractor, metered', () => {
  it('records its call, its judge and the context embed in the tracker it is given', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) =>
      String(init?.body).includes('"name":"judge"')
        ? toolReply('judge', { actionable: true, surprising: true }, 200)
        : toolReply('done', { reasoning: 'r', hints: [{ category: 'selector', insight: "use getByRole('button', { name: 'Save' })", sourceTest: 'login' }], summary: 's' }, 1000)))
    const tracker = new TokenTracker()
    await extractFromFailures([{ phase: 'execution', error: 'novel failure', testName: 'login' }], {
      appName: 'App', variantId: 'v-1', orgId: 'org-1', kind: 'gen-hints',
      config: { model: chatModel('openai', 'gpt-5.4-mini', { apiKey: 'test-key', baseURL: 'https://openai.test/v1' }), modelSource: 'per-agent-env', temperatureSource: 'unset' },
      usageSink: tracker.asUsageSink(),
    } as never)
    const prompts = tracker.getCalls().map(c => c.promptTokens).sort((a, b) => a - b)
    expect(prompts).toEqual([30, 200, 1000])
  })
})
