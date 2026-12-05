/**
 * Slack composer registry.
 *
 * Parallel to `events/index.ts` (in-app) and `events/email/index.ts`
 * (email). Maps each `NotificationEventType` to a `SlackComposer | null`
 * — non-Slack-eligible events resolve to null and the transport drops
 * the row at dispatch time (defense-in-depth: the eligibility check
 * also runs at enqueue time, so a non-eligible event should never
 * reach this lookup; the null entry is the structural guarantee that
 * the lookup is exhaustive over `NotificationEventType`).
 *
 * The `Record<NotificationEventType, SlackComposer | null>` type forces
 * an entry for every declared event — adding a new event without a
 * Slack decision is a compile error. This matches the existing
 * exhaustiveness guarantees on the in-app + email registries.
 */
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { SlackComposer, SlackComposedMessage } from './types.js'
import { composeRunFailedSlack } from './run.failed.js'
import { composeRunRegressedSlack } from './run.regressed.js'
import { composeRunCompletedSlack } from './run.completed.js'
import { composeScheduleDispatchFailedSlack } from './schedule.dispatch_failed.js'

export type { SlackComposer, SlackComposedMessage }

const COMPOSERS: Record<NotificationEventType, SlackComposer | null> = {
  'run.failed': composeRunFailedSlack,
  'run.regressed': composeRunRegressedSlack,
  'run.completed': composeRunCompletedSlack,
  'schedule.dispatch_failed': composeScheduleDispatchFailedSlack,
  // Operator-tier / org-tier events — not posted to Slack channels.
  // The eligibility filter blocks enqueue for these; the null entry
  // makes the lookup exhaustive over `NotificationEventType`.
  'agent.budget_tripped': null,
  // Platform-tier ops alerts — superadmin-scoped with no
  // workspace, so they never carry the (workspaceId, applicationId)
  // a Slack channel routing rule needs. Personal in-app + email only.
  'model.health_failed': null,
  'model.unavailable': null,
  'release.available': null,
  'schedule.job_failed': null,
  'member.invited': null,
  // Slack itself is broken when this fires — by definition the event
  // cannot ride the Slack channel. Routes to email + in-app only.
  'slack.integration_broken': null,
}

/** Look up the Slack composer for an event type. Returns `null` for
 * non-eligible events. The exhaustive `Record` type forces an entry
 * per event at compile time, so adding a new event without a Slack
 * decision is a TypeScript error. */
export function getSlackComposer(
  eventType: NotificationEventType,
): SlackComposer | null {
  return COMPOSERS[eventType]
}
