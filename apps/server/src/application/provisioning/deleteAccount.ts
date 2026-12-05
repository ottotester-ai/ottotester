/**
 * deleteAccount / recoverAccount — the self-service "delete my account"
 * lifecycle. The inverse of `provisionPersonalOrg`:
 * application-layer orchestration across the Better Auth org API, the org
 * repository, and the user soft-delete.
 *
 * Two paths, set by `RECOVERY_WINDOW_DAYS`:
 *   - With a recovery window (more than 0 days), nothing is destroyed here.
 *     `deleteAccount` marks the account and the orgs the user solely owns
 *     for deletion (the `hardDeleteSweep` removes them once the window
 *     ends) and removes the user from shared orgs. `recoverAccount` undoes
 *     it within the window.
 *   - With no window (0, the default), the delete is permanent on the spot
 *     and ends in `deleteOrphanUser`.
 *
 * Fan-out per org the user belongs to:
 *   - sole member (personal org)                → softDeleteOrg
 *   - sole owner of a shared org (others remain) → BLOCK the whole delete
 *   - any other membership of a shared org       → self-leave (Better Auth)
 *
 * The block is all-or-nothing: if ANY org would be left owner-less with
 * other members still in it, the whole deletion is refused and nothing is
 * touched — the operator transfers ownership or removes members first.
 */
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import * as orgRepo from '@server/domain/orgs/orgRepository.js'
import { hardDeleteOrg } from './hardDelete.js'
import type { OrgWithRole } from '@server/db/models/Org.js'
import {
  softDeleteUser,
  restoreUser,
  getUserDeletedAt,
  deleteOrphanUser,
} from '@server/domain/users/index.js'
import { RECOVERY_WINDOW_MS, RECOVERY_WINDOW_DAYS } from '@server/domain/orgs/index.js'
import { isSuperadminUser } from '@server/domain/superadminGrants/index.js'

/**
 * Thrown when the user is the sole owner of a shared org that still has
 * other members. Carries the blocking orgs so the route can render a
 * plain-language message; mapped to 409, and nothing is deleted.
 */
export class SoleOwnerOfSharedOrgError extends Error {
  readonly code = 'SOLE_OWNER_OF_SHARED_ORG'
  constructor(readonly orgs: Array<{ id: string; name: string; memberCount: number }>) {
    super(`Cannot delete account: sole owner of ${orgs.length} shared organization(s)`)
    this.name = 'SoleOwnerOfSharedOrgError'
  }
}

/**
 * Thrown when a PERMANENT account delete (window 0) can't safely run
 * because the orphan purge it ends with would reject the user AFTER their
 * orgs were destroyed — leaving the account alive with its data gone.
 * Two causes, both refused before any mutation:
 *   - `superadmin`: `deleteOrphanUser` refuses a superadmin; revoke the
 *     grant first.
 *   - `pending-deletions`: the user still has a membership in a
 *     soft-deleted org (from a prior positive-window era), which would
 *     survive the active-org cleanup and block the purge.
 * The route maps this to 409; nothing is deleted.
 */
export class PermanentAccountDeleteBlockedError extends Error {
  readonly code = 'PERMANENT_ACCOUNT_DELETE_BLOCKED'
  constructor(readonly cause: 'superadmin' | 'pending-deletions') {
    super(`Cannot permanently delete account: ${cause}`)
    this.name = 'PermanentAccountDeleteBlockedError'
  }
}

type Classification =
  | { kind: 'sole-member'; orgId: string }
  | { kind: 'leave'; orgId: string }
  | { kind: 'block'; orgId: string; name: string; memberCount: number }

/** Decide what deletion does to one org the user belongs to. A read-only
 * classification — no mutation — so pass 1 can refuse before pass 2 acts. */
async function classifyOrg(org: OrgWithRole): Promise<Classification> {
  const members = await orgRepo.listMembersWithRoleForOrg(org._id)
  if (members.length <= 1) return { kind: 'sole-member', orgId: org._id }
  const owners = members.filter((m) => m.role === 'owner')
  if (org.role === 'owner' && owners.length === 1) {
    return { kind: 'block', orgId: org._id, name: org.name, memberCount: members.length }
  }
  return { kind: 'leave', orgId: org._id }
}

export interface DeleteAccountInput {
  userId: string
  /** The acting user's request headers — Better Auth's `leaveOrganization`
   * resolves the session (self-leave) from them. */
  headers: Headers
}

export interface DeleteAccountResult {
  /** When the account is held for recovery, the moment it was marked.
   * `null` when the window is 0 — the account was deleted
   * permanently on the spot, so there is nothing to recover and no
   * hold timestamp. */
  deletedAt: Date | null
  /** True when the window is 0: the account and its sole-owned orgs
   * were hard-deleted immediately rather than held. */
  permanent: boolean
  /** Sole-owned orgs removed with the account — soft-deleted when held,
   * hard-deleted when `permanent`. */
  softDeletedOrgIds: string[]
  leftOrgIds: string[]
}

export async function deleteAccount(input: DeleteAccountInput): Promise<DeleteAccountResult> {
  const { userId, headers } = input
  const orgs = await orgRepo.listOrgsForUser(userId)

  // Pass 1 — classify every org; refuse up-front if any would strand
  // other members. Nothing is mutated in this pass.
  const classified = await Promise.all(orgs.map(classifyOrg))
  const blocked = classified.filter(
    (c): c is Extract<Classification, { kind: 'block' }> => c.kind === 'block',
  )
  if (blocked.length > 0) {
    throw new SoleOwnerOfSharedOrgError(
      blocked.map((b) => ({ id: b.orgId, name: b.name, memberCount: b.memberCount })),
    )
  }

  // With no recovery hold (RECOVERY_WINDOW_DAYS=0, the default) the
  // deletion is permanent on the spot: a held (soft-deleted) account is
  // instantly past its zero-length window and unrecoverable, which reads
  // as a dead "recover" screen. So hard-delete instead. A
  // positive window keeps the reversible flow.
  const permanent = RECOVERY_WINDOW_DAYS === 0

  // Permanent path ends in `deleteOrphanUser`, which refuses a superadmin
  // or any user who still has a membership after the active-org cleanup.
  // Check both BEFORE mutating, so we never destroy orgs and then fail the
  // purge — which would strand the account with its data gone.
  if (permanent) {
    if (await isSuperadminUser(userId)) {
      throw new PermanentAccountDeleteBlockedError('superadmin')
    }
    // Every active-org membership is removed in pass 2; a membership that
    // is NOT in an active org (a leftover soft-deleted org) would survive
    // and block the purge. Refuse rather than half-delete.
    const totalMemberships = await orgRepo.countOrgMembershipsForUser(userId)
    if (totalMemberships > orgs.length) {
      throw new PermanentAccountDeleteBlockedError('pending-deletions')
    }
  }

  // Pass 2 — execute. Sole-member orgs are removed (soft-deleted and
  // ride the sweep when held; hard-deleted via the cascade when
  // permanent); shared orgs are left via Better Auth's self-leave.
  const auth = getAuth()
  const softDeletedOrgIds: string[] = []
  const leftOrgIds: string[] = []
  for (const c of classified) {
    if (c.kind === 'sole-member') {
      if (permanent) {
        await hardDeleteOrg(c.orgId)
      } else {
        await orgRepo.softDeleteOrg(c.orgId)
      }
      softDeletedOrgIds.push(c.orgId)
    } else if (c.kind === 'leave') {
      await auth.api.leaveOrganization({
        body: { organizationId: c.orgId },
        headers,
      })
      leftOrgIds.push(c.orgId)
    }
  }

  // Finally the account itself. Held: `softDeleteUser` marks it and
  // revokes sessions (the sign-in guard keeps them out until recovery).
  // Permanent: the loop above cleared every org membership, so the user
  // is now an orphan and `deleteOrphanUser` purges the identity outright
  // (it also removes sessions). Reuses the same purge the sweep runs.
  if (permanent) {
    await deleteOrphanUser(userId)
    return { deletedAt: null, permanent, softDeletedOrgIds, leftOrgIds }
  }
  const deletedAt = await softDeleteUser(userId)
  return { deletedAt, permanent, softDeletedOrgIds, leftOrgIds }
}

/**
 * Thrown when there is nothing to restore — the account isn't scheduled
 * for deletion, or the 30-day window has already passed (don't resurrect
 * a lapsed deletion just because the sweep ran late). The route maps it
 * to 409, and no restore / audit row is written.
 */
export class AccountNotRecoverableError extends Error {
  readonly code = 'ACCOUNT_NOT_RECOVERABLE'
  constructor() {
    super('No pending account deletion to restore, or the recovery window has passed')
    this.name = 'AccountNotRecoverableError'
  }
}

/**
 * Undo a pending deletion within the 30-day hold: restore the account and
 * the orgs the user owned (soft-deleted alongside it). Refuses when the
 * account isn't actually pending or the window has passed — so recovery
 * can't run unconditionally or resurrect a lapsed deletion. Shared-org
 * memberships are NOT restored by design — the user rejoins by
 * re-invitation (a rule of the recovery flow).
 */
export async function recoverAccount(userId: string): Promise<void> {
  const deletedAt = await getUserDeletedAt(userId)
  if (!deletedAt || Date.now() - deletedAt.getTime() > RECOVERY_WINDOW_MS) {
    throw new AccountNotRecoverableError()
  }
  await restoreUser(userId)
  const orgs = await orgRepo.listDeletedOrgsForUser(userId)
  for (const org of orgs) {
    await orgRepo.recoverOrg(org._id)
  }
}
