/**
 * The whole planning path when the planner runs out of steps or sends a
 * plan the run cannot read: the real planner phase and the real agent loop,
 * with only the SDK call and the planner's data loads stood in for.
 * `plannerPhaseSupplierFailure.test.ts` covers the supplier's own failures.
 *
 * What this pins: both ways of running out of steps (the loop's limit, and
 * plain text on the last step) fail the run with the step-limit reason; a
 * plan the run cannot read goes back to the planner, which can fix it in
 * the same run; a readable plan on the last step and a canceled run do
 * not fail.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { planner, plannerContext } from './_plannerPhase.js'
import { stepResponse } from '@server/infrastructure/llm/__tests__/_mockModel.js'

const calls = planner
// What the org's plan answers when the planner asks whether it can change
// its run budgets: included, left out, or the check itself failing.
const plan = vi.hoisted(() => ({ runBudgets: 'included' as 'included' | 'notIncluded' | 'checkFails', asked: 0 }))

vi.mock('@server/application/entitlement/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/application/entitlement/index.js')
  const { PlanError } = await vi.importActual<typeof import('@server/application/entitlement/refusal.js')>(
    '@server/application/entitlement/refusal.js',
  )
  return {
    ...actual,
    entitlement: () => ({
      requireFeature: async (_orgId: string, feature: string) => {
        plan.asked += 1
        if (feature !== 'runBudgets.configure') throw new Error(`unexpected feature ${feature}`)
        if (plan.runBudgets === 'checkFails') throw new Error('entitlements unreachable')
        if (plan.runBudgets === 'notIncluded') {
          throw new PlanError({ status: 403, code: 'plan-feature-not-entitled', message: 'Not in your plan.' })
        }
      },
    }),
  }
})

const {
  runPlannerPhase,
  PlanningFailedError,
  plannerOutOfStepsFailure,
  plannerPlanUnreadableFailure,
} = await import('../planner.js')
const { PLANNER_STEPS_PER_TEST_LABEL, RUN_BUDGETS_PAGE_NAME } = await import('@ottotester/shared-types')
const { planUnreadableMessage } = await import('@server/application/mcp/tools/index.js')
// The harness's stand-in, which one case below gives a save to.
const { testCaseRepo } = await import('@server/domain/testCases/index.js')
const { runFailureReason } = await import('@server/application/pipeline/orchestrator.js')

const OUT_OF_STEPS =
  'The planner used all 3 of its steps before it finished its plan. That is 3 per test for 1 test. ' +
  'Ask for fewer tests, or have an owner or admin raise "Planner iterations per test case" under Settings, Run budgets.'
/** The same reason for an org whose plan has no Run budgets page. */
const OUT_OF_STEPS_NO_PAGE =
  'The planner used all 3 of its steps before it finished its plan. That is 3 per test for 1 test. ' +
  'Ask for fewer tests in the run.'

// Three steps, so the loop reaches its limit quickly.
planner.budget = { steps: 3, perTest: 3, tests: 1, prerequisiteRoom: 0, source: 'server' }

let runDir: string
let cancelled: boolean

beforeEach(() => {
  calls.generateText.mockReset()
  plan.runBudgets = 'included'
  plan.asked = 0
  cancelled = false
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-step-limit-'))
})
afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function context() {
  return plannerContext({
    runDir,
    maxTestCases: 1,
    aiInstructions: 'Test the dashboard.',
    isCancelled: () => cancelled,
  })
}

const mcpClient = {
  getSdkToolSchemas: () => [],
  isOwnTool: (name: string) => name.startsWith('browser_'),
  callTool: vi.fn(async () => ({ content: 'ok', isError: false })),
} as never

const usage = { inputTokens: 10, outputTokens: 10, totalTokens: 20 }

/** One model step that calls a single tool. */
function toolStep(toolName: string, input: Record<string, unknown>, id: string) {
  return {
    toolCalls: [{ toolCallId: id, toolName, input }],
    text: '',
    finishReason: 'tool-calls',
    usage,
    ...stepResponse([{ role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName, input }] }]),
  }
}
const explore = (n: number) => toolStep('browser_snapshot', {}, `snap-${n}`)
const done = (plan: unknown, n: number) => toolStep('done', { plan }, `done-${n}`)
const text = (words: string) => ({ toolCalls: [], text: words, finishReason: 'stop', usage, ...stepResponse([]) })

describe('the planning phase when the planner runs out of steps', () => {
  it('fails the run with the step limit when the loop reaches it', async () => {
    calls.generateText
      .mockResolvedValueOnce(explore(1))
      .mockResolvedValueOnce(explore(2))
      .mockResolvedValueOnce(explore(3))

    const err = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(PlanningFailedError)
    expect(runFailureReason(err)).toBe(OUT_OF_STEPS)
    expect(calls.generateText).toHaveBeenCalledTimes(3)
  })

  it('fails the run with the step limit when the last step is text that is not a plan', async () => {
    calls.generateText
      .mockResolvedValueOnce(explore(1))
      .mockResolvedValueOnce(explore(2))
      .mockResolvedValueOnce(text('I ran out of room before writing the plan.'))

    const err = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(PlanningFailedError)
    expect(runFailureReason(err)).toBe(OUT_OF_STEPS)
  })

  it.each([
    ['leaves Run budgets out', 'notIncluded'],
    ['cannot be checked', 'checkFails'],
  ] as const)('leaves the page out of the reason when the plan %s', async (_case, answer) => {
    plan.runBudgets = answer
    // Both ways of running out of steps: the loop's limit, then text on
    // the last step.
    calls.generateText
      .mockResolvedValueOnce(explore(1))
      .mockResolvedValueOnce(explore(2))
      .mockResolvedValueOnce(explore(3))
    const atLimit = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)

    calls.generateText
      .mockResolvedValueOnce(explore(1))
      .mockResolvedValueOnce(explore(2))
      .mockResolvedValueOnce(text('I ran out of room before writing the plan.'))
    const lastStepText = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)

    expect(runFailureReason(atLimit)).toBe(OUT_OF_STEPS_NO_PAGE)
    expect(runFailureReason(lastStepText)).toBe(OUT_OF_STEPS_NO_PAGE)
    expect(plan.asked).toBe(2)
  })

  it('goes on with a readable plan sent on the last step', async () => {
    calls.generateText
      .mockResolvedValueOnce(explore(1))
      .mockResolvedValueOnce(explore(2))
      .mockResolvedValueOnce(done({ suites: [] }, 3))

    const result = await runPlannerPhase(context(), mcpClient)

    expect(result.testCases).toEqual([])
    expect(result.auditInputs?.plan).toEqual({ suites: [] })
    // Only a planner out of steps asks about the plan.
    expect(plan.asked).toBe(0)
  })

  it('does not turn a canceled run into a failure', async () => {
    cancelled = true
    calls.generateText.mockResolvedValue(explore(1))

    const result = await runPlannerPhase(context(), mcpClient)

    expect(result.testCases).toEqual([])
  })

  it('keeps a run canceled during its last step canceled, not out of steps', async () => {
    // The loop checks for a cancel only before each step, so a cancel that
    // lands inside the last browser call comes back as the step limit.
    let browserCalls = 0
    const cancelsOnThirdCall = {
      getSdkToolSchemas: () => [],
      isOwnTool: (name: string) => name.startsWith('browser_'),
      callTool: vi.fn(async () => {
        browserCalls += 1
        if (browserCalls === 3) cancelled = true
        return { content: 'ok', isError: false }
      }),
    } as never
    calls.generateText
      .mockResolvedValueOnce(explore(1))
      .mockResolvedValueOnce(explore(2))
      .mockResolvedValueOnce(explore(3))

    const result = await runPlannerPhase(context(), cancelsOnThirdCall)

    expect(result.testCases).toEqual([])
    expect(browserCalls).toBe(3)
    expect(plan.asked).toBe(0)
  })
})

/** What the loop sent the model in reply to one of its tool calls. The
 * loop hands every model call the same message list, so the last call's
 * list holds every reply. */
function toolReply(toolCallId: string): string | undefined {
  const { messages } = calls.generateText.mock.calls.at(-1)![0] as {
    messages: Array<{ role: string; content: Array<{ toolCallId?: string; output?: { value: string } }> }>
  }
  return messages
    .filter(m => m.role === 'tool')
    .flatMap(m => m.content)
    .find(part => part.toolCallId === toolCallId)?.output?.value
}

describe('the planning phase when the planner sends a plan the run cannot read', () => {
  it('sends a plan with no suites back to the planner, which fixes it in the same run', async () => {
    calls.generateText
      .mockResolvedValueOnce(done({ title: 'not a plan' }, 1))
      .mockResolvedValueOnce(done({ suites: [] }, 2))

    const result = await runPlannerPhase(context(), mcpClient)

    expect(toolReply('done-1')).toBe(`Error: ${planUnreadableMessage('no-suites')}`)
    expect(result.auditInputs?.plan).toEqual({ suites: [] })
    expect(calls.generateText).toHaveBeenCalledTimes(2)
  })

  it('makes the tests of a plan sent as JSON text', async () => {
    // The one save this case reaches, and no similarity check, which would
    // ask the embedding service about the new test.
    vi.stubEnv('TESTCASE_SEMANTIC_DEDUP_ENABLED', 'false')
    const saved = vi.fn(async (row: Record<string, unknown>) => ({ _id: 'tc-1', ...row }))
    Object.assign(testCaseRepo, { upsertByName: saved })
    const sent = {
      suites: [{
        name: 'Search',
        tests: [{
          name: 'Search returns matches',
          file: 'tests/search.spec.ts',
          description: 'Catches a search that shows no results.',
          steps: [{ perform: 'Search for "otto"', expect: [{ kind: 'visible', target: 'the results list', value: true }] }],
        }],
      }],
    }
    calls.generateText.mockResolvedValueOnce(done(JSON.stringify(sent), 1))

    try {
      const result = await runPlannerPhase(context(), mcpClient)

      expect(result.auditInputs?.plan).toEqual(sent)
      expect(result.testCases.map(tc => tc.name)).toEqual(['Search returns matches'])
      expect(saved).toHaveBeenCalledTimes(1)
      expect(calls.generateText).toHaveBeenCalledTimes(1)
    } finally {
      delete (testCaseRepo as { upsertByName?: unknown }).upsertByName
      vi.unstubAllEnvs()
    }
  })

  it('answers text that is not JSON with a fixed message that quotes neither the text nor the parser', async () => {
    // The shape a planner sent in a local run: the rest of its call, the
    // summary included, written into `plan` as one piece of text. The plan
    // itself is complete, and the text is still not JSON.
    const plan = { suites: [{ name: 'Account settings', tests: [] }] }
    const sent = `${JSON.stringify(plan)}", "summary": "Explored the settings page."}`
    calls.generateText
      .mockResolvedValueOnce(done(sent, 1))
      .mockResolvedValueOnce(done({ suites: [] }, 2))

    const result = await runPlannerPhase(context(), mcpClient)

    const reply = toolReply('done-1')
    expect(reply).toBe(`Error: ${planUnreadableMessage('not-json')}`)
    expect(reply).not.toContain('Account settings')
    expect(reply).not.toContain('position')
    expect(result.auditInputs?.plan).toEqual({ suites: [] })
  })

  it('checks the numbers in a plan sent as JSON text', async () => {
    const compare = { kind: 'number_compare', target: 'the results total', measure: 'shown', op: 'greater_than', against: 'AND total' }
    const sent = {
      suites: [{ name: 'Search', tests: [{ name: 'Default operator OR', file: 'tests/search.spec.ts', description: 'd', steps: [{ perform: 'x', expect: [compare] }] }] }],
    }
    calls.generateText
      .mockResolvedValueOnce(done(JSON.stringify(sent), 1))
      .mockResolvedValueOnce(done({ suites: [] }, 2))

    const result = await runPlannerPhase(context(), mcpClient)

    expect(toolReply('done-1')).toBe(
      'Error: The plan was not saved. Fix the number checks below, then call done again:\n'
        + '- "Default operator OR": Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    )
    expect(result.auditInputs?.plan).toEqual({ suites: [] })
  })

  it('fails the run with the step limit when every plan it sends cannot be read', async () => {
    calls.generateText
      .mockResolvedValueOnce(done({ title: 'not a plan' }, 1))
      .mockResolvedValueOnce(done({ title: 'not a plan' }, 2))
      .mockResolvedValueOnce(done({ title: 'not a plan' }, 3))

    const err = await runPlannerPhase(context(), mcpClient).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(PlanningFailedError)
    expect(runFailureReason(err)).toBe(OUT_OF_STEPS)
    expect(calls.generateText).toHaveBeenCalledTimes(3)
  })
})

describe('the step-limit reason', () => {
  it('names several tests in the plural', () => {
    expect(plannerOutOfStepsFailure({ steps: 15, perTest: 5, tests: 3, prerequisiteRoom: 0 }, true).message)
      .toMatch(/^The planner used all 15 of its steps before it finished its plan\. That is 5 per test for 3 tests\./)
  })

  it('names the page and field by the names the Run budgets page shows', () => {
    const message = plannerOutOfStepsFailure({ steps: 15, perTest: 5, tests: 3, prerequisiteRoom: 0 }, true).message
    expect(message).toContain(`"${PLANNER_STEPS_PER_TEST_LABEL}" under Settings, ${RUN_BUDGETS_PAGE_NAME}.`)
  })

  it('names no page for an org that cannot change its budgets', () => {
    const message = plannerOutOfStepsFailure({ steps: 15, perTest: 5, tests: 3, prerequisiteRoom: 0 }, false).message
    expect(message).toMatch(/Ask for fewer tests in the run\.$/)
    expect(message).not.toContain(RUN_BUDGETS_PAGE_NAME)
    expect(message).not.toContain('Settings')
  })

  it('is one that the run page shows', () => {
    expect(runFailureReason(plannerPlanUnreadableFailure())).toBe(plannerPlanUnreadableFailure().message)
  })
})
