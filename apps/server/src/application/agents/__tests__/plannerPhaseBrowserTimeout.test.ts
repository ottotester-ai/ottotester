/**
 * The whole planning path when a browser action runs past the run's limit:
 * the real planner phase and the real agent loop, with only the SDK call,
 * the browser tool and the planner's data loads stood in for.
 *
 * What this pins: the planner stops, the run fails rather than finishing
 * as "completed" with nothing in it, and the reason names the limit the
 * browser tool ran under and the setting to raise. A canceled run still
 * ends empty. Removing the planner's throw fails a test here.
 *
 * Also when the slow action happens inside a tool that wraps the browser,
 * like signing in: the wrapper turns the timeout into its own result, and
 * the run must stop all the same. That case uses the real browser tool
 * client, with only the MCP SDK call replaced, so the timeout travels the
 * way it does in production.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = planner

// The MCP SDK under the real client: a call that runs past its limit.
const sdk = vi.hoisted(() => ({ callTool: vi.fn() }))
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class { async close() {} },
}))
vi.mock('@modelcontextprotocol/sdk/client', () => ({
  Client: class {
    async connect() {}
    async listTools() { return { tools: [] } }
    async close() {}
    callTool(...args: unknown[]) { return sdk.callTool(...args) }
  },
}))
// The sign-in fill drives the browser through the client it is given, and
// turns a failed call into an ordinary "didn't work" result, as the real
// one does.
const login = vi.hoisted(() => ({ fillLoginStep: vi.fn() }))
vi.mock('@server/infrastructure/auth/index.js', () => ({ fillLoginStep: login.fillLoginStep }))
// The fill_login_step gate looks for a curated helper; there is none.
vi.mock('@server/domain/testCases/caseRepository.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/caseRepository.js')),
  testCaseRepo: { findFixturePlanByRole: async () => null, relinkDeletedPrerequisites: async () => ({ relinked: [], unblocked: [] }) },
}))

const { runPlannerPhase } = await import('../planner.js')
const { PlaywrightMcpClient, MCP_REQUEST_TIMEOUT } = await import('@server/infrastructure/playwright/mcpClient.js')
const { BrowserStepTooSlowError } = await import('../agentRunner.js')
const { runFailureReason } = await import('@server/application/pipeline/orchestrator.js')

planner.budget = { steps: 5, perTest: 5, tests: 1, prerequisiteRoom: 0, source: 'server' }

let runDir: string
let logs: string[]
let cancelled: boolean

beforeEach(() => {
  calls.generateText.mockReset()
  logs = []
  cancelled = false
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-browser-timeout-'))
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function context() {
  return plannerContext({
    runDir,
    maxTestCases: 3,
    aiInstructions: 'Test the search page.',
    isCancelled: () => cancelled,
    log: (_level, msg) => logs.push(msg),
  })
}

/** A browser tool whose one call ran past its limit, the way the client
 * reports it, under the run's limit of 120 seconds. */
function slowBrowser(stepTimeoutMs = 120_000) {
  return {
    getSdkToolSchemas: () => [],
    isOwnTool: (name: string) => name.startsWith('browser_'),
    callTool: vi.fn(async () => ({ content: 'MCP tool timed out: browser_run_code_unsafe', isError: true, isTimeout: true })),
    stepTimeoutMs,
  }
}

/** One model step running a script in the browser. */
function runsAScript() {
  const toolCalls = [
    { toolCallId: 'call-1', toolName: 'browser_run_code_unsafe', input: { code: 'async (page) => { await page.click("#search") }' } },
  ]
  return {
    toolCalls,
    text: '',
    finishReason: 'tool-calls',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    ...stepResponse([{
        role: 'assistant',
        content: toolCalls.map(tc => ({ type: 'tool-call', toolCallId: tc.toolCallId, toolName: tc.toolName, input: tc.input })),
      }]),
  }
}

describe('the planning phase when a browser action runs over', () => {
  it('fails the run with a reason that names the limit and the setting', async () => {
    calls.generateText.mockResolvedValue(runsAScript())
    const browser = slowBrowser()

    const err = await runPlannerPhase(context(), browser as never).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(BrowserStepTooSlowError)
    expect(runFailureReason(err)).toBe(
      'A browser action took longer than 120 seconds (2 minutes) while planning, so the run stopped. ' +
      'If the site is slow, raise the time limit per browser action in the run settings and run again.',
    )
    // It stopped at the slow action: one model call, one browser call.
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(browser.callTool).toHaveBeenCalledTimes(1)
  })

  it('names the limit the browser tool actually ran under', async () => {
    calls.generateText.mockResolvedValue(runsAScript())
    const err = await runPlannerPhase(context(), slowBrowser(200_000) as never).catch((e: unknown) => e)
    expect((err as Error).message).toContain('longer than 200 seconds (3 minutes 20 seconds) while planning')
  })

  it('stops the run when the slow action is inside a tool that wraps the browser', async () => {
    const toolCalls = [{
      toolCallId: 'call-1',
      toolName: 'fill_login_step',
      input: { role: 'admin', selectors: { username: 'role=textbox[name="Email"]', password: 'role=textbox[name="Password"]' }, submit: 'role=button[name="Sign in"]' },
    }]
    calls.generateText.mockResolvedValue({
      toolCalls, text: '', finishReason: 'tool-calls',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      ...stepResponse([{ role: 'assistant', content: toolCalls.map(tc => ({ type: 'tool-call', ...tc })) }]),
    })
    sdk.callTool.mockReset().mockRejectedValue(Object.assign(new Error('Request timed out'), { code: MCP_REQUEST_TIMEOUT }))
    login.fillLoginStep.mockReset().mockImplementation(async (p: { mcp: { callTool: (name: string, args: Record<string, unknown>) => Promise<{ content: string }> } }) => {
      const r = await p.mcp.callTool('browser_run_code_unsafe', { code: 'async (page) => {}' })
      return { ok: false, url: '', pageTitle: '', error: r.content }
    })
    const client = await PlaywrightMcpClient.create({ runUser: noRunUser, cwd: runDir, stepTimeout: 120_000 })

    const err = await runPlannerPhase(context(), client).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(BrowserStepTooSlowError)
    expect((err as Error).message).toContain('longer than 120 seconds (2 minutes) while planning')
    // Stopped there: the model was not asked again after the sign-in.
    expect(calls.generateText).toHaveBeenCalledTimes(1)
  })

  it('does not turn a canceled run into a failure', async () => {
    calls.generateText.mockResolvedValue(runsAScript())
    const browser = slowBrowser()
    browser.callTool.mockImplementation(async () => {
      cancelled = true
      return { content: 'MCP tool timed out: browser_run_code_unsafe', isError: true, isTimeout: true }
    })
    const result = await runPlannerPhase(context(), browser as never)
    expect(result.testCases).toEqual([])
  })
})
