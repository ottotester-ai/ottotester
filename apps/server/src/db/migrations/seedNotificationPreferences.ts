/**
 * Boot migration: seed a default `NotificationPreference` doc for
 * every existing user (ADR 0012).
 *
 * The notification system filters intended transports by reading the
 * recipient's pref doc; users without a doc fall through to the
 * compiled-in `DEFAULT_PREFERENCES` at read time, so this migration
 * is a *materialization* of those defaults, not a correctness gate.
 * Skipping it would leave existing users with the same effective
 * prefs (defaults), but their `Account → Notifications` settings
 * page would render against an empty matrix — confusing, since the
 * checkboxes wouldn't reflect "this is your current state."
 * Materializing the defaults makes the UI render accurate from day
 * one.
 *
 * Idempotent. `seedDefaults(userId)` checks for an existing doc and
 * no-ops if found; only fresh-user-no-doc cases get written.
 *
 * Runs once at boot via the standard migration suite in
 * `apps/server/src/index.ts`. Returns `{ checked, created }` so the
 * boot log shows what happened.
 */
import mongoose from 'mongoose'
import * as prefRepo from '@server/domain/notifications/notificationPreferenceRepository.js'

export async function seedNotificationPreferences(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ checked: number; created: number }> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[seedNotificationPreferences] mongoose.connection.db is undefined')

  // Read every existing user id. At v1 scale (~tens to low
  // hundreds), a per-user seed loop is fine; if user counts grow
  // past ~10k this should switch to a bulkWrite-with-$setOnInsert
  // pattern to cut round trips. Documented here so future-us doesn't
  // need to rediscover the trade-off.
  const users = await db
    .collection('users')
    .find<{ _id: string }>({}, { projection: { _id: 1 } })
    .toArray()

  let created = 0
  for (const user of users) {
    const userId = String(user._id)
    try {
      const res = await prefRepo.seedDefaults(userId)
      if (res.created) created++
    } catch (e) {
      // Best-effort: a single user's seed failing shouldn't abort
      // the migration. Log + continue. The pref-resolution code
      // path falls through to DEFAULT_PREFERENCES anyway, so a
      // missed seed only degrades the UI experience for that one
      // user (their settings page would render against an empty
      // matrix until they edit something).
      const reason = e instanceof Error ? e.message : String(e)
      log('warn', `Failed to seed prefs for user ${userId}: ${reason}`)
    }
  }

  if (created > 0) {
    log('info', `Seeded default notification preferences for ${created} user(s) (of ${users.length} checked)`)
  }
  return { checked: users.length, created }
}
