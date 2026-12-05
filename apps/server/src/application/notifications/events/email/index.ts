/**
 * Email renderer registry (ADR 0012).
 *
 * Parallel to `events/index.ts` (the in-app renderer registry) but
 * keyed on async email renderers that produce {subject, html, text}.
 * The email transport calls `getEmailRenderer(eventType)` at
 * dispatch time and invokes it with the outbox row.
 *
 * The `Record<NotificationEventType, ...>` type forces a renderer
 * for every declared event — adding a new event without an email
 * renderer is a compile error.
 */
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { EmailRenderer, EmailRendered } from './types.js'
import { renderRunFailedEmail } from './run.failed.js'
import { renderRunRegressedEmail } from './run.regressed.js'
import { renderRunCompletedEmail } from './run.completed.js'
import { renderScheduleDispatchFailedEmail } from './schedule.dispatch_failed.js'
import { renderAgentBudgetTrippedEmail } from './agent.budget_tripped.js'
import { renderModelHealthFailedEmail } from './model.health_failed.js'
import { renderModelUnavailableEmail } from './model.unavailable.js'
import { renderReleaseAvailableEmail } from './release.available.js'
import { renderScheduleJobFailedEmail } from './schedule.job_failed.js'
import { renderMemberInvitedEmail } from './member.invited.js'
import { renderSlackIntegrationBrokenEmail } from './slack.integration_broken.js'

export type { EmailRenderer, EmailRendered }

const RENDERERS: Record<NotificationEventType, EmailRenderer> = {
  'run.failed': renderRunFailedEmail,
  'run.regressed': renderRunRegressedEmail,
  'run.completed': renderRunCompletedEmail,
  'schedule.dispatch_failed': renderScheduleDispatchFailedEmail,
  'agent.budget_tripped': renderAgentBudgetTrippedEmail,
  'model.health_failed': renderModelHealthFailedEmail,
  'model.unavailable': renderModelUnavailableEmail,
  'release.available': renderReleaseAvailableEmail,
  'schedule.job_failed': renderScheduleJobFailedEmail,
  'member.invited': renderMemberInvitedEmail,
  'slack.integration_broken': renderSlackIntegrationBrokenEmail,
}

export function getEmailRenderer(eventType: NotificationEventType): EmailRenderer {
  return RENDERERS[eventType]
}
