/**
 * Pipeline ordering: a login the app refused during planning ends the run
 * before the generator phase.
 *
 * The planner turns the refusal into a `PlanningFailedError`
 * (`plannerPhaseLoginRefused.test.ts` drives that through the real agent
 * loop). These lock what happens to it on the way out: the planner throws
 * before it reads or saves any plan, the planning phase rethrows it, the
 * generator call comes only after the planning phase, and the run-level
 * reason check passes its words to the run page. Driving the full
 * `executeTestRun` needs a browser and an app, so the order is read from
 * the source, in the style of `spendingRefusalStopsRun.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import { loginRefusedFailure } from '@server/application/agents/planner.js'
import { runFailureReason } from '../orchestrator.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(resolve(here, rel), 'utf-8')
const orchestrator = read('../orchestrator.ts')
const planner = read('../../agents/planner.ts')

describe('a login refused during planning stops the run before generating', () => {
  it('the planner throws before it reads the plan or ends with an empty one', () => {
    const refusalThrow = planner.indexOf('throw loginRefusedFailure(')
    expect(refusalThrow).toBeGreaterThan(-1)
    const run = planner.indexOf('const result = await planner.run(userPrompt)')
    expect(run).toBeGreaterThan(-1)
    expect(refusalThrow).toBeGreaterThan(run)
    expect(refusalThrow).toBeLessThan(planner.indexOf('if (!result.success) {', run))
    expect(refusalThrow).toBeLessThan(planner.indexOf('parsePlanFromToolResult(', run))
  })

  it('the planning phase rethrows, and the generator is only called after it', () => {
    const planningCatch = orchestrator.indexOf('planningError = err instanceof Error ? err.message : String(err)')
    expect(planningCatch).toBeGreaterThan(-1)
    expect(orchestrator.slice(planningCatch, planningCatch + 200)).toMatch(/throw err/)
    const planCall = orchestrator.indexOf('await runPlannerPhase(')
    const generatorCall = orchestrator.indexOf('await runGeneratorPhase(')
    expect(planCall).toBeGreaterThan(-1)
    expect(planCall).toBeLessThan(planningCatch)
    expect(generatorCall).toBeGreaterThan(planningCatch)
  })

  it('the run page gets the plain reason', () => {
    const err = loginRefusedFailure('admin', 'Invalid email or password.')
    expect(runFailureReason(err)).toBe(err.message)
  })
})
