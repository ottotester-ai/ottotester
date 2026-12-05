/**
 * NotificationPreference — per-user preference matrix (ADR 0012).
 *
 * One doc per user holding their `event × transport` preference
 * matrix. `notify()` looks up the recipient's doc and filters the
 * intended transport list before enqueueing outbox rows; the
 * `Account → Notifications` settings page reads + writes the same
 * doc.
 *
 * Storage shape: an array of `{ eventType, inApp, email }` subdocs.
 * Sparse — events the user has never edited are absent from the array
 * and fall through to the compiled-in `DEFAULT_PREFERENCES` at read
 * time. New users get a fully-populated doc via the boot migration;
 * users who exist before a new event type ships will fall back to the
 * default for that event until they touch the preference page.
 *
 * Why an array (not a Map): every event type contains a `.` (e.g.
 * `member.invited`, `run.failed`). Mongoose Maps reject keys with `.`
 * or `$`, and MongoDB's own dot-as-path semantics make object keys
 * with dots a recurring footgun (an earlier dotted-path persistence
 * bug was one symptom). An array of subdocs sidesteps
 * both: subdoc fields are validated cleanly, and there's no shape
 * ambiguity between Map and plain-object reads under `.lean()`.
 *
 * The UI presents events in groups (Runs / Schedule / Agents /
 * Membership) with group-level master toggles, but storage stays
 * fine-grained — the groups are presentation only.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'

import { NOTIFICATION_EVENT_TYPES, type NotificationEventType } from './Notification.js'

export interface TransportPrefs {
  inApp: boolean
  email: boolean
  /** Optional event-specific settings (carried through from the
   * stored `PreferenceEntry.settings`). Most events ignore it;
   * `run.completed` reads `settings.pdfType` to pick which PDF
   * the attachment builder generates. */
  settings?: PreferenceEventSettings
}

/**
 * Event-specific configuration carried alongside the transport
 * flags. Today only `run.completed` uses it (to pick which PDF
 * gets attached to the email). Other events leave it
 * `undefined`. Keeping the shape generic (string→string map
 * rather than per-event interfaces) means future events can
 * add their own settings without a schema migration; the cost
 * is that callers branch on `eventType` to know which keys are
 * valid for a given entry — same trade Mongoose Mixed-typed
 * subdocs make elsewhere in this codebase.
 *
 * Valid keys per event:
 *   - `run.completed`:
 *       - `pdfType: 'summary' | 'detailed'` — which PDF gets
 *         attached. Defaults to `'summary'` when unset (the
 *         smaller, faster-rendering PDF).
 */
export interface PreferenceEventSettings {
  [key: string]: string | undefined
}

/** One row in the preferences array — event identity + the two
 * transport flags inline + optional event-specific settings.
 * Kept flat so the subdoc schema is trivial and queries stay
 * readable. */
export interface PreferenceEntry {
  eventType: NotificationEventType
  inApp: boolean
  email: boolean
  /** Event-specific options. Optional — most events don't need
   * any. See `PreferenceEventSettings` for the per-event key
   * registry. */
  settings?: PreferenceEventSettings
}

/** The matrix backing data shape used by callers that want a flat
 * lookup. Built from the stored array via `fullMatrixForUser`. */
export type PreferenceMatrix = Record<NotificationEventType, TransportPrefs>

/** Per-event defaults, applied at:
 *   - Boot migration time, when seeding a doc for an existing user.
 *   - New-user signup, when creating their first preference doc.
 *   - Resolution time (`resolveTransports`), for events absent from
 *     a user's doc.
 *
 * Values picked per the ADR 0012 v1 table: in-app on for everything
 * (the bell icon is the low-friction surface); email on for the
 * less-frequent operationally-critical events (schedule dispatch
 * failure, agent budget tripped) and off for the high-frequency
 * ones (run lifecycle, member invited). */
export const DEFAULT_PREFERENCES: PreferenceMatrix = {
  'run.failed':              { inApp: true, email: false },
  'run.regressed':           { inApp: true, email: false },
  // run.completed fires on EVERY completed run regardless of
  // outcome — high volume on busy variants. Defaults to OFF on
  // both transports so users opt in deliberately. The intended
  // use case is the per-run PDF email; the in-app bell would
  // otherwise drown out the actionable run.failed/run.regressed
  // events.
  'run.completed':           { inApp: false, email: false },
  'schedule.dispatch_failed': { inApp: true, email: true },
  'agent.budget_tripped':    { inApp: true, email: true },
  // Platform-tier ops alerts: both transports on. Only Global
  // Admins are in scope (superadmin-scoped events), so this is
  // effectively default-on for them and invisible to everyone else.
  // These are the platform's safety net (a model dropping out of
  // health, a maintenance job failing), so they default opt-out
  // rather than opt-in. Additive-only: `fullMatrixForUser` fills these
  // defaults for any user who hasn't explicitly stored a preference,
  // so existing users pick them up with no migration.
  'model.health_failed':     { inApp: true, email: true },
  'model.unavailable':       { inApp: true, email: true },
  // A new release is news, not an alarm: the bell only, unless an admin
  // turns email on.
  'release.available':       { inApp: true, email: false },
  'schedule.job_failed':     { inApp: true, email: true },
  'member.invited':          { inApp: true, email: false },
  // Slack channel broken — admin-tier operationally-critical signal
  // (the customer's Slack integration stopped delivering). Email +
  // in-app both on so the admin can act on it; not Slack-eligible
  // (Slack is what's broken).
  'slack.integration_broken': { inApp: true, email: true },
}

export interface NotificationPreferenceRow {
  _id: string
  /** FK → User; unique. One pref doc per user. */
  userId: string
  /** Array of `{ eventType, inApp, email }` entries. At most one
   * entry per eventType — `upsertForUser` enforces this. Legacy docs
   * written before the array migration may surface this field as an
   * empty object `{}` (from the prior Map schema) or missing entirely;
   * `resolveTransports` treats either shape as "no prefs stored" and
   * falls through to `DEFAULT_PREFERENCES`. */
  preferences: PreferenceEntry[]
  createdAt: Date
  updatedAt: Date
}

export interface INotificationPreference extends Document<string>, NotificationPreferenceRow {}

const PreferenceEntrySchema = new Schema<PreferenceEntry>({
  eventType: {
    type: String,
    required: true,
    enum: NOTIFICATION_EVENT_TYPES as unknown as string[],
  },
  inApp: { type: Boolean, required: true, default: true },
  email: { type: Boolean, required: true, default: false },
  // Event-specific JSON map — Mongoose `Mixed` so the shape is
  // open (per-event keys; see `PreferenceEventSettings`). Optional
  // — existing docs without the field round-trip cleanly.
  settings: { type: Schema.Types.Mixed, required: false, default: undefined },
}, { _id: false })

const NotificationPreferenceSchema = new Schema<INotificationPreference>({
  _id: { type: String, default: () => randomUUID() },
  userId: { type: String, required: true, unique: true, index: true },
  preferences: {
    type: [PreferenceEntrySchema],
    required: true,
    default: () => [],
  },
}, { timestamps: true })

export const NotificationPreference = mongoose.model<INotificationPreference>(
  'NotificationPreference',
  NotificationPreferenceSchema,
)

/** Read-side helper: given a user's pref doc (or null) and an event
 * type, return the effective transport preferences. Falls through to
 * `DEFAULT_PREFERENCES[eventType]` when the user has no doc, has a
 * doc with no entry for the event, or has a doc whose `preferences`
 * field is in a legacy/unexpected shape (empty object from the prior
 * Map schema, etc.).
 *
 * Centralizing the fall-through here means `notify()` and the
 * preference UI both see the same resolution rule — no risk of one
 * caller reading raw values and getting `undefined` for a new event
 * type that hasn't been written yet. */
export function resolveTransports(
  doc: NotificationPreferenceRow | null | undefined,
  eventType: NotificationEventType,
): TransportPrefs {
  if (!doc) return DEFAULT_PREFERENCES[eventType]
  const prefs = doc.preferences
  if (!Array.isArray(prefs)) return DEFAULT_PREFERENCES[eventType]
  const entry = prefs.find((p) => p?.eventType === eventType)
  if (!entry) return DEFAULT_PREFERENCES[eventType]
  return {
    inApp: !!entry.inApp,
    email: !!entry.email,
    ...(entry.settings ? { settings: entry.settings } : {}),
  }
}

/** Build a fully-populated `PreferenceMatrix` from a user's doc by
 * filling in defaults for every event type. The settings UI reads
 * this to render the matrix without needing to know about the
 * sparse-array fallthrough. */
export function fullMatrixForUser(doc: NotificationPreferenceRow | null | undefined): PreferenceMatrix {
  const out = { ...DEFAULT_PREFERENCES }
  for (const eventType of NOTIFICATION_EVENT_TYPES) {
    out[eventType] = resolveTransports(doc, eventType)
  }
  return out
}
