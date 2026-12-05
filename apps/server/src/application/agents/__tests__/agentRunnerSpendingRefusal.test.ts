/**
 * A refusal to spend from the supplier that bills our own account stops
 * the agent loop with the same refusal the check before a run throws.
 *
 * Pinned here: the loop throws instead of returning a failed result, since
 * the phases treat a returned failure as one item failing and go on to the
 * next, each making another refused call. Pinned too: it asks once, not
 * once per retry, and another supplier's 402 is left alone, because it is
 * about the install's own account with that supplier.
 *
 * Goes through the real model gate with only the SDK call stubbed, so the
 * gate's recognition of the refusal is exercised, not assumed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { APICallError } from 'ai'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = vi.hoisted(() => ({ generateText: vi.fn() }))

vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/llm/modelClients.js',
  )
  return { ...actual, chatModel: (_supplier: string, modelId: string) => `model:${modelId}` }
})
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText }
})

const { AgentRunner } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { PlanError, SPENDING_REFUSAL_CODE } = await import('@server/application/entitlement/refusal.js')
const { callLlm, __resetRefusedRuns } = await import('@server/infrastructure/llm/index.js')

let runDir: string

beforeEach(() => {
  calls.generateText.mockReset()
  __resetRefusedRuns()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-spend-'))
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

/** The gateway's refusal: an OpenAI-shaped error body naming the reason. */
function refused(code?: string, parsed = true) {
  const body = { error: { message: 'The account does not have enough credit for this call, estimated at 5 cents.', type: 'insufficient_quota', param: null, code: code ?? null } }
  return new APICallError({
    message: body.error.message,
    url: 'http://gateway.test/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 402,
    responseBody: JSON.stringify(body),
    isRetryable: false,
    ...(parsed ? { data: body } : {}),
  })
}

function makeRunner(model: string, traceId?: string) {
  return new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'generator',
    orgId: 'org-test',
    runDir,
    model,
    traceId,
    log: () => {},
  })
}

describe('AgentRunner — the account refuses to spend', () => {
  it.each([
    ['no_balance', /out of AI credits/, /Add credit/],
    ['daily_limit', /spending limit set for a single day/, /Wait for the limit to reset/],
    ['monthly_limit', /spending limit set for its billing period/, /Wait for the period to roll over/],
    ['unpaid', /not finished setting up payment/, /Finish setting up payment/],
    ['unverified', /confirmed the email address/, /Open the link/],
  ])('stops with the pre-run wording for %s, after one call', async (reason, message, hint) => {
    calls.generateText.mockRejectedValue(refused(reason))
    const err = await makeRunner('ottocloud:openai/gpt-4o-mini').run('hi').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlanError)
    const refusal = err as InstanceType<typeof PlanError>
    expect(refusal.code).toBe(SPENDING_REFUSAL_CODE)
    expect(refusal.message).toMatch(message)
    expect(refusal.upgradeHint).toMatch(hint)
    expect(calls.generateText).toHaveBeenCalledTimes(1)
  })

  it('reads the reason from the raw body when the SDK did not parse it', async () => {
    calls.generateText.mockRejectedValue(refused('daily_limit', false))
    const err = await makeRunner('ottocloud:openai/gpt-4o-mini').run('hi').catch((e: unknown) => e)
    expect((err as InstanceType<typeof PlanError>).message).toMatch(/single day/)
  })

  it.each([undefined, 'a_reason_added_later'])('falls back to the general wording for reason %s', async (reason) => {
    calls.generateText.mockRejectedValue(refused(reason))
    const err = await makeRunner('ottocloud:openai/gpt-4o-mini').run('hi').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlanError)
    expect((err as InstanceType<typeof PlanError>).message).toMatch(/cannot use AI right now/)
  })

  it("leaves another supplier's 402 as an ordinary failed call", async () => {
    calls.generateText.mockRejectedValue(refused('no_balance'))
    const result = await makeRunner('openrouter:openai/gpt-4o-mini').run('hi')
    expect(result.success).toBe(false)
    expect(result.stopReason).toBe('error')
  })
})

describe('a refusal swallowed by a best-effort caller still stops the run', () => {
  /** What the auditor judge does: call the gate, swallow any error. */
  async function bestEffortCall(traceId: string) {
    try {
      await callLlm({ model: 'ottocloud:openai/gpt-4o-mini', systemPrompt: 's', userPrompt: 'u', traceId, billing: { orgId: 'org-test' } })
    } catch { /* best effort */ }
  }

  it('stops the next agent in the same run without sending its call', async () => {
    calls.generateText.mockRejectedValue(refused('no_balance'))
    await bestEffortCall('run-1')
    expect(calls.generateText).toHaveBeenCalledTimes(1)

    const err = await makeRunner('ottocloud:openai/gpt-4o-mini', 'run-1').run('hi').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlanError)
    expect((err as InstanceType<typeof PlanError>).message).toMatch(/out of AI credits/)
    expect(calls.generateText).toHaveBeenCalledTimes(1)
  })

  it('does not stop a different run', async () => {
    calls.generateText.mockRejectedValueOnce(refused('no_balance'))
    await bestEffortCall('run-1')
    calls.generateText.mockResolvedValue({
      toolCalls: [], text: 'ok', finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      ...stepResponse([]),
    })
    await makeRunner('ottocloud:openai/gpt-4o-mini', 'run-2').run('hi')
    expect(calls.generateText).toHaveBeenCalledTimes(2)
  })
})
