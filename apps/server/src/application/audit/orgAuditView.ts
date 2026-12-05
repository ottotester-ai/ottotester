/**
 * orgAuditView — the customer-facing audit visibility policy + projection.
 *
 * **Layer placement.** This is an `application/` concern, not
 * `infrastructure/audit/`. The audit *capture* primitive (append-only
 * `auditRepo`) is infrastructure; deciding *what a tenant is allowed to
 * see* and *how a raw event renders as a safe row* is a use-case of this
 * system. It imports only the `AuditEvent` TYPE from infrastructure
 * (allowed direction) and stays DB-free — name resolution is injected
 * (see `OrgAuditViewContext`) so the policy is pure and unit-testable,
 * and so Slice 2 can wire real resolvers without touching this file.
 *
 * **The security model — default-deny.** `ORG_VISIBLE_ACTIONS` IS the
 * whitelist: an action key renders only if it has an entry here.
 * Anything absent — including any *future* `AUDIT_ACTIONS` key added
 * later — does not render. New audit actions never leak by omission.
 *
 * **Redaction.** `toOrgAuditRow` returns a row carrying ONLY safe,
 * derived fields. It NEVER emits `before` / `after` / `meta` / `targetId`.
 * A `describe()` may *read* those fields to build a human sentence (e.g.
 * a role change reads `before.role`/`after.role`), but the raw objects
 * never leave the server. For `credential.*` the entire `meta` (which
 * carries credential ids) is dropped — the row states only that a read
 * happened, by whom, on which variant.
 *
 * **Actor anonymization.** A non-member / automated actor (Slack
 * delivery, system jobs) resolves to `null` via the injected
 * `actorName`, and renders as "System" — never a raw user id.
 */
import type { AuditEvent } from '@server/infrastructure/audit/repo.js'

/** Coarse grouping for the customer Audit Log's category facet. One per
 * resource family on the whitelist. */
export type OrgAuditCategory =
  | 'members'
  | 'workspaces'
  | 'teams'
  | 'organization'
  | 'test-data'
  | 'integrations'

/**
 * Name resolution injected by the caller (Slice 2 wires the real
 * lookups). Keeping it injected keeps this module pure + DB-free.
 * Both resolvers return `undefined` when a name can't be found, and the
 * `describe()` functions fall back to a generic noun — a row never
 * exposes a raw id just because a name lookup missed.
 */
export interface OrgAuditViewContext {
  /** Resolve an actor user id to a display label: the org-member display
   * name; "OttoTester support" for a non-member *human* actor (e.g. a
   * superadmin acting on the org); or "System" for an automated /
   * no-human actor. Slice 2 owns this mapping — it knows the user records
   * and the system sentinels — which keeps THIS projection policy-free
   * (it never has to guess support-vs-system). */
  actorName(userId: string): string
  /** (targetType, id) → display name for a subject the description names
   * (a member, workspace, team, or variant). Optional; absent → generic. */
  subjectName?(targetType: string, id: string): string | undefined
}

/**
 * The safe, customer-facing audit row. Carries no `before`/`after`/
 * `meta`/`targetId` by construction — only what's listed here.
 */
export interface OrgAuditRow {
  /** Opaque event id, for React keys + cursor pagination. */
  id: string
  /** ISO timestamp. */
  ts: string
  /** Resolved actor display name, or "System" for non-member actors. */
  actor: string
  category: OrgAuditCategory
  /** The raw action key — kept for the category facet / filtering only;
   * it is not sensitive (it's a vocabulary token, never a payload). */
  action: string
  /** Human-readable, fully-derived, safe-to-show description. */
  description: string
  result: 'success' | 'failure'
}

// ── Safe field accessors ────────────────────────────────────────────
// `before`/`after`/`meta` are `Record<string, unknown>`; read defensively.

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}
/** Title-case a role/word for display ("tester" → "Tester"). */
function title(v: unknown): string | undefined {
  const s = str(v)
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : undefined
}
function metaField(ev: AuditEvent, key: string): unknown {
  return ev.meta ? (ev.meta as Record<string, unknown>)[key] : undefined
}
function beforeField(ev: AuditEvent, key: string): unknown {
  return ev.before ? (ev.before as Record<string, unknown>)[key] : undefined
}
function afterField(ev: AuditEvent, key: string): unknown {
  return ev.after ? (ev.after as Record<string, unknown>)[key] : undefined
}
/** The subject a workspace/team membership event acts on. `workspaceMember.*`
 * events carry `meta.subjectType: 'user' | 'team'` and `meta.subjectId` —
 * and for `'user'` the id is a USER id (not an org-member id), so pass the
 * real subject type to the resolver rather than assuming 'member'. */
function subjectLabel(ev: AuditEvent, ctx: OrgAuditViewContext): string {
  const subjectType = str(metaField(ev, 'subjectType')) // 'user' | 'team'
  const subjectId = str(metaField(ev, 'subjectId'))
  const isTeam = subjectType === 'team'
  const resolved = subjectId
    ? ctx.subjectName?.(isTeam ? 'team' : 'user', subjectId)
    : undefined
  return resolved ?? (isTeam ? 'a team' : 'a member')
}

/** Slack event types are dotted tokens ("run.failed"); render them
 * human-readably ("run failed") to match the spec — without exposing
 * anything beyond the event name itself. */
function humanizeEvent(v: unknown): string | undefined {
  const s = str(v)
  return s ? s.replace(/[._]/g, ' ') : undefined
}

interface ActionView {
  category: OrgAuditCategory
  describe(ev: AuditEvent, ctx: OrgAuditViewContext): string
}

/**
 * THE WHITELIST. Presence here = visible to org admins; absence = denied
 * (default-deny). Keep entries grouped by resource. When the generator
 * of a `describe` reads `before`/`after`/`meta`, it surfaces ONLY the
 * named, non-sensitive fields — never the raw object.
 */
const ORG_VISIBLE_ACTIONS: Readonly<Record<string, ActionView>> = {
  // ── Members ──────────────────────────────────────────────────────
  'member.invited': {
    category: 'members',
    describe: (e) =>
      `Invited ${str(metaField(e, 'email')) ?? 'a new member'} to the organization`,
  },
  'member.invitation_accepted': {
    category: 'members',
    describe: () => 'Accepted an invitation to join the organization',
  },
  'member.invitation_rejected': {
    category: 'members',
    describe: () => 'Rejected an invitation to join the organization',
  },
  'member.invitation_canceled': {
    category: 'members',
    describe: () => 'Canceled a pending invitation',
  },
  'member.role_changed': {
    category: 'members',
    describe: (e, ctx) => {
      const who = ctx.subjectName?.('member', e.targetId) ?? 'a member'
      const from = title(beforeField(e, 'role'))
      const to = title(afterField(e, 'role'))
      return from && to
        ? `Changed ${who}'s role from ${from} to ${to}`
        : `Changed ${who}'s role`
    },
  },
  'member.removed': {
    category: 'members',
    describe: (e, ctx) =>
      `Removed ${ctx.subjectName?.('member', e.targetId) ?? 'a member'} from the organization`,
  },
  'member.self_left': {
    category: 'members',
    describe: () => 'Left the organization',
  },

  // ── Organization ─────────────────────────────────────────────────
  'org.created': { category: 'organization', describe: () => 'Created the organization' },
  'org.updated': { category: 'organization', describe: () => 'Updated organization settings' },
  'org.soft_deleted': {
    category: 'organization',
    describe: () => 'Scheduled the organization for deletion',
  },
  'org.recovered': { category: 'organization', describe: () => 'Recovered the organization' },

  // ── Workspaces ───────────────────────────────────────────────────
  'workspaceMember.granted': {
    category: 'workspaces',
    describe: (e, ctx) => {
      const ws = ctx.subjectName?.('workspace', e.targetId) ?? 'a workspace'
      const role = title(metaField(e, 'role'))
      return `Granted ${subjectLabel(e, ctx)}${role ? ` ${role}` : ''} on workspace ${ws}`
    },
  },
  'workspaceMember.role_changed': {
    category: 'workspaces',
    describe: (e, ctx) => {
      const ws = ctx.subjectName?.('workspace', e.targetId) ?? 'a workspace'
      const to = title(metaField(e, 'newRole'))
      return `Changed ${subjectLabel(e, ctx)}'s role${to ? ` to ${to}` : ''} on workspace ${ws}`
    },
  },
  'workspaceMember.revoked': {
    category: 'workspaces',
    describe: (e, ctx) =>
      `Removed ${subjectLabel(e, ctx)} from workspace ${ctx.subjectName?.('workspace', e.targetId) ?? 'a workspace'}`,
  },

  // ── Teams ────────────────────────────────────────────────────────
  'team.created': {
    category: 'teams',
    describe: (e) => `Created team ${str(metaField(e, 'name')) ?? ''}`.trim(),
  },
  'team.updated': {
    category: 'teams',
    describe: (e) => `Updated team ${str(metaField(e, 'name')) ?? ''}`.trim(),
  },
  'team.deleted': {
    category: 'teams',
    describe: (e) => `Deleted team ${str(metaField(e, 'name')) ?? ''}`.trim(),
  },
  'team.member_added': {
    category: 'teams',
    describe: (e) => `Added a member to team ${str(metaField(e, 'name')) ?? ''}`.trim(),
  },
  'team.member_removed': {
    category: 'teams',
    describe: (e) => `Removed a member from team ${str(metaField(e, 'name')) ?? ''}`.trim(),
  },

  // ── Test data (credentials — meta dropped entirely) ──────────────
  'credential.read': {
    category: 'test-data',
    describe: (e, ctx) =>
      `Read credentials for variant ${ctx.subjectName?.('variant', e.targetId) ?? 'a variant'}`,
  },
  'credential.written': {
    category: 'test-data',
    describe: (e, ctx) =>
      `Updated credentials for variant ${ctx.subjectName?.('variant', e.targetId) ?? 'a variant'}`,
  },

  // ── Integrations (Slack — only channel/team/event meta surfaced) ──
  'slack.installed': {
    category: 'integrations',
    describe: (e) => `Connected Slack workspace ${str(metaField(e, 'slackTeamName')) ?? ''}`.trim(),
  },
  'slack.disconnected': {
    category: 'integrations',
    describe: (e) => `Disconnected Slack workspace ${str(metaField(e, 'slackTeamName')) ?? ''}`.trim(),
  },
  'slack.channel_added': {
    category: 'integrations',
    describe: (e) => `Added Slack channel #${str(metaField(e, 'channelName')) ?? 'unknown'}`,
  },
  'slack.channel_removed': {
    category: 'integrations',
    describe: (e) => `Removed Slack channel #${str(metaField(e, 'channelName')) ?? 'unknown'}`,
  },
  'slack.test_message_sent': {
    category: 'integrations',
    describe: (e) => `Sent a test message to #${str(metaField(e, 'channelName')) ?? 'unknown'}`,
  },
  'slack.subscriptions_updated': {
    category: 'integrations',
    describe: (e) =>
      `Updated Slack event subscriptions for #${str(metaField(e, 'channelName')) ?? 'unknown'}`,
  },
  'slack.routing_row_added': {
    category: 'integrations',
    describe: (e) => `Added a Slack routing rule for #${str(metaField(e, 'channelName')) ?? 'unknown'}`,
  },
  'slack.routing_rows_added': {
    category: 'integrations',
    describe: (e) => {
      const count = num(metaField(e, 'count'))
      const ch = str(metaField(e, 'channelName')) ?? 'unknown'
      return `Added ${count ?? 'multiple'} Slack routing rules for #${ch}`
    },
  },
  'slack.routing_row_updated': {
    category: 'integrations',
    describe: (e) => `Updated a Slack routing rule for #${str(metaField(e, 'channelName')) ?? 'unknown'}`,
  },
  'slack.routing_row_removed': {
    category: 'integrations',
    describe: (e) => `Removed a Slack routing rule for #${str(metaField(e, 'channelName')) ?? 'unknown'}`,
  },
  'slack.delivery_succeeded': {
    category: 'integrations',
    describe: (e) => {
      const ch = str(metaField(e, 'channelName')) ?? 'unknown'
      const evt = humanizeEvent(metaField(e, 'eventType'))
      return `Sent a Slack notification to #${ch}${evt ? ` (${evt})` : ''}`
    },
  },
  'slack.delivery_failed': {
    category: 'integrations',
    describe: (e) => {
      const ch = str(metaField(e, 'channelName')) ?? 'unknown'
      const evt = humanizeEvent(metaField(e, 'eventType'))
      return `Slack delivery failed to #${ch}${evt ? ` (${evt})` : ''}`
    },
  },
  'slack.integration_broken_detected': {
    category: 'integrations',
    describe: (e) =>
      `Slack integration for #${str(metaField(e, 'channelName')) ?? 'a channel'} stopped working`,
  },
}

/** The set of whitelisted action keys (derived from the map — the map is
 * the single source of truth). Exposed for Slice 2 to pass as an
 * `action $in [...]` filter so denied rows never leave the database, and
 * for the parity test. */
export const ORG_VISIBLE_ACTION_KEYS: readonly string[] = Object.keys(ORG_VISIBLE_ACTIONS)

/** The whitelisted action keys in a given category.
 * Empty for an unknown category. Lets the read narrow the server-side
 * `actionIn` filter to one category WITHOUT ever widening past the
 * whitelist (the result is always a subset of the visible keys). */
export function orgVisibleActionKeysForCategory(category: string): string[] {
  return ORG_VISIBLE_ACTION_KEYS.filter((k) => ORG_VISIBLE_ACTIONS[k].category === category)
}

/**
 * Project a raw `AuditEvent` to a safe customer row, or `null` if the
 * action is not whitelisted (default-deny). The returned object contains
 * only the fields declared on `OrgAuditRow` — no `before`/`after`/`meta`/
 * `targetId` ever appears on it.
 */
export function toOrgAuditRow(
  ev: AuditEvent,
  ctx: OrgAuditViewContext,
): OrgAuditRow | null {
  const view = ORG_VISIBLE_ACTIONS[ev.action]
  if (!view) return null // default-deny
  const ts = ev.ts instanceof Date ? ev.ts : new Date(ev.ts)
  return {
    id: String(ev._id),
    ts: ts.toISOString(),
    actor: ctx.actorName(ev.actorUserId) || 'System',
    category: view.category,
    action: ev.action,
    description: view.describe(ev, ctx),
    result: ev.result,
  }
}
