/**
 * ExecutingResumer — finds test cases that need execution.
 *
 * Returns test case IDs where:
 * - Status is 'scripted' AND script has never been executed (executionCount === 0)
 *
 * This ensures we only resume execution for scripts that haven't run yet,
 * not scripts that have already passed/failed.
 */

import type { StageResumer } from '@server/application/checkpoint/handlers/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'

export class ExecutingResumer implements StageResumer {
  constructor(private repos: SharedRepos) {}

  async getIncomplete(applicationId: string, variantId: string): Promise<string[]> {
    // Get test cases that have scripts and are ready for execution
    const testCases = await this.repos.plan.getTestCasesByStatus(
      applicationId,
      variantId,
      ['scripted']  // Only 'scripted' is eligible for execution
    )

    if (testCases.length === 0) {
      return []
    }

    // Get scripts for this variant to check execution status
    const scripts = await this.repos.script.findByVariant(variantId)
    const scriptsByTestCaseId = new Map(scripts.map(s => [s.testCaseId, s]))

    // Filter to test cases whose scripts have never been executed
    const incomplete: string[] = []
    for (const tc of testCases) {
      const script = scriptsByTestCaseId.get(tc._id)
      if (script && (script.executionCount === 0 || !script.lastExecutedAt)) {
        incomplete.push(tc._id)
      }
    }

    return incomplete
  }
}
