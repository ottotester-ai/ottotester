/**
 * The counts behind "N of M written" on a run's analytics: which of the
 * planner's saved cases are planned tests (`plannedTestIds`), how many of
 * them the generator wrote (`plannedTestsWritten`), and the two patches the
 * run saves (`planningCountsPatch`, `generationCountsPatch`). Exported pure
 * helpers, like `decidePlanningRoute`, so the counts are checkable without
 * driving the whole pipeline. `plannedTestCountsWiring.test.ts` checks the
 * orchestrator saves these patches where it should. The planner side, that
 * a dropped repeat and a saved prerequisite test it only requires never
 * reach `cases`, is in `plannerPhasePrerequisites.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import { plannedTestIds, plannedTestsWritten, planningCountsPatch, generationCountsPatch } from '../orchestrator.js'

describe('plannedTestIds', () => {
  it('counts 3 tests and 1 prerequisite test, and leaves out a sign-in step', () => {
    const cases = [
      { _id: 'sign-in', type: 'fixture' as const },
      { _id: 'create', type: 'test' as const },
      { _id: 'search', type: 'test' as const },
      { _id: 'terminate', type: 'test' as const },
      { _id: 'rehire', type: 'test' as const },
    ]
    expect(plannedTestIds(cases)).toEqual(['create', 'search', 'terminate', 'rehire'])
  })

  it('leaves out a data setup step too', () => {
    expect(plannedTestIds([{ _id: 'leave-pending', type: 'fixture' }, { _id: 'approve', type: 'test' }])).toEqual(['approve'])
  })

  it('lists a row once when two plan tests with one name saved as it', () => {
    expect(plannedTestIds([{ _id: 'search', type: 'test' }, { _id: 'search', type: 'test' }, { _id: 'create', type: 'test' }]))
      .toEqual(['search', 'create'])
  })
})

describe('plannedTestsWritten', () => {
  it('counts the planned tests the generator wrote', () => {
    expect(plannedTestsWritten(['a', 'b', 'c', 'd'], ['b'])).toBe(1)
    expect(plannedTestsWritten(['a', 'b'], ['a', 'b'])).toBe(2)
  })

  it('does not count an older test the generator swept in, or a sign-in step it wrote', () => {
    expect(plannedTestsWritten(['a', 'b'], ['older-test', 'sign-in', 'a'])).toBe(1)
  })

  it('is 0 when none of the planned tests were written', () => {
    expect(plannedTestsWritten(['a', 'b'], ['sign-in'])).toBe(0)
    expect(plannedTestsWritten(['a'], [])).toBe(0)
  })
})

describe('what the run saves', () => {
  const cases = [
    { _id: 'sign-in', type: 'fixture' as const },
    { _id: 'create', type: 'test' as const },
    { _id: 'search', type: 'test' as const },
    { _id: 'search', type: 'test' as const },
  ]

  it('after planning: every returned case as before, and the planned tests once each', () => {
    expect(planningCountsPatch(cases)).toEqual({ plannedCount: 4, testsPlannedIds: ['create', 'search'], testsPlanned: 2 })
  })

  it('after the generator, on a run that planned: the script count and the planned tests written', () => {
    expect(generationCountsPatch(3, ['create', 'search'], ['sign-in', 'search', 'older-test']))
      .toEqual({ generatedCount: 3, testsWritten: 1 })
  })

  it('after the generator, on a Resume, which did not plan: the script count only', () => {
    const patch = generationCountsPatch(2, undefined, ['create', 'search'])
    expect(patch).toEqual({ generatedCount: 2 })
    expect('testsWritten' in patch).toBe(false)
  })
})
