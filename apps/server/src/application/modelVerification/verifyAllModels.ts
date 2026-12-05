/**
 * verifyAllModels — iterate every verification target and run a
 * check.
 *
 * Called by the scheduled job and by the "Check all now" banner
 * (which goes through the scheduled-job run-now path). Errors inside
 * `verifyModel` are caught by `verifyModel` itself — this orchestrator
 * never throws on a per-target failure; it only throws if listing
 * targets itself fails.
 *
 * Sequential, not parallel. Provider rate limits on a fresh deploy
 * could be tight, and a parallel sweep of 8 calls in <100ms can trip
 * a low quota tier. Sequential keeps the latency floor at ~8 *
 * single-call-latency which is acceptable for a 20-minute cadence.
 *
 * **Failure alerts on transition.** When a target crosses
 * INTO a failing state — its prior persisted status was anything but
 * `notWorking` and this check came back failing — the sweep fires a
 * superadmin-scoped `model.health_failed` notification. The
 * transition gate is load-bearing: a persistently-failing model must
 * NOT re-alert every 20-minute sweep. We read the prior status BEFORE
 * `verifyModel` upserts the new one, then compare. The per-row "Check
 * now" route calls `verifyModel` directly (not this orchestrator), so
 * a manual check never alerts — an operator running one is already
 * looking at the page.
 */
import { listVerificationTargets } from './targets.js'
import { verifyModel } from './verifyModel.js'
import { findByTargetId } from './repository.js'
import { notifyEvent } from '@server/application/notifications/index.js'

export interface VerifyAllModelsReport {
  /** Total targets attempted. */
  total: number
  /** Targets whose check returned ok. */
  working: number
  /** Targets whose check failed (classified). */
  notWorking: number
}

export async function verifyAllModels(
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void,
): Promise<VerifyAllModelsReport> {
  const targets = listVerificationTargets()
  let working = 0
  let notWorking = 0

  for (const target of targets) {
    log?.('info', `Verifying ${target.targetId} (${target.modelSpec})`)

    // Read the prior persisted status BEFORE verifyModel upserts the
    // new one, so we can detect a transition INTO failure. A target
    // with no row yet (`prior === null`) counts as "was not failing",
    // so a first-ever check that fails does alert.
    //
    // The `'checking'` case is subtle: the
    // per-row "Check now" route flips a row to `'checking'` via
    // `markChecking`, which leaves the prior failure metadata
    // (`errorClass` etc.) intact. If a sweep reads a row mid-manual-check
    // whose last COMPLETED check had failed, treating `'checking'` as
    // "not failing" would misfire a fresh alert on a model that was
    // already failing. So `'checking'` counts as "was failing" when the
    // row still carries failure metadata from its last completed check.
    const prior = await findByTargetId(target.targetId)
    const wasFailing =
      prior?.state === 'notWorking' ||
      (prior?.state === 'checking' && !!prior?.errorClass)

    const result = await verifyModel(target)
    if (result.ok) {
      working++
      log?.('info', `${target.targetId}: working (${result.latencyMs}ms)`)
    } else {
      notWorking++
      log?.(
        'warn',
        `${target.targetId}: not working (${result.errorClass}) — ${result.errorMessage}`,
      )

      // Alert only on the transition into failure. A
      // persistently-failing model already alerted on the sweep that
      // first caught it; re-alerting every 20 minutes would be noise.
      if (!wasFailing) {
        try {
          await notifyEvent({
            eventType: 'model.health_failed',
            severity: 'warning',
            payload: {
              targetId: target.targetId,
              displayName: target.displayName,
              modelId: target.modelSpec,
              provider: target.provider,
              errorClass: result.errorClass,
              errorMessage: result.errorMessage,
              fixMessage: result.fixMessage,
            },
          })
        } catch (err) {
          // Notification failure must never abort the sweep — the
          // persisted status row is the durable record; the alert is
          // best-effort.
          log?.(
            'warn',
            `${target.targetId}: health-failure alert notify failed — ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    }
  }

  return {
    total: targets.length,
    working,
    notWorking,
  }
}
