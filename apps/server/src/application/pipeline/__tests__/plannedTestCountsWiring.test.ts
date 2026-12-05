/**
 * Source guards for where a run saves its planned and written test counts.
 *
 * `planningCountsPatch` and `generationCountsPatch` build what is saved, and
 * `plannedTestCounts.test.ts` pins their keys. What those tests cannot pin
 * is that the orchestrator saves them in the right places: the planning
 * patch only on a run that planned, and the generator patch only after the
 * generator. A Resume, which loads its plan, must save neither planned
 * count, and a plan-only run, which never reaches the generator, must have
 * `testsPlanned` without `testsWritten`. Driving the whole pipeline needs a
 * browser and an app, so these read the source, in the style of
 * `setupStepSummaryWiring.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const orchestrator = readFileSync(resolve(here, '..', 'orchestrator.ts'), 'utf-8')

/** Every index of `needle` in the orchestrator. */
const allAt = (needle: string) => {
  const at: number[] = []
  for (let i = orchestrator.indexOf(needle); i >= 0; i = orchestrator.indexOf(needle, i + 1)) at.push(i)
  return at
}

describe('the planned test counts the run saves', () => {
  const resumeBranch = orchestrator.indexOf("if (planningRoute === 'load-existing') {")
  const planBranch = orchestrator.indexOf('} else {', resumeBranch)
  const plannerCall = orchestrator.indexOf('await runPlannerPhase(', planBranch)
  const generatorCall = orchestrator.indexOf('await runGeneratorPhase(')

  it('finds the planning branches and both agent calls', () => {
    expect(resumeBranch).toBeGreaterThan(-1)
    expect(plannerCall).toBeGreaterThan(planBranch)
    expect(generatorCall).toBeGreaterThan(plannerCall)
  })

  it('saves the planning patch once, after the planner, in the branch that plans', () => {
    const saves = allAt('updateRunStatus(runningTest.id, planningCounts)')
    expect(saves).toHaveLength(1)
    expect(saves[0]).toBeGreaterThan(plannerCall)
    expect(saves[0]).toBeLessThan(generatorCall)
    expect(allAt('planningCountsPatch(mcpTestCases)')).toHaveLength(1)
  })

  it('sets the planned ids only there, so a Resume has none to count against', () => {
    // Assignments to the run's variable; the builder's own `const` is not one.
    const sets = [...orchestrator.matchAll(/(?<!const )testsPlannedIds = /g)].map(m => m.index!)
    expect(sets).toHaveLength(1)
    expect(sets[0]).toBeGreaterThan(plannerCall)
    expect(orchestrator.slice(resumeBranch, planBranch)).not.toMatch(/testsPlanned|planningCountsPatch/)
  })

  it('saves the generator patch once, after the generator, against those planned ids', () => {
    const saves = allAt('generationCountsPatch(scriptCount, testsPlannedIds, generatorResult.writtenTestCaseIds')
    expect(saves).toHaveLength(1)
    expect(saves[0]).toBeGreaterThan(generatorCall)
  })

  it('writes the count keys nowhere else', () => {
    // Each key is given a value once, in its builder (the builders' return
    // types name them too, as types). A hand-written patch elsewhere would
    // bypass the rules the builders keep.
    const values = (key: string) => [...orchestrator.matchAll(new RegExp(`\\b${key}\\??: (?!number\\b)`, 'g'))].length
    expect(values('testsPlanned')).toBe(1)
    expect(values('testsWritten')).toBe(1)
  })
})
