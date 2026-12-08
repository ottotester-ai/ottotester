/**
 * The whole planning path when the planner reports a setup or error page
 * in place of the app (`report_app_unavailable`): the real planner phase,
 * the real agent loop and the real tool handler, with only the SDK call and
 * the planner's data loads stood in for.
 *
 * What this pins: the report stops the loop before any further tool call
 * or model call, no plan is saved, and the run's saved reason quotes the
 * page, cleaned of hidden values and URL query values.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const { runPlannerPhase } = await import('../planner.js')
const { AppUnavailableError } = await import('@server/application/mcp/tools/reportAppUnavailable.js')
const { runFailureReason } = await import('@server/application/pipeline/orchestrator.js')

planner.budget = { steps: 5, perTest: 5, tests: 1, prerequisiteRoom: 0, source: 'server' }

let runDir: string
let logs: string[]
const browserCalls: string[] = []

beforeEach(() => {
  planner.generateText.mockReset()
  logs = []
  browserCalls.length = 0
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-app-unavailable-'))
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

const SECRET = 'db-pass-4471'

/** The most detailed log level, where a tool's arguments are logged. */
function context() {
  const base = plannerContext({ runDir, maxTestCases: 3, aiInstructions: 'Test the dashboard.', log: (level, msg) => logs.push(`${level}: ${msg}`) }) as { request: object }
  return { ...base, request: { ...base.request, logLevel: 'trace' }, hiddenValues: () => [SECRET] } as never
}

const mcpClient = {
  getSdkToolSchemas: () => [],
  isOwnTool: (name: string) => name.startsWith('browser_'),
  callTool: async (name: string) => {
    browserCalls.push(name)
    return { content: 'ok', isError: false }
  },
} as never

/** One model step reporting the installer and then, in the same step,
 * typing into it. The typing must never run once the report is made. */
function reportThenType(pageShows: string) {
  const toolCalls = [
    { toolCallId: 'call-1', toolName: 'report_app_unavailable', input: { seen: 'error-or-setup-page', pageShows } },
    { toolCallId: 'call-2', toolName: 'browser_type', input: { element: 'Database name', target: 'e4', text: 'app', intent: 'Fill the installer' } },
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

describe('the planning phase when the app shows a setup page', () => {
  it('stops at the report, saves no plan, and fails the run with the fixed reason for what it saw', async () => {
    planner.generateText.mockResolvedValue(reportThenType(
      `The app's installer at https://app.test/install?token=${SECRET}&step=2, asking for a database password ${SECRET}.`,
    ))

    const err = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(AppUnavailableError)
    expect(runFailureReason(err)).toBe(
      'The app showed an error or setup page in place of the app, so the run stopped. Check that the app is running and set up, then run it again.',
    )
    // One model call, and nothing after the report.
    expect(planner.generateText).toHaveBeenCalledTimes(1)
    expect(browserCalls).toEqual([])
    expect(logs).toContain('error: plan · app-down · The app showed an error or setup page in place of the app, so the run stopped. Check that the app is running and set up, then run it again.')
    // The agent's description is at debug only, cleaned; never the raw one.
    expect(logs.filter(l => !l.startsWith('debug:')).join('\n')).not.toContain('installer')
    expect(logs.join('\n')).not.toContain('step=2')
    expect(logs.join('\n')).not.toContain(SECRET)
  })
})
