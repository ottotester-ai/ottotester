/**
 * PlanningResumer — planning typically completes atomically.
 *
 * Returns empty array — planning doesn't have partial state.
 * If planning fails, it should be re-run entirely.
 */

import type { StageResumer } from '@server/application/checkpoint/handlers/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'

export class PlanningResumer implements StageResumer {
  constructor(private _repos: SharedRepos) {}

  async getIncomplete(_applicationId: string, _variantId: string): Promise<string[]> {
    // Planning is atomic — either all test cases are created or none
    // Return empty — resume logic should check if any test cases exist
    return []
  }
}
