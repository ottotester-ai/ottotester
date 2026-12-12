/**
 * The whole planning path when the AI supplier fails the call: the real
 * planner phase and the real agent loop, with only the SDK call and the
 * planner's data loads stood in for. Then the run-level reason the
 * orchestrator saves for what the planner threw.
 *
 * What this pins, together: a refused call fails the run with the
 * supplier's words; a call that never answers fails it as a timeout; a
 * canceled run is not turned into a failure. Removing the planner's throw,
 * or the runner's timeout classification, fails a test here.
 *
 * Also, because this is the one test that runs the real planner phase: the
 * step limit the planner logs before it starts is the one its agent loop is
 * given.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { APICallError } from 'ai'

const calls = planner

const { runPlannerPhase, PlanningFailedError, PLANNING_CALL_REFUSED } = await import('../planner.js')
const { runFailureReason } = await import('@server/application/pipeline/orchestrator.js')

planner.budget = { steps: 30, perTest: 10, tests: 3, prerequisiteRoom: 0, source: 'server' }

let runDir: string
let logs: string[]
let cancelled: boolean

beforeEach(() => {
  calls.generateText.mockReset()
  logs = []
  cancelled = false
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-phase-'))
})
afterEach(() => {
  delete process.env.MAX_AGENT_LLM_CALL_SECONDS
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function context() {
  return plannerContext({
    runDir,
    maxTestCases: 3,
    aiInstructions: 'Test the home page heading.',
    isCancelled: () => cancelled,
    log: (level, msg) => logs.push(level === 'debug' ? `debug: ${msg}` : msg),
  })
}

const mcpClient = {
  getSdkToolSchemas: () => [],
  isOwnTool: () => false,
  callTool: vi.fn(),
} as never

/** A call that never answers, but stops when the runner aborts it, as the
 * SDK does with `abortSignal`. */
function hangsUntilAborted(opts: { abortSignal?: AbortSignal }) {
  return new Promise((_resolve, reject) => {
    opts.abortSignal?.addEventListener('abort', () =>
      reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })),
    )
  })
}

function refusal() {
  const raw = JSON.stringify({ type: 'error', error: { message: 'thinking blocks cannot be modified' } })
  return new APICallError({
    message: 'Bad Request',
    url: 'http://supplier.test/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 400,
    responseBody: JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw } } }),
    isRetryable: false,
  })
}

describe('the planning phase when the AI supplier fails the call', () => {
  it("fails the run with a fixed reason when the call is refused, and logs the supplier's words under the failed line", async () => {
    calls.generateText.mockRejectedValue(refusal())
    const err = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlanningFailedError)
    // The run's saved reason stays in fixed words.
    expect(runFailureReason(err)).toBe(PLANNING_CALL_REFUSED)
    // The run log shows what the supplier said, under the failed call's line.
    expect(logs.join('\n')).toMatch(/plan · error · [^\n]*\nThe AI supplier said: Provider returned error: thinking blocks cannot be modified/)
  })

  it('fails the run as a timeout when the supplier never answers', async () => {
    process.env.MAX_AGENT_LLM_CALL_SECONDS = '1'
    calls.generateText.mockImplementation(hangsUntilAborted)
    const err = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PlanningFailedError)
    expect(runFailureReason(err)).toMatch(/^The planner agent's AI call ran past its 1s time limit on step \d+\. Nothing came back, so the AI supplier may have stalled\./)
  }, 15_000)

  it('does not turn a canceled run into a failure', async () => {
    cancelled = true
    calls.generateText.mockImplementation(hangsUntilAborted)
    const result = await runPlannerPhase(context(), mcpClient)
    expect(result.testCases).toEqual([])
  }, 15_000)

  it('gives no plain reason for a failure it cannot explain', () => {
    expect(runFailureReason(new Error('ECONNRESET in the database driver'))).toBeNull()
  })
})

describe('the planning phase step limit', () => {
  it('logs its limit before it starts and gives the agent loop that limit', async () => {
    calls.generateText.mockRejectedValue(refusal())
    // The agent loop logs its step count only at debug level.
    const ctx = context() as unknown as { request: Record<string, unknown> }
    ctx.request.logLevel = 'debug'
    await runPlannerPhase(ctx as never, mcpClient).catch(() => {})
    // The limit is an internal: a debug line, before the model line.
    const limitLine = logs.indexOf("debug: Planner limit 30 steps: 10 per test × 3 tests, set by the server's setting")
    expect(limitLine).toBeGreaterThanOrEqual(0)
    expect(limitLine).toBeLessThan(logs.findIndex((l) => l.startsWith('debug: Planner — using')))
    expect(logs.some((l) => l.endsWith('Iteration 1/30'))).toBe(true)
  })
})
