/**
 * /api/admin/users — global Users admin surface.
 *
 * Endpoints:
 *
 *   - `GET    /api/admin/users` — paginated cross-tenant Users
 *     directory. Filter primitives in URL params: `search`, `orgId`,
 *     `workspaceId`, `role`, `signedInBefore`, `signedInAfter`,
 *     `provider`, `orphan`, `signedIn`. Pagination via `limit` (default 100,
 *     max 1000) and `offset`. Response carries `{ rows, limit, offset }`
 *     — `total` is intentionally absent (the Users collection grows
 *     unboundedly; a `count` with arbitrary filters would dominate
 *     the request budget). The UI uses `rows.length < limit` to
 *     detect end-of-feed, same pattern as `/api/admin/audit`.
 *
 *   - `GET    /api/admin/users/:userId` — full membership graph for
 *     a single user. Returns the user's profile fields, every org
 *     they belong to with role, and every workspace they directly
 *     belong to with role. Suspension is always `false` in v1
 *     (Tier 2). 404 when no user matches.
 *
 *   - `DELETE /api/admin/users/:userId` — hard-delete an ORPHAN user
 *     (zero org memberships). The first Tier-2 write here.
 *     Refuses (no audit row) when the target has org memberships
 *     (409), holds a superadmin grant (409), is the caller (403), or
 *     doesn't exist (404). Success writes a `user.deleted` audit row.
 *
 * Both endpoints sit behind `requireSession` + `requireSuperadmin`
 * and are **audited via `auditedAction`** — even reads.
 *
 *   **Why audit-on-read.** Cross-tenant visibility is a privileged
 *   operation. Operators looking at "who has access to what" before
 *   acting on a user-related ticket leaves a real footprint:
 *   `user.detail_viewed` and `user.list_viewed` are the load-bearing
 *   audit signals that "an operator did look up this user before
 *   the subsequent suspend / impersonate / grant / revoke action."
 *   The audit reader's own no-audit-on-read rule (in
 *   `routes/admin/audit.ts`) is the OPPOSITE of this contract — it
 *   would recurse on its own reads. The Users surface does not have
 *   that recursion (it never queries `auditEvents`), so audit-on-read
 *   is safe and required.
 *
 * Cross-org isolation deliberately does NOT apply here — this is the
 * superadmin surface, and surfacing users from every org is the
 * feature, not a leak. CLAUDE.md's workspace-scoping default carves
 * the User collection out by design (see `domain/users/` header).
 *
 * v1 UI exposes a subset of the filter primitives the backend
 * accepts (search + orphan + provider + sign-in recency). The
 * remainder (`orgId`, `workspaceId`, `role`) are URL-param-only
 * for now — deep-link-able from an external dashboard or directly
 * pasted by an operator. Adding controls later doesn't require a
 * backend change.
 *
 * Why a sibling under `routes/admin/`: trust boundary. The directory
 * groups routes by gate (CLAUDE.md §"routes/admin/"); every file
 * inside is "this lives behind the admin-tier gate." Cross-tenant
 * user reads are by definition a superadmin-tier operation.
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  listUsers,
  getUserDetail,
  deleteOrphanUser,
  UserNotFoundError,
  UserNotOrphanError,
  UserIsSuperadminError,
  type AdminUserListFilter,
} from '@server/domain/users/index.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

/** Sentinel `targetId` for the list-view audit row. The action is
 * `user.list_viewed`; per-row context is unhelpful (the audit row
 * for a list view spans many users by definition) so a stable
 * `'list'` sentinel keeps the row queryable by action without
 * polluting the per-user targetId space. The filter shape lives in
 * `meta` so investigators can reconstruct what was being looked
 * for. Mirrors the `superadmin.access` row's `targetType: 'route'`
 * shape — a stable id stand-in for a non-entity event. */
const LIST_TARGET_ID = 'list'

// ── Helpers (param parsing) ─────────────────────────────────────────

function readString(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Strict ISO 8601 pattern, same shape as `routes/admin/audit.ts`.
 * `new Date(...)` alone accepts many non-ISO inputs which would
 * silently coerce into "no filter" — reject explicitly. */
const ISO_8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/

function parseDateParam(
  raw: unknown,
  field: string,
): { ok: true; value: Date | undefined } | { ok: false; error: string } {
  const s = readString(raw)
  if (s === undefined) return { ok: true, value: undefined }
  if (!ISO_8601_PATTERN.test(s)) {
    return { ok: false, error: `${field} must be an ISO 8601 date string` }
  }
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) {
    return { ok: false, error: `${field} must be an ISO 8601 date string` }
  }
  return { ok: true, value: d }
}

function parseIntParam(
  raw: unknown,
  field: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const s = readString(raw)
  if (s === undefined) return { ok: true, value: undefined }
  if (!/^-?\d+$/.test(s)) {
    return { ok: false, error: `${field} must be an integer` }
  }
  const n = parseInt(s, 10)
  if (n < 0) {
    return { ok: false, error: `${field} must be a non-negative integer` }
  }
  return { ok: true, value: n }
}

/** `orphan` accepts the literal strings `'true'` / `'false'`. Any
 * other value 400s — silently coercing `'1'` / `'yes'` / `''` would
 * make the filter ambiguous. */
function parseBoolParam(
  raw: unknown,
  field: string,
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  const s = readString(raw)
  if (s === undefined) return { ok: true, value: undefined }
  if (s === 'true') return { ok: true, value: true }
  if (s === 'false') return { ok: true, value: false }
  return { ok: false, error: `${field} must be 'true' or 'false'` }
}

interface ValidatedListQuery {
  filter: AdminUserListFilter
  limit: number
  offset: number
}

function validateListQuery(
  query: Record<string, unknown>,
): { ok: true; value: ValidatedListQuery } | { ok: false; error: string } {
  const filter: AdminUserListFilter = {}

  const search = readString(query.search)
  if (search) filter.search = search
  const orgId = readString(query.orgId)
  if (orgId) filter.orgId = orgId
  const workspaceId = readString(query.workspaceId)
  if (workspaceId) filter.workspaceId = workspaceId
  const role = readString(query.role)
  if (role) filter.role = role
  const provider = readString(query.provider)
  if (provider) filter.provider = provider

  const signedInBefore = parseDateParam(query.signedInBefore, 'signedInBefore')
  if (!signedInBefore.ok) return signedInBefore
  if (signedInBefore.value) filter.signedInBefore = signedInBefore.value

  const signedInAfter = parseDateParam(query.signedInAfter, 'signedInAfter')
  if (!signedInAfter.ok) return signedInAfter
  if (signedInAfter.value) filter.signedInAfter = signedInAfter.value

  const orphan = parseBoolParam(query.orphan, 'orphan')
  if (!orphan.ok) return orphan
  if (orphan.value !== undefined) filter.orphan = orphan.value

  const signedIn = parseBoolParam(query.signedIn, 'signedIn')
  if (!signedIn.ok) return signedIn
  if (signedIn.value !== undefined) filter.signedIn = signedIn.value

  const rawLimit = parseIntParam(query.limit, 'limit')
  if (!rawLimit.ok) return rawLimit
  // Clamp (matches the audit reader's friendly-over-strict choice —
  // a UI that asks for "lots of rows" gets the max instead of a 400).
  const limit =
    rawLimit.value !== undefined
      ? Math.min(rawLimit.value, MAX_LIMIT)
      : DEFAULT_LIMIT

  const rawOffset = parseIntParam(query.offset, 'offset')
  if (!rawOffset.ok) return rawOffset
  const offset = rawOffset.value ?? 0

  return { ok: true, value: { filter, limit, offset } }
}

// ── GET / — list ────────────────────────────────────────────────────

/** List users matching the filter. Cross-tenant by design (this is
 * the superadmin surface).
 *
 * Audit shape: `auditedAction` wraps the underlying repo call and
 * records `user.list_viewed` with the resolved filter primitives in
 * `meta`. Success rows carry `after.rowCount` so the audit row
 * doubles as a "what was returned" footprint without re-rendering
 * the entire payload into the audit collection. */
router.get('/', async (req, res) => {
  const validation = validateListQuery(req.query as Record<string, unknown>)
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error })
  }
  const { filter, limit, offset } = validation.value

  try {
    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.user.list_viewed,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: LIST_TARGET_ID,
        meta: {
          via: req.originalUrl,
          filter: serializeFilterForAudit(filter),
          limit,
          offset,
        },
      },
      async () => listUsers(filter, { limit, offset }),
      (r) => ({ rowCount: r.rows.length }),
    )
    res.json(result)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list users',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── GET /:userId — detail ───────────────────────────────────────────

/** Single-user detail: profile + membership graph.
 *
 * Audit shape: `auditedAction` wraps the repo call and records
 * `user.detail_viewed` with the target user id. The audit row goes
 * out BEFORE the response — `auditedAction`'s contract is "the
 * audit row is written between the wrapped fn resolving and the
 * caller's `await` returning." For a 404, `auditedAction` is NOT
 * invoked (the not-found short-circuit fires above the wrapper) —
 * audit-on-not-found would inflate the audit log with idle URL
 * pokes. The Tier-2 suspend / impersonate writes that come later
 * WILL fire the detail-viewed row on their own pre-flight lookup,
 * keeping the "operator inspected before acting" chronology
 * intact. */
router.get('/:userId', async (req, res) => {
  const rawId = req.params.userId
  const targetUserId = Array.isArray(rawId) ? rawId[0] : rawId
  if (!targetUserId) {
    return res.status(400).json({ error: 'userId path param is required' })
  }

  // Probe for the user up front so a 404 short-circuits WITHOUT
  // firing an audit row. Audit-on-not-found would inflate the audit
  // collection with idle URL pokes (URL-fuzzing scans, stale
  // bookmarks, copy-pasted ids that no longer resolve) and dilute
  // the "operator inspected user X before acting" signal that the
  // Tier-2 suspend/impersonate flows will key off. The probe is the
  // same Mongo query the wrapped repo call would have done, but the
  // wrapper below re-runs it once we know we're committing to the
  // inspect-before-act semantic. Cost is a doubled lookup on the
  // happy path; pre-Tier-2 the page is rarely hit, post-Tier-2 the
  // signal value is the load-bearing input to compliance reviews.
  const probe = await getUserDetail(targetUserId)
  if (!probe) {
    return res
      .status(404)
      .json({ error: `No user found with id '${targetUserId}'` })
  }

  try {
    const detail = await auditedAction(
      {
        action: AUDIT_ACTIONS.user.detail_viewed,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: targetUserId,
        meta: { via: req.originalUrl },
      },
      async () => probe,
      (d) => ({
        orgCount: d.orgs.length,
        workspaceCount: d.workspaces.length,
      }),
    )
    res.json({ user: detail })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load user detail',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── DELETE /:userId — hard-delete an orphan user ────────────────────

/** Hard-delete an orphan user (zero org memberships). The first Tier-2
 * write on this surface.
 *
 * The delete runs FIRST, OUTSIDE the audit wrapper, because
 * `auditedAction` records a `result: 'failure'` row for ANY throw from
 * its wrapped function — so running the delete inside it would write a
 * `user.deleted` row for a refused attempt, violating the contract that
 * precondition violations write NO audit row. Instead `deleteOrphanUser`
 * is the single authority: it re-checks orphan status + superadmin grant
 * and throws typed errors we map to status codes. Only a COMPLETED
 * delete reaches `auditedAction`, so refusals can't leave an audit row:
 *   - self-delete → 403 (you can't delete your own account)
 *   - unknown user → 404
 *   - has ≥1 org membership → 409 (offboard from orgs first)
 *   - holds a superadmin grant → 409 (revoke admin access first)
 *
 * The success row is built from the AUTHORITATIVE delete-time snapshot
 * (`result.before`), not a pre-flight read — `meta.email` + `before`
 * (createdAt, providers) make the row self-contained after the User row
 * is gone; the per-collection deleted counts land in `after`. */
router.delete('/:userId', async (req, res) => {
  const rawId = req.params.userId
  const targetUserId = Array.isArray(rawId) ? rawId[0] : rawId
  if (!targetUserId) {
    return res.status(400).json({ error: 'userId path param is required' })
  }
  if (targetUserId === req.user!.id) {
    return res.status(403).json({ error: 'You cannot delete your own account.' })
  }

  // Delete first, outside the audit wrapper — a refusal throws here and
  // returns before any audit row can be written.
  let result: Awaited<ReturnType<typeof deleteOrphanUser>>
  try {
    result = await deleteOrphanUser(targetUserId)
  } catch (err) {
    if (err instanceof UserNotOrphanError) {
      return res.status(409).json({
        error:
          'This user belongs to one or more organizations. Remove them from those organizations first.',
      })
    }
    if (err instanceof UserIsSuperadminError) {
      return res.status(409).json({
        error:
          'This user is a superadmin. Revoke their admin access before deleting the user.',
      })
    }
    if (err instanceof UserNotFoundError) {
      return res
        .status(404)
        .json({ error: `No user found with id '${targetUserId}'` })
    }
    return res.status(500).json({
      error: 'Failed to delete user',
      message: err instanceof Error ? err.message : String(err),
    })
  }

  // Success — record the audit row from the authoritative delete-time
  // snapshot. The wrapped fn merely surfaces the already-computed
  // result, so `auditedAction` only ever records a success row here.
  await auditedAction(
    {
      action: AUDIT_ACTIONS.user.deleted,
      actorUserId: req.user!.id,
      targetType: AUDIT_TARGET_TYPES.user,
      targetId: targetUserId,
      before: { createdAt: result.before.createdAt, providers: result.before.providers },
      meta: { via: req.originalUrl, orphan: true, email: result.before.email },
    },
    async () => result,
    (r) => ({ deletedCounts: r.deletedCounts }),
  )
  res.status(204).end()
})

/** Project the filter object onto a JSON-safe shape for the audit
 * meta. `Date` values stringify to ISO; `boolean` / `string` /
 * `number` pass through. Keeps the audit row deterministic
 * regardless of how `JSON.stringify` formats `Date`s on the way
 * through `auditRepo.record`. */
function serializeFilterForAudit(
  filter: AdminUserListFilter,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (filter.search !== undefined) out.search = filter.search
  if (filter.orgId !== undefined) out.orgId = filter.orgId
  if (filter.workspaceId !== undefined) out.workspaceId = filter.workspaceId
  if (filter.role !== undefined) out.role = filter.role
  if (filter.provider !== undefined) out.provider = filter.provider
  if (filter.signedInBefore !== undefined)
    out.signedInBefore = filter.signedInBefore.toISOString()
  if (filter.signedInAfter !== undefined)
    out.signedInAfter = filter.signedInAfter.toISOString()
  if (filter.orphan !== undefined) out.orphan = filter.orphan
  if (filter.signedIn !== undefined) out.signedIn = filter.signedIn
  return out
}

export default router
