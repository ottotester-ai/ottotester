/**
 * Backfill `users.welcomeEmailSentAt` for pre-existing users.
 *
 * Phase 5c-2 wires a `databaseHooks.session.create.after` callback
 * that fires the welcome email once per user (gated by
 * `welcomeEmailSentAt`). Without this backfill, every existing user
 * would get a "welcome to OttoTester" email the next time they sign
 * in — wrong UX, possibly embarrassing depending on inbox volume.
 *
 * Idempotent. Stamps any user without the field; users that already
 * have it (because they signed in post-Phase-5c-2 and got the real
 * welcome email) are left alone.
 *
 * Stamps with an arbitrary historical timestamp so the value
 * truthfully reflects "this user joined before the welcome-email
 * trigger existed." Picking `users.createdAt` would misrepresent
 * when the email was sent (it wasn't); a sentinel-ish epoch makes
 * the suppress-only intent obvious.
 */
import mongoose from 'mongoose'

const SUPPRESS_SENTINEL = new Date('1970-01-01T00:00:00Z')

export async function backfillWelcomeEmailSentAt(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ stamped: number }> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillWelcomeEmailSentAt] mongoose.connection.db is undefined')

  const result = await db.collection('users').updateMany(
    { welcomeEmailSentAt: { $exists: false } },
    { $set: { welcomeEmailSentAt: SUPPRESS_SENTINEL } },
  )
  if ((result.modifiedCount ?? 0) > 0) {
    log('info', `Stamped welcomeEmailSentAt suppression on ${result.modifiedCount} pre-existing user(s)`)
  }
  return { stamped: result.modifiedCount ?? 0 }
}
