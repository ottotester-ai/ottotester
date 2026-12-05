/**
 * Source guards for how a run ends when the account refuses to spend.
 *
 * The agent loop throws the spending refusal (see
 * `agentRunnerSpendingRefusal.test.ts`). These lock what the run does with
 * it: the run-level catch saves the refusal's words and next step as the
 * run's failure reason, before the progress update that tells the screen,
 * and the phases between the agents and that catch rethrow rather than
 * swallow it. Driving the full `executeTestRun` needs a browser and an
 * app, so this reads the source, in the style of
 * `triggeredByUserIdFinalize.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'
import { plannerOutOfStepsFailure, plannerPlanUnreadableFailure } from '@server/application/agents/planner.js'
import { runFailureReason } from '../orchestrator.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(resolve(here, rel), 'utf-8')
const orchestrator = read('../orchestrator.ts')
const generator = read('../../agents/generator.ts')

/** The run-level catch: the one that opens by marking the run failed and
 * logging "Test run failed", up to its `finally`. */
function runLevelCatch(): string {
  const start = orchestrator.search(
    /\} catch \(err\) \{\s*progress\.status = 'failed'\s*log\(progress, 'error', 'Test run failed'/,
  )
  expect(start).toBeGreaterThan(-1)
  const end = orchestrator.indexOf('} finally {', start)
  expect(end).toBeGreaterThan(start)
  return orchestrator.slice(start, end)
}

/** The one function that turns a run failure into its plain reason. */
function failureReasonFn(): string {
  const start = orchestrator.indexOf('export function runFailureReason(err: unknown)')
  expect(start).toBeGreaterThan(-1)
  return orchestrator.slice(start, orchestrator.indexOf('\n}\n', start))
}

describe('a spending refusal ends the run with its reason', () => {
  it('saves the refusal as the run failure reason, in the run-level catch', () => {
    const block = runLevelCatch()
    expect(block).toMatch(/const reason = runFailureReason\(err\)\s*if \(reason\) \{/)
    expect(block).toMatch(/progress\.errorReason = reason/)
    expect(block).toMatch(/runRepo\.updateRunStatus\(runningTest\.id,\s*\{\s*errorReason: reason\s*\}\)/)
  })

  it('sets the reason before telling the screen, so the live view shows it', () => {
    const block = runLevelCatch()
    expect(block.indexOf('progress.errorReason = reason')).toBeLessThan(block.indexOf('onProgress(progress)'))
  })

  it('includes the next step, not only the sentence', () => {
    expect(failureReasonFn()).toMatch(/isSpendingRefusal\(err\)\) return err\.upgradeHint \? `\$\{err\.message\} \$\{err\.upgradeHint\}`/)
  })

  it('saves a failed planning call the same way, through the same check', () => {
    expect(failureReasonFn()).toMatch(/if \(err instanceof PlanningFailedError\) return err\.message/)
  })

  it('saves a planner out of steps, and a plan that could not be read, through that same check', () => {
    const outOfSteps = plannerOutOfStepsFailure({ steps: 15, perTest: 5, tests: 3, prerequisiteRoom: 0 }, false)
    expect(runFailureReason(outOfSteps)).toBe(outOfSteps.message)
    expect(runFailureReason(plannerPlanUnreadableFailure())).toBe(plannerPlanUnreadableFailure().message)
  })

  it.each([
    ['planning', 'planningError'],
    ['generation', 'generationError'],
    ['healing', 'healingError'],
  ])('the %s phase rethrows what its agents throw', (_phase, field) => {
    const at = orchestrator.indexOf(`${field} = err instanceof Error ? err.message : String(err)`)
    expect(at).toBeGreaterThan(-1)
    const after = orchestrator.slice(at, at + 200)
    expect(after).toMatch(/throw err/)
  })
})

describe('a run canceled during planning stays canceled', () => {
  it('keeps the canceled status in the no-scripts branch instead of marking it completed', () => {
    // The planner returns an empty plan when the run is canceled, so the
    // run reaches the no-scripts branch; it used to set `completed` there.
    const at = orchestrator.indexOf("'Agent produced no test scripts'")
    expect(at).toBeGreaterThan(-1)
    const after = orchestrator.slice(at, at + 600)
    expect(after).toMatch(/progress\.status = runningTest\.cancelled \? 'cancelled' : 'completed'/)
  })
})

describe('the generator saves what it wrote before stopping', () => {
  it('catches the refusal from its agent and carries on to the salvage step', () => {
    expect(generator).toMatch(
      /result = await generator\.run\(attemptPrompt, .*\)\s*\} catch \(err\) \{\s*if \(!isSpendingRefusal\(err\)\) throw err\s*refusedToSpend = err/,
    )
  })

  it('does not count the refusal against a test it never wrote', () => {
    const branch = generator.indexOf('} else if (refusedToSpend) {')
    const hardFailure = generator.indexOf('// Hard failure with no artifact')
    expect(branch).toBeGreaterThan(-1)
    expect(branch).toBeLessThan(hardFailure)
    const body = generator.slice(branch, hardFailure)
    expect(body).not.toMatch(/checkpoint\.checkpoint\(|recordFailure\(|markBlocked\(/)
  })

  it('rethrows only after this test is saved and its browser closed, before the next step', () => {
    const salvage = generator.indexOf('const specWritten = ')
    const close = generator.indexOf('await generatorMcpClient.close()', salvage)
    const rethrow = generator.indexOf('if (refusedToSpend) throw refusedToSpend')
    const midRunHints = generator.indexOf('// Mid-run hint extraction')
    expect(salvage).toBeGreaterThan(-1)
    expect(rethrow).toBeGreaterThan(close)
    expect(rethrow).toBeLessThan(midRunHints)
  })
})
