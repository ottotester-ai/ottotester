/**
 * The scanner's app-context backfill records its model call's usage in the
 * sink it is given, through the real model gate. Only the supplier's reply
 * is faked, at `fetch`, and the model is resolved to a test client.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatModel } from '@server/infrastructure/llm/modelClients.js'

vi.mock('@server/application/agents/resolveAgentConfig.js', async importActual => ({
  ...(await importActual<typeof import('@server/application/agents/resolveAgentConfig.js')>()),
  resolveAgentConfig: () => ({
    model: chatModel('openai', 'gpt-5.4-mini', { apiKey: 'test-key', baseURL: 'https://openai.test/v1' }),
    modelSource: 'per-agent-env',
    temperatureSource: 'unset',
  }),
}))

const { inferUsageContextFromScan } = await import('@server/application/agents/scanner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

afterEach(() => vi.unstubAllGlobals())

describe("the scanner's backfill during a run", () => {
  it("records its call's usage in the run's tracker", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'gpt-5.4-mini',
      choices: [{
        index: 0, finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'submitContext', arguments: JSON.stringify({ applicationUsageContext: 'QA leads check search results.' }) } }] },
      }],
      usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const tracker = new TokenTracker()
    const scan = { applicationSummary: 'A search tool.', applicationDomain: 'search', scanLimited: false } as never
    const result = await inferUsageContextFromScan(scan, 'https://app.test', { orgId: 'org-1' }, undefined, tracker.asUsageSink())
    expect(result.applicationUsageContext).toContain('QA leads')
    expect(tracker.getCalls().map(c => [c.promptTokens, c.completionTokens])).toEqual([[1200, 40]])
  })
})
