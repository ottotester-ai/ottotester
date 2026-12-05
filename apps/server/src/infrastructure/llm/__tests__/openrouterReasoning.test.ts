/**
 * A model's earlier reasoning goes back once, unchanged.
 *
 * Claude, reached through the aggregator with thinking on, refuses a call
 * whose last assistant turn carries its reasoning modified, and a duplicate
 * copy counts as modified. The aggregator's adapter used to attach the
 * reasoning to the reasoning part and to every tool-call part, then send it
 * back from all of them, so every tool loop failed on its second call. We
 * removed duplicates in our own middleware until the adapter stopped doing
 * it. From version 3 it attaches the reasoning to one tool call and sends
 * back a single de-duplicated copy, so the middleware is gone and this pins
 * the adapter's behavior instead: an upgrade that brings the duplicates
 * back fails here.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { callLlm } from '../index.js'
import { chatModel } from '../modelClients.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

const DETAILS = [{ type: 'reasoning.text', text: 'Check the page first.', signature: 'sig-1', format: 'anthropic-claude-v1' }]
const carrying = { openrouter: { reasoning_details: DETAILS } }

describe('the aggregator adapter and a turn\'s reasoning', () => {
  it('sends the reasoning back once when the turn\'s reasoning and tool calls all carry it', async () => {
    let body: { messages: Array<{ role: string; reasoning_details?: unknown[] }> } | undefined
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body))
      return Response.json({
        id: 'gen-1', object: 'chat.completion', created: 0, model: 'anthropic/claude-sonnet-4.5',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      })
    }))

    await callLlm({
      billing: { orgId: 'org-test' },
      model: chatModel('openrouter', 'anthropic/claude-sonnet-4.5', { apiKey: 'test-key', baseURL: 'https://openrouter.test/api/v1' }),
      messages: [
        { role: 'system', content: 'You test web pages.' },
        { role: 'user', content: 'Open the page and look.' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Check the page first.', providerOptions: carrying },
            { type: 'tool-call', toolCallId: 'c1', toolName: 'open', input: {}, providerOptions: carrying },
            { type: 'tool-call', toolCallId: 'c2', toolName: 'look', input: {}, providerOptions: carrying },
          ],
        },
        {
          role: 'tool',
          content: [
            { type: 'tool-result', toolCallId: 'c1', toolName: 'open', output: { type: 'text', value: 'opened' } },
            { type: 'tool-result', toolCallId: 'c2', toolName: 'look', output: { type: 'text', value: 'a form' } },
          ],
        },
      ],
    })

    const assistant = body!.messages.find((m) => m.role === 'assistant')!
    expect(assistant.reasoning_details).toEqual(DETAILS)
  })
})
