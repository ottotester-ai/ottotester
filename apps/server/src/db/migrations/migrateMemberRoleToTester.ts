/**
 * Rename `members.role: 'member'` → `'tester'`.
 *
 * Each role string in the four-role enum now describes what the
 * person *does* in the product:
 *   owner — billing + transfer ownership + delete org
 *   admin — manage members + settings + workspaces
 *   tester — author/edit/delete tests, runs (no decrypted creds)
 *   reviewer — read-only on test artifacts
 *
 * Older records carry `role: 'member'`; this migration walks
 * the `members` collection once at boot and rewrites them. Idempotent
 * (only matches `role: 'member'`; re-running on an already-migrated
 * DB is a no-op).
 *
 * Better Auth's role field is a free-form string, so the rename is
 * purely a value swap — no schema change.
 */
import mongoose from 'mongoose'

interface Result {
  membersRenamed: number
}

export async function migrateMemberRoleToTester(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<Result> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[migrateMemberRoleToTester] mongoose.connection.db is undefined')

  const result = await db.collection('members').updateMany(
    { role: 'member' },
    { $set: { role: 'tester' } },
  )
  if ((result.modifiedCount ?? 0) > 0) {
    log('info', `Renamed role 'member' → 'tester' on ${result.modifiedCount} member record(s)`)
  }
  return { membersRenamed: result.modifiedCount ?? 0 }
}
