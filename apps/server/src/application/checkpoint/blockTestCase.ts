/**
 * Stop one test before it runs, and say why.
 *
 * A preflight that finds a test which cannot possibly succeed has three
 * things to do: tell the operator, checkpoint the test as failed so the run
 * report shows it, and mark the test blocked. That trio was a closure
 * inside the generator phase, which meant the execute phase — reached
 * directly by every resume/replay run — had no way to stop a test without
 * copying the behavior. Two copies of "how a preflight stops a test" is
 * exactly the drift this repo keeps paying for, so it lives here instead.
 *
 * Lives in `application/checkpoint/` because that is what it does: the
 * durable effect is a checkpoint row plus a blocked marker. The preflight
 * that DECIDES a test should stop is a separate concern (see
 * `application/fixtures/signInPreflight.ts`) — this only applies the
 * decision.
 *
 * `phase` is a parameter rather than a constant because the same stop
 * happens in two phases; the run report groups by it, so a test stopped
 * before a replay must not claim it was stopped while generating.
 */
import { testCaseRepo } from '@server/domain/testCases/index.js'
import type { BlockedKind } from '@server/db/models/TestCase.js'
import type { CheckpointService } from './types.js'
import { logRunLine, type RunLog } from '@server/application/pipeline/runLogLines.js'

export interface BlockTestCaseDeps {
  checkpoint: CheckpointService
  log: RunLog
  runId: string
  workspaceId: string
  applicationId: string
  variantId: string
  /** Which phase is stopping the test — the run report groups by it. */
  phase: 'generating' | 'executing'
  /** Called for each stopped test so the caller can accumulate its own
   * summary (the generator collects these as its preflight failures).
   * Optional: a caller that only needs the durable effect omits it. */
  onBlocked?: (blocked: { name: string; reason: string }) => void
}

/**
 * Build the stop function for one phase of one run. Returns a callable so
 * the per-run context is bound once and each call site passes only the
 * test and the reason.
 *
 * Marking blocked is best-effort: a failure there is logged and swallowed,
 * because the checkpoint above it is what the operator actually reads and
 * losing the marker must not take the run down.
 */
export function createBlockTestCase(deps: BlockTestCaseDeps) {
  return async function blockTestCase(
    id: string,
    name: string,
    reason: string,
    kind: BlockedKind,
  ): Promise<void> {
    logRunLine(deps.log, 'warn', { stage: deps.phase === 'generating' ? 'write' : 'run', result: 'skipped', test: name, said: [reason.trim().replace(/\.$/, '')] })
    await deps.checkpoint.checkpoint({
      runId: deps.runId,
      workspaceId: deps.workspaceId,
      applicationId: deps.applicationId,
      variantId: deps.variantId,
      phase: deps.phase,
      testCaseId: id,
      status: 'failed',
      data: { error: reason },
    })
    try {
      // The kind is the caller's to state, and required so a new preflight
      // cannot inherit the wrong one by omission. This used to
      // hardcode `'sign-in'` on the strength of a comment saying the
      // sign-in preflight was its only caller — it was not. The
      // fixture-dependency preflight uses the same stopper, so those
      // blocks were filed as sign-in problems: "Try again" appeared on
      // them, and pressing it re-ran the sign-in checks, found nothing
      // wrong with the credentials, and cleared a block whose missing
      // setup step was still missing.
      // A deleted-prerequisite block is written and worded from the notes
      // in one place (ADR 0041), so its reason names every deleted test
      // still missing; the reason here is for the run's own log.
      if (kind === 'prerequisite') await testCaseRepo.syncDeletedPrerequisiteBlocks(deps.variantId, [id])
      else await testCaseRepo.markBlocked(id, reason, kind)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      deps.log('debug', `Failed to mark "${name}" blocked`, String(msg))
    }
    deps.onBlocked?.({ name, reason })
  }
}
