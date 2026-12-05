/**
 * GeneratingResumer — finds test cases that need script generation.
 *
 * Returns test case IDs where:
 * - Status is 'planned' (no script yet)
 *
 * Does NOT include 'scripted' or 'blocked'.
 */

import type { StageResumer } from '@server/application/checkpoint/handlers/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'

export class GeneratingResumer implements StageResumer {
  constructor(private repos: SharedRepos) {}

  async getIncomplete(applicationId: string, variantId: string): Promise<string[]> {
    // Get test cases that need generation
    const testCases = await this.repos.plan.getTestCasesByStatus(
      applicationId,
      variantId,
      ['planned']  // Only 'planned' needs generation
    )

    return testCases.map(tc => tc._id)
  }
}
