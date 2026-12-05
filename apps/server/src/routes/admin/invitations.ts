/**
 * /api/admin/invitations — cross-org invitations directory.
 *
 *   GET /api/admin/invitations — list every invitation across every org
 *     with the inviter's email + inviting org name joined in. Filter
 *     primitives in URL params:
 *       - `status` — `pending` | `accepted` | `rejected` | `canceled`
 *         | `expired`. `expired` is a SYNTHETIC status (Better Auth
 *         doesn't natively demote pending rows past `expiresAt`) — a
 *         pending row whose `expiresAt` is in the past is reported as
 *         `expired`, and `status=expired` returns those rows. `pending`
 *         excludes them, matching the user-visible semantic on the
 *         per-org page (which already filters expireds at read time).
 *       - `orgId` — filter to one inviting org.
 *       - `inviteeSearch` — substring match on invitee email,
 *         case-insensitive. Applied server-side as a regex on
 *         `invitations.email`.
 *       - `inviterSearch` — substring match on inviter email,
 *         case-insensitive. Applied in memory after the inviter-id ->
 *         email batch lookup; the `inviterId` field is denormalized to
 *         a User id on the invitation row.
 *
 * Why a sibling under `routes/admin/`: trust boundary. The cross-org
 * directory view is by definition a superadmin-tier surface — a system
 * owner auditing invitation usage across every tenant — and so it lives
 * behind `requireSession + requireSuperadmin` (CLAUDE.md §"routes/admin
 * — trust-boundary grouping"). The per-org `GET /api/orgs/:orgId/
 * invitations` flow remains where it is: gated by `invitations.list`
 * org-permission, not by superadmin.
 *
 * Why direct Mongo over the `invitations` collection: Better Auth owns
 * the collection (no Mongoose model, no domain repo). Its public API
 * exposes only a per-org `listInvitations({ organizationId })` — there
 * is no cross-org admin variant. The same pattern is already used by
 * `routes/invitations.ts` and `userRepository.ts` (the latter for the
 * `users` collection). When Better Auth ships a cross-org admin
 * API, the read here is the swap seam.
 *
 * Audit-on-read: `auditedAction` wraps the list — the audit row is
 * recorded BEFORE the response resolves (success path records before
 * the awaited fn's result is sent). `meta` carries the filter
 * primitives (status, orgId, inviteeSearch, inviterSearch) so an
 * investigator can reconstruct what filter the system owner queried
 * with; the post-filter `resultCount` lands on the audit row's
 * `after` field via `captureAfter` — `auditedAction` separates the
 * pre-action context (`meta` / `before`) from the post-action
 * snapshot (`after`), so the single audit row that lands before the
 * response resolves carries both halves.
 *
 * v1 is READ-ONLY. The brief explicitly defers revoke / resend to
 * follow-ups; the per-org cancel surface (Owner/Admin only) is
 * already in place and reuses Better Auth's `cancelInvitation`. A
 * future admin-tier action layer would call into the same primitive.
 */
import { Router } from 'express'
import mongoose from 'mongoose'
import { asId, idToString } from '@server/domain/orgs/orgRepository.js'
import { findUsersByIds } from '@server/infrastructure/auth/userRepository.js'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

// ── Types (wire shapes) ────────────────────────────────────────────────

/** Synthetic status union. The four Better-Auth-native statuses plus
 * the derived `expired` (a pending row past `expiresAt`). Mirrored on
 * the frontend in `AdminInvitationStatus`. */
export type AdminInvitationStatus =
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'canceled'
  | 'expired'

const STATUS_VALUES: readonly AdminInvitationStatus[] = [
  'pending',
  'accepted',
  'rejected',
  'canceled',
  'expired',
] as const

function isValidStatus(s: string): s is AdminInvitationStatus {
  return (STATUS_VALUES as readonly string[]).includes(s)
}

export interface AdminInvitationRow {
  id: string
  /** Invitee email as stored on the invitation row (the inviter typed
   * it; case preserved). */
  inviteeEmail: string
  /** Inviter's user id (the `inviterId` field on the invitation row).
   * `null` only for legacy rows that pre-date Better Auth populating
   * the field — surfaces a fallback in the UI. */
  inviterUserId: string | null
  /** Inviter's email — denormalized from the User doc at read time so
   * the admin UI doesn't need a second round-trip. `null` when the
   * inviter's User row was hard-deleted, or when `inviterUserId` itself
   * is null. */
  inviterEmail: string | null
  organizationId: string
  /** Inviting org name — joined in for display. `null` only when the
   * org row itself is missing (pathological — invitation survived an
   * org hard-delete; surface so the operator can clean up). */
  organizationName: string | null
  /** The synthetic status — `expired` for pending rows past expiresAt.
   * See module docstring. */
  status: AdminInvitationStatus
  /** Invitation creation timestamp (`createdAt` on the row, defaulted
   * from `expiresAt - 48h` when the row pre-dates Better Auth recording
   * createdAt natively — see normalization helper below). ISO string. */
  invitedAt: string
  /** Expiry timestamp. ISO string. `null` only when the row never
   * carried one (pre-Better-Auth migration artifact). */
  expiresAt: string | null
}

// ── Raw row shape from Mongo ───────────────────────────────────────────

interface RawInvitation {
  _id: unknown
  email?: string
  role?: string
  organizationId?: unknown
  inviterId?: unknown
  status?: string
  expiresAt?: Date | string
  createdAt?: Date | string
}

interface RawOrg {
  _id: unknown
  name?: string
}

// ── Helpers ────────────────────────────────────────────────────────────

/** Coerce an unknown `organizationId` (string OR ObjectId) to its
 * stringified form. Mirrors the same coercion `userRepository.findUsersByIds`
 * does for user ids — the `invitations` collection stores org ids the
 * way Better Auth's adapter wrote them (ObjectId for fresh rows, raw
 * string for legacy / migrated). */
function asString(v: unknown): string {
  if (typeof v === 'string') return v
  if (v == null) return ''
  return String(v)
}

/** Derive the synthetic status. Better Auth tracks `pending` /
 * `accepted` / `rejected` / `canceled` directly; `expired` is
 * computed at read time for pending rows past `expiresAt`. */
function deriveStatus(
  raw: RawInvitation,
  now: number,
): AdminInvitationStatus {
  const stored = raw.status
  if (stored === 'accepted') return 'accepted'
  if (stored === 'rejected') return 'rejected'
  if (stored === 'canceled') return 'canceled'
  // Anything else (including missing) is treated as pending; expired
  // wins if expiresAt is in the past.
  const exp = raw.expiresAt ? new Date(raw.expiresAt).getTime() : NaN
  if (Number.isFinite(exp) && exp <= now) return 'expired'
  return 'pending'
}

/** Build the Mongo filter for the cross-org list. `status` is handled
 * in two halves: `expired` becomes `{ status: 'pending', expiresAt:
 * { $lte: now } }` because Better Auth never demotes the row at write
 * time, and `pending` becomes `{ status: 'pending', $or:
 * [{ expiresAt: { $gt: now } }, { expiresAt: { $exists: false } }] }`
 * to exclude expireds. The three definitive states pass through. */
function buildStatusFilter(
  status: AdminInvitationStatus | null,
  now: Date,
): Record<string, unknown> {
  if (!status) return {}
  if (status === 'expired') {
    return { status: 'pending', expiresAt: { $lte: now } }
  }
  if (status === 'pending') {
    return {
      status: 'pending',
      $or: [{ expiresAt: { $gt: now } }, { expiresAt: { $exists: false } }],
    }
  }
  return { status }
}

/** Escape a user-supplied string for safe regex use. The unescaped
 * dot in `@evil.com` would otherwise widen the substring match in
 * surprising ways. Mirror of the escape in the per-user invitation
 * route. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ── GET ────────────────────────────────────────────────────────────────

/** Cross-org invitations directory. See module docstring for the
 * filter primitives and audit-on-read rationale. */
router.get('/', async (req, res) => {
  try {
    const db = mongoose.connection.db
    if (!db) throw new Error('mongoose.connection.db is undefined')

    // ── Parse + validate filters ────────────────────────────────────
    const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : ''
    const status: AdminInvitationStatus | null = rawStatus
      ? isValidStatus(rawStatus)
        ? rawStatus
        : null
      : null
    if (rawStatus && !status) {
      return res.status(400).json({
        error: `Invalid status "${rawStatus}". Allowed: ${STATUS_VALUES.join(', ')}.`,
      })
    }
    const orgId = typeof req.query.orgId === 'string' ? req.query.orgId.trim() : ''
    const inviteeSearch =
      typeof req.query.inviteeSearch === 'string' ? req.query.inviteeSearch.trim() : ''
    const inviterSearch =
      typeof req.query.inviterSearch === 'string' ? req.query.inviterSearch.trim() : ''

    // ── Run audit-wrapped fetch ─────────────────────────────────────
    //
    // The audited wrapper records exactly one row on success (before
    // the awaited fn resolves into the response payload) and one row
    // on failure (and rethrows). targetType is `route` because the
    // read is a cross-org directory query, not an action against a
    // specific invitation — same pattern as `superadmin.access`.
    //
    // resultCount is captured AFTER the fetch so the audit row records
    // what the operator actually saw (post-filter). `captureAfter`
    // lands that on the audit row's `after` field; we surface it
    // there as a one-field summary for forensic readability.
    //
    // targetId composes `baseUrl + path` rather than `req.path` alone:
    // inside a mounted Express Router, `req.path` is the in-router
    // remainder (`'/'` for the index handler), which would collapse
    // every audit row for this surface to the same target. The
    // `baseUrl` carries the mount prefix (`/api/admin/invitations`)
    // so the audit row's targetId is the full route the request
    // reached.

    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.invitation.list_viewed,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.route,
        targetId: `${req.baseUrl}${req.path}`,
        meta: {
          status: status ?? null,
          orgId: orgId || null,
          inviteeSearch: inviteeSearch || null,
          inviterSearch: inviterSearch || null,
          via: req.originalUrl,
        },
      },
      async () => {
        const now = new Date()

        // Build the Mongo filter from the URL params. Status semantics
        // (pending excludes expireds; expired requires a past expiresAt)
        // live in `buildStatusFilter`.
        const filter: Record<string, unknown> = {
          ...buildStatusFilter(status, now),
        }
        if (orgId) {
          // Coerce to ObjectId when the value is a 24-hex id, otherwise
          // pass through — matches the `asId` rule the rest of the
          // codebase uses for Better Auth-owned collections.
          filter.organizationId = asId(orgId)
        }
        if (inviteeSearch) {
          filter.email = {
            $regex: escapeRegex(inviteeSearch),
            $options: 'i',
          }
        }

        // Sort by createdAt desc; rows without createdAt (pre-Better-
        // Auth-tracked-creation rows, if any survive in fresh dev DBs)
        // fall through with their existing position — those are
        // exceptional.
        const raw = (await db
          .collection('invitations')
          .find(filter as never)
          .sort({ createdAt: -1 })
          .toArray()) as RawInvitation[]

        // Bulk-resolve org names and inviter emails. Two batch lookups,
        // no N+1.
        const orgIds = Array.from(
          new Set(raw.map((r) => asString(r.organizationId)).filter(Boolean)),
        )
        const inviterIds = Array.from(
          new Set(raw.map((r) => asString(r.inviterId)).filter(Boolean)),
        )

        const [orgDocs, invitersById] = await Promise.all([
          orgIds.length === 0
            ? Promise.resolve([] as RawOrg[])
            : (db
                .collection('organizations')
                .find({ _id: { $in: orgIds.map(asId) } } as never)
                .project({ _id: 1, name: 1 })
                .toArray()) as Promise<RawOrg[]>,
          findUsersByIds(inviterIds),
        ])

        const orgNameById = new Map<string, string>()
        for (const o of orgDocs) {
          if (o.name) orgNameById.set(idToString(o._id), o.name)
        }

        // Build the wire rows, then apply the inviter-email substring
        // filter in memory (the email lives on the User row, not the
        // invitation, so a Mongo-side filter would require a $lookup).
        // The collection volume here is "all invitations across every
        // org" which is bounded by org count × invitations-per-org —
        // small enough that the in-memory filter is fine for v1. If
        // the collection grows past the comfort zone, the follow-up
        // adds pagination + a $lookup-backed inviter search.
        const inviterNeedleLc = inviterSearch.toLowerCase()
        const rows: AdminInvitationRow[] = []
        for (const r of raw) {
          const inviterUserId = asString(r.inviterId) || null
          const inviterEmail = inviterUserId
            ? invitersById.get(inviterUserId)?.email ?? null
            : null
          if (inviterNeedleLc) {
            if (!inviterEmail || !inviterEmail.toLowerCase().includes(inviterNeedleLc)) {
              continue
            }
          }
          const orgIdStr = asString(r.organizationId)
          rows.push({
            id: idToString(r._id),
            inviteeEmail: r.email ?? '',
            inviterUserId,
            inviterEmail,
            organizationId: orgIdStr,
            organizationName: orgNameById.get(orgIdStr) ?? null,
            status: deriveStatus(r, now.getTime()),
            invitedAt: r.createdAt
              ? new Date(r.createdAt).toISOString()
              : r.expiresAt
              ? // Pre-Better-Auth-tracked-creation fallback: derive
                // from expiresAt by reversing the default 48h TTL.
                // Better than emitting an empty string and breaking
                // the table sort.
                new Date(
                  new Date(r.expiresAt).getTime() - 48 * 60 * 60 * 1000,
                ).toISOString()
              : '',
            expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
          })
        }

        return { invitations: rows, total: rows.length }
      },
      // captureAfter — record the post-filter result count on the
      // audit row so a forensic reader sees "the operator viewed N
      // rows matching <filter>" without rerunning the query.
      (out) => ({ resultCount: out.total }),
    )

    res.json(result)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list invitations',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
