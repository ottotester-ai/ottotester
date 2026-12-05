/**
 * Token counts and the supplier's charge, read from each supplier's reply.
 *
 * Each case sends one call through the gate to the real supplier adapter,
 * with `fetch` answering the body (and headers) that supplier's API sends,
 * in the shape its API documents and its adapter reads. The usage the gate
 * records must carry every count the reply carried, and the charge the
 * supplier reported, including a zero charge and an absent one. Pricing
 * then charges a cache write once, not once as input and again as a write.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { callLlm } from '../index.js'
import { chatModel } from '../modelClients.js'
import type { NormalizedUsage } from '../usage.js'
import { computeRunCostCents } from '@server/infrastructure/bi/pricing.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Answer every request with `body` and `headers`. */
function answerWith(body: unknown, headers: Record<string, string> = {}): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })))
}

/** The usage the gate records for one call to `model`. */
async function recordedUsage(model: Parameters<typeof callLlm>[0]['model']): Promise<NormalizedUsage> {
  let recorded: NormalizedUsage | undefined
  await callLlm({
    billing: { orgId: 'org-test' },
    model,
    systemPrompt: 'Answer briefly.',
    userPrompt: 'Hello',
    usageSink: { record: (entry) => { recorded = entry.usage } },
  })
  if (!recorded) throw new Error('the gate recorded no usage')
  return recorded
}

/** A chat-completions reply, as OpenAI and OpenAI-compatible APIs send it. */
function chatCompletion(model: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hi.' }, finish_reason: 'stop' }],
    usage,
    ...extra,
  }
}

describe('the usage recorded from each supplier\'s reply', () => {
  it('OpenAI: cache reads and reasoning tokens, no cache write metric, no charge', async () => {
    answerWith(chatCompletion('gpt-5.4-mini', {
      prompt_tokens: 2000,
      completion_tokens: 120,
      total_tokens: 2120,
      prompt_tokens_details: { cached_tokens: 1500 },
      completion_tokens_details: { reasoning_tokens: 70 },
    }))
    const usage = await recordedUsage(chatModel('openai', 'gpt-5.4-mini', { apiKey: 'test-key', baseURL: 'https://openai.test/v1' }))
    expect(usage).toEqual({
      promptTokens: 2000, completionTokens: 120, totalTokens: 2120,
      inputTokens: 2000, outputTokens: 120,
      cacheReadTokens: 1500, cacheWriteTokens: 0, reasoningTokens: 70,
    })
  })

  it('Anthropic: input counts cache reads and writes in, and both are kept', async () => {
    // Anthropic's own `input_tokens` leaves cached tokens out. AI SDK 7
    // adds them back, so the whole input is 200 + 300 + 1500. Anthropic
    // reports thinking inside `output_tokens` with no separate count.
    answerWith({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'Hi.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 1500, output_tokens: 120 },
    })
    const usage = await recordedUsage(chatModel('anthropic', 'claude-sonnet-4-5', { apiKey: 'test-key', baseURL: 'https://anthropic.test/v1' }))
    expect(usage).toEqual({
      promptTokens: 2000, completionTokens: 120, totalTokens: 2120,
      inputTokens: 2000, outputTokens: 120,
      cacheReadTokens: 1500, cacheWriteTokens: 300, reasoningTokens: 0,
    })
  })

  it('Google: cached content and thinking tokens, thinking counted in the output', async () => {
    answerWith({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Hi.' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 2000,
        cachedContentTokenCount: 1500,
        candidatesTokenCount: 50,
        thoughtsTokenCount: 70,
        totalTokenCount: 2120,
      },
      modelVersion: 'gemini-2.5-flash',
    })
    const usage = await recordedUsage(chatModel('google', 'gemini-2.5-flash', { apiKey: 'test-key', baseURL: 'https://google.test/v1beta' }))
    expect(usage).toEqual({
      promptTokens: 2000, completionTokens: 120, totalTokens: 2120,
      inputTokens: 2000, outputTokens: 120,
      cacheReadTokens: 1500, cacheWriteTokens: 0, reasoningTokens: 70,
    })
  })

  const openRouterUsage = (cost?: number) => ({
    prompt_tokens: 2000,
    completion_tokens: 120,
    total_tokens: 2120,
    prompt_tokens_details: { cached_tokens: 1500, cache_write_tokens: 300 },
    completion_tokens_details: { reasoning_tokens: 70 },
    ...(cost !== undefined ? { cost } : {}),
  })

  it.each([
    ['a charge', 0.0182, 1.82],
    ['a zero charge', 0, 0],
    ['no charge', undefined, undefined],
  ])('OpenRouter, with %s: every count, and the charge it reported', async (_label, cost, cents) => {
    answerWith(chatCompletion('anthropic/claude-sonnet-4.5', openRouterUsage(cost), { provider: 'Anthropic' }))
    const usage = await recordedUsage(chatModel('openrouter', 'anthropic/claude-sonnet-4.5', { apiKey: 'test-key', baseURL: 'https://openrouter.test/api/v1' }))
    expect(usage).toMatchObject({
      inputTokens: 2000, outputTokens: 120, totalTokens: 2120,
      cacheReadTokens: 1500, cacheWriteTokens: 300, reasoningTokens: 70,
    })
    if (cents === undefined) expect('reportedCostCents' in usage).toBe(false)
    else expect(usage.reportedCostCents).toBeCloseTo(cents, 10)
  })

  it.each([
    ['a charge', '7', 7],
    ['a zero charge', '0', 0],
    ['no charge', undefined, undefined],
  ])('OttoCloud, with %s on its header: every count, and the charge it reported', async (_label, header, cents) => {
    answerWith(
      chatCompletion('anthropic/claude-sonnet-4.5', openRouterUsage()),
      header !== undefined ? { 'x-ottocloud-charge-cents': header } : {},
    )
    const usage = await recordedUsage(chatModel('ottocloud', 'anthropic/claude-sonnet-4.5', { apiKey: 'test-key', baseURL: 'https://gateway.test/v1' }))
    expect(usage).toMatchObject({
      inputTokens: 2000, outputTokens: 120, totalTokens: 2120,
      cacheReadTokens: 1500, cacheWriteTokens: 300, reasoningTokens: 70,
    })
    if (cents === undefined) expect('reportedCostCents' in usage).toBe(false)
    else expect(usage.reportedCostCents).toBe(cents)
  })
})

describe('pricing the recorded usage', () => {
  const rateCard = {
    _id: 'anthropic:claude-sonnet-4-5',
    namePattern: 'anthropic:claude-sonnet-4-5',
    provider: 'anthropic',
    inputCentsPer1M: 300,
    outputCentsPer1M: 1500,
    cacheReadCentsPer1M: 30,
    cacheWriteCentsPer1M: 375,
  } as unknown as IModelPricing

  it('charges fresh input, cache reads, cache writes and output each once', async () => {
    answerWith({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 200_000, cache_creation_input_tokens: 300_000, cache_read_input_tokens: 1_500_000, output_tokens: 120_000 },
    })
    const usage = await recordedUsage(chatModel('anthropic', 'claude-sonnet-4-5', { apiKey: 'test-key', baseURL: 'https://anthropic.test/v1' }))
    const { totalCostCents } = computeRunCostCents([{ modelSpec: 'anthropic:claude-sonnet-4-5', ...usage }], [rateCard])
    // Fresh 200k × 300 = 60, writes 300k × 375 = 112.5, reads 1.5M × 30 =
    // 45, output 120k × 1500 = 180: 397.5 cents. Charging the writes as
    // input too would add 90.
    expect(totalCostCents).toBe(398)
  })
})
