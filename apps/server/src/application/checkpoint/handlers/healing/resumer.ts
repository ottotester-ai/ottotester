/**
 * HealingResumer — finds test cases that need healing.
 *
 * Returns test case IDs where the TestScript has:
 * - healthStatus = 'failing' (failed in last execution)
 *
 * Note: Execution results are on TestScript, not TestCase.
 * We query scripts with 'failing' health status.
 */

import type { StageResumer } from '@server/application/checkpoint/handlers/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'

export class HealingResumer implements StageResumer {
  constructor(private repos: SharedRepos) {}

  async getIncomplete(applicationId: string, variantId: string): Promise<string[]> {
    const scripts = await this.repos.script.findByVariant(variantId)
    const failingScripts = scripts.filter(s => s.healthStatus === 'failing')
    return failingScripts.map(s => s.testCaseId)
  }
}
