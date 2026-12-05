import mongoose, { Schema, Document } from 'mongoose'

/**
 * SuperadminGrant — global-tier admin grant for a user.
 *
 * One row per user-currently-holding-superadmin. The collection is the
 * source of truth for "who is a superadmin?". Before it, the source of
 * truth was the `INITIAL_SUPERADMINS` env allowlist + the
 * `users.isSuperadmin` boolean it set on the User doc.
 *
 * Lifecycle: a grant is CREATED by an existing superadmin (or, on
 * first boot only, by the env-bootstrap pass attributed to a synthetic
 * `system:bootstrap` grantor) and DELETED by an existing superadmin
 * other than the grantee (self-revoke is refused at the route layer).
 * There is no edit / update path — a "change of grantor" doesn't make
 * sense, the grant is a fact about a moment in time.
 *
 * Why a NEW collection rather than re-using `users.isSuperadmin`:
 *   • The grant carries provenance (grantor, granted-at) that the
 *     boolean flag does not. The audit log is the chronology of
 *     state changes; the grant row is the CURRENT state plus its
 *     attribution. Routes that need "who is a superadmin and how did
 *     they get there" want a single read, not "User doc + walk audit
 *     log to the most recent grant event."
 *   • Adding `grantedBy` / `grantedAt` to the User doc would mix the
 *     User identity concern with the grant lifecycle concern in one
 *     row — and the User doc is owned by Better Auth's MongoDB
 *     adapter (we don't control its schema).
 *
 * Why this is NOT workspace-scoped:
 *   Superadmin is a global tier — by definition it crosses every org
 *   and workspace. There is no workspaceId. New-collection checklist
 *   item satisfied: "is this scoped?" → no, deliberately not.
 *
 * Pattern matches `db/models/Team.ts`: string `_id` (UUID), the
 * Mongoose model exported as a named const, no soft-delete (a revoked
 * grant is gone immediately — there's no recovery window because a
 * future re-grant just inserts a fresh row with a fresh grantor /
 * grantedAt).
 */
export interface ISuperadminGrant extends Document<string> {
  _id: string
  /** The user this grant is FOR. Matches the User doc `_id` (string —
   * Better Auth uses string ids in this codebase). One grant per user
   * — enforced by the unique index below AND by the repo's
   * upsert-by-userId semantics. */
  userId: string
  /** Who created this grant. Either a real user id (the existing
   * superadmin who granted) OR the literal string `'system:bootstrap'`
   * for env-bootstrap grants on the first boot. The bootstrap-attribution
   * value is a sentinel — every other code path uses real user ids,
   * so audit queries can distinguish "promoted from env on boot" from
   * "promoted by a human grantor" by string-matching on this field. */
  grantedBy: string
  /** When the grant was created. Same value as `createdAt` for normal
   * grants; surfaced as a distinct field so the audit log + admin UI
   * can show "granted at" without coupling to mongoose timestamps
   * semantics (which a future Better Auth schema change might shift). */
  grantedAt: Date
  createdAt: Date
  updatedAt: Date
}

const SuperadminGrantSchema = new Schema<ISuperadminGrant>(
  {
    _id: { type: String },
    userId: { type: String, required: true },
    grantedBy: { type: String, required: true },
    grantedAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: true, collection: 'superadminGrants' },
)

// One grant per user — re-granting an already-granted user must be a
// 409 (or an idempotent no-op the route layer chooses; the schema
// enforces "no two rows for the same userId" so the repo's upsert
// path is correct under concurrent writers).
SuperadminGrantSchema.index({ userId: 1 }, { unique: true })

export const SuperadminGrantModel = mongoose.model<ISuperadminGrant>(
  'SuperadminGrant',
  SuperadminGrantSchema,
)
