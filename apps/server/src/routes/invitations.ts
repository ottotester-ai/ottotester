/**
 * /api/invitations — token-based invitation surface (Phase 5c-2).
 *
 *   GET  /api/invitations/:invitationId         preview (no session required)
 *   POST /api/invitations/:invitationId/accept  accept (session required, email-matched)
 *   POST /api/invitations/:invitationId/reject  reject (session required, email-matched)
 *
 * Lives at the top-level `/api/invitations/*` (not `/api/orgs/.../...`)
 * because the invitee may not yet be a member of any org. Token in
 * the email is the access credential; the Better Auth `invitation`
 * collection's `id` field doubles as the URL token (Better Auth
 * doesn't expose a separate `token` field at the API surface in 1.6).
 *
 * Email-mismatch policy: if the user is signed in as a different
 * email than the invitation, return 403 with a clear message rather
 * than auto-accepting (would let session-A user join via
 * invite-for-B — security hole).
 */
import { Router } from 'express'
import mongoose from 'mongoose'
import { fromNodeHeaders } from 'better-auth/node'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import { requireSession } from '@server/infrastructure/auth/middleware.js'
import { asId } from '@server/domain/orgs/orgRepository.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

/** Normalize a possibly-legacy invitation role string to the current
 * org-tier vocabulary. Older invitations carry `'tester'` or
 * `'reviewer'` (legacy org-tier operational roles); the new tier has
 * `'owner' | 'admin' | 'billing' | 'member'`. The boot migration
 * `migrateOrgRoleToGovernance` rewrites pending rows at the DB layer,
 * but a partially-migrated dev DB or a row whose status changed
 * during the migration window may still surface a legacy value at
 * read time. Map at the route boundary so the API never serves a
 * role string outside the current union. */
function normalizeInvitationRole(raw: unknown): 'owner' | 'admin' | 'billing' | 'member' {
  if (raw === 'owner' || raw === 'admin' || raw === 'billing' || raw === 'member') {
    return raw
  }
  // Legacy values ('tester' | 'reviewer'), undefined, or any unexpected
  // string fall through to 'member' — the safest org-tier default and
  // the value the migration would have written.
  return 'member'
}

/** Direct Mongo lookup of the raw invitation. Bypasses Better Auth's
 * `getInvitation` API endpoint because that endpoint enforces email
 * match — our route uses this for a session-less pre-check (to give
 * a friendlier 403 with the invited email) before delegating to
 * Better Auth's actual accept which re-enforces the same check. */
async function readInvitationRaw(invitationId: string): Promise<{
  email?: string
  status?: string
  organizationId?: string
} | null> {
  const db = mongoose.connection.db
  if (!db) return null
  // Better Auth's adapter stores 24-hex-char ids as ObjectId; the
  // shared `asId` helper normalizes for the same reason it does on
  // the org/member side.
  const doc = await db.collection('invitations').findOne({ _id: asId(invitationId) } as never)
  return doc as never
}

/** List pending invitations matching the signed-in user's email.
 * Powers the onboarding "you've been invited" surface so a user
 * who signs up via any path (clicked the email link, or came in
 * fresh) discovers and accepts pending invites instead of being
 * pushed straight into the create-your-own-org flow.
 *
 * Match is case-insensitive (email is canonicalized lowercase by
 * Better Auth on the user record, but invitation rows can come in
 * with the original casing the inviter typed). Status filter is
 * `pending` only — accepted/canceled/expired rows aren't actionable.
 *
 * Joined with the org doc for `organizationName` so the UI can
 * render "Join Acme Corp" without a per-row round-trip. */
router.get('/mine', requireSession, async (req, res) => {
  try {
    const db = mongoose.connection.db
    if (!db) return res.status(500).json({ error: 'DB unavailable' })

    const email = req.user!.email.toLowerCase()
    // Mongo regex on email lets us be case-insensitive without
    // requiring callers (or invitation creators) to lowercase first.
    // Anchored + escaped to avoid regex injection on the user's email.
    const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const invites = (await db
      .collection('invitations')
      .find({
        email: { $regex: `^${escaped}$`, $options: 'i' },
        status: 'pending',
      })
      .toArray()) as Array<{
      _id: unknown
      email?: string
      role?: string
      organizationId?: unknown
      status?: string
      expiresAt?: Date
    }>

    if (invites.length === 0) return res.json({ invitations: [] })

    // Drop expired rows. The Better Auth schema has expiresAt but no
    // background job demotes pending → expired in this codebase, so
    // filter at read time to keep callers honest about what they
    // actually can act on.
    const now = Date.now()
    const live = invites.filter(
      i => !i.expiresAt || new Date(i.expiresAt).getTime() > now,
    )
    if (live.length === 0) return res.json({ invitations: [] })

    // Bulk-fetch the orgs in one round-trip rather than N queries.
    const orgIds = Array.from(
      new Set(
        live
          .map(i =>
            typeof i.organizationId === 'string'
              ? i.organizationId
              : i.organizationId
              ? String(i.organizationId)
              : '',
          )
          .filter(Boolean),
      ),
    )
    const orgDocs = (await db
      .collection('organizations')
      .find({ _id: { $in: orgIds.map(id => asId(id)) } } as never)
      .toArray()) as Array<{ _id: unknown; name?: string; slug?: string }>
    const orgById = new Map(
      orgDocs.map(o => [String(o._id), { name: o.name, slug: o.slug }]),
    )

    res.json({
      invitations: live.map(i => {
        const orgIdStr =
          typeof i.organizationId === 'string'
            ? i.organizationId
            : i.organizationId
            ? String(i.organizationId)
            : ''
        const org = orgById.get(orgIdStr)
        return {
          id: String(i._id),
          email: i.email ?? '',
          role: normalizeInvitationRole(i.role),
          organizationId: orgIdStr,
          organizationName: org?.name,
          organizationSlug: org?.slug,
          status: 'pending' as const,
          expiresAt: i.expiresAt
            ? new Date(i.expiresAt).toISOString()
            : '',
        }
      }),
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load invitations',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Preview an invitation without consuming it. Public endpoint —
 * the token (== invitation id) IS the access credential, same as
 * the email link the recipient clicks. Lets the AcceptInvitation
 * page render its state machine for any of the four reachable
 * cases (preview ok / wrong email / expired / not signed in)
 * regardless of what session the browser carries.
 *
 * Goes through a direct Mongo read instead of Better Auth's
 * `getInvitation` API, because that API enforces session +
 * email-match — rejecting any preview request that isn't already
 * coming from the invitee's logged-in browser. That defeats the
 * purpose of a "click the email link to see the invite" UX.
 *
 * The org doc is joined in for `organizationName`/`organizationSlug`
 * so the preview card can render a friendly "Join Acme Corp"
 * heading without a second round-trip. */
router.get('/:invitationId', async (req, res) => {
  try {
    const invitationId = req.params.invitationId as string
    const db = mongoose.connection.db
    if (!db) return res.status(500).json({ error: 'DB unavailable' })

    const invite = (await db
      .collection('invitations')
      .findOne({ _id: asId(invitationId) } as never)) as {
      _id: unknown
      email?: string
      role?: string
      organizationId?: unknown
      inviterId?: unknown
      status?: string
      expiresAt?: Date
    } | null
    if (!invite) {
      return res.status(404).json({ error: 'Invitation not found or expired' })
    }

    // Join the org for display (name + slug). Tolerate missing org
    // — surface what we have and let the UI show a generic header.
    const orgIdStr =
      typeof invite.organizationId === 'string'
        ? invite.organizationId
        : invite.organizationId
        ? String(invite.organizationId)
        : ''
    const org = orgIdStr
      ? ((await db
          .collection('organizations')
          .findOne({ _id: asId(orgIdStr) } as never)) as
          | { name?: string; slug?: string }
          | null)
      : null

    res.json({
      id: invitationId,
      email: invite.email ?? '',
      role: normalizeInvitationRole(invite.role),
      organizationId: orgIdStr,
      organizationName: org?.name,
      organizationSlug: org?.slug,
      status: invite.status ?? 'pending',
      expiresAt: invite.expiresAt
        ? new Date(invite.expiresAt).toISOString()
        : '',
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load invitation',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Accept an invitation. Session required AND signed-in email must
 * match the invitation's email. Better Auth enforces the email
 * check on its own; we pre-check via a direct Mongo read (not the
 * Better Auth API, which itself 403s on mismatch) so we can produce
 * a friendlier "this invitation is for X" message that names the
 * invited email — Better Auth's stock error doesn't. */
router.post('/:invitationId/accept', requireSession, async (req, res) => {
  try {
    const invitationId = req.params.invitationId as string
    const raw = await readInvitationRaw(invitationId)
    if (!raw) {
      return res.status(404).json({ error: 'Invitation not found or expired' })
    }
    if (raw.status && raw.status !== 'pending') {
      return res.status(409).json({ error: `Invitation has already been ${raw.status}` })
    }
    if (
      raw.email &&
      raw.email.toLowerCase() !== req.user!.email.toLowerCase()
    ) {
      return res.status(403).json({
        error: `This invitation is for ${raw.email}. Sign in as that email to accept.`,
      })
    }

    // Email matches — delegate to Better Auth (still re-checks
    // server-side, so this is defense in depth not the only gate).
    const auth = getAuth()
    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.member.invitation_accepted,
        actorUserId: req.user!.id,
        // The org the invitation belongs to — readable from the
        // pre-checked raw row. Lets an org-scoped audit query find
        // acceptance events without joining on the invitation row.
        actorOrgId: raw.organizationId,
        targetType: AUDIT_TARGET_TYPES.invitation,
        targetId: invitationId,
        before: { email: raw.email, status: raw.status ?? 'pending' },
        meta: { via: req.originalUrl, orgId: raw.organizationId },
      },
      () =>
        auth.api.acceptInvitation({
          body: { invitationId },
          headers: fromNodeHeaders(req.headers),
        }),
    )
    res.json(result)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to accept invitation',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Reject an invitation. Same email-match policy as accept — we
 * pre-check via Mongo for the same reason: produce a friendly 403
 * that names the invited address rather than echoing Better Auth's
 * generic FORBIDDEN. */
router.post('/:invitationId/reject', requireSession, async (req, res) => {
  try {
    const invitationId = req.params.invitationId as string
    const raw = await readInvitationRaw(invitationId)
    if (!raw) {
      return res.status(404).json({ error: 'Invitation not found or expired' })
    }
    if (raw.status && raw.status !== 'pending') {
      return res.status(409).json({ error: `Invitation has already been ${raw.status}` })
    }
    if (
      raw.email &&
      raw.email.toLowerCase() !== req.user!.email.toLowerCase()
    ) {
      return res.status(403).json({
        error: `This invitation is for ${raw.email}. Sign in as that email to reject.`,
      })
    }

    const auth = getAuth()
    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.member.invitation_rejected,
        actorUserId: req.user!.id,
        actorOrgId: raw.organizationId,
        targetType: AUDIT_TARGET_TYPES.invitation,
        targetId: invitationId,
        before: { email: raw.email, status: raw.status ?? 'pending' },
        meta: { via: req.originalUrl, orgId: raw.organizationId },
      },
      () =>
        auth.api.rejectInvitation({
          body: { invitationId },
          headers: fromNodeHeaders(req.headers),
        }),
    )
    res.json(result)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to reject invitation',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
