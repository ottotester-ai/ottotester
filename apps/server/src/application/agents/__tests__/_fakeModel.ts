/**
 * A fake model endpoint for runner tests: the real agent loop, AI SDK and
 * model client, pointed at a fetch that answers from a queue and records
 * every request, so a test reads exactly what the model would be sent.
 *
 * A test helper, not a test. Several runner tests had their own copy of
 * this setup; they share this one.
 *
 * In the test file:
 *
 *   vi.mock('@server/infrastructure/llm/modelClients.js', async () => (await import('./_fakeModel.js')).fakeModelClients())
 *   beforeEach(() => { resetFakeModel(); vi.stubGlobal('fetch', fakeFetch) })
 *   afterEach(() => vi.unstubAllGlobals())
 *
 * then queue replies on `fakeModel.replies` and read `fakeModel.requests`.
 */
import { vi } from 'vitest'

/** The address the model client is pointed at; any other request fails. */
export const FAKE_SUPPLIER = 'https://router.test/api/v1'

/** Replies to hand out in order, and every request the model got. */
export const fakeModel = {
  replies: [] as Array<() => Response>,
  requests: [] as Array<{ messages: Array<Record<string, any>> }>,
}

export function resetFakeModel(): void {
  fakeModel.replies = []
  fakeModel.requests = []
}

export async function fakeFetch(url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!String(url).startsWith(FAKE_SUPPLIER)) throw new Error(`unexpected request to ${String(url)}`)
  fakeModel.requests.push(JSON.parse(String(init?.body)))
  const next = fakeModel.replies.shift()
  if (!next) throw new Error('no reply queued')
  return next()
}

/** The model clients module, with its OpenRouter client given the test's
 * key and address in place of the install's settings. */
export async function fakeModelClients() {
  const actual = await vi.importActual<typeof import('@server/infrastructure/llm/modelClients.js')>('@server/infrastructure/llm/modelClients.js')
  return {
    ...actual,
    chatModel: (_supplier: string, modelId: string) =>
      actual.chatModel('openrouter', modelId, { apiKey: 'test-key', baseURL: FAKE_SUPPLIER }),
  }
}

/** A model reply that calls one tool. */
export function toolReply(name: string, args = '{}'): () => Response {
  return () => new Response(JSON.stringify({
    id: `gen-${fakeModel.requests.length}`, object: 'chat.completion', created: 0, model: 'qwen/qwen3-coder',
    choices: [{
      index: 0, finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: [{ id: `call_${fakeModel.requests.length}`, type: 'function', function: { name, arguments: args } }] },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}
