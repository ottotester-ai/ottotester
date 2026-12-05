/**
 * termsConsentRepository — the only importer of the `TermsConsent`
 * model. Records and reads a user's ToS acceptance.
 *
 * Lives in `domain/users/` because consent is a per-user account-level
 * legal record, not a billing concern (it's collected for free signups
 * too). The signup-intent route records consent here; future surfaces
 * (a re-consent banner when the ToS version changes) read it.
 *
 * Import convention:
 *   `import * as termsConsentRepo from '@server/domain/users/termsConsentRepository.js'`
 */
import { TermsConsent, type ITermsConsent } from '@server/db/models/TermsConsent.js'
import { randomUUID } from 'node:crypto'

export type { ITermsConsent }

/**
 * Record a user's acceptance of a ToS version. Idempotent on
 * `(userId, termsVersion)`: a re-accept of the same version keeps the
 * ORIGINAL `acceptedTermsAt` (the legally meaningful first-acceptance
 * time) via `$setOnInsert`, rather than sliding the timestamp forward
 * on every call. The timestamp is stamped server-side.
 */
export async function recordConsent(
  userId: string,
  termsVersion: string,
): Promise<ITermsConsent> {
  return TermsConsent.findOneAndUpdate(
    { userId, termsVersion },
    { $setOnInsert: { _id: randomUUID(), userId, termsVersion, acceptedTermsAt: new Date() } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  )
    .lean<ITermsConsent>()
    .exec() as Promise<ITermsConsent>
}

/** True if the user has accepted the given ToS version. Drives the
 * re-consent prompt (compare against `CURRENT_TERMS_VERSION`). */
export async function hasAccepted(userId: string, termsVersion: string): Promise<boolean> {
  const row = await TermsConsent.findOne({ userId, termsVersion }, { _id: 1 }).lean().exec()
  return row !== null
}

/** The user's most-recent consent row (any version), or null. Used by
 * surfaces that need to show when/what the user last accepted.
 *
 * Two consents saved in the same millisecond tie on `acceptedTermsAt`,
 * and Mongo may return either, so the newer terms version breaks the tie.
 * Versions are `YYYY-MM-DD` dates (`CURRENT_TERMS_VERSION`), which sort
 * in publication order. A user has one row per version, so the two keys
 * never tie together. Not `_id`: it is a random UUID, which would repeat
 * the same answer but could pick the older version. */
export async function findLatestForUser(userId: string): Promise<ITermsConsent | null> {
  return TermsConsent.findOne({ userId })
    .sort({ acceptedTermsAt: -1, termsVersion: -1 })
    .lean<ITermsConsent>()
    .exec()
}
