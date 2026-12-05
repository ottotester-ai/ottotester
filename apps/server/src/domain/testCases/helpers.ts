/**
 * TestCase shape helpers — small utilities that operate on a TestCase row
 * (or its step arrays) without touching persistence. Kept separate from
 * caseRepository so callers that just need to read step shape don't have
 * to drag the repository's IO surface along.
 */

import type { IMcpStep } from '@server/db/models/TestPlan.js'
import { renderAssertion } from '@server/db/models/TestPlan.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

/**
 * Generate a file name from a test case.
 */
export function generateFileName(testCase: TestCaseRow): string {
  const suite = sanitize(testCase.suite || testCase.workflow || 'tests')
  const name = sanitize(testCase.name)

  return `tests/${suite}/${name}.spec.ts`
}

function sanitize(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 50)
}

/**
 * Format steps as human-readable text (for display).
 */
export function formatStepsAsText(steps: IMcpStep[]): string {
  const lines: string[] = []

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    if (step.perform) {
      lines.push(`${i + 1}. ${step.perform}`)
    }
    for (const exp of step.expect) {
      lines.push(`   → Expect: ${renderAssertion(exp)}`)
    }
  }

  return lines.join('\n')
}
