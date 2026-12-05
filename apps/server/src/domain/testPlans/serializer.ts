/**
 * Test plan serializer — converts ottotester TestCase rows into Playwright's
 * plan-format strings/objects.
 *
 * Produces ottotester's in-memory `PlaywrightPlan` shape:
 * {
 *   name: string,
 *   file: string,
 *   steps: Array<{ perform?: string, expect: TypedAssertion[] }>
 * }
 *
 * `testCaseToPlanString` produces the per-test plan JSON the generator
 * consumes; `testCasesToPlan` produces the full multi-suite plan shape
 * for whole-plan submission.
 *
 * `expect` is the typed assertion union, mirroring
 * `PlaywrightPlanTest`. A reader that needs Playwright's string-array
 * plan format (e.g. `generator_setup_page`) renders each clause via
 * `renderAssertion` at that boundary — see `buildTestPlanJson`.
 */

import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { generateFileName } from '@server/domain/testCases/helpers.js'
import type { PlaywrightPlan, PlaywrightPlanTest } from './types.js'

/**
 * Convert a TestCase to Playwright's plan string format.
 * Used when calling generator_setup_page.
 */
export function testCaseToPlanString(testCase: TestCaseRow): string {
  const plan: PlaywrightPlanTest = {
    name: testCase.name,
    file: testCase.file || generateFileName(testCase),
    steps: testCase.mcpSteps.map(s => ({
      perform: s.perform,
      expect: s.expect,
      // Round-trip observed locators when present. Absent
      // field flows through as `undefined` and the consumer's
      // step-shape JSON omits it (defined-only); the persisted
      // "absent" signal is preserved end-to-end.
      ...(s.observedLocators ? { observedLocators: s.observedLocators } : {}),
    })),
  }

  return JSON.stringify(plan, null, 2)
}

/**
 * Convert multiple TestCases into a full Playwright plan.
 * Used when calling planner_submit_plan.
 */
export function testCasesToPlan(
  testCases: TestCaseRow[],
  overview?: string
): PlaywrightPlan {
  // Group test cases by suite
  const suiteMap = new Map<string, TestCaseRow[]>()

  for (const tc of testCases) {
    const suiteName = tc.suite || tc.workflow || 'default'
    const existing = suiteMap.get(suiteName) || []
    existing.push(tc)
    suiteMap.set(suiteName, existing)
  }

  // Build suites
  const suites: PlaywrightPlan['suites'] = []

  for (const [suiteName, cases] of suiteMap) {
    // Get seed file from first case that has one
    const seedFile = cases.find(c => c.seedFile)?.seedFile

    suites.push({
      name: suiteName,
      seedFile,
      tests: cases.map(tc => ({
        name: tc.name,
        file: tc.file || generateFileName(tc),
        steps: tc.mcpSteps.map(s => ({
          perform: s.perform,
          expect: s.expect,
          // Round-trip observed locators when present (see
          // `testCaseToPlanString` above for rationale).
          ...(s.observedLocators ? { observedLocators: s.observedLocators } : {}),
        })),
      })),
    })
  }

  return {
    overview,
    suites,
  }
}
