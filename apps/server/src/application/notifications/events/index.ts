/**
 * Event renderer registry (ADR 0012).
 *
 * One entry per event type. The transport calls `getRenderer(type)`
 * at dispatch time. Adding a new event = one new literal in
 * `NOTIFICATION_EVENT_TYPES` + one new renderer file + one new line
 * in this map.
 */
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { EventRenderer, RenderedNotification } from './types.js'
import { renderRunFailed } from './run.failed.js'
import { renderRunRegressed } from './run.regressed.js'
import { renderRunCompleted } from './run.completed.js'
import { renderScheduleDispatchFailed } from './schedule.dispatch_failed.js'
import { renderAgentBudgetTripped } from './agent.budget_tripped.js'
import { renderModelHealthFailed } from './model.health_failed.js'
import { renderModelUnavailable } from './model.unavailable.js'
import { renderReleaseAvailable } from './release.available.js'
import { renderScheduleJobFailed } from './schedule.job_failed.js'
import { renderMemberInvited } from './member.invited.js'
import { renderSlackIntegrationBroken } from './slack.integration_broken.js'

export type { EventRenderer, RenderedNotification }

const RENDERERS: Record<NotificationEventType, EventRenderer> = {
  'run.failed': renderRunFailed,
  'run.regressed': renderRunRegressed,
  'run.completed': renderRunCompleted,
  'schedule.dispatch_failed': renderScheduleDispatchFailed,
  'agent.budget_tripped': renderAgentBudgetTripped,
  'model.health_failed': renderModelHealthFailed,
  'model.unavailable': renderModelUnavailable,
  'release.available': renderReleaseAvailable,
  'schedule.job_failed': renderScheduleJobFailed,
  'member.invited': renderMemberInvited,
  'slack.integration_broken': renderSlackIntegrationBroken,
}

/** Look up the renderer for an event type. The lookup is exhaustive
 * by typescript's check on the `Record<NotificationEventType, ...>`
 * — any new event type added to `NOTIFICATION_EVENT_TYPES` without
 * a corresponding renderer is a compile error. */
export function getRenderer(eventType: NotificationEventType): EventRenderer {
  return RENDERERS[eventType]
}
