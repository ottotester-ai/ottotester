/**
 * The Create Tests template's "Automatically replace weak checks", on the
 * planner's side. Off, a weak check the person typed in the request is kept
 * as written: the prompt says to keep it, `done` records it instead of
 * sending the plan back, and the save marks it `requested`. A weak check the
 * planner adds itself still goes back.
 */
import { describe, it, expect } from 'vitest'
import { buildPlannerSystemPrompt, buildPlannerUserPrompt } from '@server/application/agents/prompts/planner.js'
import { checkTestSteps, type PlanCheckContext } from '@server/application/scriptProcessing/outputChecks.js'
import { findWeakRequestChecks } from '@server/domain/testPlans/checks/stepChecks.js'
import { shredPlan } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

const PROMPT = 'Write a test that adds an employee in PIM.\nExpect: the page body is visible'
const baseCtx = { appName: 'TestApp', planPrerequisiteTests: true, baseUrl: 'https://example.com', projectName: 'Chromium', maxTestCases: 1, aiInstructions: PROMPT }

const plan = {
  overview: 'o',
  suites: [{
    name: 'PIM',
    tests: [{
      name: 'Add an employee',
      file: 'tests/add-an-employee.spec.ts',
      steps: [
        { perform: 'Open PIM', expect: [{ kind: 'visible', target: 'the page body', value: true }] },
        { perform: 'Save the employee', expect: [{ kind: 'text_contains', target: 'the notice', value: 'Saved' }] },
      ],
    }],
  }],
} as unknown as PlaywrightPlan

/** What `done` checks against, as the planner builds it, with the typed
 * weak checks only when the template keeps them. */
function contextFor(replaceWeakChecks: boolean): PlanCheckContext {
  const requestedWeakChecks = replaceWeakChecks ? [] : findWeakRequestChecks([PROMPT])
  return {
    step: { ...(requestedWeakChecks.length > 0 ? { requestedWeakChecks } : {}) },
    savedProviders: [],
    keptSavedTests: [],
    planPrerequisiteTests: true,
    pickedTestDataSetIds: new Set(),
  }
}

describe('the planner prompt', () => {
  it('lists the checks to keep as written only when there are some', () => {
    const kept = buildPlannerUserPrompt({ ...baseCtx, keptWeakChecks: findWeakRequestChecks([PROMPT]) })
    expect(kept).toContain('## Checks to keep as written')
    expect(kept).toContain('- the page body is visible')
    expect(buildPlannerUserPrompt(baseCtx)).not.toContain('Checks to keep as written')
  })

  it('names the exception in the rule that the user\'s instructions come first', async () => {
    const system = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
    expect(system).toContain('when it is listed under "Checks to keep as written", keep it word for word')
  })
})

describe('done, with the setting off and on', () => {
  it('records the person\'s weak check instead of sending the plan back when off', () => {
    expect(checkTestSteps(plan, contextFor(false)).message).toBeNull()
  })

  it('sends it back as before when on', () => {
    expect(checkTestSteps(plan, contextFor(true)).message).not.toBeNull()
  })

  it('still sends back a weak check the planner adds that the person didn\'t type', () => {
    const added = structuredClone(plan) as unknown as { suites: Array<{ tests: Array<{ steps: Array<{ expect: unknown[] }> }> }> }
    added.suites[0]!.tests[0]!.steps[1]!.expect.push({ kind: 'freeform', text: 'The page loads' })
    expect(checkTestSteps(added as unknown as PlaywrightPlan, contextFor(false)).message).not.toBeNull()
  })
})

describe('the save', () => {
  it('marks the kept check, and only it, as the person\'s', () => {
    const [saved] = shredPlan(plan, [], [], findWeakRequestChecks([PROMPT])).testCases
    expect(saved!.mcpSteps.map(s => s.expect.map(a => a.requested))).toEqual([[true], [undefined]])
    // With the setting on, the planner passes none, so nothing is marked.
    const [unmarked] = shredPlan(plan).testCases
    expect(unmarked!.mcpSteps.flatMap(s => s.expect.map(a => a.requested))).toEqual([undefined, undefined])
  })
})
