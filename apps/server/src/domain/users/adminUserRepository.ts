/**
 * Admin-tier User reads — the swap seam for every future Tier-2 admin
 * action on the User entity (suspend, force-logout, password reset,
 * impersonate). v1 exposes ONLY the two read shapes the global Users
 * admin page consumes.
 *
 * Why a fresh module instead of extending `infrastructure/auth/
 * userRepository.ts` or `infrastructure/users/userLookups.ts`:
 *
 *   1. **The existing infrastructure helpers carry different trust
 *      contracts.** `userRepository.findUserByEmail` /
 *      `findUsersByIds` are point lookups for resolving an
 *      operator-typed email to an id, or rendering a batch of ids as
 *      `{email, name}` for display. `userLookups.resolveUsersByIds` is
 *      fail-soft enrichment with the explicit "degrades to bare-id
 *      rendering" contract. Neither shape fits the admin-tier
 *      filter-aware list / membership-graph reads this page needs, and
 *      grafting a `listUsers(filters)` onto either would dilute their
 *      one-line trust contracts.
 *
 *   2. **The admin surface is an entity-domain concern, not a
 *      horizontal primitive.** Mirrors the `domain/orgs/` precedent —
 *      Better Auth also owns the Org collection at the adapter layer,
 *      yet `domain/orgs/orgRepository` lives in `domain/` because
 *      org-lifecycle reads / soft-deletes / role lookups are entity
 *      operations of THIS system, not "mechanical primitives any
 *      project would have under a different name."
 *      `domain/users/adminUserRepository` follows the same shape: it
 *      owns the admin-tier User reads that future Tier-2 writes
 *      (suspend, force-logout, etc.) will extend.
 *
 *   3. **Single seam for the future Tier-2 actions.** Every admin
 *      user operation goes through this module; routes never call
 *      Better Auth directly. Matches the "domain objects belong to
 *      one module" rule and the way every superadmin-grant
 *      operation is routed through `domain/superadminGrants/`.
 *
 * Layering note: the User collection is owned by Better Auth's
 * MongoDB adapter — there is no Mongoose User model. Reads use
 * `mongoose.connection.db.collection('users')` directly, same
 * pattern as `domain/orgs/orgRepository` (Better Auth also owns
 * organizations). Writes through Better Auth's admin plugin will
 * land here in Tier 2.
 *
 * **Workspace-scoping carve-out.** Per CLAUDE.md, the User collection
 * is explicitly NOT workspace-scoped — admin user reads cross every
 * org and workspace by design (the superadmin surface is global).
 * Adding the entity to the workspace-scoping primitive would
 * structurally forbid the use case the page exists for.
 */
import mongoose from 'mongoose'
import { getOrgsByIdsIncludingDeleted } from '@server/domain/orgs/orgRepository.js'
import {
  listDirectMembershipsForUser,
} from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import { findManyByIds as findWorkspacesByIds } from '@server/domain/workspaces/workspaceRepository.js'
import { isSuperadminUser } from '@server/domain/superadminGrants/index.js'
import { NotificationPreference } from '@server/db/models/NotificationPreference.js'
import type { WorkspaceRole } from '@server/db/models/WorkspaceMembership.js'
import { RECOVERY_WINDOW_MS } from '@server/domain/orgs/index.js'

// ── Types ────────────────────────────────────────────────────────────

/** One row in the admin Users list. Carries the lightweight per-user
 * summary the directory view renders — full membership graph is on
 * the detail endpoint to keep the list query cheap. */
export interface AdminUserListRow {
  id: string
  email: string
  name?: string
  emailVerified?: boolean
  createdAt?: string
  /** Most-recent session start, or null when the user has never
   * signed in (or every session has been pruned by Better Auth's
   * session-expiry sweeper). Computed from the `sessions` collection
   * — Better Auth does NOT denormalize this onto the User row. */
  lastSignInAt: string | null
  /** OAuth provider id(s) on this user's `accounts` rows (e.g.
   * `'google'`, `'github'`). Empty when the user has only an
   * email+password account. Stable string set; the v1 UI dropdown
   * populates from a server-side enum-ish list. */
  providers: string[]
  /** Convenience flag: true iff the user has zero org memberships.
   * Drives the orphan filter; computed in `listUsers` from the
   * membership-count join. */
  isOrphan: boolean
  /** Display-only primary org pick — the alphabetically-first org the
   * user belongs to (deterministic, doesn't presuppose "default org"
   * semantics that don't exist). Null when the user is an orphan. */
  primaryOrg: { id: string; name: string } | null
  /** Org-membership count. Drives both the table column and the
   * orphan flag. Workspace memberships are not summed here — the
   * detail endpoint provides the full graph. */
  orgMembershipCount: number
}

/** Filter primitives accepted by `listUsers`. URL params are the
 * contract — every primitive maps 1:1 to a query param. v1 UI
 * surfaces a SUBSET; backend supports the full set from day one so
 * adding a filter control later doesn't require a backend change. */
export interface AdminUserListFilter {
  /** Case-insensitive substring match against email AND name. */
  search?: string
  /** Limit to users with a membership in this org. */
  orgId?: string
  /** Limit to users with a direct workspace membership here.
   * Implicit org-Owner reach is NOT considered — this filter is
   * about explicit grants in the membership collection, matching
   * how the workspace-members UI thinks about membership. */
  workspaceId?: string
  /** Limit to users holding this role on at least one workspace
   * membership (when paired with workspaceId) or on at least one
   * org membership (when paired with orgId). Without either, the
   * filter matches any membership of the role on any tenant. */
  role?: string
  /** Latest sign-in must be strictly before this date. Pass an ISO
   * string from the route layer; the repo accepts a Date. */
  signedInBefore?: Date
  /** Latest sign-in must be at or after this date. */
  signedInAfter?: Date
  /** Limit to users with an `accounts` row for this providerId
   * (`google`, `github`, etc.). Email+password accounts emit the
   * provider id `credential` in Better Auth's schema — the v1 UI
   * normalizes that to "Email/password" for display. */
  provider?: string
  /** When `true`, return only users with zero org memberships.
   * When `false`, return only users with at least one. When
   * undefined, no orphan filter. */
  orphan?: boolean
  /** When `true`, return only users with at least one session
   * recorded; when `false`, only users with no sessions at all
   * ("never signed in"). When undefined, no sign-in-presence
   * filter. Applied server-side because a client-side post-filter
   * would mis-paginate when matching rows fall outside the current
   * page. */
  signedIn?: boolean
}

export interface AdminUserListOptions {
  /** Default 100; clamped at 1000 at the route layer. */
  limit?: number
  /** Default 0. */
  offset?: number
}

/** Paginated list response. `total` is intentionally absent — the
 * Users collection grows unboundedly per active user and a `count`
 * with arbitrary filters would dominate the request budget at scale.
 * The UI uses `rows.length < limit` to detect end-of-feed, same
 * pattern as `/api/admin/audit`. */
export interface AdminUserListResult {
  rows: AdminUserListRow[]
  limit: number
  offset: number
}

/** Detail view — every org + workspace the user belongs to, with
 * role. v1 has no action affordances (suspend / force-logout /
 * impersonate land in Tier 2). */
export interface AdminUserOrgMembership {
  orgId: string
  orgName: string
  role: string
}

export interface AdminUserWorkspaceMembership {
  workspaceId: string
  workspaceName: string
  orgId: string
  orgName: string
  role: string
  /** `'direct'` for user-grant rows, `'team'` for team-mediated
   * grants. Both surface in the detail view so the operator sees
   * the full reach. */
  grantedOrigin: 'direct' | 'team'
}

export interface AdminUserDetail {
  id: string
  email: string
  name?: string
  emailVerified?: boolean
  createdAt?: string
  lastSignInAt: string | null
  providers: string[]
  /** Always false in v1 — suspension is Tier 2. Field is present in
   * the wire shape so the frontend doesn't need a schema change when
   * Tier 2 lands. */
  suspended: boolean
  isSuperadmin: boolean
  orgs: AdminUserOrgMembership[]
  workspaces: AdminUserWorkspaceMembership[]
}

// ── Internals ────────────────────────────────────────────────────────

function db() {
  const handle = mongoose.connection.db
  if (!handle) {
    throw new Error(
      '[adminUserRepository] mongoose.connection.db is undefined; ensure connectDB() resolved first.',
    )
  }
  return handle
}

const usersColl = () => db().collection('users')
const sessionsColl = () => db().collection('sessions')
const accountsColl = () => db().collection('accounts')
const membersColl = () => db().collection('members')
// Personal access tokens — Better Auth's api-key plugin stores them
// here (same collection `infrastructure/auth/middleware` probes by
// hashed token). Keyed on `userId`; deleted with the user.
const apiKeysColl = () => db().collection('apikeys')

/** Better Auth stores 24-hex `_id` as `ObjectId`, but some seeded /
 * bootstrap rows use string ids. Match BOTH shapes when the input
 * looks like a 24-char hex string. Same coercion rule as
 * `orgRepository.asId`. */
function asUserId(id: string): mongoose.Types.ObjectId | string {
  return /^[a-f0-9]{24}$/i.test(id) ? new mongoose.Types.ObjectId(id) : id
}

/** The id shapes Better Auth may have persisted for a user — the bare
 * string PLUS, for 24-hex ids, the `ObjectId` form. Used in a `$in`
 * match so user-keyed rows are found regardless of which shape is on
 * disk. Same both-shapes rule as `buildOrgMembershipsMap`; pulled out
 * as a helper because the orphan re-check in `deleteOrphanUser` MUST
 * NOT under-count memberships (an under-count would let a non-orphan
 * be deleted). */
function userIdShapes(id: string): Array<mongoose.Types.ObjectId | string> {
  const shapes: Array<mongoose.Types.ObjectId | string> = [id]
  if (/^[a-f0-9]{24}$/i.test(id)) shapes.push(new mongoose.Types.ObjectId(id))
  return shapes
}

/** Escape an email/search substring for safe regex use — same shape
 * as `userLookups.resolveUserIdsByEmail`. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Build a `{userId → lastSignInAt}` map for a given set of user ids.
 * Aggregates over `sessions` taking `max(createdAt)` per user.
 *
 * Better Auth stores `sessions.userId` as an ObjectId for 24-hex ids
 * (like `members` / `accounts`), NOT a string — so the `$match` uses
 * `userIdShapes` to match BOTH forms. A string-only `$in` silently
 * matched nothing and every user showed "Never". The group key
 * is normalized with `$toString` so string- and ObjectId-keyed rows for
 * the same user collapse into one true-max group rather than two groups
 * that would race in the map below (last-writer-wins). A user with no
 * session rows legitimately returns no entry — callers treat absence as
 * "never signed in." */
async function buildLastSignInMap(
  userIds: readonly string[],
): Promise<Map<string, Date>> {
  if (userIds.length === 0) return new Map()
  const docs = (await sessionsColl()
    .aggregate(
      [
        { $match: { userId: { $in: userIds.flatMap(userIdShapes) } } },
        { $group: { _id: { $toString: '$userId' }, last: { $max: '$createdAt' } } },
      ],
      { allowDiskUse: false },
    )
    .toArray()) as Array<{ _id: string; last: Date }>
  const out = new Map<string, Date>()
  for (const d of docs) {
    if (d.last instanceof Date) out.set(String(d._id), d.last)
  }
  return out
}

/** Build a `{userId → string[]}` providers map for a given set of
 * user ids. Better Auth's `accounts` schema stores one row per
 * (user, providerId) pair — email+password accounts surface as the
 * provider id `credential`.
 *
 * `accounts.userId` is an ObjectId for 24-hex ids (same as `sessions` /
 * `members`), so the match uses `userIdShapes` to hit BOTH forms — a
 * string-only `$in` returned nothing and every user's providers came
 * back empty. The loop re-keys on `String(d.userId)`, so map
 * keys stay string regardless of the stored shape. */
async function buildProvidersMap(
  userIds: readonly string[],
): Promise<Map<string, string[]>> {
  if (userIds.length === 0) return new Map()
  const docs = (await accountsColl()
    .find(
      { userId: { $in: userIds.flatMap(userIdShapes) } } as never,
      { projection: { userId: 1, providerId: 1 } },
    )
    .toArray()) as unknown as Array<{ userId: unknown; providerId: string }>
  const out = new Map<string, string[]>()
  for (const d of docs) {
    const uid = String(d.userId)
    const list = out.get(uid) ?? []
    if (!list.includes(d.providerId)) list.push(d.providerId)
    out.set(uid, list)
  }
  return out
}

/** Build a `{userId → memberRows[]}` map from the `members` collection
 * for the given user ids. The returned shape is what we need to derive
 * both the org-membership count AND the primaryOrg pick in one pass. */
async function buildOrgMembershipsMap(
  userIds: readonly string[],
): Promise<Map<string, Array<{ organizationId: string; role: string }>>> {
  if (userIds.length === 0) return new Map()
  // Better Auth stores `members.userId` as ObjectId for 24-hex ids,
  // string otherwise. Pass BOTH shapes to `$in` so the lookup hits
  // whichever value is on disk.
  const idShapes: Array<mongoose.Types.ObjectId | string> = []
  for (const id of userIds) {
    idShapes.push(id)
    if (/^[a-f0-9]{24}$/i.test(id)) {
      idShapes.push(new mongoose.Types.ObjectId(id))
    }
  }
  const docs = (await membersColl()
    .find(
      { userId: { $in: idShapes } } as never,
      { projection: { userId: 1, organizationId: 1, role: 1 } },
    )
    .toArray()) as unknown as Array<{
    userId: unknown
    organizationId: unknown
    role: string
  }>
  const out = new Map<string, Array<{ organizationId: string; role: string }>>()
  for (const d of docs) {
    const uid = String(d.userId)
    const list = out.get(uid) ?? []
    list.push({ organizationId: String(d.organizationId), role: d.role })
    out.set(uid, list)
  }
  return out
}

// ── Public — list ────────────────────────────────────────────────────

/** List users matching the filter, with per-row enrichment for the
 * directory table. Cross-org by design — this is the superadmin
 * surface and intentionally not workspace-scoped (see header).
 *
 * Strategy:
 *
 *   1. Resolve filter primitives that require a join to the
 *      `members` / `workspaceMemberships` / `accounts` collections
 *      to a SET of candidate user ids. The set is intersected as
 *      filters are applied so we never widen back later.
 *   2. Query `users` with the user-doc-local predicates (search on
 *      email/name) AND `_id ∈ candidateSet` when the candidate set
 *      was constrained by a join.
 *   3. Sort + paginate the result.
 *   4. Batch-enrich the page with lastSignInAt, providers, and
 *      org-membership rows (for the count + primaryOrg pick).
 *
 * This is a multi-collection query — Mongo can't do a JOIN. The
 * candidate-set narrowing pattern keeps the user-collection query
 * selective without per-row N+1 lookups.
 *
 * `signedInBefore` / `signedInAfter` participate in the candidate
 * set: the `sessions` aggregation produces `{userId, max(createdAt)}`
 * and we filter by the date predicate there so the user-collection
 * query stays cheap.
 *
 * Sort: `createdAt` descending (newest sign-ups first). Stable secondary
 * key on `_id` so pagination doesn't drift across requests with
 * same-createdAt rows. */
export async function listUsers(
  filter: AdminUserListFilter,
  options: AdminUserListOptions = {},
): Promise<AdminUserListResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 100, 1000))
  const offset = Math.max(0, options.offset ?? 0)

  // ── Stage 1: candidate-set narrowing ────────────────────────────────
  // `null` means "no narrowing applied yet by this filter axis";
  // `Set<string>` means "must be in this set." We intersect as we go.
  let candidateIds: Set<string> | null = null

  if (filter.orgId !== undefined) {
    const memberRows = (await membersColl()
      .find(
        {
          organizationId: /^[a-f0-9]{24}$/i.test(filter.orgId)
            ? new mongoose.Types.ObjectId(filter.orgId)
            : filter.orgId,
          ...(filter.role !== undefined && !filter.workspaceId
            ? { role: filter.role }
            : {}),
        } as never,
        { projection: { userId: 1 } },
      )
      .toArray()) as unknown as Array<{ userId: unknown }>
    candidateIds = new Set(memberRows.map((r) => String(r.userId)))
  }

  if (filter.workspaceId !== undefined) {
    // Workspace membership uses the `workspaceMemberships` Mongoose
    // model, owned by `domain/workspaces/memberships`. The repo speaks
    // string ids so no ObjectId coercion is needed.
    const { WorkspaceMembership } = await import(
      '@server/db/models/WorkspaceMembership.js'
    )
    const docs = await WorkspaceMembership.find(
      {
        workspaceId: filter.workspaceId,
        subjectType: 'user',
        // `filter.role` is a runtime string queried against the enum-typed
        // `role` field; cast for Mongoose 9.7's stricter filter typing.
        ...(filter.role !== undefined ? { role: filter.role as WorkspaceRole } : {}),
      },
      { subjectId: 1 },
    ).lean<Array<{ subjectId: string }>>()
    const ids = new Set(docs.map((d) => d.subjectId))
    candidateIds = candidateIds === null ? ids : intersect(candidateIds, ids)
  }

  if (filter.role !== undefined && filter.orgId === undefined && filter.workspaceId === undefined) {
    // Role filter without an org/workspace context — match the role
    // across BOTH the `members` collection and `workspaceMemberships`.
    // Either match qualifies the user.
    const memberRows = (await membersColl()
      .find({ role: filter.role } as never, { projection: { userId: 1 } })
      .toArray()) as unknown as Array<{ userId: unknown }>
    const { WorkspaceMembership } = await import(
      '@server/db/models/WorkspaceMembership.js'
    )
    const wsDocs = await WorkspaceMembership.find(
      { subjectType: 'user', role: filter.role as WorkspaceRole },
      { subjectId: 1 },
    ).lean<Array<{ subjectId: string }>>()
    const ids = new Set<string>()
    for (const r of memberRows) ids.add(String(r.userId))
    for (const d of wsDocs) ids.add(d.subjectId)
    candidateIds = candidateIds === null ? ids : intersect(candidateIds, ids)
  }

  if (filter.provider !== undefined) {
    const docs = (await accountsColl()
      .find(
        { providerId: filter.provider } as never,
        { projection: { userId: 1 } },
      )
      .toArray()) as unknown as Array<{ userId: unknown }>
    const ids = new Set(docs.map((r) => String(r.userId)))
    candidateIds = candidateIds === null ? ids : intersect(candidateIds, ids)
  }

  if (filter.signedInBefore !== undefined || filter.signedInAfter !== undefined) {
    const groupStage = {
      // Normalize the group key so mixed string/ObjectId session rows for
      // one user collapse to a single true-max group.
      $group: { _id: { $toString: '$userId' }, last: { $max: '$createdAt' } },
    }
    const matchStage: Record<string, unknown> = {}
    if (filter.signedInBefore) {
      matchStage.last = { ...(matchStage.last as object | undefined), $lt: filter.signedInBefore }
    }
    if (filter.signedInAfter) {
      matchStage.last = { ...(matchStage.last as object | undefined), $gte: filter.signedInAfter }
    }
    const docs = (await sessionsColl()
      .aggregate([groupStage, { $match: matchStage }])
      .toArray()) as Array<{ _id: string }>
    const ids = new Set(docs.map((d) => String(d._id)))
    candidateIds = candidateIds === null ? ids : intersect(candidateIds, ids)
  }

  // Exclusion-set narrowing. Orphan-true and signedIn-false are both
  // "users NOT in some set" predicates; we collect the exclusion sets
  // here and apply them as `_id $nin` at the user-query stage rather
  // than enumerating every user id up front. Earlier the orphan-true
  // branch loaded every user doc just to compute the anti-join,
  // turning a paginated request into an unbounded collection scan.
  let exclusionIds: Set<string> | null = null

  if (filter.orphan === true) {
    // Orphan = zero org memberships. The exclusion set is "every
    // user id with at least one membership row."
    const docs = (await membersColl()
      .find({} as never, { projection: { userId: 1 } })
      .toArray()) as unknown as Array<{ userId: unknown }>
    exclusionIds = new Set(docs.map((r) => String(r.userId)))
  } else if (filter.orphan === false) {
    // Inverse: must be IN the with-membership set — same shape as a
    // regular candidate-set intersection.
    const docs = (await membersColl()
      .find({} as never, { projection: { userId: 1 } })
      .toArray()) as unknown as Array<{ userId: unknown }>
    const ids = new Set(docs.map((r) => String(r.userId)))
    candidateIds = candidateIds === null ? ids : intersect(candidateIds, ids)
  }

  if (filter.signedIn === true) {
    // Must have at least one session. Aggregate the distinct user
    // ids in `sessions` and intersect with the candidate set.
    const docs = (await sessionsColl()
      .aggregate([{ $group: { _id: { $toString: '$userId' } } }])
      .toArray()) as Array<{ _id: string }>
    const ids = new Set(docs.map((d) => String(d._id)))
    candidateIds = candidateIds === null ? ids : intersect(candidateIds, ids)
  } else if (filter.signedIn === false) {
    // Must have ZERO sessions. Server-side primitive for the
    // "Never signed in" UX preset —
    // replaces the prior client-side post-filter that mis-paginated
    // when matching rows fell outside the current page.
    const docs = (await sessionsColl()
      .aggregate([{ $group: { _id: { $toString: '$userId' } } }])
      .toArray()) as Array<{ _id: string }>
    const withSession = new Set(docs.map((d) => String(d._id)))
    if (exclusionIds === null) {
      exclusionIds = withSession
    } else {
      for (const id of withSession) exclusionIds.add(id)
    }
  }

  // ── Stage 2: build the user-doc query ───────────────────────────────
  const userFilter: Record<string, unknown> = {}
  if (filter.search !== undefined && filter.search.trim().length > 0) {
    const esc = escapeRegex(filter.search.trim())
    userFilter.$or = [
      { email: { $regex: esc, $options: 'i' } },
      { name: { $regex: esc, $options: 'i' } },
    ]
  }
  if (candidateIds !== null) {
    if (candidateIds.size === 0) {
      // Empty candidate set after intersection — short-circuit.
      return { rows: [], limit, offset }
    }
    // Pass both ObjectId-coerced and raw-string ids so the lookup
    // matches whichever shape Better Auth's adapter wrote.
    const idShapes: Array<mongoose.Types.ObjectId | string> = []
    for (const id of candidateIds) {
      idShapes.push(id)
      if (/^[a-f0-9]{24}$/i.test(id)) idShapes.push(new mongoose.Types.ObjectId(id))
    }
    userFilter._id = { $in: idShapes }
  }
  if (exclusionIds !== null && exclusionIds.size > 0) {
    // Apply orphan-true / signedIn-false as `_id $nin` at query
    // time rather than enumerating every user id up front. Cost
    // stays bounded to (exclusion-set size + page size) instead of
    // O(all users).
    const ninShapes: Array<mongoose.Types.ObjectId | string> = []
    for (const id of exclusionIds) {
      ninShapes.push(id)
      if (/^[a-f0-9]{24}$/i.test(id)) ninShapes.push(new mongoose.Types.ObjectId(id))
    }
    const existing = userFilter._id as { $in?: unknown[] } | undefined
    userFilter._id = existing && existing.$in
      ? { ...existing, $nin: ninShapes }
      : { $nin: ninShapes }
  }

  // ── Stage 3: query + paginate ───────────────────────────────────────
  const userDocs = (await usersColl()
    .find(userFilter as never, {
      projection: {
        _id: 1,
        email: 1,
        name: 1,
        emailVerified: 1,
        createdAt: 1,
      },
    })
    .sort({ createdAt: -1, _id: 1 })
    .skip(offset)
    .limit(limit)
    .toArray()) as Array<{
    _id: unknown
    email: string
    name?: string
    emailVerified?: boolean
    createdAt?: Date
  }>

  if (userDocs.length === 0) {
    return { rows: [], limit, offset }
  }

  // ── Stage 4: batch enrichment for the page ──────────────────────────
  const pageIds = userDocs.map((d) => String(d._id))
  const [lastSignInMap, providersMap, orgMemberships] = await Promise.all([
    buildLastSignInMap(pageIds),
    buildProvidersMap(pageIds),
    buildOrgMembershipsMap(pageIds),
  ])

  // Resolve the org-name for the primaryOrg pick. Includes soft-
  // deleted orgs so a user whose only org was deleted still surfaces
  // a recognizable name in the table.
  const distinctOrgIds = new Set<string>()
  for (const list of orgMemberships.values()) {
    for (const m of list) distinctOrgIds.add(m.organizationId)
  }
  const orgDocs = await getOrgsByIdsIncludingDeleted(Array.from(distinctOrgIds))
  const orgNameById = new Map<string, string>()
  for (const o of orgDocs) orgNameById.set(o._id, o.name)

  const rows: AdminUserListRow[] = userDocs.map((u) => {
    const id = String(u._id)
    const memberships = orgMemberships.get(id) ?? []
    const lastSignIn = lastSignInMap.get(id) ?? null

    // Primary-org pick: alphabetically-first by org name, deterministic
    // and doesn't presuppose a "default" semantics that doesn't exist
    // in the data. Falls back to org id when the name is missing.
    let primaryOrg: { id: string; name: string } | null = null
    if (memberships.length > 0) {
      const candidates = memberships.map((m) => ({
        id: m.organizationId,
        name: orgNameById.get(m.organizationId) ?? m.organizationId,
      }))
      candidates.sort((a, b) => a.name.localeCompare(b.name))
      primaryOrg = candidates[0] ?? null
    }

    return {
      id,
      email: u.email,
      name: u.name,
      emailVerified: u.emailVerified,
      createdAt: u.createdAt instanceof Date ? u.createdAt.toISOString() : undefined,
      lastSignInAt: lastSignIn ? lastSignIn.toISOString() : null,
      providers: providersMap.get(id) ?? [],
      isOrphan: memberships.length === 0,
      primaryOrg,
      orgMembershipCount: memberships.length,
    }
  })

  return { rows, limit, offset }
}

// ── Public — detail ──────────────────────────────────────────────────

/** Resolve the full membership graph for a single user. Returns null
 * when the user id doesn't exist (route translates to 404).
 *
 * Five batch lookups: User doc, last session, accounts (providers),
 * org memberships (with role per org), workspace memberships (with
 * role per workspace). The org / workspace lookups go through the
 * domain repos so soft-deleted entities surface with their historical
 * names — an operator investigating "what did this user have access
 * to" needs to see the name of an org/workspace deleted last week, not
 * a bare id. */
export async function getUserDetail(userId: string): Promise<AdminUserDetail | null> {
  const userDoc = (await usersColl().findOne(
    { _id: asUserId(userId) } as never,
    {
      projection: {
        _id: 1,
        email: 1,
        name: 1,
        emailVerified: 1,
        createdAt: 1,
        isSuperadmin: 1,
      },
    },
  )) as
    | {
        _id: unknown
        email: string
        name?: string
        emailVerified?: boolean
        createdAt?: Date
        isSuperadmin?: boolean
      }
    | null

  if (!userDoc) return null

  const resolvedId = String(userDoc._id)

  // Org memberships — read the members collection directly so soft-
  // deleted orgs are included. `listOrgsForUser` filters with
  // `deletedAt: { $exists: false }` (active orgs only) which is the
  // right shape for the user's own workspace switcher but the WRONG
  // shape for an admin investigation surface: losing access history
  // for a deleted org defeats the page's documented purpose ("see
  // what access this user used to have").
  const memberRows = (await membersColl()
    .find(
      { userId: asUserId(resolvedId) } as never,
      { projection: { organizationId: 1, role: 1 } },
    )
    .toArray()) as unknown as Array<{
    organizationId: unknown
    role: string
  }>
  const orgMembershipPairs = memberRows.map((m) => ({
    orgId: String(m.organizationId),
    role: m.role,
  }))

  // Workspace memberships — through `domain/workspaces/memberships`.
  // Returns only direct user grants (not team-mediated); the v1
  // detail view surfaces direct grants only. Team-mediated reach
  // will land alongside the team-grants surface later.
  const directWorkspaceMemberships = await listDirectMembershipsForUser(resolvedId)
  const workspaceIds = directWorkspaceMemberships.map((m) => m.workspaceId)
  const workspaceDocs = await findWorkspacesByIds(workspaceIds)
  const workspaceById = new Map<string, { id: string; name: string; orgId: string }>()
  for (const w of workspaceDocs) {
    workspaceById.set(w._id, { id: w._id, name: w.name, orgId: w.orgId })
  }

  // Resolve org names for BOTH org memberships AND the workspaces'
  // parent orgs — soft-deleted included so the investigation surface
  // stays accurate post-org-delete.
  const allOrgIdsToResolve = new Set<string>()
  for (const p of orgMembershipPairs) allOrgIdsToResolve.add(p.orgId)
  for (const w of workspaceById.values()) allOrgIdsToResolve.add(w.orgId)
  const orgDocs = await getOrgsByIdsIncludingDeleted(
    Array.from(allOrgIdsToResolve),
  )
  const orgNameById = new Map<string, string>()
  for (const o of orgDocs) orgNameById.set(o._id, o.name)

  const [lastSignInMap, providersMap] = await Promise.all([
    buildLastSignInMap([resolvedId]),
    buildProvidersMap([resolvedId]),
  ])

  return {
    id: resolvedId,
    email: userDoc.email,
    name: userDoc.name,
    emailVerified: userDoc.emailVerified,
    createdAt:
      userDoc.createdAt instanceof Date
        ? userDoc.createdAt.toISOString()
        : undefined,
    lastSignInAt:
      lastSignInMap.get(resolvedId)?.toISOString() ?? null,
    providers: providersMap.get(resolvedId) ?? [],
    suspended: false, // Tier 2 — schema-stable placeholder.
    isSuperadmin: userDoc.isSuperadmin === true,
    // Fall back to bare id when the org row is missing entirely
    // (hard-deleted org or pathological state). Soft-deleted orgs
    // still resolve via `getOrgsByIdsIncludingDeleted`.
    orgs: orgMembershipPairs.map((p) => ({
      orgId: p.orgId,
      orgName: orgNameById.get(p.orgId) ?? p.orgId,
      role: p.role,
    })),
    workspaces: directWorkspaceMemberships
      .map((m): AdminUserWorkspaceMembership | null => {
        const w = workspaceById.get(m.workspaceId)
        if (!w) return null
        return {
          workspaceId: w.id,
          workspaceName: w.name,
          orgId: w.orgId,
          orgName: orgNameById.get(w.orgId) ?? w.orgId,
          role: m.role,
          grantedOrigin: 'direct',
        }
      })
      .filter((m): m is AdminUserWorkspaceMembership => m !== null),
  }
}

// ── Public — Tier-2 write: delete an orphan user ──────────────────────

/** Thrown when the target id doesn't resolve to a User row. Route maps
 * to 404. */
export class UserNotFoundError extends Error {
  constructor(userId: string) {
    super(`No user found with id '${userId}'`)
    this.name = 'UserNotFoundError'
  }
}

/** Thrown when the target still belongs to ≥1 organization — the
 * orphan-only delete path refuses to touch them. Route maps to 409.
 * This is the load-bearing safety gate: the server, not the UI, is the
 * authority on orphan status. */
export class UserNotOrphanError extends Error {
  readonly orgCount: number
  constructor(userId: string, orgCount: number) {
    super(
      `User '${userId}' belongs to ${orgCount} organization(s); only orphan users (zero org memberships) can be deleted here`,
    )
    this.name = 'UserNotOrphanError'
    this.orgCount = orgCount
  }
}

/** Thrown when the target holds a superadmin grant — the grant must be
 * revoked first, so a platform operator can't be deleted out from
 * under the admin tier by accident. Route maps to 409. */
export class UserIsSuperadminError extends Error {
  constructor(userId: string) {
    super(`User '${userId}' holds a superadmin grant; revoke it before deleting the user`)
    this.name = 'UserIsSuperadminError'
  }
}

export interface DeleteOrphanUserResult {
  /** Self-contained snapshot of the deleted user for the audit row's
   * before-state — survives the row's own deletion so an investigator
   * never has to join back to a row that no longer exists. */
  before: { email: string; createdAt?: string; providers: string[] }
  /** Per-collection deleted-row counts, surfaced as the audit row's
   * after-state so the row records exactly what was removed. */
  deletedCounts: Record<string, number>
}

/**
 * Hard-delete an orphan user (zero org memberships) and the rows that
 * are theirs alone: their auth identity (`users`, `accounts`,
 * `sessions`, `apikeys`) and user-only config (`notificationPreferences`).
 *
 * **Invariants enforced here (defense in depth — the route pre-flights
 * the same checks for clean status codes, but this is the authority):**
 *   - Orphan: re-counts `members` rows (BOTH id shapes via
 *     `userIdShapes`, so we never under-count and delete a non-orphan).
 *     Throws `UserNotOrphanError` if any exist.
 *   - Not a superadmin: authoritative grant-collection check via
 *     `isSuperadminUser` (not the projected user-doc flag). Throws
 *     `UserIsSuperadminError` if granted.
 *
 * **What is preserved, deliberately:** the audit log (deleting an
 * actor's history would defeat it), plus any created-by provenance on
 * other entities. An orphan never participated in a workspace/team, so
 * those grant rows are already zero (the org-removal cascade clears
 * them on the way to orphan-hood) and aren't touched here.
 *
 * **Ordering:** satellites first, the `users` row LAST. A mid-cascade
 * failure therefore leaves the user resolvable and the whole operation
 * safe to retry — re-deleting already-gone satellite rows is a no-op,
 * so the function is idempotent. (Mongo multi-doc transactions need a
 * replica set, which dev/self-host single-node deployments don't
 * guarantee; idempotent ordering is the portable safety property.)
 *
 * The first Tier-2 write on the Users admin surface.
 */
export async function deleteOrphanUser(
  userId: string,
): Promise<DeleteOrphanUserResult> {
  const userDoc = (await usersColl().findOne(
    { _id: asUserId(userId) } as never,
    { projection: { _id: 1, email: 1, createdAt: 1 } },
  )) as { _id: unknown; email: string; createdAt?: Date } | null
  if (!userDoc) throw new UserNotFoundError(userId)
  const resolvedId = String(userDoc._id)
  const idShapes = userIdShapes(resolvedId)

  // Orphan re-check — the authoritative gate. Match both id shapes so
  // a non-orphan is never mistaken for an orphan and deleted.
  const orgCount = await membersColl().countDocuments({
    userId: { $in: idShapes },
  } as never)
  if (orgCount > 0) throw new UserNotOrphanError(resolvedId, orgCount)

  // Superadmin guard — authoritative grant-collection check.
  if (await isSuperadminUser(resolvedId)) {
    throw new UserIsSuperadminError(resolvedId)
  }

  // Before-snapshot for the audit row (must be read before deletion).
  const providers = (await buildProvidersMap([resolvedId])).get(resolvedId) ?? []
  const before = {
    email: userDoc.email,
    createdAt:
      userDoc.createdAt instanceof Date ? userDoc.createdAt.toISOString() : undefined,
    providers,
  }

  // Cascade — satellites first, `users` last (see docstring).
  const deletedCounts: Record<string, number> = {}
  deletedCounts.sessions =
    (await sessionsColl().deleteMany({ userId: { $in: idShapes } } as never)).deletedCount ?? 0
  deletedCounts.accounts =
    (await accountsColl().deleteMany({ userId: { $in: idShapes } } as never)).deletedCount ?? 0
  deletedCounts.apiKeys =
    (await apiKeysColl().deleteMany({ userId: { $in: idShapes } } as never)).deletedCount ?? 0
  deletedCounts.notificationPreferences =
    (await NotificationPreference.deleteMany({ userId: resolvedId })).deletedCount ?? 0
  deletedCounts.user =
    (await usersColl().deleteOne({ _id: asUserId(resolvedId) } as never)).deletedCount ?? 0

  return { before, deletedCounts }
}

/**
 * Account-lifecycle writes for the self-service "delete my account" flow
 * — kept here, beside `deleteOrphanUser`, so the fragile
 * Better-Auth id-shape handling (`asUserId` / `userIdShapes`) is reused
 * rather than duplicated. Field-presence soft delete mirroring
 * `domain/orgs`: an active user has NO `deletedAt`; a scheduled-for-
 * deletion user has `deletedAt: Date`. The hard delete rides the existing
 * `deleteOrphanUser` after the recovery window; the sign-in
 * guard (betterAuth) rejects a user whose `deletedAt` is set.
 */

/**
 * Mark the user scheduled for deletion and revoke every session so the
 * account is signed out immediately. Idempotent: the `$exists: false`
 * guard means a re-run does NOT reset the 30-day clock. Returns the
 * authoritative `deletedAt` (the original one if already scheduled).
 */
export async function softDeleteUser(userId: string): Promise<Date> {
  const now = new Date()
  await usersColl().updateOne(
    { _id: asUserId(userId), deletedAt: { $exists: false } } as never,
    { $set: { deletedAt: now } },
  )
  // Revoke sessions AND API keys — otherwise a scheduled-for-deletion
  // account could keep making authenticated requests with an existing
  // token (API keys authenticate through `requireSession`), contradicting
  // the "sessions and API tokens are removed immediately" copy and
  // weakening the deletion guarantee. API keys are not restored on
  // recovery — the user regenerates them.
  await sessionsColl().deleteMany({ userId: { $in: userIdShapes(userId) } } as never)
  await apiKeysColl().deleteMany({ userId: { $in: userIdShapes(userId) } } as never)
  const doc = (await usersColl().findOne(
    { _id: asUserId(userId) } as never,
    { projection: { deletedAt: 1 } },
  )) as { deletedAt?: Date } | null
  return doc?.deletedAt ?? now
}

/**
 * Cancel a pending deletion — clears `deletedAt`, returning the user to
 * active. The org side (owned orgs) is restored by the caller
 * (`application/provisioning`'s `recoverAccount`).
 */
export async function restoreUser(userId: string): Promise<void> {
  await usersColl().updateOne(
    { _id: asUserId(userId) } as never,
    { $unset: { deletedAt: '' } },
  )
}

/**
 * True when the user is scheduled for deletion. The sign-in guard uses
 * this to block login (and offer recovery) during the 30-day hold.
 */
export async function isUserSoftDeleted(userId: string): Promise<boolean> {
  const doc = await usersColl().findOne(
    { _id: asUserId(userId), deletedAt: { $exists: true } } as never,
    { projection: { _id: 1 } },
  )
  return doc != null
}

/**
 * The scheduled-for-deletion timestamp, or null when active. Lets the
 * identity read surface a "recoverable until" countdown for the restore
 * prompt in a single round-trip.
 */
export async function getUserDeletedAt(userId: string): Promise<Date | null> {
  const doc = (await usersColl().findOne(
    { _id: asUserId(userId) } as never,
    { projection: { deletedAt: 1 } },
  )) as { deletedAt?: Date } | null
  return doc?.deletedAt ?? null
}

/**
 * User ids whose account-deletion hold has expired — `deletedAt` is a
 * Date older than the recovery window. The hard-delete sweep
 * purges each via `deleteOrphanUser` once their orgs are gone.
 * `$type: 'date'` (not `$ne: null`) so active users — which have no
 * `deletedAt` field at all — are never matched. Mirrors
 * `listOrgsPastRecoveryWindow`.
 */
export async function listUsersPastRecoveryWindow(): Promise<string[]> {
  const cutoff = new Date(Date.now() - RECOVERY_WINDOW_MS)
  const rows = await usersColl()
    .find({ deletedAt: { $type: 'date', $lte: cutoff } } as never, {
      projection: { _id: 1 },
    })
    .toArray()
  return rows.map((r) => String((r as { _id: unknown })._id))
}

// ── Internals ────────────────────────────────────────────────────────

function intersect(a: Set<string>, b: Set<string>): Set<string> {
  const out = new Set<string>()
  for (const id of a) if (b.has(id)) out.add(id)
  return out
}
