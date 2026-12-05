/**
 * `callLlm` gate — the wall-clock budget.
 *
 * Before this, the only LLM timeout lived in the agent runner's private
 * guard, so every other caller — both proposer channels, the auditor
 * judge, the scanner — could hang forever. A hung proposer job wedged its
 * whole outbox channel until the process restarted.
 *
 * These tests pin the three things that make the fix real rather than
 * nominal:
 *
 *   1. It covers BOTH modes. Schema mode asks `generateText` for
 *      `Output.object` and tool mode asks it for tool calls; the proposer is
 *      the schema one. `abortSignal` lives in a `shared` object both
 *      branches spread, so today one implementation covers both — which is
 *      exactly why the test is per-mode. A later refactor that splits
 *      `shared` would leave the proposer bare while a text-only test kept
 *      passing.
 *   2. It is a TOTAL budget, not an idle timer. Node's fetch already has an
 *      inactivity timeout and it does not save us: a provider that trickles
 *      a byte every 30s resets it forever. Reproducing that shape here
 *      would look fixed and protect nothing.
 *   3. It defers completely to a caller that brings its own signal, so the
 *      agent loop keeps reporting a timeout as a timeout and a cancel as a
 *      cancel.
 *
 * The SDK is stubbed with a promise that settles ONLY on abort, which is
 * what a real hung provider call looks like from the gate's side.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { z } from 'zod'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = { generateText: vi.fn(), generateObject: vi.fn() }

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText, generateObject: calls.generateObject }
})

const { callLlm, LlmGateTimeoutError } = await import('../index.js')

/** A call that never returns on its own — it settles only when the signal
 * it was handed aborts, exactly as the AI SDK behaves against a provider
 * that has stopped responding. */
function hangsUntilAborted(opts: { abortSignal?: AbortSignal }): Promise<never> {
  return new Promise((_resolve, reject) => {
    opts.abortSignal?.addEventListener('abort', () => {
      const e = new Error('The operation was aborted')
      e.name = 'AbortError'
      reject(e)
    })
  })
}

/** As above, but noisily "making progress" the whole time. An idle-style
 * timer would be reset by this forever; a total budget is indifferent. */
function tricklesForever(opts: { abortSignal?: AbortSignal }): Promise<never> {
  return new Promise((_resolve, reject) => {
    const chunk = setInterval(() => {
      // Stands in for a byte arriving from the provider. Deliberately does
      // nothing to the gate — the point is that activity must not buy the
      // call more time.
    }, 1_000)
    opts.abortSignal?.addEventListener('abort', () => {
      clearInterval(chunk)
      const e = new Error('The operation was aborted')
      e.name = 'AbortError'
      reject(e)
    })
  })
}

const originalBudget = process.env.MAX_LLM_CALL_SECONDS

beforeEach(() => {
  vi.useFakeTimers()
  calls.generateText.mockReset()
  calls.generateObject.mockReset()
  process.env.MAX_LLM_CALL_SECONDS = '30'
})

afterEach(() => {
  vi.useRealTimers()
  if (originalBudget === undefined) delete process.env.MAX_LLM_CALL_SECONDS
  else process.env.MAX_LLM_CALL_SECONDS = originalBudget
})

describe('callLlm gate budget — a caller with no signal of its own', () => {
  it('gives up on a hung non-schema call instead of hanging', async () => {
    calls.generateText.mockImplementation(hangsUntilAborted)

    const call = callLlm({ model: 'openai:gpt-5.4-mini', systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    const assertion = expect(call).rejects.toBeInstanceOf(LlmGateTimeoutError)

    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  it('gives up on a hung SCHEMA call — the candidate proposer path', async () => {
    // The one that can wedge an outbox channel. Its own branch, so a fix
    // that only covered the tool-call branch would leave precisely this
    // unprotected.
    calls.generateText.mockImplementation(hangsUntilAborted)

    const call = callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-5.4-mini',
      systemPrompt: 's',
      userPrompt: 'u',
      schema: z.object({ ok: z.boolean() }),
    })
    const assertion = expect(call).rejects.toBeInstanceOf(LlmGateTimeoutError)

    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
    // It was the structured branch that hung, and the deprecated
    // `generateObject` was not used.
    expect(calls.generateText.mock.calls[0][0].output).toBeDefined()
    expect(calls.generateObject).not.toHaveBeenCalled()
  })

  it('is a total budget: a response that keeps trickling still gives up', async () => {
    // The failure Node's own fetch does not catch. Measured on Node 22.12:
    // a provider sending headers then a byte every 30s never times out,
    // because each chunk resets undici's `bodyTimeout`.
    calls.generateText.mockImplementation(tricklesForever)

    const call = callLlm({ model: 'openai:gpt-5.4-mini', systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    const assertion = expect(call).rejects.toBeInstanceOf(LlmGateTimeoutError)

    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  it('names the limit and the knob, and leaks nothing about the request', async () => {
    calls.generateText.mockImplementation(hangsUntilAborted)

    const call = callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-5.4-mini',
      systemPrompt: 'SECRET-SYSTEM-PROMPT',
      userPrompt: 'SECRET-USER-CONTENT',
      tools: {},
    })
    const captured: Promise<Error> = call.then(() => { throw new Error('expected a rejection') }, (e: Error) => e)

    await vi.advanceTimersByTimeAsync(30_000)
    const err = await captured

    // Read off a stuck queue and out of logs — safe by construction.
    expect(err.message).toContain('30s')
    expect(err.message).toContain('MAX_LLM_CALL_SECONDS')
    expect(err.message).not.toContain('SECRET-SYSTEM-PROMPT')
    expect(err.message).not.toContain('SECRET-USER-CONTENT')
  })

  it('does not fire on a call that completes well inside the budget', async () => {
    calls.generateText.mockResolvedValue({
      toolCalls: [], text: 'ok', finishReason: 'stop', ...stepResponse([]), usage: {},
    })

    const out = await callLlm({ model: 'openai:gpt-5.4-mini', systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } })
    expect(out.text).toBe('ok')

    // The timer must be cleared on success too — otherwise a fast call
    // leaves a live handle for the rest of the budget.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('arms no timer when the call fails before it starts', async () => {
    // Resolving the model and building telemetry options happen between
    // creating the controller and issuing the SDK call, and either can
    // throw on a bad spec. A timer armed before that point would outlive
    // the failed call for the rest of the budget — one leaked handle per
    // failing call.
    await expect(
      callLlm({ model: 'nonsense:::spec', systemPrompt: 's', userPrompt: 'u', tools: {}, billing: { orgId: 'org-test' } }),
    ).rejects.toThrow()

    expect(vi.getTimerCount()).toBe(0)
    expect(calls.generateText).not.toHaveBeenCalled()
  })
})

describe('callLlm gate budget — a caller that brings its own signal', () => {
  it('forwards the caller signal and adds no timer of its own', async () => {
    calls.generateText.mockResolvedValue({
      toolCalls: [], text: 'ok', finishReason: 'stop', ...stepResponse([]), usage: {},
    })
    const caller = new AbortController()

    await callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-5.4-mini', systemPrompt: 's', userPrompt: 'u', tools: {},
      abortSignal: caller.signal,
    })

    const forwarded = calls.generateText.mock.calls[0]?.[0] as { abortSignal?: AbortSignal }
    expect(forwarded.abortSignal).toBe(caller.signal)
  })

  it('does NOT time out at the gate budget — the caller owns the deadline', async () => {
    // The agent loop decides WHY a call aborted from its own flags. A
    // second timer down here would abort a call it did not trigger, and
    // the loop would report a timeout as a cancellation.
    calls.generateText.mockImplementation(hangsUntilAborted)
    const caller = new AbortController()

    let settled: 'pending' | 'rejected' = 'pending'
    const call = callLlm({
      billing: { orgId: 'org-test' },
      model: 'openai:gpt-5.4-mini', systemPrompt: 's', userPrompt: 'u', tools: {},
      abortSignal: caller.signal,
    }).catch((e: Error) => { settled = 'rejected'; return e })

    // Well past the gate's budget — nothing should happen.
    await vi.advanceTimersByTimeAsync(90_000)
    expect(settled).toBe('pending')

    // Only the caller's own abort ends it, and it surfaces as the SDK's
    // abort rather than a gate timeout, leaving the caller's mapping intact.
    caller.abort()
    const err = await call
    expect(err).not.toBeInstanceOf(LlmGateTimeoutError)
    expect((err as Error).name).toBe('AbortError')
  })
})
