/**
 * SystemFixture — pre-canned login fixture template, system-scoped.
 *
 * A curated catalog of templated `.spec.ts` sources for well-known IdPs
 * (Login.gov, Okta, …). Users select an entry from a run-template
 * dropdown (or the system auto-matches via URL pattern); the chosen
 * template is substituted with the credential's role and copied into
 * the variant's TestCase + TestScript collections (copy-on-select).
 *
 * Code in `server/src/application/fixtures/library/` is the source of
 * truth; this collection is the runtime cache, kept in sync by
 * `seedSystemFixtures()` at startup.
 */
import mongoose, { Schema, Document } from 'mongoose'

/** Optional per-IdP lockout indicators. The healer inspects post-attempt
 * state for these signals; when matched, further heal attempts for the
 * credential are aborted for the run. */
export interface ILockoutSignals {
  /** Regex source (without flags) matched case-insensitively against
   * the page DOM text after a failed attempt. */
  domPattern?: string
  /** HTTP status codes from the IdP host that indicate rate limiting. */
  statusCodes?: number[]
}

export interface ISystemFixture extends Document<string> {
  /** Stable string id, e.g. 'loginGov', 'noopSmoke'. Used as Mongo _id
   * so variant copies can stamp `sourceLibraryId: 'loginGov'` and
   * point back to the originating entry. */
  _id: string

  /** Display name shown in the run-template dropdown. */
  name: string

  /** Optional dropdown subtitle. */
  description?: string

  /** Host-suffix patterns for auto-match — NOT globs or regexes. Each is a
   * plain host string matched against the URL's hostname at a SUBDOMAIN
   * BOUNDARY (the hostname equals the pattern, or ends with `.` + pattern),
   * so `login.gov` matches `secure.login.gov` and `idp.int.identitysandbox.gov`
   * (via `identitysandbox.gov`) but NOT `mylogin.govt.uk` — the boundary
   * check is the fix that killed the look-alike substring false
   * positive. `pickMatchingFixture` (and the run-start resolver) test these
   * against URLs the planner/scanner encounter; `negativePatterns` below
   * can veto a host match on the path. */
  urlPatterns: string[]

  /** Optional path substrings that VETO a `urlPatterns` host match — docs
   * / help / logout / signup pages on the IdP's own domain that must NOT
   * trigger its sign-in helper. Negatives only prevent a match,
   * never force one (the Q4 false-negative bias). Additive/optional;
   * absent on older rows. */
  negativePatterns?: string[]

  /** Templated `.spec.ts` source. Contains `{{ROLE}}` and `{{ROLE_UPPER}}`
   * placeholders substituted at copy-on-select time. */
  specTemplate: string

  /** Credential fields the fixture needs at runtime — surfaces in the
   * `requiredFields` UI tooltip and validates the credential before
   * copy-select. Subset of the AUTH_<ROLE>_<FIELD> family. */
  requiredFields: Array<'USERNAME' | 'PASSWORD' | 'TOTP_SECRET' | 'TOKEN' | 'LOGIN_URL'>

  /** Monotonic version. Bumped in code when `specTemplate` materially
   * changes. Stamped on variant copies as `sourceLibraryVersion` for
   * future "library updated" notifications. */
  version: number

  lockoutSignals?: ILockoutSignals

  /** Provider-keyed auth-entry path candidates. After
   * `sign_in_resolver` succeeds, the discovery pass probes each path
   * against the variant's `baseUrl`, expecting a 3xx with `Location:`
   * pointing at this provider's IdP host. First hit is persisted as the
   * credential's `loginUrl` (+ `loginUrlSource: 'discovered'`). Absent
   * → discovery is skipped (operator must type the URL manually). */
  authEntryPathHints?: string[]

  createdAt: Date
  updatedAt: Date
}

const LockoutSignalsSchema = new Schema<ILockoutSignals>({
  domPattern: String,
  statusCodes: [Number],
}, { _id: false })

const SystemFixtureSchema = new Schema<ISystemFixture>({
  _id: { type: String, required: true },
  name: { type: String, required: true },
  description: String,
  urlPatterns: { type: [String], default: [] },
  // Default undefined (not []) so older rows stay absent;
  // the boot seeder backfills it idempotently. Additive, no migration.
  negativePatterns: { type: [String], default: undefined },
  specTemplate: { type: String, required: true },
  requiredFields: [{
    type: String,
    enum: ['USERNAME', 'PASSWORD', 'TOTP_SECRET', 'TOKEN', 'LOGIN_URL'],
  }],
  version: { type: Number, required: true },
  lockoutSignals: { type: LockoutSignalsSchema },
  // Additive, default undefined so older rows stay absent
  // and the boot seeder backfills idempotently. No migration needed.
  authEntryPathHints: { type: [String], default: undefined },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

export const SystemFixture = mongoose.model<ISystemFixture>('SystemFixture', SystemFixtureSchema)
