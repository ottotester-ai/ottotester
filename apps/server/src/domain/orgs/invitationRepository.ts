/**
 * invitationRepository — reads over Better Auth's `invitations`
 * collection (the org plugin's third collection, alongside
 * `organizations` + `members`, which `orgRepository` owns).
 *
 * Scoped to what the signup flow needs today: a server-side
 * "does this email have a live invite?" check. The signup `/resolve`
 * endpoint uses it to enforce **invite-wins** as a
 * defense-in-depth seam — the onboarding gate already checks invites
 * before calling `/resolve`, but the server must not provision / start
 * Checkout for someone who has a pending invite even if the client
 * skips that check.
 *
 * NOTE: `routes/invitations.ts`'s `GET /mine` has a richer version of
 * this query (it also joins the org for display + returns the rows).
 * That handler is a candidate to share this predicate; left as-is for
 * now to keep this change scoped — TODO: fold the
 * existence-check there onto `hasPendingInvitation`.
 */
import mongoose from 'mongoose'

/** True if `email` has at least one pending, non-expired invitation.
 * Case-insensitive (invite creators may type any casing). Mirrors the
 * `pending` + not-expired filter `GET /mine` applies — there's no
 * background job demoting `pending → expired`, so expiry is enforced at
 * read time. */
export async function hasPendingInvitation(email: string): Promise<boolean> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[invitations] mongoose.connection.db is undefined')

  const escaped = email.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const invites = (await db
    .collection('invitations')
    .find({ email: { $regex: `^${escaped}$`, $options: 'i' }, status: 'pending' })
    .project({ expiresAt: 1 })
    .toArray()) as Array<{ expiresAt?: Date }>

  const now = Date.now()
  return invites.some((i) => !i.expiresAt || new Date(i.expiresAt).getTime() > now)
}
