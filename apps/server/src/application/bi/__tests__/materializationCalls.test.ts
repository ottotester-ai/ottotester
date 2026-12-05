/**
 * The per-call list a run saves for the token count check
 * (`runCallsOf`): answered calls with our counts and ids, calls the run
 * gave up on with no counts, all in the order they were made. The real
 * write is in `materializationSavedCost.integration.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { runCallsOf } from '../materialization.js'

const usage = (input: number, output: number) => ({
  promptTokens: input, completionTokens: output, totalTokens: input + output,
  inputTokens: input, outputTokens: output,
  cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
})

describe('runCallsOf', () => {
  it('lists answered and given-up calls in the order they were made, the given-up ones without counts', async () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(100, 10), { agent: 'generator', model: 'ottocloud:x/y', callId: 'a' })
    tracker.asUsageSink().recordAbandoned?.({ callIds: ['b'], agent: 'agent:generator', modelSpec: 'ottocloud:x/y', abandonedAt: new Date(Date.now() + 1000) })
    tracker.recordCall(2, usage(200, 20), { agent: 'generator', model: 'openai:gpt-5-mini' })

    const calls = runCallsOf(tracker)

    expect(calls.map((c) => c.callId ?? '(none)')).toEqual(['a', '(none)', 'b'])
    expect(calls[0]!.counts).toEqual({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 })
    expect(calls[2]).toEqual({ agent: 'generator', modelSpec: 'ottocloud:x/y', at: expect.any(Date), callId: 'b', gaveUp: true })
    // Never zero counts for a call we never read the answer of.
    expect(calls[2]).not.toHaveProperty('counts')
  })

  it('is empty for a run with no calls', () => {
    expect(runCallsOf(new TokenTracker())).toEqual([])
  })
})
