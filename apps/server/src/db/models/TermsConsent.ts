/**
 * TermsConsent — the durable, per-user record that a user accepted the
 * Terms of Service at signup.
 *
 * Why a dedicated collection (not a field on SignupIntent): the
 * SignupIntent is transient — it's consumed (deleted) the moment the
 * verify-email branch runs, and it self-purges after 24h. ToS consent
 * is a legal record that must outlive both. It's also append-only and
 * versioned: when the ToS materially changes we collect fresh consent,
 * and the prior acceptance stays on record rather than being
 * overwritten.
 *
 * User-level, NOT workspace- or org-scoped: consent is given by a
 * human, once, independent of which org they end up in. So it does not
 * register through `db/scoped.ts` (the same deliberate exception
 * `BillingAccount` makes for its org-tier concern).
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'node:crypto'

/**
 * The ToS version users consent to today. Bump when the Terms
 * materially change: a new value makes the next signup write a NEW
 * consent row (the `(userId, termsVersion)` unique index appends rather
 * than overwrites), so the per-user consent history is preserved and
 * an operator can see exactly which version each user accepted and
 * when. Existing users are re-prompted by surfaces that compare the
 * user's latest accepted version against this constant.
 */
export const CURRENT_TERMS_VERSION = '2026-06-01'

export interface ITermsConsent extends Document<string> {
  _id: string
  userId: string
  /** The ToS version the user accepted (see `CURRENT_TERMS_VERSION`). */
  termsVersion: string
  /** When the user accepted — stamped server-side, never from the
   * client (a client-supplied timestamp is not trustworthy for a legal
   * record). */
  acceptedTermsAt: Date

  createdAt: Date
  updatedAt: Date
}

const TermsConsentSchema = new Schema<ITermsConsent>(
  {
    _id: { type: String, default: () => randomUUID() },
    userId: { type: String, required: true },
    termsVersion: { type: String, required: true },
    acceptedTermsAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'termsConsents' },
)

// One consent row per (user, version): re-accepting the same version is
// idempotent (the repository's upsert no-ops), and a new version appends
// a fresh row — the append-only legal history this collection exists for.
TermsConsentSchema.index({ userId: 1, termsVersion: 1 }, { unique: true })

export const TermsConsent = mongoose.model<ITermsConsent>('TermsConsent', TermsConsentSchema)
