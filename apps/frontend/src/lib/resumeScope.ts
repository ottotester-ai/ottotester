/**
 * What Resume Tests works on, counted on the Tests page.
 *
 * A mirror of the server's `isIncompleteForResume` (the Resume batch
 * helper beside the orchestrator), which the page cannot call. A test is
 * unfinished when it is planned (never written), blocked, or written with a
 * script whose health is failing. The Resume Tests button shows this count,
 * so it has to match what a Resume run would take; the tests beside this
 * file pin all three cases, and a change to the server's rule needs the
 * same change here.
 *
 * Which of those tests a run can sign in for is decided on the server when
 * the run starts, and is not counted here.
 */
import type { PlanTestCase, TestCase } from '@/types'

export function isUnfinishedForResume(
  testCase: Pick<PlanTestCase, 'id' | 'status'>,
  scriptByCaseId: Readonly<Record<string, Pick<TestCase, 'healthStatus'>>>,
): boolean {
  return (
    testCase.status === 'planned'
    || testCase.status === 'blocked'
    || (testCase.status === 'scripted' && scriptByCaseId[testCase.id]?.healthStatus === 'failing')
  )
}

export function countUnfinishedForResume(
  cases: ReadonlyArray<Pick<PlanTestCase, 'id' | 'status'>>,
  scriptByCaseId: Readonly<Record<string, Pick<TestCase, 'healthStatus'>>>,
): number {
  return cases.filter(tc => isUnfinishedForResume(tc, scriptByCaseId)).length
}
