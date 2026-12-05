/**
 * Direct reads over the Better Auth-owned `users` collection.
 *
 * Better Auth manages the User collection through its MongoDB adapter
 * — there's no Mongoose User model in this codebase, and Better Auth's
 * public API doesn't expose a clean "find by email" admin-side lookup.
 * Routes that need to resolve an email to a user id therefore go
 * through the raw collection handle, the same pattern
 * `superadminBootstrap.ts` and the welcome-email backfill already use.
 *
 * Centralized here so:
 *   1. The email-normalization rule (case-insensitive regex anchored
 *      with `^...$`) is consistent across callers — superadmin
 *      bootstrap, audit-actor resolution, and admin-tier org
 *      provisioning would otherwise each reinvent it slightly
 *      differently and drift.
 *   2. The single import seam for `users` collection access leaves a
 *      clear hook point if Better Auth ever ships a first-class admin
 *      API (or if the schema moves out of Better Auth's adapter).
 */
import mongoose from 'mongoose'

export interface UserRow {
  id: string
  email: string
  name?: string
  emailVerified?: boolean
}

function users() {
  const db = mongoose.connection.db
  if (!db) {
    throw new Error('[userRepository] mongoose.connection.db is undefined; ensure connectDB() resolved first.')
  }
  return db.collection('users')
}

/** Better Auth's mongo-adapter stores user `_id` as an `ObjectId` when the
 * value is 24 hex chars, but Phase-4 bootstrap rows can be UUID strings.
 * Same coercion rule as `orgRepository.asId` / `findUsersByIds` below. */
function asUserId(id: string): mongoose.Types.ObjectId | string {
  return /^[a-f0-9]{24}$/i.test(id) ? new mongoose.Types.ObjectId(id) : id
}

/** The plan choice a user made at signup, read back from the user record.
 * `signUp.email` persists these via Better Auth's `additionalFields`;
 * `/api/signup/resolve` reads them to materialize the canonical `SignupIntent`
 * + ToS consent, then clears them. This is the cross-device-safe carrier that
 * replaced the same-device browser stash for the load-bearing plan choice. */
export interface SignupPlanChoice {
  /** Non-empty — `getSignupPlanChoice` returns `null` (the whole object) when
   * the user has no plan tier stored, so a returned choice always has one. */
  planTier: string
  interval: 'month' | 'year' | null
  acceptedTerms: boolean
}

/** Read a user's stored signup plan choice. Returns `null` when the user has
 * none (OAuth signup, or already consumed + cleared). */
export async function getSignupPlanChoice(userId: string): Promise<SignupPlanChoice | null> {
  const row = (await users().findOne(
    { _id: asUserId(userId) } as never,
    { projection: { signupPlanTier: 1, signupPlanInterval: 1, signupAcceptedTerms: 1 } },
  )) as
    | { signupPlanTier?: unknown; signupPlanInterval?: unknown; signupAcceptedTerms?: unknown }
    | null
  if (!row) return null
  const planTier = typeof row.signupPlanTier === 'string' ? row.signupPlanTier.trim() : ''
  if (!planTier) return null
  return {
    planTier,
    interval:
      row.signupPlanInterval === 'year'
        ? 'year'
        : row.signupPlanInterval === 'month'
          ? 'month'
          : null,
    acceptedTerms: row.signupAcceptedTerms === true,
  }
}

/** Clear a user's stored signup plan choice after it has been materialized into
 * a `SignupIntent`. Single-use, like the intent it produces: once resolved,
 * a later reload of `/resolve` must not re-materialize a stale choice. */
export async function clearSignupPlanChoice(userId: string): Promise<void> {
  await users().updateOne(
    { _id: asUserId(userId) } as never,
    { $unset: { signupPlanTier: '', signupPlanInterval: '', signupAcceptedTerms: '' } },
  )
}

/** Whether this install has any account at all. A new install has none,
 * and its signed-out visitors open on Create account until it does (see
 * `routes/publicSettings.ts`). An account waiting out its deletion window
 * still counts: somebody has already claimed the install. */
export async function hasAnyAccount(): Promise<boolean> {
  const row = await users().findOne({} as never, { projection: { _id: 1 } })
  return row !== null
}

/** Name of the index that allows one account per email. */
export const UNIQUE_EMAIL_INDEX = 'email_unique_ci'

/** What "the same email" means everywhere in this module: equal once
 * capitalization is ignored (MongoDB collation strength 2). The unique
 * index, its duplicate check and `findUserByEmail` all use it, so the
 * three can never disagree, and the lookup can use the index. */
const EMAIL_COLLATION = { locale: 'en', strength: 2 } as const

/** What `ensureUniqueEmailIndex` did on this start. */
export type UniqueEmailIndexOutcome = 'ensured' | 'skipped-duplicates' | 'failed'

/**
 * Make the database allow one account per email, ignoring capitalization.
 *
 * Better Auth checks for an existing email before it saves a new user,
 * but two sign-ups at the same moment can both pass that check. This
 * index is the layer under it. It ignores capitalization (collation
 * strength 2) because Better Auth lowercases new addresses, while older
 * rows and scripts may not have. It covers only rows whose email is a
 * string, so a row without one cannot collide with another.
 *
 * Never stops the server from starting. An install that already holds
 * two accounts with one email gets a warning with how many emails are
 * affected, never the emails themselves, and no index until someone
 * merges or removes the extra accounts. Creating an index that already
 * exists with the same options does nothing, so this is safe on every
 * start.
 */
export async function ensureUniqueEmailIndex(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<UniqueEmailIndexOutcome> {
  try {
    const coll = users()
    // Grouped under the index's own collation, so this counts exactly the
    // pairs that would make the index fail.
    const shared = (await coll
      .aggregate(
        [
          { $match: { email: { $type: 'string' } } },
          { $group: { _id: '$email', accounts: { $sum: 1 } } },
          { $match: { accounts: { $gt: 1 } } },
          { $count: 'emails' },
        ],
        { collation: EMAIL_COLLATION },
      )
      .toArray()) as Array<{ emails: number }>
    const sharedEmails = shared[0]?.emails ?? 0
    if (sharedEmails > 0) {
      log(
        'warn',
        `${sharedEmails} email address(es) belong to more than one account, so the one-account-per-email rule was not added. Merge or remove the extra accounts and restart.`,
      )
      return 'skipped-duplicates'
    }
    await coll.createIndex(
      { email: 1 },
      {
        name: UNIQUE_EMAIL_INDEX,
        unique: true,
        collation: EMAIL_COLLATION,
        partialFilterExpression: { email: { $type: 'string' } },
      },
    )
  } catch (err) {
    // Only the error code is logged: a duplicate-key message quotes the
    // email it tripped on.
    const code = (err as { code?: unknown }).code
    log('warn', `Could not add the one-account-per-email rule (database error ${String(code ?? 'unknown')}).`)
    return 'failed'
  }
  log('info', `Ensured unique index users.${UNIQUE_EMAIL_INDEX} (one account per email, any capitalization)`)
  return 'ensured'
}

/** Find a user by email, ignoring capitalization. Returns null when no
 * user exists.
 *
 * An equality match under `EMAIL_COLLATION`, not a case-insensitive
 * regex: the sign-up check runs this on every sign-up, and only an
 * equality match with the index's collation can use the unique email
 * index instead of reading every user. The `$type` condition repeats
 * the index's filter, which the database needs to see before it will use
 * a partial index. */
export async function findUserByEmail(email: string): Promise<UserRow | null> {
  const trimmed = email.trim()
  if (!trimmed) return null
  const row = (await users().findOne(
    { email: { $eq: trimmed, $type: 'string' } } as never,
    { projection: { _id: 1, email: 1, name: 1, emailVerified: 1 }, collation: EMAIL_COLLATION },
  )) as { _id: unknown; email: string; name?: string; emailVerified?: boolean } | null
  if (!row) return null
  return {
    id: String(row._id),
    email: row.email,
    name: row.name,
    emailVerified: row.emailVerified,
  }
}

/** Batch lookup by id list. Used by the admin orgs list page to
 * render the owner column without N round-trips. Returns a Map keyed
 * by string user id. Missing ids (deleted accounts, legacy data) are
 * simply absent from the map — callers fall back to bare id rendering. */
export async function findUsersByIds(ids: readonly string[]): Promise<Map<string, UserRow>> {
  if (ids.length === 0) return new Map()
  // Better Auth's adapter stores user `_id` as `ObjectId` when the
  // value is 24 hex chars (Phase-4 bootstrap rows could be UUID
  // strings). Same coercion rule as `orgRepository.asId`.
  const { Types } = mongoose
  const asId = (s: string): mongoose.Types.ObjectId | string =>
    /^[a-f0-9]{24}$/i.test(s) ? new Types.ObjectId(s) : s
  const rows = (await users()
    .find(
      { _id: { $in: ids.map(asId) } } as never,
      { projection: { _id: 1, email: 1, name: 1, emailVerified: 1 } },
    )
    .toArray()) as Array<{ _id: unknown; email: string; name?: string; emailVerified?: boolean }>
  const out = new Map<string, UserRow>()
  for (const r of rows) {
    out.set(String(r._id), {
      id: String(r._id),
      email: r.email,
      name: r.name,
      emailVerified: r.emailVerified,
    })
  }
  return out
}
