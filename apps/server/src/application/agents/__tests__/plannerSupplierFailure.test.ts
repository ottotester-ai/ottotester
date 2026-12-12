/**
 * A planning call the AI supplier refuses, or never answers, fails the run
 * with a plain reason instead of ending it as completed with nothing in it.
 *
 * The runner half goes through the real agent loop and the real model gate,
 * with only the SDK call stubbed, so the supplier's message is read the way
 * a live failure reads it. The planner half checks which runner results
 * become a run failure, and with what words.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { APICallError } from 'ai'

const calls = vi.hoisted(() => ({ generateText: vi.fn() }))

vi.mock('@server/infrastructure/llm/modelClients.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/infrastructure/llm/modelClients.js')
  return { ...actual, chatModel: (_supplier: string, modelId: string) => `model:${modelId}` }
})
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, generateText: calls.generateText }
})

const { AgentRunner, LLM_CALL_FAILED } = await import('@server/application/agents/agentRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { planningFailureOf, PlanningFailedError, PLANNING_CALL_REFUSED } = await import('@server/application/agents/planner.js')
const { supplierErrorText } = await import('@server/infrastructure/llm/index.js')

let runDir: string
/** The planner's server-only debug file. */
const debugFile = () => fs.readFileSync(path.join(runDir, 'planner-agent.log'), 'utf-8')
let logs: string[]
let shown: string[]

beforeEach(() => {
  calls.generateText.mockReset()
  logs = []
  shown = []
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-supplier-'))
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function supplierError(opts: { message?: string; body?: string; status?: number }) {
  return new APICallError({
    message: opts.message ?? 'Bad Request',
    url: 'http://supplier.test/v1/chat/completions',
    requestBodyValues: {},
    statusCode: opts.status ?? 400,
    ...(opts.body !== undefined ? { responseBody: opts.body } : {}),
    isRetryable: false,
  })
}

function runner() {
  return new AgentRunner({
    tokenTracker: new TokenTracker(),
    systemPrompt: 'sys',
    agentName: 'planner',
    orgId: 'org-test',
    runDir,
    model: 'openrouter:anthropic/claude-sonnet-5',
    log: (level, msg) => { logs.push(msg); if (level !== 'debug') shown.push(msg) },
  })
}

describe('the supplier refuses the planning call', () => {
  it("shows the supplier's message from the response body under a fixed line, and returns the fixed line", async () => {
    const body = JSON.stringify({ error: { message: 'thinking blocks in the latest assistant message cannot be modified' } })
    calls.generateText.mockRejectedValue(supplierError({ body }))
    const result = await runner().run('plan')
    expect(result).toMatchObject({ success: false, stopReason: 'error', failure: 'supplierRefused' })
    expect(result.error).toBe(LLM_CALL_FAILED)
    expect(debugFile()).toContain('thinking blocks in the latest assistant message')
    // Everyone sees the fixed line, with what the supplier said under it.
    expect(shown).toContain(`plan · error · ${LLM_CALL_FAILED.replace(/\.$/, '')}\nThe AI supplier said: thinking blocks in the latest assistant message cannot be modified`)
  })

  it("adds the maker's own reply that an aggregator forwards", () => {
    const raw = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'messages.1: thinking blocks cannot be modified' } })
    const body = JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw } } })
    expect(supplierErrorText(supplierError({ body }))).toBe('Provider returned error: messages.1: thinking blocks cannot be modified')
  })

  it('falls back to the error message when the body has none, or is not JSON', async () => {
    calls.generateText.mockRejectedValue(supplierError({ message: 'Invalid model id', body: JSON.stringify({ other: 1 }) }))
    expect((await runner().run('plan')).error).toBe(LLM_CALL_FAILED)
    expect(debugFile()).toContain('Invalid model id')
    calls.generateText.mockRejectedValue(supplierError({ message: 'Bad gateway', body: '<html>oops</html>' }))
    expect((await runner().run('plan')).error).toBe(LLM_CALL_FAILED)
    expect(debugFile()).toContain('Bad gateway')
    expect(shown.join('\n')).toContain('The AI supplier said: Invalid model id')
    expect(shown.join('\n')).toContain('The AI supplier said: Bad gateway')
  })

  it('keeps the message whole, only cutting a runaway reply, with the shared cut marker', async () => {
    const { CUT_MARKER } = await import('@server/infrastructure/cutText.js')
    const long = 'x'.repeat(5_000)
    const text = supplierErrorText(supplierError({ body: JSON.stringify({ error: { message: long } }) }))
    expect(text).toBe(`${'x'.repeat(2_000)}${CUT_MARKER}`)
    // The run log reads that marker and says the text was cut.
    const { errorText, supplierSaid } = await import('@server/application/pipeline/runLogLines.js')
    expect(errorText(supplierSaid(supplierError({ body: JSON.stringify({ error: { message: long } }) })), false)).toBe(`The AI supplier said: ${'x'.repeat(2_000)}… (cut)`)
    expect(supplierErrorText(supplierError({ body: JSON.stringify({ error: { message: 'short' } }) }))).toBe('short')
  })
})

describe('what the planner does with a failed call', () => {
  it('fails the run with a fixed reason when the call was refused', () => {
    const failure = planningFailureOf({ failure: 'supplierRefused', error: 'Invalid model id' })
    expect(failure).toBeInstanceOf(PlanningFailedError)
    expect(failure!.message).toBe(PLANNING_CALL_REFUSED)
  })

  it('gives the runner\'s timeout reason, not a refusal, when the call ran out of time', () => {
    const reason = "The planner agent's AI call ran past its 300s time limit on step 2. Nothing came back, so the AI supplier may have stalled."
    expect(planningFailureOf({ failure: 'supplierTimeout', error: reason })!.message).toBe(reason)
  })

  it('says the supplier did not answer in time when the timeout carries no reason', () => {
    expect(planningFailureOf({ failure: 'supplierTimeout', error: '' })!.message).toBe(
      'The AI supplier did not answer the planning call in time.',
    )
  })

  it('says planning stopped over malformed tool calls, not that the supplier refused', () => {
    const message = planningFailureOf({
      failure: 'malformedToolCall',
      error: "The model kept sending tool calls whose arguments weren't valid JSON.",
    })!.message
    expect(message).toBe("Planning stopped: The model kept sending tool calls whose arguments weren't valid JSON.")
    expect(message).not.toMatch(/refused the planning call/)
  })

  it('keeps the old behavior for a canceled run, a browser timeout, or running out of steps', () => {
    expect(planningFailureOf({})).toBeNull()
    expect(planningFailureOf({ failure: 'browserTimeout', error: 'MCP timeout' })).toBeNull()
  })
})
