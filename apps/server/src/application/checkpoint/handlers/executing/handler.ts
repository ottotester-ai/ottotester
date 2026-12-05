/**
 * ExecutingHandler — persists state when tests are executed.
 *
 * Called by the executor phase:
 * - onStarted: No-op
 * - onCompleted: Record execution result on TestScript; clear a
 *   generation block if the test passed
 * - onFailed: Record failure on TestScript
 *
 * Execution results are tracked on TestScript (lastPassedAt,
 * lastFailedAt), not on TestCase workflow status. The one exception:
 * a case can arrive here `blocked` rather than `scripted`, and a
 * pass is the evidence that the block is over. The header used to say
 * status stays `scripted` throughout, which held only if it was
 * `scripted` on the way in — and nothing else ever moved it back.
 */

import type { StageHandler } from '@server/application/checkpoint/handlers/types.js'
import type { CheckpointParams, CheckpointData } from '@server/application/checkpoint/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'

export class ExecutingHandler implements StageHandler {
  constructor(private repos: SharedRepos) {}

  async onStarted(_params: CheckpointParams): Promise<void> {
    // No-op: test case status only changes when action completes
    // Test case stays as 'scripted' during execution
  }

  async onCompleted(params: CheckpointParams, data: CheckpointData): Promise<void> {
    if (!data.result) {
      throw new Error('ExecutingHandler.onCompleted requires result')
    }

    const result = data.result.status as 'passed' | 'failed'

    // Record execution result on the script (updates health, timestamps, etc.)
    await this.repos.script.recordExecution(
      params.testCaseId,
      result,
      params.runId,
      data.result.error
    )

    // A recorded sign-in route that ran wrong is marked stale even here, on a
    // pass — a lower route can sign in while the recording is broken.
    // Independent of block-clearing below, which is about the test's own
    // script, not the sign-in recording.
    await this.markStaleRecordingIfReported(params, data)

    // A test that just ran green has a working script, which is the whole
    // question `blocked` was answering. Only on a pass: a failing
    // run is no evidence either way. No-ops unless the case is actually
    // blocked. Any kind, sign-in too — the preflight re-raises a sign-in
    // problem that is still real, so clearing optimistically costs
    // nothing.
    if (result === 'passed') {
      await this.repos.plan.clearBlockAfterPass(params.testCaseId)
    }
  }

  async onFailed(params: CheckpointParams, error: string): Promise<void> {
    // Record failure on the script
    // Test case stays 'scripted' - results tracked on TestScript
    await this.repos.script.recordExecution(
      params.testCaseId,
      'failed',
      params.runId,
      error
    )

    // Same stale write as on a pass — a fully failed chain still reports which
    // recording was wrong. The execute phase checkpoints per-test
    // results as `completed`, so this arm is a belt-and-braces catch for any
    // path that checkpoints a failure carrying a result on `params.data`.
    await this.markStaleRecordingIfReported(params, params.data)
  }

  /**
   * If this run reported that a replayed recording is wrong, mark that exact
   * recording stale. Reads the disposition off the run result the
   * post-processor filled from the spec's attachment. Only `recording-invalid`
   * stamps — an operational failure or a browser crash learned nothing about
   * the recording. Keyed on `recordingId` in the repository, so a late report
   * about a re-captured recording is a no-op.
   */
  private async markStaleRecordingIfReported(
    params: CheckpointParams,
    data: CheckpointData | undefined,
  ): Promise<void> {
    const disp = data?.result?.signInRouteDisposition
    if (disp?.disposition !== 'recording-invalid') return
    await this.repos.plan.markSignInNavigationStale(params.variantId, disp.role, disp.recordingId)
  }
}
