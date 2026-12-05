/**
 * Recipient scope taxonomy (role-scoping).
 *
 * Every notification event declares which users CAN receive it via
 * its scope. The dispatcher's fan-out consults the scope to resolve
 * recipients; the settings UI consults it to decide which events
 * appear in the user's preference matrix. Two layers, one source
 * of truth.
 *
 * Five scope kinds in v1:
 *
 * - `superadmin` — only users with the `isSuperadmin` flag (the
 *   persisted gate, not the per-session escalation toggle). The
 *   matrix UI hides this event from everyone else; the fan-out
 *   skips them too. Use for operator-tier events that regular
 *   users don't have context to interpret (`agent.budget_tripped`).
 *
 * - `workspace: { roles }` — users with at least one of `roles` on
 *   the workspace the event happens in. Use for events naturally
 *   scoped to a workspace (`run.failed`, `run.regressed`).
 *
 * - `org: { roles }` — users with at least one of `roles` on the
 *   org the event happens in. Use for org-tier events
 *   (`member.invited`).
 *
 * - `team: { teamId }` — every member of the named team. Direct
 *   team scope. No event uses this directly in v1, but it's a
 *   first-class primitive for future events that have a natural
 *   team owner ("team budget tripped" when team-level budgets land).
 *
 * - `creatorAndTeam` — the entity creator (mandatory) plus every
 *   member of every team the creator belongs to in the workspace
 *   the entity lives in. Composite scope for events that fire on
 *   user-created entities (`schedule.dispatch_failed` — the
 *   scheduler is the primary recipient, their teammates are the
 *   backup so the scheduler isn't a single point of failure).
 *   The workspace boundary keeps cross-workspace team-mates from
 *   leaking the event.
 */
import type { OrgRole } from '@server/db/models/Org.js'
import type { WorkspaceRole } from '@server/db/models/WorkspaceMembership.js'

export type NotificationScope =
  | { kind: 'superadmin' }
  | { kind: 'workspace'; roles: readonly WorkspaceRole[] }
  | { kind: 'org'; roles: readonly OrgRole[] }
  | { kind: 'team' }
  | { kind: 'creatorAndTeam' }
