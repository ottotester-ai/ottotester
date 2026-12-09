/**
 * Tests the wall-clock timeout + cancel-signal propagation that
 * `runLlmCallWithGuards` wraps around every `generateText` call.
 *
 * Pre-fix: a stuck provider response could block the agent loop for
 * minutes (verified production hang: 7 minutes of silence + 3 more
 * after operator cancel was received). The runner only polled
 * `isCancelled` BETWEEN iterations, never during an in-flight LLM call,
 * and `generateText` itself had no wall-clock bound.
 *
 * Post-fix: the LLM call is wrapped in a combined AbortSignal driven by
 * (a) a wall-clock timer of `MAX_AGENT_LLM_CALL_SECONDS` seconds and
 * (b) a 1s poll of `options.isCancelled`. Whichever fires first aborts
 * the call. The runner translates the abort into a clean agent result
 * (`stopReason: 'canceled'` for cancel, `'error'` for timeout) instead
 * of letting it bubble.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

// Same hoisted-mocks pattern as agentRunnerDispatch.test.ts so the
// runner under test sees a stubbed `generateText` instead of doing a
// real provider call.
const calls = {
  openaiChat: vi.fn((m: string) => `openai:${m}`),
  anthropic: vi.fn((m: string) => `anthropic:${m}`),
  google: vi.fn((m: string) => `google:${m}`),
  generateText: vi.fn(),
}

// One mock where there were three. Only the client
// factory touches a provider SDK now; dispatching to the same
// per-supplier stubs leaves every assertion below unchanged.
vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  // Spread the real module and override only the client builder. The
  // rest of it — the metadata lookup `usage.ts` reads, the naming
  // helpers — has no side effects and no business being stubbed.
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/llm/modelClients.js',
  )
  return {
    ...actual,
  chatModel: (supplier: string, modelId: string) =>
    supplier === 'anthropic'
      ? calls.anthropic(modelId)
      : supplier === 'google'
        ? calls.google(modelId)
        : calls.openaiChat(modelId),
  }
})
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText }
})

const { AgentRunner, LlmCallTimeoutError, timeoutMessage } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { mintCallId, stampingCallIds } = await import('@server/infrastructure/llm/callIds.js')
const { _setCachedAppSettingsForTests } = await import('@server/db/models/AppSettings.js')

let runDir: string

beforeEach(() => {
  calls.generateText.mockReset()
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guards-'))
  // Tight default so timeout tests don't wait the production 180s.
  process.env.MAX_AGENT_LLM_CALL_SECONDS = '1'
  // The guards below are about one call's time limit, so a timed-out step
  // is not tried again here. The retry has its own describe at the end.
  process.env.MAX_AGENT_LLM_RETRIES = '0'
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
  delete process.env.MAX_AGENT_LLM_CALL_SECONDS
  delete process.env.MAX_AGENT_LLM_RETRIES
  _setCachedAppSettingsForTests(null)
  vi.useRealTimers()
})

/** A model call that never answers: it rejects only when its signal aborts. */
function hangUntilAborted({ abortSignal }: { abortSignal: AbortSignal }): Promise<never> {
  return new Promise((_resolve, reject) => {
    abortSignal.addEventListener('abort', () => {
      const e = new Error('aborted') as Error & { name: string }
      e.name = 'AbortError'
      reject(e)
    })
  })
}

/** Run one hanging call on fake timers and report whether the call was
 * still waiting just before `seconds`, and the run's error after it. */
async function abortTimeOf(seconds: number): Promise<{ abortedEarly: boolean; error: string | undefined }> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  let signal: AbortSignal | undefined
  calls.generateText.mockImplementation((args: { abortSignal: AbortSignal }) => {
    signal = args.abortSignal
    return hangUntilAborted(args)
  })
  const run = makeRunner().run('hi')
  await vi.advanceTimersByTimeAsync(seconds * 1000 - 1)
  const abortedEarly = signal?.aborted ?? true
  await vi.advanceTimersByTimeAsync(1)
  const result = await run
  return { abortedEarly, error: result.error }
}

function makeRunner(opts: { isCancelled?: () => boolean; maxIterations?: number; lines?: string[] } = {}) {
  return new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'planner',
    orgId: 'org-test',
    runDir,
    model: 'openai:gpt-4o-mini',
    isCancelled: opts.isCancelled,
    ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
    ...(opts.lines ? { log: (level: string, message: string) => { opts.lines!.push(`${level} ${message}`) } } : {}),
  })
}

/** A model answer that ends the agent's run. */
const finalAnswer = {
  toolCalls: [], text: 'ok', finishReason: 'stop',
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  ...stepResponse([]),
}

/** A reply whose body could not be read, the transient error the runner retries. */
function garbledReply(): Promise<never> {
  return Promise.reject(new Error('Invalid JSON response'))
}

describe('AgentRunner — LLM call guards', () => {
  it('passes an AbortSignal into generateText (so cancellation reaches the SDK)', async () => {
    calls.generateText.mockResolvedValue({
      toolCalls: [], text: 'ok', finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      ...stepResponse([]),
    })
    await makeRunner().run('hi')
    const params = calls.generateText.mock.calls[0][0]
    expect(params.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it('returns stopReason "error" with a clear timeout message when generateText exceeds MAX_AGENT_LLM_CALL_SECONDS', async () => {
    // generateText respects the abort signal: when the controller fires
    // (after 1s in this test), it rejects with an AbortError. The runner
    // distinguishes the timeout case via the `timedOut` flag and surfaces
    // a LlmCallTimeoutError, which the loop converts to stopReason: 'error'.
    calls.generateText.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => {
          const e = new Error('aborted') as Error & { name: string }
          e.name = 'AbortError'
          reject(e)
        })
      })
    })
    const result = await makeRunner().run('hi')
    expect(result.success).toBe(false)
    expect(result.stopReason).toBe('error')
    expect(result.error).toMatch(/ran past its 1s time limit/i)
    expect(result.error).toMatch(/step 1\./)
    expect(result.error).toMatch(/Nothing came back, so the AI supplier may have stalled/)
  })

  it('returns stopReason "cancelled" when isCancelled flips during an in-flight LLM call', async () => {
    // Operator hits cancel while generateText is pending. The runner's
    // 1s cancel poll trips the AbortController; generateText rejects;
    // the loop sees LlmCallCancelledError and exits with the existing
    // canceled shape. Use a generous 5s wall-clock budget so the
    // 1s poll (cancel) fires well before the timeout would.
    process.env.MAX_AGENT_LLM_CALL_SECONDS = '5'
    let cancelled = false
    const isCancelled = () => cancelled
    setTimeout(() => { cancelled = true }, 100)

    calls.generateText.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => {
          const e = new Error('aborted') as Error & { name: string }
          e.name = 'AbortError'
          reject(e)
        })
      })
    })
    const result = await makeRunner({ isCancelled }).run('hi')
    expect(result.success).toBe(false)
    expect(result.stopReason).toBe('cancelled')
  })

  it('does NOT abort when the LLM call completes inside the budget', async () => {
    // A fast call (~50ms) must finish normally; the timeout/poll handles
    // must be cleared so they don't leak into subsequent iterations.
    calls.generateText.mockImplementation(async () => {
      await new Promise(r => setTimeout(r, 50))
      return {
        toolCalls: [], text: 'ok', finishReason: 'stop',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        ...stepResponse([]),
      }
    })
    const result = await makeRunner().run('hi')
    expect(result.success).toBe(true)
  })

  it('clears the timeout timer on success (no leaked handles across iterations)', async () => {
    // An earlier bug would have left the setTimeout alive after each
    // successful call. Smoke-test by running two iterations back-to-back
    // and asserting both complete cleanly.
    calls.generateText.mockResolvedValue({
      toolCalls: [], text: 'ok', finishReason: 'stop',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      ...stepResponse([]),
    })
    const result1 = await makeRunner().run('hi')
    const result2 = await makeRunner().run('hi again')
    expect(result1.success).toBe(true)
    expect(result2.success).toBe(true)
  })

  it('stops a call at the built-in 180s when MAX_AGENT_LLM_CALL_SECONDS is unset or invalid', async () => {
    delete process.env.MAX_AGENT_LLM_CALL_SECONDS
    const unset = await abortTimeOf(180)
    expect(unset.abortedEarly).toBe(false)
    expect(unset.error).toMatch(/ran past its 180s time limit/)

    // A non-numeric env value falls back to 180s too, never to 0.
    process.env.MAX_AGENT_LLM_CALL_SECONDS = 'not-a-number'
    const invalid = await abortTimeOf(180)
    expect(invalid.abortedEarly).toBe(false)
    expect(invalid.error).toMatch(/ran past its 180s time limit/)
  })

  it('uses a value saved in Global Admin over the env value, read on the call itself', async () => {
    // beforeEach pins env to 1s; the saved 30s must win, with no new runner
    // setup beyond what any run does.
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 30 } })
    const saved = await abortTimeOf(30)
    expect(saved.abortedEarly).toBe(false)
    expect(saved.error).toMatch(/ran past its 30s time limit/)
  })

  it('picks up a limit saved mid-run on the very next call of the same run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 30 } })
    let secondSignal: AbortSignal | undefined
    let secondStartedAt = 0
    calls.generateText
      .mockImplementationOnce(async () => {
        // The superadmin saves 45 while the first call is in flight. A
        // cut-off answer keeps the loop going into a second call.
        _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 45 } })
        return {
          toolCalls: [], text: '', finishReason: 'length',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          ...stepResponse([]),
        }
      })
      .mockImplementationOnce((args: { abortSignal: AbortSignal }) => {
        secondSignal = args.abortSignal
        secondStartedAt = Date.now()
        return hangUntilAborted(args)
      })
    const run = makeRunner().run('hi')
    for (let i = 0; i < 60 && !secondSignal; i++) await vi.advanceTimersByTimeAsync(1000)
    expect(secondSignal).toBeDefined()
    await vi.advanceTimersByTimeAsync(secondStartedAt + 45_000 - 1 - Date.now())
    expect(secondSignal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const result = await run
    expect(result.error).toMatch(/ran past its 45s time limit on step 2/)
  })
})

describe('AgentRunner — a call given up on is noted for a charge lookup', () => {

  it('notes the request a timed-out call sent, under its agent and model', async () => {
    let sentId: string | undefined
    calls.generateText.mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) => {
      // What the supplier's fetch does when the request leaves.
      sentId = mintCallId()
      return new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    })
    const tracker = new TokenTracker()
    const runner = new AgentRunner({
      tokenTracker: tracker, systemPrompt: 'sys', agentName: 'planner', orgId: 'org-test', runDir, model: 'openai:gpt-4o-mini',
    })

    expect((await runner.run('hi')).stopReason).toBe('error')

    expect(tracker.getAbandonedCalls()).toEqual([
      { callId: sentId, agent: 'planner', modelSpec: 'openai:gpt-4o-mini', startedAt: expect.any(Date), abandonedAt: expect.any(Date) },
    ])
  })

  it('still counts a successful call once', async () => {
    calls.generateText.mockResolvedValue({
      toolCalls: [], text: 'ok', finishReason: 'stop',
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
      ...stepResponse([]),
    })
    const tracker = new TokenTracker()
    await new AgentRunner({
      tokenTracker: tracker, systemPrompt: 'sys', agentName: 'planner', orgId: 'org-test', runDir, model: 'openai:gpt-4o-mini',
    }).run('hi')

    expect(tracker.getTotals().totalTokens).toBe(10)
    expect(tracker.getAbandonedCalls()).toEqual([])
  })

  it("keeps a successful call's ids on its record, since the loop records it itself", async () => {
    let answeredId: string | null = null
    calls.generateText.mockImplementation(async () => {
      // What the supplier's fetch does: stamp the request, and get a 200.
      const fetchWithIds = stampingCallIds('X-Test-Call-Id', async (_input, init) => {
        answeredId = new Headers(init?.headers).get('X-Test-Call-Id')
        return new Response('{}', { status: 200 })
      })
      await fetchWithIds('http://supplier.test/v1/chat/completions', {})
      return {
        toolCalls: [], text: 'ok', finishReason: 'stop',
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
        responseMessages: [],
        finalStep: { response: { messages: [], id: 'gen-9' } },
      }
    })
    const tracker = new TokenTracker()
    await new AgentRunner({
      tokenTracker: tracker, systemPrompt: 'sys', agentName: 'planner', orgId: 'org-test', runDir, model: 'openai:gpt-4o-mini',
    }).run('hi')

    expect(answeredId).toBeTruthy()
    expect(tracker.getCalls()).toEqual([expect.objectContaining({ tool: 'planner', callId: answeredId, supplierCallId: 'gen-9' })])
  })
})

describe('AgentRunner — a timed-out step is tried again', () => {
  // A 1s time limit, the default allowance of two retries, and real timers:
  // each timed-out try takes a second and each wait before a retry 1.5s
  // or 3s, so these run in a few seconds.
  beforeEach(() => { process.env.MAX_AGENT_LLM_RETRIES = '2' })

  it('keeps the steps already done when a later step times out', async () => {
    const seen: string[] = []
    calls.generateText
      .mockResolvedValueOnce({
        // A cut-off answer keeps the loop going into a second step.
        toolCalls: [], text: 'Opened the reports page.', finishReason: 'length',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        ...stepResponse([{ role: 'assistant', content: 'Opened the reports page.' }]),
      })
      .mockImplementationOnce(hangUntilAborted)
      .mockImplementationOnce(async (args: { messages: unknown[] }) => {
        seen.push(JSON.stringify(args.messages))
        return finalAnswer
      })
    const result = await makeRunner().run('hi')
    expect(result.success).toBe(true)
    // The try after the timeout still has the first step's answer.
    expect(seen[0]).toContain('Opened the reports page.')
  }, 15_000)

  it('still tells the agent to commit when retries carry it into the last steps', async () => {
    // With four steps, the reminder is due on the third. Two timeouts from
    // the first step reach it inside one turn of the loop.
    let lastMessages = ''
    calls.generateText
      .mockImplementationOnce(hangUntilAborted)
      .mockImplementationOnce(hangUntilAborted)
      .mockImplementationOnce(async (args: { messages: unknown[] }) => {
        lastMessages = JSON.stringify(args.messages)
        return finalAnswer
      })
    const result = await makeRunner({ maxIterations: 4 }).run('hi')
    expect(result.success).toBe(true)
    expect(result.iterations).toBe(3)
    expect(lastMessages).toContain('iteration(s) remaining')
  }, 20_000)

  it('carries on after one timed-out answer, and the timed-out try uses a step', async () => {
    calls.generateText
      .mockImplementationOnce(hangUntilAborted)
      .mockResolvedValueOnce(finalAnswer)
    const result = await makeRunner().run('hi')
    expect(result.success).toBe(true)
    expect(calls.generateText).toHaveBeenCalledTimes(2)
    // The answer came on the second step: the timed-out one counted.
    expect(result.iterations).toBe(2)
  }, 15_000)

  it('ends after three tries when every one times out, and says how many', async () => {
    calls.generateText.mockImplementation(hangUntilAborted)
    const result = await makeRunner().run('hi')
    expect(calls.generateText).toHaveBeenCalledTimes(3)
    expect(result.stopReason).toBe('error')
    expect(result.failure).toBe('supplierTimeout')
    expect(result.error).toMatch(/ran past its 1s time limit on step 3/)
    expect(result.error).toMatch(/The step was tried 3 times\.$/)
    // All three tries counted as steps.
    expect(result.iterations).toBe(3)
  }, 20_000)

  it('shares one allowance between a timeout and a garbled reply in the same step', async () => {
    calls.generateText
      .mockImplementationOnce(hangUntilAborted)
      .mockImplementationOnce(garbledReply)
      .mockImplementationOnce(hangUntilAborted)
      .mockResolvedValue(finalAnswer)
    const result = await makeRunner().run('hi')
    // The third failure found the allowance used up and ended the agent.
    expect(calls.generateText).toHaveBeenCalledTimes(3)
    expect(result.failure).toBe('supplierTimeout')
    expect(result.error).toMatch(/The step was tried 3 times\.$/)
  }, 20_000)

  it('does not try again on the last step', async () => {
    calls.generateText.mockImplementation(hangUntilAborted)
    const result = await makeRunner({ maxIterations: 1 }).run('hi')
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(result.failure).toBe('supplierTimeout')
    expect(result.error).not.toMatch(/tried/)
  }, 10_000)

  it('stops within a second when canceled during the wait before a retry, and asks no more', async () => {
    let cancelledAt = 0
    calls.generateText.mockImplementationOnce((args: { abortSignal: AbortSignal }) => {
      // The cancel arrives half a second into the 1.5s wait that follows
      // the timeout, so only a check during the wait can see it in time.
      args.abortSignal.addEventListener('abort', () => {
        setTimeout(() => { cancelledAt = Date.now() }, 500)
      })
      return hangUntilAborted(args)
    })
    const result = await makeRunner({ isCancelled: () => cancelledAt > 0 }).run('hi')
    expect(result.stopReason).toBe('cancelled')
    expect(cancelledAt).toBeGreaterThan(0)
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(Date.now() - cancelledAt).toBeLessThan(1000)
  }, 10_000)

  it('ends at once when MAX_AGENT_LLM_RETRIES is 0, as before', async () => {
    process.env.MAX_AGENT_LLM_RETRIES = '0'
    calls.generateText.mockImplementation(hangUntilAborted)
    const result = await makeRunner().run('hi')
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(result.failure).toBe('supplierTimeout')
    expect(result.error).not.toMatch(/tried/)
    expect(result.iterations).toBe(1)
  }, 10_000)
})

describe('AgentRunner — what a timeout says', () => {
  /** A finished answer cut off at the output limit, with no tool call. */
  const cutOff = (outputTokens: number) => ({
    toolCalls: [], text: '', finishReason: 'length',
    usage: { inputTokens: 100, outputTokens, totalTokens: 100 + outputTokens },
    ...stepResponse([]),
  })

  it('blames the output limit, not the supplier, when the last finished calls were cut off', () => {
    const message = timeoutMessage(new LlmCallTimeoutError(120_000, 'healer', 4), { calls: 4, tokens: 16_384 }, 4096)
    expect(message).toBe(
      "The healer agent's AI call ran past its 120s time limit on step 5. Its last 4 finished calls were each cut off "
      + 'at the output limit of 4,096 tokens (16,384 tokens in all), so the model is most likely writing or thinking '
      + "more than the limit allows, not the AI supplier stalling. A longer time limit won't help. "
      + 'Try a different model for this agent on Global Admin, AI Models, Assignments.',
    )
  })

  it('says one cut-off call in the singular', () => {
    const message = timeoutMessage(new LlmCallTimeoutError(60_000, 'generator', 0), { calls: 1, tokens: 32_768 }, 32_768)
    expect(message).toContain('Its last finished call was cut off at the output limit of 32,768 tokens (32,768 tokens in all)')
  })

  it('reports a possible stall and the time limit to raise when no finished call was cut off', () => {
    const message = timeoutMessage(new LlmCallTimeoutError(180_000, 'planner', 2), { calls: 0, tokens: 0 }, 32_768)
    expect(message).toBe(
      "The planner agent's AI call ran past its 180s time limit on step 3. Nothing came back, so the AI supplier may "
      + 'have stalled. If this keeps happening, check the supplier\'s status, or raise "Time limit for one AI answer" '
      + 'on Global Admin, AI Models, Budgets & caps.',
    )
  })

  it('counts one cut-off call just before the timeout', async () => {
    calls.generateText
      .mockResolvedValueOnce(cutOff(32_768))
      .mockImplementationOnce(hangUntilAborted)
    const result = await makeRunner().run('hi')
    expect(result.failure).toBe('supplierTimeout')
    expect(result.error).toMatch(/on step 2\. Its last finished call was cut off at the output limit of 32,768 tokens \(32,768 tokens in all\)/)
    expect(result.error).toMatch(/A longer time limit won't help/)
    expect(result.error).not.toMatch(/Time limit for one AI answer/)
  }, 10_000)

  it('adds up a run of cut-off calls', async () => {
    calls.generateText
      .mockResolvedValueOnce(cutOff(32_768))
      .mockResolvedValueOnce(cutOff(32_768))
      .mockImplementationOnce(hangUntilAborted)
    const result = await makeRunner().run('hi')
    expect(result.error).toMatch(/Its last 2 finished calls were each cut off at the output limit of 32,768 tokens \(65,536 tokens in all\)/)
  }, 10_000)

  it('starts the count over when a later call finished another way', async () => {
    calls.generateText
      .mockResolvedValueOnce(cutOff(32_768))
      .mockResolvedValueOnce({ ...cutOff(10), finishReason: 'other' })
      .mockImplementationOnce(hangUntilAborted)
    const result = await makeRunner().run('hi')
    expect(result.error).toMatch(/Nothing came back, so the AI supplier may have stalled/)
    expect(result.error).not.toMatch(/cut off/)
  }, 10_000)

  it('logs nothing new for calls that finish', async () => {
    const lines: string[] = []
    calls.generateText.mockResolvedValueOnce(cutOff(32_768)).mockResolvedValueOnce(finalAnswer)
    const result = await makeRunner({ lines }).run('hi')
    expect(result.success).toBe(true)
    expect(result.error).toBeUndefined()
    // The cut-off call's own line (at debug: token counts are internals)
    // is the one already logged before this change; keeping the streak
    // adds no line, and no timeout wording appears when nothing timed out.
    expect(lines.filter(l => l.startsWith('warn ') || l.startsWith('error '))).toEqual([])
    expect(lines.filter(l => /cut off|time limit|finished call|stalled/.test(l))).toEqual([
      expect.stringMatching(/^debug \[planner\] Iteration 1 was cut off at the output limit/),
    ])
    expect(lines.join('\n')).not.toMatch(/time limit|finished call|stalled/)
  })
})
