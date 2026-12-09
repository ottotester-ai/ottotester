/**
 * The whole planning path when the app under test turns the saved login
 * down: the real planner phase, the real agent loop and the real auth-tool
 * dispatch, with only the SDK call, the form fill itself and the planner's
 * data loads stood in for. The form fill's own detection is tested against
 * a real browser in `fillLoginStepRefusal.test.ts`.
 *
 * What this pins: the refusal stops the loop before any further tool call
 * or model call, planning fails with a plain reason naming the role and
 * quoting the app, and the orchestrator saves that reason for the run page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const login = vi.hoisted(() => ({ fillLoginStep: vi.fn() }))
const calls = { generateText: planner.generateText, fillLoginStep: login.fillLoginStep }

vi.mock('@server/infrastructure/auth/index.js', () => ({ fillLoginStep: login.fillLoginStep }))
// The fill_login_step gate looks for a curated helper; there is none.
vi.mock('@server/domain/testCases/caseRepository.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@server/domain/testCases/caseRepository.js')),
  testCaseRepo: { findFixturePlanByRole: async () => null, relinkDeletedPrerequisites: async () => ({ relinked: [], unblocked: [] }) },
}))

const { runPlannerPhase, PlanningFailedError, loginRefusedFailure } = await import('../planner.js')
const { runFailureReason } = await import('@server/application/pipeline/orchestrator.js')

planner.budget = { steps: 5, perTest: 5, tests: 1, prerequisiteRoom: 0, source: 'server' }

let runDir: string
let logs: string[]

beforeEach(() => {
  calls.generateText.mockReset()
  calls.fillLoginStep.mockReset()
  logs = []
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-login-refused-'))
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function context() {
  return plannerContext({
    runDir,
    maxTestCases: 3,
    aiInstructions: 'Test the dashboard.',
    log: (_level, msg) => logs.push(msg),
  })
}

const browserCalls: string[] = []
const mcpClient = {
  getSdkToolSchemas: () => [],
  isOwnTool: (name: string) => name.startsWith('browser_'),
  callTool: vi.fn(async (name: string) => {
    browserCalls.push(name)
    return { content: 'ok', isError: false }
  }),
} as never

/** One model step asking to sign in and then, in the same step, to click
 * on through. The click must never run once the login is refused. */
function signInThenClick() {
  const toolCalls = [
    {
      toolCallId: 'call-1',
      toolName: 'fill_login_step',
      input: {
        role: 'admin',
        selectors: { username: 'role=textbox[name="Email"]', password: 'role=textbox[name="Password"]' },
        submit: 'role=button[name="Sign in"]',
      },
    },
    { toolCallId: 'call-2', toolName: 'browser_click', input: { element: 'Dashboard', ref: 'e1' } },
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

describe('the planning phase when the app refuses the saved login', () => {
  it('stops at the refusal and fails the run with a plain reason', async () => {
    browserCalls.length = 0
    calls.generateText.mockResolvedValue(signInThenClick())
    calls.fillLoginStep.mockResolvedValue({
      ok: false, url: 'https://example.com/login', pageTitle: 'Sign in',
      refused: true, refusalText: 'Invalid email or password.',
      error: 'the app refused the login for role "admin". The page said: "Invalid email or password."',
    })

    const err = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(PlanningFailedError)
    expect(runFailureReason(err)).toBe(
      'The app refused the saved login for the "admin" role. It said: "Invalid email or password". ' +
      'Check that role on the Credentials tab of Test Data, then run again.',
    )
    // One model call, one sign-in, and nothing after it.
    expect(calls.generateText).toHaveBeenCalledTimes(1)
    expect(calls.fillLoginStep).toHaveBeenCalledTimes(1)
    expect(browserCalls).not.toContain('browser_click')
    expect(logs).toContain('plan · refused · the app refused the saved sign-in for admin · planning stopped')
    // The page's own words are on the run's reason, never on a line.
    expect(logs.join('\n')).not.toContain('Invalid email or password')
  })

  it('goes on as before when the sign-in fails for another reason', async () => {
    browserCalls.length = 0
    const doneCall = { toolCallId: 'call-3', toolName: 'done', input: { plan: { suites: [] } } }
    calls.generateText
      .mockResolvedValueOnce(signInThenClick())
      .mockResolvedValue({
        toolCalls: [doneCall], text: '', finishReason: 'tool-calls',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        ...stepResponse([{ role: 'assistant', content: [{ type: 'tool-call', ...doneCall }] }]),
      })
    calls.fillLoginStep.mockResolvedValue({
      ok: false, url: 'https://example.com/login', pageTitle: 'Sign in',
      error: 'submit did not advance the page',
    })

    const result = await runPlannerPhase(context(), mcpClient)

    expect(result.testCases).toEqual([])
    expect(browserCalls).toContain('browser_click')
    expect(calls.generateText.mock.calls.length).toBeGreaterThan(1)
  })
})

describe('the reason a refused login gives', () => {
  it('leaves out the quote when the app said nothing usable', () => {
    expect(loginRefusedFailure('viewer', '').message).toBe(
      'The app refused the saved login for the "viewer" role. Check that role on the Credentials tab of Test Data, then run again.',
    )
  })
})
