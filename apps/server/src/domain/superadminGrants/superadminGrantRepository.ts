/**
 * SuperadminGrant lifecycle and queries — the ONLY module that imports
 * the `SuperadminGrantModel` Mongoose handle.
 *
 * Mirrors the shape of `domain/teams/teamRepository.ts` and
 * `domain/workspaces/memberships/workspaceMembershipRepository.ts`:
 * named function exports, no class, typed errors for route-friendly
 * 409 / 404 translations.
 *
 * The grant collection is the source of truth for "who is a
 * superadmin?" — `requireSuperadmin` reads from here, NOT from the
 * `users.isSuperadmin` flag, on every request. The User-doc flag is
 * still WRITTEN as a projection (so Better Auth's admin plugin's
 * `adminUserIds` allowlist and any older readers of
 * `req.user.isSuperadmin` keep working), but it is no longer
 * authoritative. See `requireSuperadmin` for the read-side contract
 * and `application/access/superadminGrantUserSync.ts` for the write-
 * side projection.
 *
 * Layering rule: external imports of `SuperadminGrantModel` are
 * forbidden. Add new query / write shapes here.
 */
import { randomUUID } from 'crypto'
import {
  SuperadminGrantModel,
  type ISuperadminGrant,
} from '@server/db/models/SuperadminGrant.js'

// ── Types ────────────────────────────────────────────────────────────

export interface CreateSuperadminGrantInput {
  userId: string
  grantedBy: string
  /** Override the generated UUID. Tests + bootstrap. */
  _id?: string
  /** Override the default `Date.now()`. Tests + bootstrap (so a single
   * bootstrap pass can stamp every seed grant with one timestamp). */
  grantedAt?: Date
}

/** Sentinel value for `grantedBy` on the first-boot env-bootstrap
 * grants. Distinguishes "promoted from env on first boot" from
 * "promoted by a human grantor" in audit queries and the admin UI.
 * Lives in the repo module so every consumer (bootstrap, audit
 * filters, UI) refers to the same string. */
export const SYSTEM_BOOTSTRAP_GRANTOR = 'system:bootstrap'

/** Grantor for the grant an install's earliest account receives when no
 * global admin exists and `INITIAL_SUPERADMINS` names nobody. Kept apart
 * from `SYSTEM_BOOTSTRAP_GRANTOR` so the Admins page and the audit log can
 * say which rule made the admin. */
export const FIRST_ACCOUNT_GRANTOR = 'system:first-account'

/** The fixed `_id` that grant is saved under. Two servers, or two sign-ups
 * at once, can each decide the install needs a first admin; the unique
 * `_id` lets the database keep exactly one of their writes. */
export const FIRST_ACCOUNT_GRANT_ID = 'first-account'

/** Thrown when create would violate the unique-userId invariant on the
 * grants collection — the user already has an active grant. The route
 * handler translates to a 409. Same shape as `TeamNameAlreadyExistsError`. */
export class SuperadminGrantAlreadyExistsError extends Error {
  readonly userId: string
  constructor(userId: string) {
    super(`User '${userId}' already holds a superadmin grant.`)
    this.name = 'SuperadminGrantAlreadyExistsError'
    this.userId = userId
  }
}

/** Thrown when revoke targets a user with no existing grant. Routes
 * translate to 404. Throwing rather than returning null is load-
 * bearing for `auditedAction` correctness — a return-of-null records
 * as `result: 'success'`, masking the miss. */
export class SuperadminGrantNotFoundError extends Error {
  readonly userId: string
  constructor(userId: string) {
    super(`No superadmin grant exists for user '${userId}'.`)
    this.name = 'SuperadminGrantNotFoundError'
    this.userId = userId
  }
}

// ── Reads ─────────────────────────────────────────────────────────────

/** Returns the grant for a user, or null. Used by `requireSuperadmin`
 * on EVERY request to determine current superadmin status — so revoke
 * takes effect on the next request from the affected user. Backed by
 * the unique index on `userId`. */
export async function findGrantByUserId(
  userId: string,
): Promise<ISuperadminGrant | null> {
  return SuperadminGrantModel.findOne({ userId }).exec()
}

/** Returns true iff the user holds a current grant. Convenience
 * wrapper over `findGrantByUserId` for the middleware hot path. */
export async function isSuperadminUser(userId: string): Promise<boolean> {
  const row = await SuperadminGrantModel.findOne({ userId }, { _id: 1 }).lean().exec()
  return row != null
}

/** Lists every active grant, sorted by `grantedAt` ascending (oldest
 * first — matches the audit-log chronology). Used by the admin
 * directory view. */
export async function listAllGrants(): Promise<ISuperadminGrant[]> {
  return SuperadminGrantModel.find({}).sort({ grantedAt: 1 }).exec()
}

/** Returns the count of grants currently in the collection.
 *
 * Used by the bootstrap idempotency gate — "if empty, seed from env;
 * otherwise leave alone." We use `countDocuments({})` rather than
 * `estimatedDocumentCount()` deliberately: estimated counts read
 * collection metadata which can lag the actual row count, and a
 * stale-zero on a populated collection would re-trigger env seeding
 * (resurrecting deliberately-revoked grants) while a stale-non-zero
 * on a truly empty collection would skip the only bootstrap pass.
 * The collection is small (handful of rows even at scale) so the
 * exact count cost is negligible. */
export async function countAllGrants(): Promise<number> {
  return SuperadminGrantModel.countDocuments({}).exec()
}

// ── Writes ────────────────────────────────────────────────────────────

/** Create a fresh grant. Throws `SuperadminGrantAlreadyExistsError`
 * on duplicate userId. Caller is responsible for the audit row (the
 * route wraps in `auditedAction`) AND for projecting the grant onto
 * the User doc's `isSuperadmin` flag via the sync helper — the repo
 * touches only its own collection. */
export async function createGrant(
  input: CreateSuperadminGrantInput,
): Promise<ISuperadminGrant> {
  const _id = input._id ?? randomUUID()
  const grantedAt = input.grantedAt ?? new Date()
  try {
    const doc = await SuperadminGrantModel.create({
      _id,
      userId: input.userId,
      grantedBy: input.grantedBy,
      grantedAt,
    })
    return doc
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new SuperadminGrantAlreadyExistsError(input.userId)
    }
    throw err
  }
}

/** Delete a grant by userId. Returns the deleted row for the route's
 * audit `before` snapshot. Throws `SuperadminGrantNotFoundError` if
 * no row matched. Caller is responsible for the audit row AND for
 * clearing the User-doc projection. */
export async function deleteGrantByUserId(
  userId: string,
): Promise<ISuperadminGrant> {
  const doc = await SuperadminGrantModel.findOneAndDelete({ userId }).exec()
  if (!doc) {
    throw new SuperadminGrantNotFoundError(userId)
  }
  return doc
}

// ── Internals ────────────────────────────────────────────────────────

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000
}
