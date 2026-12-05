/**
 * notificationPreferenceRepository — per-user pref API for the
 * `NotificationPreference` collection (ADR 0012).
 *
 * Two callers:
 *   1. `notify()` reads via `getForUser` to filter the intended
 *      transport list before enqueueing outbox rows.
 *   2. The `Account → Notifications` settings page reads via
 *      `getMatrixForUser` (gets a fully-populated matrix with
 *      defaults filled in) and writes via `upsertForUser`.
 *
 * The boot migration uses `seedDefaults` to populate a doc for every
 * existing user. Same idempotent helper is the right call site for
 * new-user signup once the auth flow is wired.
 */
import {
  NotificationPreference,
  DEFAULT_PREFERENCES,
  fullMatrixForUser,
  resolveTransports,
  type NotificationPreferenceRow,
  type PreferenceEntry,
  type PreferenceMatrix,
  type TransportPrefs,
} from '@server/db/models/NotificationPreference.js'
import { NOTIFICATION_EVENT_TYPES, type NotificationEventType } from '@server/db/models/Notification.js'

/** Lookup set for input validation in `upsertForUser`. Built once at
 * module load from the canonical event-type list. */
const KNOWN_EVENT_TYPES = new Set<string>(NOTIFICATION_EVENT_TYPES)

export type {
  NotificationPreferenceRow,
  PreferenceMatrix,
  TransportPrefs,
}
export { DEFAULT_PREFERENCES }

/** Raw doc read. Returns the user's pref doc, or null if they don't
 * have one (e.g. user predates the boot migration, or migration
 * hasn't run yet). Callers that need the resolved matrix (with
 * defaults filled in) should use `getMatrixForUser` instead. */
export async function getForUser(userId: string): Promise<NotificationPreferenceRow | null> {
  return NotificationPreference.findOne({ userId }).lean<NotificationPreferenceRow | null>()
}

/** Resolution helper for a single event type — the hot path that
 * `notify()` runs. Reads the doc (potentially null) and falls
 * through to `DEFAULT_PREFERENCES` for events not explicitly stored.
 * Caches nothing; if `notify()` ever shows up in profiles we can
 * add a per-process cache keyed on userId with a short TTL. */
export async function resolveForEvent(
  userId: string,
  eventType: NotificationEventType,
): Promise<TransportPrefs> {
  const doc = await getForUser(userId)
  return resolveTransports(doc, eventType)
}

/** Settings-page read. Returns a fully-populated matrix with
 * defaults filled in for every event type. The UI renders the whole
 * matrix regardless of which events the user has explicitly touched.
 */
export async function getMatrixForUser(userId: string): Promise<PreferenceMatrix> {
  const doc = await getForUser(userId)
  return fullMatrixForUser(doc)
}

/** Settings-page write. Merges new prefs into the user's existing
 * preference array. Idempotent — creates the doc if it doesn't exist,
 * overwrites otherwise. The write is shape-conservative: only the
 * events present in `matrix` get updated; absent events leave any
 * existing entry alone. Callers that want to clear an event should
 * explicitly include it with the default values.
 *
 * Unknown event-type keys (typos, stale client builds, malicious
 * input) are filtered against `NOTIFICATION_EVENT_TYPES` and silently
 * dropped — they never persist to the doc. Silent vs throwing
 * because the settings page might lag a new-event deploy by one
 * frontend build and we'd rather degrade gracefully than 400 the
 * whole save.
 *
 * Implementation: read-merge-write the whole `preferences` array
 * atomically. Earlier attempts used per-key `$set` paths or a
 * Mongoose Map; both broke on the dot in event-type names
 * (`member.invited`, `run.failed`) because Mongo treats `.` as a
 * path separator and Mongoose Maps reject dotted keys
 * outright. The array shape sidesteps both. The read+write isn't
 * strictly transactional, but the preference UI is single-user;
 * concurrent same-user writes are rare and last-write-wins is the
 * intended behavior anyway. */
export async function upsertForUser(
  userId: string,
  matrix: Partial<PreferenceMatrix>,
): Promise<NotificationPreferenceRow> {
  const existing = await NotificationPreference.findOne({ userId }).lean<NotificationPreferenceRow | null>()
  const merged = new Map<string, TransportPrefs>()
  if (existing && Array.isArray(existing.preferences)) {
    for (const entry of existing.preferences) {
      if (!entry || !KNOWN_EVENT_TYPES.has(entry.eventType)) continue
      merged.set(entry.eventType, {
        inApp: !!entry.inApp,
        email: !!entry.email,
        ...(entry.settings ? { settings: entry.settings } : {}),
      })
    }
  }
  for (const [eventType, prefs] of Object.entries(matrix)) {
    if (!prefs) continue
    if (!KNOWN_EVENT_TYPES.has(eventType)) continue
    merged.set(eventType, prefs)
  }

  const preferences: PreferenceEntry[] = Array.from(merged, ([eventType, p]) => ({
    eventType: eventType as NotificationEventType,
    inApp: p.inApp,
    email: p.email,
    // Carry settings through the round-trip. Undefined when not set
    // (most events ignore it); the schema marks the field optional
    // so undefined doesn't persist a Mongo null/empty.
    ...(p.settings ? { settings: p.settings } : {}),
  }))

  const doc = await NotificationPreference.findOneAndUpdate(
    { userId },
    {
      $set: { preferences },
      $setOnInsert: { userId },
    },
    { returnDocument: 'after', upsert: true },
  ).lean<NotificationPreferenceRow>()

  return doc
}

/** Idempotent seed. Called by the boot migration for every existing
 * user, and by the new-user signup path when the auth flow wires
 * notifications.
 *
 * Atomic single-write via `findOneAndUpdate` with `$setOnInsert` —
 * the alternative (findOne-then-create) races under concurrent calls
 * for the same userId (two signup flows could both observe no doc,
 * then one hits a duplicate-key error on the unique userId index).
 * The upsert path takes a Mongo-side write lock on the unique key,
 * so even concurrent callers serialize cleanly: first wins (created),
 * second sees the existing doc (not created). */
export async function seedDefaults(userId: string): Promise<{ created: boolean }> {
  // Build the defaults array outside the upsert so it's hoisted out
  // of the doc-conflict path if the upsert decides "already exists."
  const preferences: PreferenceEntry[] = Object.entries(DEFAULT_PREFERENCES).map(
    ([eventType, p]) => ({
      eventType: eventType as NotificationEventType,
      inApp: p.inApp,
      email: p.email,
    }),
  )

  // `upsert: true` + `$setOnInsert` only writes the field on insert,
  // leaving any existing doc's preferences untouched. The `rawResult`
  // flag tells findOneAndUpdate to return the Mongo-level
  // ModifyResult so we can distinguish insert from match.
  const result = await NotificationPreference.findOneAndUpdate(
    { userId },
    { $setOnInsert: { userId, preferences } },
    { upsert: true, new: false, rawResult: true },
  )
  // Mongoose's rawResult shape: `lastErrorObject.updatedExisting === false`
  // means the upsert created a new doc.
  const lastError = (result as unknown as { lastErrorObject?: { updatedExisting?: boolean } })
    ?.lastErrorObject
  const created = lastError?.updatedExisting === false
  return { created }
}

/** Test/dev helper for deterministic state in integration tests. */
export async function _deleteForUserInTests(userId: string): Promise<void> {
  await NotificationPreference.deleteMany({ userId })
}
