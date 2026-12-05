/**
 * Slack-eligible event filter + default-on map — the single source of
 * truth the per-channel subscription editor reads from.
 *
 * Derived from `EVENT_METADATA` so adding a new event type only
 * requires:
 *   1. Add the literal to `NOTIFICATION_EVENT_TYPES`.
 *   2. Add a row to `EVENT_METADATA` (the recipient scope decides
 *      Slack-eligibility automatically — see the rule below).
 *
 * Eligibility rule:
 *   - `workspace` scope          — channel destination is workspace-
 *                                   wide, post fits the audience.
 *   - `creatorAndTeam` scope     — eligible: the channel is the
 *                                   team-wide backup audience the
 *                                   scope is specifically designed to
 *                                   reach.
 *   - `superadmin`               — NOT eligible. Operator-tier signal;
 *                                   leaks org-internal details a
 *                                   workspace-wide post shouldn't carry.
 *   - `org`                      — NOT eligible. Org-tier events
 *                                   (billing, membership) target users
 *                                   with billing/org-admin context, not
 *                                   a workspace-shared channel.
 *   - `team`                     — eligible in principle, but no event
 *                                   uses this scope today (kept here
 *                                   so a future event that lands in
 *                                   team-scope picks up Slack routing
 *                                   automatically).
 *
 * Default-on policy: the high-signal alerts an admin would almost
 * certainly want surfaced default to ON; noisier signals
 * (`run.completed` — every finished run) default to OFF so the
 * channel doesn't drown in green-stream chatter.
 *
 * Layering: this module lives in `application/notifications/events/`
 * alongside the catalog it derives from. The route handler in
 * `routes/slack.ts` imports the filtered list + serializes it for the
 * frontend — the frontend MUST NOT duplicate the predicate.
 */
import type { NotificationEventType } from '@server/db/models/Notification.js'
import { EVENT_METADATA, type NotificationEventMetadata } from './metadata.js'

/** Recipient scopes whose audience makes sense for a channel-wide
 * Slack post. */
const SLACK_ELIGIBLE_SCOPE_KINDS = new Set([
  'workspace',
  'creatorAndTeam',
  'team',
])

/** Event-type denylist applied on top of the scope filter. Events
 * here are scope-eligible in principle but excluded from Slack
 * routing for event-specific reasons:
 *
 *   - `slack.integration_broken` — Slack itself is what's broken when
 *     this fires, so posting the alert to Slack would never reach
 *     the admin. Routes to email + in-app only.
 *
 * Add to this set with a matching code comment naming the reason. */
const SLACK_DENYLIST: ReadonlySet<NotificationEventType> = new Set<NotificationEventType>([
  'slack.integration_broken',
])

/** Per-event default-on map. Only event types that override the
 * implicit OFF default appear here. Adding a new event type defaults
 * to OFF unless an entry is added — conservative on the noise side. */
const SLACK_DEFAULT_ON: Partial<Record<NotificationEventType, boolean>> = {
  'run.failed': true,
  'run.regressed': true,
  'schedule.dispatch_failed': true,
}

/** Slack-eligible event types, in catalog declaration order. Used as
 * the source of truth by the subscription editor + the per-channel
 * dispatch path Slice 3 will land. */
export const SLACK_ELIGIBLE_EVENT_TYPES: readonly NotificationEventType[] =
  (Object.values(EVENT_METADATA) as NotificationEventMetadata[])
    .filter((m) => SLACK_ELIGIBLE_SCOPE_KINDS.has(m.scope.kind))
    .filter((m) => !SLACK_DENYLIST.has(m.type))
    .map((m) => m.type)

/** Predicate form for use in `find`/`filter` sites that already hold a
 * scope or metadata object. */
export function isSlackEligible(
  metadata: NotificationEventMetadata,
): boolean {
  if (SLACK_DENYLIST.has(metadata.type)) return false
  return SLACK_ELIGIBLE_SCOPE_KINDS.has(metadata.scope.kind)
}

/** Default-on state for an event type. False unless the type appears
 * in the `SLACK_DEFAULT_ON` map. */
export function isSlackDefaultOn(type: NotificationEventType): boolean {
  return SLACK_DEFAULT_ON[type] === true
}

/** Wire shape the frontend's subscription editor consumes. Re-exports
 * only the fields the UI needs (no recipient-scope detail — the
 * eligibility decision was already made server-side). */
export interface SlackEligibleEvent {
  type: NotificationEventType
  label: string
  description: string
  group: NotificationEventMetadata['group']
  defaultOn: boolean
}

/** Build the wire payload for `GET /:workspaceId/slack/events`. */
export function listSlackEligibleEvents(): SlackEligibleEvent[] {
  return SLACK_ELIGIBLE_EVENT_TYPES.map((type) => {
    const m = EVENT_METADATA[type]
    return {
      type,
      label: m.label,
      description: m.description,
      group: m.group,
      defaultOn: isSlackDefaultOn(type),
    }
  })
}
