/**
 * The Create Tests template's "Automatically plan prerequisite tests"
 * (ADR 0041), on the planner's side: the instructions agree with each
 * other when it is cleared, `done` refuses Provides and Requires labels,
 * and the out-of-steps reason names the extra room when it is selected.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { buildPlannerSystemPrompt, buildPlannerUserPrompt } from '@server/application/agents/prompts/planner.js'
import { plannerOutOfStepsFailure } from '@server/application/agents/planner.js'
import { planLinkProblems } from '@server/application/scriptProcessing/outputChecks.js'

const baseCtx = { appName: 'TestApp', planPrerequisiteTests: true, baseUrl: 'https://example.com', projectName: 'Chromium', maxTestCases: 3 }
const providers = [{ stateId: 'employee:exists', name: 'Create an employee', requires: [] }]
const consumed = [{ name: 'Subscribe to newsletter', diagnosis: 'The email was already subscribed.' }]

describe('the planner system prompt', () => {
  let prompt = ''
  beforeAll(async () => {
    prompt = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
  })

  it('says what to do when a run turns prerequisite tests off', () => {
    expect(prompt).toContain('When the run says prerequisite tests are off, plan none: leave `stateId` and `stateRequires` out of every test, and set the state each test needs up in that test\'s own steps')
  })
})

describe('the planner user prompt with prerequisite tests off', () => {
  const off = buildPlannerUserPrompt({ ...baseCtx, planPrerequisiteTests: false, providers, consumedPreconditionCases: consumed })
  const on = buildPlannerUserPrompt({ ...baseCtx, providers, consumedPreconditionCases: consumed })

  it('says they are off and not to use Provides or Requires labels', () => {
    expect(off).toContain('**Prerequisite tests are off for this run.** Don\'t plan prerequisite tests, and don\'t use `stateId` (Provides) or `stateRequires` (Requires) labels.')
    expect(on).not.toContain('Prerequisite tests are off for this run')
  })

  it('leaves out the saved prerequisite tests and the counting rule for them', () => {
    expect(off).not.toContain('## Existing Prerequisite Tests')
    expect(off).not.toContain("don't count toward this number")
    expect(on).toContain('## Existing Prerequisite Tests')
  })

  it('asks for a used-up test to be planned again with its setup in its own steps', () => {
    expect(off).toContain('re-emit them with the setup they need in their own steps (prerequisite tests are off for this run')
    expect(off).not.toContain('re-emit them with a **prerequisite test**')
    expect(on).toContain('re-emit them with a **prerequisite test**')
  })
})

describe('done with prerequisite tests off', () => {
  const plan = (...tests: unknown[]) => ({ overview: 'o', suites: [{ name: 's', tests }] })

  it('sends back a plan with a Provides or Requires label, naming each test', () => {
    expect(planLinkProblems(plan(
      { name: 'Create an employee', stateId: 'employee:exists' },
      { name: 'Terminate an employee', stateRequires: ['employee:exists'] },
      { name: 'Search the directory' },
    ), [], [], false)).toBe(
      'The plan was not saved. Prerequisite tests are turned off for this template, so no test can provide or require a state. '
        + 'Take the Provides (`stateId`) and Requires (`stateRequires`) labels, any own copies (`ownCopies`), and any `from` or `handOn` data field, off these tests, set up the data each needs in its own steps, then call done again:\n'
        + '- "Create an employee"\n- "Terminate an employee"',
    )
  })

  it('passes a plan with no labels', () => {
    expect(planLinkProblems(plan({ name: 'Terminate an employee' }), [], [], false)).toBeNull()
  })
})

describe('the out-of-steps reason', () => {
  it('names the room for prerequisite tests', () => {
    expect(plannerOutOfStepsFailure({ steps: 300, perTest: 50, tests: 3, prerequisiteRoom: 3 }, true).message).toBe(
      'The planner used all 300 of its steps before it finished its plan. That is 50 per test for 3 tests, plus room for 3 prerequisite tests. '
        + 'Ask for fewer tests, or have an owner or admin raise "Planner iterations per test case" under Settings, Run budgets.',
    )
  })

  it('reads as today with no room', () => {
    expect(plannerOutOfStepsFailure({ steps: 150, perTest: 50, tests: 3, prerequisiteRoom: 0 }, false).message).toBe(
      'The planner used all 150 of its steps before it finished its plan. That is 50 per test for 3 tests. Ask for fewer tests in the run.',
    )
  })
})
