/**
 * Our own id on every request to OttoCloud, and the question asked with it
 * later.
 *
 * Runs the real gate and the real client against a stand-in gateway, the
 * same way `gatewayRequest.test.ts` does, because the id is stamped in the
 * client's `fetch` and only the wire shows whether it arrived, whether a
 * retry got a fresh one, and which ones the gate reported as given up.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { z } from 'zod'
import { NoObjectGeneratedError } from 'ai'
import { __resetModelClients } from '../modelClients.js'
import { callLlm, lookUpCallCharge, lookUpCallCounts, resetModelReasoningResolver } from '../index.js'
import type { LlmAbandonedCallEntry, LlmUsageSink } from '../usageSink.js'

const GATEWAY = 'http://gateway.test/v1'
const ID_HEADER = 'X-OttoCloud-Client-Call-Id'
const TOUCHED = [
  'MODEL_BASE_URL_OTTOCLOUD', 'MODEL_API_KEY_OTTOCLOUD', 'CALL_NOTE_SIGNING_KEY',
  'MODEL_BASE_URL_OPENROUTER', 'MODEL_API_KEY_OPENROUTER',
]

const ok = () => new Response(
  JSON.stringify({
    id: 'gen-1', object: 'chat.completion', created: 0, model: 'openai/gpt-5-mini',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }),
  { status: 200, headers: { 'content-type': 'application/json' } },
)

/** A request that never answers until it is aborted: what a runaway call
 * looks like from our side. */
const hang = (init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')))
})

type Step = (init?: RequestInit) => Promise<Response> | Response

/** Answers each request with the next step, and keeps the id each carried. */
function standInGateway(...steps: Step[]) {
  const ids: (string | null)[] = []
  const urls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    urls.push(String(input))
    ids.push(new Headers(init?.headers).get(ID_HEADER))
    const step = steps[Math.min(ids.length - 1, steps.length - 1)]!
    return step(init)
  }))
  return { ids, urls }
}

function recordingSink() {
  const abandoned: LlmAbandonedCallEntry[] = []
  const sink: LlmUsageSink = { record: () => {}, recordAbandoned: (e) => { abandoned.push(e) } }
  return { sink, abandoned }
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

const ask = (sink: LlmUsageSink, extra: Record<string, unknown> = {}) =>
  callLlm({
    model: 'ottocloud:openai/gpt-5-mini',
    systemPrompt: 'sys',
    userPrompt: 'go',
    agent: 'agent:planner',
    billing: { orgId: 'org-test' },
    usageSink: sink,
    ...extra,
  })

/** An abort signal that fires after `ms`, the way the agent loop's time
 * limit does. */
const giveUpAfter = (ms: number) => {
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('time limit')), ms)
  return controller.signal
}

describe('every request to OttoCloud carries our own id', () => {
  it('sends an id, and reports nothing when the call returns', async () => {
    const { ids } = standInGateway(() => ok())
    const { sink, abandoned } = recordingSink()

    await ask(sink)

    expect(ids).toHaveLength(1)
    expect(ids[0]).toMatch(/^[A-Za-z0-9._:-]{1,128}$/)
    expect(abandoned).toEqual([])
  })

  it('gives a retry a fresh id, and reports only the request that never answered', async () => {
    // A 500 the SDK retries, then a call that runs away and is given up on.
    const { ids } = standInGateway(
      () => new Response('{"error":{"message":"busy"}}', { status: 500, headers: { 'content-type': 'application/json' } }),
      hang,
    )
    const { sink, abandoned } = recordingSink()

    await expect(ask(sink, { abortSignal: giveUpAfter(3_500) })).rejects.toThrow()

    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
    // The 500 charged nothing, so only the second id is followed up.
    expect(abandoned).toHaveLength(1)
    expect(abandoned[0]).toMatchObject({
      callIds: [ids[1]],
      agent: 'agent:planner',
      modelSpec: 'ottocloud:openai/gpt-5-mini',
    })
  }, 15_000)

  it('reports a request answered 200 that the SDK could not read, because it was charged', async () => {
    const { ids } = standInGateway(() => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }))
    const { sink, abandoned } = recordingSink()

    await expect(ask(sink)).rejects.toThrow()

    expect(abandoned.map((a) => a.callIds)).toEqual([[ids[0]]])
  })

  it('reports nothing for a refusal, which charges nothing', async () => {
    standInGateway(() => new Response('{"error":{"message":"bad"}}', { status: 400, headers: { 'content-type': 'application/json' } }))
    const { sink, abandoned } = recordingSink()

    await expect(ask(sink)).rejects.toThrow()

    expect(abandoned).toEqual([])
  })

  it('sends no id to another supplier and reports nothing when it is given up on', async () => {
    process.env['MODEL_BASE_URL_OPENROUTER'] = GATEWAY
    process.env['MODEL_API_KEY_OPENROUTER'] = 'or-test-key'
    const { ids } = standInGateway(hang)
    const { sink, abandoned } = recordingSink()

    await expect(ask(sink, { model: 'openrouter:openai/gpt-5-mini', abortSignal: giveUpAfter(100) })).rejects.toThrow()

    expect(ids).toEqual([null])
    expect(abandoned).toEqual([])
  })
})

describe('asking OttoCloud what a past call cost', () => {
  const answer = (body: unknown, status = 200) => () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  it('asks for the call by our id, with the call credential, and reads a charge', async () => {
    let auth: string | null = null
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      auth = new Headers(init?.headers).get('Authorization')
      expect(String(input)).toBe(`${GATEWAY}/calls/call-abc`)
      return answer({ state: 'charged', chargeCents: 1.79 })()
    }))

    await expect(lookUpCallCharge('ottocloud:openai/gpt-5-mini', 'call-abc', { orgId: 'org-test' }))
      .resolves.toEqual({ state: 'charged', chargeCents: 1.79 })
    expect(auth).toBe('Bearer occ-test-key')
  })

  it('reads running and unknown as not final, and not_charged as final', async () => {
    for (const [state, expected] of [['running', 'pending'], ['unknown', 'pending'], ['not_charged', 'not_charged']] as const) {
      standInGateway(answer({ state }))
      await expect(lookUpCallCharge('ottocloud:x/y', 'id-1', { orgId: 'org-test' })).resolves.toEqual({ state: expected })
    }
  })

  it('throws on an error status or an answer it does not recognize, so it is retried', async () => {
    standInGateway(answer({ error: 'down' }, 503))
    await expect(lookUpCallCharge('ottocloud:x/y', 'id-1', { orgId: 'org-test' })).rejects.toThrow(/503/)

    standInGateway(answer({ state: 'charged' }))
    await expect(lookUpCallCharge('ottocloud:x/y', 'id-1', { orgId: 'org-test' })).rejects.toThrow(/chargeCents/)

    standInGateway(answer({ state: 'weird' }))
    await expect(lookUpCallCharge('ottocloud:x/y', 'id-1', { orgId: 'org-test' })).rejects.toThrow(/recognize/)
  })

  it('has nothing to ask for a supplier that cannot be asked', async () => {
    await expect(lookUpCallCharge('openrouter:openai/gpt-5-mini', 'id-1', { orgId: 'org-test' })).resolves.toBeUndefined()
  })
})

describe('the ids a later token count check asks by', () => {
  it("returns our id for the request that answered and the supplier's own id, and hands both to the sink", async () => {
    // A 500 the SDK retries, then an answer: the answered request is the second.
    const { ids } = standInGateway(
      () => new Response('{"error":{"message":"busy"}}', { status: 500, headers: { 'content-type': 'application/json' } }),
      () => ok(),
    )
    const records: Array<{ callId?: string; supplierCallId?: string }> = []
    const sink: LlmUsageSink = { record: (e) => { records.push(e) }, recordAbandoned: () => {} }

    const result = await ask(sink)

    expect(ids).toHaveLength(2)
    expect(result.callId).toBe(ids[1])
    expect(result.supplierCallId).toBe('gen-1')
    expect(records).toEqual([expect.objectContaining({ callId: ids[1], supplierCallId: 'gen-1' })])
  })

  it('has no id of ours for a supplier that takes none, and keeps its own', async () => {
    process.env['MODEL_BASE_URL_OPENROUTER'] = 'http://router.test/api/v1'
    process.env['MODEL_API_KEY_OPENROUTER'] = 'or-test-key'
    standInGateway(() => ok())
    const result = await ask({ record: () => {} }, { model: 'openrouter:openai/gpt-5-mini' })
    expect(result.callId).toBeUndefined()
    expect(result.supplierCallId).toBe('gen-1')
  })
})

describe('asking a supplier what it counted for a past call', () => {
  const answer = (body: unknown, status = 200) => () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const tokens = { input: 18204, output: 1122, cacheRead: 12960, cacheWrite: 4812, reasoning: null }

  it("asks OttoCloud by our id and reads its counts, its charge, and whether they are the maker's own", async () => {
    const { urls } = standInGateway(answer({ state: 'charged', chargeCents: 1.82, tokens, tokensFrom: 'provider' }))
    await expect(lookUpCallCounts('ottocloud:anthropic/claude-haiku-4.5', { callId: 'call-abc', supplierCallId: 'msg-1' }, { orgId: 'org-test' }))
      .resolves.toEqual({ state: 'counted', counts: tokens, estimated: false, chargeCents: 1.82 })
    expect(urls).toEqual([`${GATEWAY}/calls/call-abc`])
  })

  it('reads OttoCloud estimated counts as estimated, and an answer with no counts as no counts', async () => {
    // `unknown` is a call made before the gateway kept counts.
    for (const tokensFrom of ['estimate', 'unknown']) {
      standInGateway(answer({ state: 'charged', chargeCents: 1, tokens, tokensFrom }))
      await expect(lookUpCallCounts('ottocloud:x/y', { callId: 'id-1' }, { orgId: 'org-test' }))
        .resolves.toMatchObject({ state: 'counted', estimated: true })
    }

    standInGateway(answer({ state: 'charged', chargeCents: 1 }))
    await expect(lookUpCallCounts('ottocloud:x/y', { callId: 'id-1' }, { orgId: 'org-test' })).resolves.toEqual({ state: 'no_counts' })
  })

  it('reads OttoCloud running and unknown as not final, and not_charged as final', async () => {
    for (const [state, expected] of [['running', 'pending'], ['unknown', 'pending'], ['not_charged', 'not_charged']] as const) {
      standInGateway(answer({ state }))
      await expect(lookUpCallCounts('ottocloud:x/y', { callId: 'id-1' }, { orgId: 'org-test' })).resolves.toEqual({ state: expected })
    }
  })

  it("asks OpenRouter by its own generation id and reads the maker's counts, with no cache-write count", async () => {
    process.env['MODEL_BASE_URL_OPENROUTER'] = 'http://router.test/api/v1'
    process.env['MODEL_API_KEY_OPENROUTER'] = 'or-test-key'
    const { urls } = standInGateway(answer({
      data: {
        id: 'gen-1', total_cost: 0.0042,
        tokens_prompt: 999, tokens_completion: 999,
        native_tokens_prompt: 11930, native_tokens_completion: 2402, native_tokens_cached: 0, native_tokens_reasoning: 1180,
      },
    }))
    await expect(lookUpCallCounts('openrouter:google/gemini-2.5-flash', { callId: 'ours', supplierCallId: 'gen-1' }, { orgId: 'org-test' }))
      .resolves.toEqual({
        state: 'counted',
        counts: { input: 11930, output: 2402, cacheRead: 0, cacheWrite: null, reasoning: 1180 },
        estimated: false,
        chargeCents: 0.42,
      })
    expect(urls).toEqual(['http://router.test/api/v1/generation?id=gen-1'])
  })

  it('asks OpenRouter at its public address when none is set, as its chat client does', async () => {
    process.env['MODEL_API_KEY_OPENROUTER'] = 'or-test-key'
    const { urls } = standInGateway(answer({ data: { native_tokens_prompt: 1, native_tokens_completion: 1 } }))
    await expect(lookUpCallCounts('openrouter:x/y', { supplierCallId: 'gen-3' }, { orgId: 'org-test' })).resolves.toMatchObject({ state: 'counted' })
    expect(urls).toEqual(['https://openrouter.ai/api/v1/generation?id=gen-3'])
  })

  it('names the supplier when it cannot be reached, and never the network error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed: getaddrinfo ENOTFOUND gateway.test') }))
    await expect(lookUpCallCounts('ottocloud:x/y', { callId: 'id-1' }, { orgId: 'org-test' }))
      .rejects.toThrow("OttoCloud could not be reached when asked for a call's token counts.")
  })

  it('reads an OpenRouter 404 as not recorded yet', async () => {
    process.env['MODEL_BASE_URL_OPENROUTER'] = 'http://router.test/api/v1'
    process.env['MODEL_API_KEY_OPENROUTER'] = 'or-test-key'
    standInGateway(answer({ error: 'not found' }, 404))
    await expect(lookUpCallCounts('openrouter:x/y', { supplierCallId: 'gen-2' }, { orgId: 'org-test' })).resolves.toEqual({ state: 'pending' })
  })

  it('says there is no id to ask by when the call lacks the one the supplier keys on', async () => {
    await expect(lookUpCallCounts('ottocloud:x/y', { supplierCallId: 'gen-1' }, { orgId: 'org-test' })).resolves.toEqual({ state: 'no_id' })
  })

  it('has nothing to ask for a direct provider', async () => {
    await expect(lookUpCallCounts('openai:gpt-5-mini', { supplierCallId: 'chatcmpl-1' }, { orgId: 'org-test' })).resolves.toBeUndefined()
  })

  it('throws on an error status, an unknown answer or a body that is not JSON, without the body in the message', async () => {
    const secretish = 'SECRET-BODY-TEXT'
    standInGateway(answer({ error: secretish }, 401))
    await expect(lookUpCallCounts('ottocloud:x/y', { callId: 'id-1' }, { orgId: 'org-test' })).rejects.toThrow(/401/)

    standInGateway(answer({ state: secretish }))
    const unknown = await lookUpCallCounts('ottocloud:x/y', { callId: 'id-1' }, { orgId: 'org-test' }).catch((e: Error) => e)
    expect(unknown).toBeInstanceOf(Error)
    expect((unknown as Error).message).not.toContain(secretish)

    standInGateway(() => new Response(`<html>${secretish}</html>`, { status: 200, headers: { 'content-type': 'text/html' } }))
    const notJson = await lookUpCallCounts('ottocloud:x/y', { callId: 'id-1' }, { orgId: 'org-test' }).catch((e: Error) => e)
    expect(notJson).toBeInstanceOf(Error)
    expect((notJson as Error).message).not.toContain(secretish)
  })
})

describe('an answer that does not parse', () => {
  /** A 200 whose content is `content`, at a known token count. */
  const answerWith = (content: string) => () => new Response(
    JSON.stringify({
      id: 'gen-unparsed', object: 'chat.completion', created: 0, model: 'openai/gpt-5-mini',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
  const schema = z.object({ verdict: z.enum(['yes', 'no']) })

  for (const [what, content] of [['not JSON', 'I think yes'], ['JSON that fails the schema', '{"verdict":"maybe"}']] as const) {
    it(`is recorded once and not left for a late lookup: ${what}`, async () => {
      const { ids } = standInGateway(answerWith(content))
      const recorded: Array<{ usage: { promptTokens: number; completionTokens: number }; callId?: string; supplierCallId?: string }> = []
      const abandoned: LlmAbandonedCallEntry[] = []
      const sink: LlmUsageSink = { record: (e) => { recorded.push(e as never) }, recordAbandoned: (e) => { abandoned.push(e) } }
      await expect(ask(sink, { schema })).rejects.toSatisfy((e: unknown) => NoObjectGeneratedError.isInstance(e))
      expect(recorded).toHaveLength(1)
      expect(recorded[0]).toMatchObject({ usage: { promptTokens: 120, completionTokens: 30 }, callId: ids[0], supplierCallId: 'gen-unparsed' })
      // The same request can't also be charged later.
      expect(abandoned.flatMap(a => a.callIds)).not.toContain(ids[0])
    })
  }

  it('still throws the original error when the sink throws', async () => {
    standInGateway(answerWith('not json'))
    const sink: LlmUsageSink = { record: () => { throw new Error('sink broke') } }
    await expect(ask(sink, { schema })).rejects.toSatisfy((e: unknown) => NoObjectGeneratedError.isInstance(e))
  })
})

describe('a given-up call', () => {
  it('carries when it started, before it was given up', async () => {
    standInGateway((init) => hang(init))
    const { sink, abandoned } = recordingSink()
    const before = Date.now()
    await expect(ask(sink, { abortSignal: giveUpAfter(30) })).rejects.toBeDefined()
    expect(abandoned).toHaveLength(1)
    expect(abandoned[0]!.startedAt!.getTime()).toBeGreaterThanOrEqual(before)
    expect(abandoned[0]!.startedAt!.getTime()).toBeLessThanOrEqual(abandoned[0]!.abandonedAt.getTime())
  })
})
