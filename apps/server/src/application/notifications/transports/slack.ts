/**
 * Slack notification transport — real delivery.
 *
 * Replaces the PR-A.4 stub. The transport sits behind the generic
 * outbox dispatcher (`application/outbox/index.ts`) registered against
 * the Slack outbox (`domain/slack/outbox`). The dispatcher claims a
 * row + invokes `dispatch(row)`; this module:
 *
 *   1. Defense-in-depth checks the plan-feature gate. An entitlement
 *      change since enqueue is the only reason the gate could fire
 *      here — the route layer already gated install/add/edit. A
 *      non-entitlement throw is logged and the row is dead-lettered
 *      (a retry won't fix a feature mismatch).
 *   2. Delegates the compose + threading + post + outcome mapping to
 *      `slackDelivery.deliverSlackRow`. That module owns the Slack
 *      SDK seam so it can be unit-tested independently of the
 *      Transport plumbing.
 *
 * Why this is registered with the SLACK outbox, not the NOTIFICATION
 * outbox: the notification outbox is per-USER (rows carry `userId`);
 * Slack delivery is per-CHANNEL — one matched routing rule resolves
 * to at most one Slack row, regardless of how many users are in the
 * scope. Two outboxes, two transports, one dispatcher loop primitive.
 *
 * The legacy `dispatchSlackNotification` export stays for the
 * gating pattern's compile-time references (no production
 * callers — the route layer + the frontend gate are the live
 * paths). Removing it now would needlessly churn the gate-test file
 * for no behavioral benefit; we keep it as a thin wrapper around
 * `requirePlanFeature` so the entitlement-only test continues to pin
 * the gate contract.
 */
import { entitlement, PlanError } from '@server/application/entitlement/index.js'
import type { Transport, DispatchOutcome } from '@server/application/outbox/index.js'
import type { SlackOutboxRow } from '@server/db/models/SlackOutbox.js'
import * as workspaces from '@server/domain/workspaces/workspaceRepository.js'
import { deliverSlackRow } from '../slackDelivery.js'

/** Slack transport — registered with the Slack outbox dispatcher.
 * Returns a `DispatchOutcome` for every row; never throws.
 *
 * The plan-feature gate fires per-dispatch as defense in depth: an
 * org that downgraded to a tier without `integration.slack` after a
 * row was enqueued sees the gate fail HERE and the row dead-letters
 * rather than continuing to fire. The route-layer gate that handled
 * the original install / add / edit is the first seam; this is the
 * second. */
export const slackTransport: Transport<SlackOutboxRow> = {
  name: 'slack',
  async dispatch(row): Promise<DispatchOutcome> {
    // Plan-feature gate. We need the orgId for the row; resolve it
    // through the workspace repository so the row schema stays small
    // (no need to denormalize orgId onto every outbox entry).
    const workspace = await workspaces.getWorkspaceByIdActive(row.workspaceId)
    if (!workspace) {
      return {
        kind: 'dead',
        reason: 'workspace deleted between enqueue and dispatch',
      }
    }
    try {
      await entitlement().requireFeature(workspace.orgId, 'integration.slack')
    } catch (err) {
      if (err instanceof PlanError && err.code === 'plan-feature-not-entitled') {
        // Org downgraded since enqueue. Dead-letter — a retry won't
        // restore the entitlement.
        return {
          kind: 'dead',
          reason: 'plan-feature-not-entitled (integration.slack)',
        }
      }
      // Some other gate failure (resolver throwing, Mongo down) —
      // transient.
      const reason = err instanceof Error ? err.message : String(err)
      return { kind: 'failed', reason: `entitlement check failed: ${reason}` }
    }

    return deliverSlackRow(row)
  },
}

// ── Legacy export kept for the PR-A.4 gating pattern compatibility ──────

export interface SlackDispatchInput {
  orgId: string
  workspaceId: string
  payload: { text: string }
}

export interface SlackDispatchResult {
  delivered: boolean
  skippedReason?: 'feature-not-entitled' | string
}

/** **Legacy** stub dispatcher kept for the PR-A.4 gate pattern test
 * (`__tests__/slack.test.ts`). Real event-driven delivery now goes
 * through the `slackTransport` + outbox path above. No production
 * callers — the route layer's own `requirePlanFeature` invocation
 * handles the per-request gate. */
export async function dispatchSlackNotification(
  input: SlackDispatchInput,
): Promise<SlackDispatchResult> {
  try {
    await entitlement().requireFeature(input.orgId, 'integration.slack')
  } catch (err) {
    if (err instanceof PlanError && err.code === 'plan-feature-not-entitled') {
      console.info(
        `[slack] skipping delivery for orgId=${input.orgId} ` +
          `(workspaceId=${input.workspaceId}) — integration.slack not entitled`,
      )
      return { delivered: false, skippedReason: 'feature-not-entitled' }
    }
    console.warn(
      `[slack] entitlements check failed for orgId=${input.orgId}: `,
      err instanceof Error ? err.message : err,
    )
    return {
      delivered: false,
      skippedReason: err instanceof Error ? err.message : 'unknown',
    }
  }
  console.info(
    `[slack] (legacy stub) delivered to orgId=${input.orgId} ` +
      `(workspaceId=${input.workspaceId}): ${input.payload.text}`,
  )
  return { delivered: true }
}
