/**
 * HealingHandler — persists state when scripts are healed.
 *
 * Called by the healer phase:
 * - onStarted: No status change (test case is 'scripted')
 * - onCompleted: Update script with healed code, append to healing history
 * - onFailed: Log failure, no status change
 *
 * Note: this handler does NOT touch `TestScript.healthStatus`. The post-
 * execution health-status writer in `testRunner.ts` runs after the heal
 * checkpoint and sets the canonical status based on the re-verify
 * outcome ('passing' on pass, 'failing' on fail). Status and audit
 * trail are intentionally separate dimensions:
 *   - healthStatus  → "is this passing or failing right now?" (single field)
 *   - healingHistory → "what happened to fix this and when?" (append-only)
 */

import type { StageHandler } from '@server/application/checkpoint/handlers/types.js'
import type { CheckpointParams, CheckpointData } from '@server/application/checkpoint/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'

export class HealingHandler implements StageHandler {
  constructor(private repos: SharedRepos) {}

  async onStarted(_params: CheckpointParams): Promise<void> {
    // No status change needed when healing starts
    // Test case remains 'scripted'
  }

  async onCompleted(params: CheckpointParams, data: CheckpointData): Promise<void> {
    if (!data.healedCode) {
      throw new Error('HealingHandler.onCompleted requires healedCode')
    }

    // Prefer the previousCode the caller captured at the moment of the heal.
    // Fall back to a DB read only if the caller didn't pass one — defensive,
    // but every current caller (testRunner heal loop) passes it.
    let previousCode = data.previousCode
    if (previousCode === undefined) {
      const script = await this.repos.script.findByTestCaseId(params.testCaseId)
      previousCode = script?.scriptCode || ''
    }

    const saved = await this.repos.script.recordHealing(
      params.testCaseId,
      data.healedCode,
      params.runId,
      previousCode,
      data.error || 'Test failure',
      data.healReason || 'Automated healing'
    )
    // No script took the fix: say so, so `checkpoint()` reports it wasn't
    // saved rather than letting a caller count it.
    if (!saved) throw new Error(`No script to save the fix to for test case ${params.testCaseId}`)

    // Same rule as the executing handler, second enforcement point.
    // `onCompleted` fires only for a heal whose verify run
    // PASSED — the heal loop sends `status: 'failed'` otherwise — so
    // reaching here is an observed pass. It needs its own call because
    // the heal loop only ever checkpoints `healing`, never `executing`,
    // so a test healed green never reaches the other handler.
    //
    // Logged, not thrown: the fix is already saved, and this handler's
    // success is what tells a caller it was. A failure here would
    // otherwise read as "not saved" for a script that was written.
    try {
      await this.repos.plan.clearBlockAfterPass(params.testCaseId)
    } catch (err) {
      console.error(`Saved the fix for ${params.testCaseId}, but couldn't clear its block:`, err)
    }
  }

  async onFailed(params: CheckpointParams, error: string): Promise<void> {
    // Healer couldn't fix it — log and continue
    // Test case and script status unchanged
    console.log(`Healer failed for ${params.testCaseId}: ${error}`)
  }
}
