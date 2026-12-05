/**
 * Convert legacy org-tier `tester` / `reviewer` member rows to the
 * governance-only role `member`.
 *
 * The org tier used to carry four roles: `owner | admin | tester
 * | reviewer`. It is now the governance-only
 * set `owner | admin | billing | member`; the operational roles
 * (`tester` / `reviewer`) moved to the workspace tier.
 *
 * Lifetime: this migration is meaningful only for dev DBs that
 * were populated under the older model. Greenfield prod boots
 * are a no-op (no `tester` / `reviewer` rows exist). The file
 * stays in the migrations directory for at least one release after
 * the change lands so any partially-migrated dev DB completes the
 * transition on next boot.
 *
 * Boot order: MUST run AFTER `backfillWorkspaceMemberships`. The
 * backfill writes a workspace-tier grant for every legacy
 * tester/reviewer org member; this migration then converts the
 * org-tier role to `member` so the user retains their workspace
 * access (via the new WorkspaceMembership row) but no longer
 * carries an operational role at the org tier (where it has no
 * meaning anymore). Reversing the order would lose access for
 * tester/reviewer users — the backfill needs the legacy role
 * string to map correctly.
 *
 * Idempotent. The role-conversion uses `updateMany` filtered on the
 * legacy values, so re-runs after the conversion are no-ops.
 */
import mongoose from 'mongoose'

export interface MigrationResult {
  testersConverted: number
  reviewersConverted: number
  invitationTestersConverted: number
  invitationReviewersConverted: number
}

export async function migrateOrgRoleToGovernance(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<MigrationResult> {
  const db = mongoose.connection.db
  if (!db) {
    log('warn', 'mongoose.connection.db not available — skipping migration')
    return {
      testersConverted: 0,
      reviewersConverted: 0,
      invitationTestersConverted: 0,
      invitationReviewersConverted: 0,
    }
  }
  const members = db.collection('members')

  // Two separate updateMany calls instead of `$in` so the result
  // count breaks down per legacy role — useful in the boot log and
  // in any "did the migration find anything?" check.
  const testerResult = await members.updateMany(
    { role: 'tester' } as never,
    { $set: { role: 'member' } },
  )
  const reviewerResult = await members.updateMany(
    { role: 'reviewer' } as never,
    { $set: { role: 'member' } },
  )

  // Also migrate pending invitation rows. Without this, an invitation
  // that pre-dates PR 3 carries a legacy role string ('tester' or
  // 'reviewer') in Better Auth's `invitations` collection; accepting
  // it post-migration would mint a fresh `members` row with that
  // legacy role, silently re-introducing what we just cleared from
  // `members`. Filter on `status: 'pending'` so we don't rewrite
  // already-accepted / canceled / rejected rows — those carry
  // historical state and shouldn't be edited.
  const invitations = db.collection('invitations')
  const invTesterResult = await invitations.updateMany(
    { role: 'tester', status: 'pending' } as never,
    { $set: { role: 'member' } },
  )
  const invReviewerResult = await invitations.updateMany(
    { role: 'reviewer', status: 'pending' } as never,
    { $set: { role: 'member' } },
  )

  const out: MigrationResult = {
    testersConverted: testerResult.modifiedCount ?? 0,
    reviewersConverted: reviewerResult.modifiedCount ?? 0,
    invitationTestersConverted: invTesterResult.modifiedCount ?? 0,
    invitationReviewersConverted: invReviewerResult.modifiedCount ?? 0,
  }
  log(
    'info',
    `converted ${out.testersConverted} tester + ${out.reviewersConverted} reviewer org-tier member row(s); ` +
      `${out.invitationTestersConverted} tester + ${out.invitationReviewersConverted} reviewer pending invitation(s) to 'member'`,
  )
  return out
}
