/**
 * orgAuditReader — the customer org Audit Log read use-case.
 *
 * Fetches a page of the org's own audit events and projects them to safe
 * customer rows via `toOrgAuditRow` (Slice 1). This is where the policy
 * meets the database + the real name resolvers.
 *
 * **Scoping.** Events are filtered by `actorOrgId === orgId` — every
 * action performed *by* a member of this org. The whitelist is pushed
 * into the query as `actionIn` so denied rows never leave the database
 * (defense-in-depth: the projection re-applies the policy on top).
 *
 * **Known v1 limitation.** Automated events (e.g. `slack.delivery_*`)
 * record `actorOrgId: undefined`, so they do NOT match an `actorOrgId`
 * scope and won't appear yet — the same deferral as superadmin-performed
 * org-targeted events (e.g. billing). They remain whitelisted, so they
 * surface for free once a target-scoped read (or actorOrgId on automated
 * events) lands. v1 deliberately shows member-performed activity only.
 *
 * **Resolution.** Ids referenced by the page (actors, member/user/
 * workspace/variant subjects) are collected and batch-resolved in one
 * round of lookups (no N+1), then handed to the projection as a
 * synchronous `OrgAuditViewContext`.
 */
import { auditRepo } from '@server/infrastructure/audit/repo.js'
import { resolveUsersByIds } from '@server/infrastructure/users/index.js'
import { listMemberUserIdsForOrg } from '@server/domain/orgs/orgRepository.js'
import { getWorkspacesByIdsIncludingDeleted } from '@server/domain/workspaces/workspaceRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import {
  ORG_VISIBLE_ACTION_KEYS,
  orgVisibleActionKeysForCategory,
  toOrgAuditRow,
  type OrgAuditRow,
  type OrgAuditViewContext,
} from './orgAuditView.js'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

/** Sentinel `actorUserId` automated events record (see slackDelivery). */
const SYSTEM_ACTOR = 'system'

export interface ReadOrgAuditOptions {
  limit?: number
  offset?: number
  since?: Date
  until?: Date
  /** Narrow to one category. Narrows `actionIn` to that
   * category's whitelisted keys; an unknown category is ignored. */
  category?: string
  /** Restrict to these actor user ids. The route resolves
   * an email query → ids before calling; undefined = no actor filter. */
  actorUserIds?: readonly string[]
}

export interface OrgAuditPage {
  rows: OrgAuditRow[]
  /** Echoed back (clamped) so the client can paginate; no `total` —
   * the collection is unbounded, end is detected via rows.length < limit. */
  limit: number
  offset: number
}

export async function readOrgAuditLog(
  orgId: string,
  opts: ReadOrgAuditOptions = {},
): Promise<OrgAuditPage> {
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
  const offset = Math.max(opts.offset ?? 0, 0)

  // An actor filter that resolved to zero users → no rows. Short-circuit
  // here (not the route) so clamping above is applied and the response shape
  // matches a normal read. `undefined` means
  // "no actor filter"; only an explicit empty list skips the query.
  if (opts.actorUserIds && opts.actorUserIds.length === 0) {
    return { rows: [], limit, offset }
  }

  // Category narrows the whitelist to that category's keys (still a subset,
  // so it never widens past the whitelist). An unknown category yields an
  // empty subset → fall back to the full whitelist rather than silently
  // returning nothing for a typo'd param.
  const categoryKeys = opts.category ? orgVisibleActionKeysForCategory(opts.category) : []
  const actionIn = categoryKeys.length > 0 ? categoryKeys : ORG_VISIBLE_ACTION_KEYS

  const events = await auditRepo.query(
    {
      actorOrgId: orgId,
      actionIn, // whitelist (optionally category-narrowed) enforced at the query
      actorUserIdIn: opts.actorUserIds, // undefined = no actor filter
      since: opts.since,
      until: opts.until,
    },
    { limit, offset, sortDir: 'desc' },
  )

  // ── Collect ids to resolve, then batch-fetch once each. ──────────
  const userIds = new Set<string>()
  const workspaceIds = new Set<string>()
  const variantIds = new Set<string>()
  for (const e of events) {
    if (e.actorUserId && e.actorUserId !== SYSTEM_ACTOR) userIds.add(e.actorUserId)
    const meta = e.meta as Record<string, unknown> | undefined
    if (e.action.startsWith('member.')) {
      // self_left targets a user id (resolves); role_changed/removed target a
      // membership id that may not resolve → "a member" fallback in the view.
      if (e.targetId) userIds.add(e.targetId)
    } else if (e.action.startsWith('workspaceMember.')) {
      if (e.targetId) workspaceIds.add(e.targetId) // target = workspace id
      if (meta?.subjectType === 'user' && typeof meta.subjectId === 'string') {
        userIds.add(meta.subjectId)
      }
    } else if (e.action.startsWith('credential.')) {
      if (e.targetId) variantIds.add(e.targetId) // target = variant id
    }
  }

  const [usersById, workspaces, variants, memberUserIds] = await Promise.all([
    userIds.size > 0
      ? resolveUsersByIds([...userIds])
      : Promise.resolve({} as Record<string, { email?: string; name?: string }>),
    workspaceIds.size > 0 ? getWorkspacesByIdsIncludingDeleted([...workspaceIds]) : Promise.resolve([]),
    variantIds.size > 0 ? variantRepo.findManyByIds([...variantIds]) : Promise.resolve([]),
    listMemberUserIdsForOrg(orgId),
  ])
  const workspaceName = new Map(workspaces.map((w) => [w._id, w.name]))
  const variantName = new Map(variants.map((v) => [v._id, v.name]))
  const memberSet = new Set(memberUserIds)

  const ctx: OrgAuditViewContext = {
    // "System" for the automated sentinel; the actor's display name only
    // when they are an ACTUAL org member; otherwise "OttoTester support".
    // The membership gate matters: a superadmin who created/acted on the
    // org records an event with this org's actorOrgId (e.g. org.created via
    // the admin provisioning route), so it matches the scope — but they are
    // NOT a member and must not be shown by real name/email.
    actorName: (id) => {
      if (id === SYSTEM_ACTOR) return 'System'
      if (!memberSet.has(id)) return 'OttoTester support'
      const u = usersById[id]
      return u?.name || u?.email || 'A member'
    },
    subjectName: (type, id) => {
      if (type === 'workspace') return workspaceName.get(id)
      if (type === 'variant') return variantName.get(id)
      if (type === 'user' || type === 'member') {
        const u = usersById[id]
        return u?.name || u?.email
      }
      return undefined // team subject → "a team" fallback in the view
    },
  }

  // toOrgAuditRow returns null only for non-whitelisted actions; the query
  // already filtered to the whitelist, so this is a defensive belt — drop
  // any null rather than emit a bad row.
  const rows = events
    .map((e) => toOrgAuditRow(e, ctx))
    .filter((r): r is OrgAuditRow => r !== null)

  return { rows, limit, offset }
}
