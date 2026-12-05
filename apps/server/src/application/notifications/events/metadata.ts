/**
 * Single source of truth for per-event display + recipient scope
 * (role-scoping).
 *
 * The matrix UI renders rows from this table; the dispatcher's
 * fan-out resolves recipients from this table; the in-app and email
 * renderers pull their label/description from this table. One
 * source — when the copy or scope changes, every consumer reads
 * the new value automatically.
 *
 * Adding a new event:
 *   1. Add the literal to `NOTIFICATION_EVENT_TYPES` in
 *      `Notification.ts`.
 *   2. Add a row here (the `Record<NotificationEventType, ...>`
 *      type forces this — compile error otherwise).
 *   3. Add an in-app renderer (`events/index.ts`) and email
 *      renderer (`events/email/index.ts`) — same `Record` shape,
 *      same compile-error guarantee.
 *   4. Wire the emit site to `notifyEvent({ eventType, ctx })`
 *      — fan-out follows the metadata scope automatically.
 */
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { NotificationScope } from './scope.js'

export interface NotificationEventMetadata {
  /** Stable identifier. Same value as the map key — duplicated on
   * the entry so consumers iterating `Object.values()` don't need
   * the key separately. */
  type: NotificationEventType
  /** Display label for the matrix row + (typically) the renderer
   * subject/title. */
  label: string
  /** One-line description shown beneath the matrix row label. */
  description: string
  /** A sentence about what the email for this event carries, added to
   * the description only when this installation can send email, so a
   * screen never promises an email that cannot arrive. */
  emailNote?: string
  /** UI grouping for the matrix — presentation only, storage is
   * flat. Keep groups few; one-event-per-group is a smell. The
   * `Platform` group holds the superadmin-scoped internal-ops
   * alerts (model health, background-job failures); it is a distinct
   * group because it sits on a different trust boundary — only Global
   * Admins see it — and the frontend fences it off visually from the
   * tenant-scoped groups. */
  group: 'Runs' | 'Schedule' | 'Agents' | 'Membership' | 'Integrations' | 'Platform'
  /** Recipient scope. See `scope.ts` for the taxonomy. The matrix
   * UI hides rows whose scope the user cannot satisfy; the
   * dispatcher's fan-out resolves recipients per the scope's kind. */
  scope: NotificationScope
}

export const EVENT_METADATA: Record<NotificationEventType, NotificationEventMetadata> = {
  'run.failed': {
    type: 'run.failed',
    label: 'Run failed',
    description: 'A test run finishes with at least one failing test, or the run itself crashes.',
    group: 'Runs',
    // Everyone in the workspace runs tests; everyone cares when one fails.
    scope: { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] },
  },
  'run.regressed': {
    type: 'run.regressed',
    label: 'Run regressed',
    description: 'A test that passed on the prior run failed on this run.',
    group: 'Runs',
    scope: { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] },
  },
  'run.completed': {
    type: 'run.completed',
    label: 'Run completed (with PDF report)',
    description: 'Every test run that finishes — pass or fail.',
    emailNote:
      'Email transport ships the run-summary PDF as an attachment so you have an offline record without opening the app.',
    group: 'Runs',
    scope: { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] },
  },
  'schedule.dispatch_failed': {
    type: 'schedule.dispatch_failed',
    label: 'Scheduled run failed to dispatch',
    description: "The scheduler couldn't kick off a scheduled run (different from the run executing and failing).",
    group: 'Schedule',
    // Notify the scheduler + their teammates in the workspace as
    // backup. Smaller blast radius than fanning to every workspace
    // member while ensuring the scheduler isn't a single point of
    // failure (PTO, etc.). Requires ScheduledRun.createdBy populated.
    scope: { kind: 'creatorAndTeam' },
  },
  'agent.budget_tripped': {
    type: 'agent.budget_tripped',
    label: 'Agent budget tripped',
    description: 'An agent (planner/generator/healer) hit its iteration cap and stopped mid-run.',
    group: 'Agents',
    // Operator-tier signal. Regular workspace users can't act on
    // iteration-cap exhaustion and shouldn't see it in their inbox.
    scope: { kind: 'superadmin' },
  },
  'model.health_failed': {
    type: 'model.health_failed',
    label: 'Model health check failed',
    description:
      'A configured AI model stopped passing its automatic check — usually a rejected key, an unknown model, or being over quota.',
    group: 'Platform',
    // Platform-tier signal. Only Global Admins run the
    // platform; regular tenant users can't act on a model-health
    // failure and shouldn't see it. Same superadmin scope as
    // `agent.budget_tripped`.
    scope: { kind: 'superadmin' },
  },
  'model.unavailable': {
    type: 'model.unavailable',
    label: 'Agent model no longer available',
    description:
      "An agent's model can no longer be used on this install, because it lost its price, its supplier stopped listing it, or the key stopped working.",
    group: 'Platform',
    // Same audience as `model.health_failed`: only Global Admins assign
    // agent models.
    scope: { kind: 'superadmin' },
  },
  'release.available': {
    type: 'release.available',
    label: 'New OttoTester release',
    description: 'A newer release of OttoTester is out. This install checks once a day.',
    group: 'Platform',
    // Only a Global Admin can update an install, so only they are told.
    scope: { kind: 'superadmin' },
  },
  'schedule.job_failed': {
    type: 'schedule.job_failed',
    label: 'Scheduled job failed',
    description:
      'A background maintenance job errored or ran longer than its time limit.',
    group: 'Platform',
    // Platform-tier signal. The scheduled-jobs runner has no
    // workspace concept — these are internal-ops jobs (model health
    // sweep, pricing refresh, pool claim sweep). Global Admins are the
    // only audience.
    scope: { kind: 'superadmin' },
  },
  'member.invited': {
    type: 'member.invited',
    label: 'New member invited',
    description: 'Someone is invited to an organization you belong to.',
    group: 'Membership',
    // Membership changes are admin-level signal. Testers don't need
    // to know about every new invite.
    scope: { kind: 'org', roles: ['owner', 'admin'] },
  },
  'slack.integration_broken': {
    type: 'slack.integration_broken',
    label: 'Slack channel is broken',
    description:
      'A connected Slack channel stopped accepting messages (deleted, bot kicked, token revoked).',
    group: 'Integrations',
    // Workspace admin only — fixing the channel means reconnecting
    // Slack or re-inviting the bot, both admin-tier actions. Not
    // routed to Slack itself (Slack is what's broken); the eligibility
    // filter excludes this event type explicitly.
    scope: { kind: 'workspace', roles: ['admin'] },
  },
}

/** Type-safe lookup. The `Record<NotificationEventType, ...>` shape
 * guarantees an entry per event, so this never returns undefined for
 * a valid event type. */
export function getEventMetadata(type: NotificationEventType): NotificationEventMetadata {
  return EVENT_METADATA[type]
}
