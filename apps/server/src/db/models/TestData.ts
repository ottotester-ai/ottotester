import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { decryptSecret } from '@server/infrastructure/crypto/secretField.js'
import { cleanRoleNames } from '@ottotester/shared-types'

/**
 * TestData — AUT sign-in credentials for a single variant. One document
 * per variant.
 *
 * Originally a three-tier model (credentials + shared sets + per-test-
 * case rows). The embedded `sharedSets[]` and `testCases{}` tiers have
 * since been retired: a test's data now lives in the unified
 * `TestDataSet` collection, read at runtime via `readData`. The
 * file-cell shapes (`IFileRef` / `IFileCell` / `ISharedSetColumnDef`)
 * moved out to `domain/testDataSets/fileCell`. What remains here is
 * `credentials[]` — the global AUT sign-in identities every test case
 * inherits; the credential read/write helpers live in
 * `domain/credentials`.
 */

/** One auth wall. Most credentials have exactly one step (single login form).
 * Cascading auth (federated IdP → app-internal login, e.g. grants.gov via
 * Login.gov) uses multiple steps on a single credential, in order. */
export interface ICredentialStep {
  /** Free-text name for the step — 'federated', 'app-internal', 'step-2', etc.
   * Exposed to the agent in the credential manifest; used as the `step`
   * argument to fill_login_step for step disambiguation. */
  name: string
  method: 'basic' | 'bearer' | 'mfa' | 'oauth' | 'certificate'
  username?: string
  password?: string
  token?: string
  totpSecret?: string
  clientId?: string
  clientSecret?: string
  tokenEndpoint?: string
  /** URL the agent (or pre-canned fixture template) navigates to for this
   * login step. Sourced into AUTH_<ROLE>_LOGIN_URL env var by
   * composeCredentialEnv so library templates don't hardcode environment
   * URLs. Tester model: script once, retarget by changing test data. */
  loginUrl?: string
  /** Provenance for `loginUrl`. `'operator'` = typed by the operator
   * in Test Data and authoritative; the auto-discovery pass NEVER overwrites
   * an operator-typed value. `'discovered'` = auto-discovered by the
   * `sign_in_resolver` success path probing the matched system fixture's
   * `authEntryPathHints`; safe to re-discover on a future run. Absent on
   * legacy rows; absence is treated as "operator" for safety (never auto-
   * overwrite a value we can't prove came from discovery). */
  loginUrlSource?: 'operator' | 'discovered'
  /** A sign-in entry OttoTester found that disagrees with the saved
   * `loginUrl`. Discovery refuses to overwrite a value it cannot
   * prove it wrote, which is correct — but silently discarding what it
   * found left the operator with a broken address and no idea a working
   * one existed. Recorded here so the credential screen can offer it;
   * purely a suggestion, never used to sign in until accepted. */
  suggestedLoginUrl?: string
  /** When `suggestedLoginUrl` was last observed, so a stale suggestion can
   * be aged out rather than shown forever. */
  suggestedLoginUrlAt?: Date
  /** Free-text hint shown to the agent to help it match this step to a
   * login wall it sees on the page. */
  notes?: string
}

/** Per-credential binding to a pre-canned login fixture from the library.
 *
 * - 'library':  user explicitly picked a SystemFixture; libraryId names it.
 *               At run start, the orchestrator copies the templated spec
 *               into this variant's TestCase collection (copy-on-select).
 * - 'auto':     planner agent calls match_library_fixture(url, role) when
 *               it hits a login URL during exploration. URL-pattern hits
 *               trigger a copy; misses fall through to compose-from-scratch.
 * - 'none':     never use a library entry. Agent always composes the
 *               fixture from scratch (today's behavior).
 *
 * Per-credential is the canonical surface; the parallel variant-level
 * binding was removed so different roles can legitimately use
 * different IdPs (admin via Okta, applicant via Login.gov) without
 * dual-representation drift.
 */
export interface ILoginFixtureBinding {
  mode: 'library' | 'auto' | 'none'
  /** SystemFixture._id when mode='library'. Ignored otherwise. */
  libraryId?: string
  /** Version of the library entry at bind time. Stamped from
   * SystemFixture.version when the user picks the entry, so future
   * seeder bumps stay invisible to existing bindings until the user
   * explicitly re-binds. Older docs without this field continue to
   * resolve to "current version" — the binding is still honored. */
  libraryVersion?: number
}

export interface ICredential {
  /** Stable identifier — Variants and tools reference credentials by id,
   * not by label, so renaming the label doesn't break references. */
  id: string
  /** Every role this login can be used for: the names a test or sign-in
   * step asks for, matched without case or surrounding spaces. Each name is
   * on at most one login per variant. Empty for a login with no role. Read
   * from an old single `role` as a list of one by `normalizeCredential`.
   * The names a person may rename; nothing links by them after creation. */
  roles: string[]
  /** The login's fixed key: its first role name as first saved, never
   * changed by a rename. The saved-session file (`.auth/<key>.json`), the
   * `AUTH_<KEY>_*` settings and the role stored on its tests and sign-in
   * steps all come from it, so renaming a role cuts nothing loose. Every
   * role on the login shares it, so they share one sign-in. Absent until
   * the login first has a role; read through `loginKeyFor`, which falls
   * back to the first role. */
  key?: string
  /** Optional human-friendly name shown in the UI header. */
  label?: string
  /** One entry per auth wall this credential drives, in the order the
   * agent will encounter them. Always length >= 1. */
  steps: ICredentialStep[]
  /** Pre-canned login library binding. Default { mode: 'auto' } — system
   * tries to match a library entry when the agent hits a known login URL
   * during planning, and falls through to compose-from-scratch on miss. */
  loginFixtureBinding?: ILoginFixtureBinding
}

export interface ITestData extends Document<string> {
  _id: string  // = variantId
  workspaceId: string
  credentials: ICredential[]
}

const CredentialStepSchema = new Schema<ICredentialStep>({
  name: { type: String, default: 'default' },
  method: { type: String, enum: ['basic', 'bearer', 'mfa', 'oauth', 'certificate'], default: 'basic' },
  username: String,
  password: String,
  token: String,
  totpSecret: String,
  clientId: String,
  clientSecret: String,
  tokenEndpoint: String,
  loginUrl: String,
  // Discovery provenance; additive, no migration. Legacy rows have
  // it absent and `normalizeCredential` does not synthesize it; treat
  // absence as "operator" (never auto-overwrite an unmarked value).
  loginUrlSource: { type: String, enum: ['operator', 'discovered'] },
  // A found-but-not-applied entry, kept so the credential screen can
  // offer it. Additive, absent on every existing row, no migration.
  suggestedLoginUrl: String,
  suggestedLoginUrlAt: Date,
  notes: String,
}, { _id: false })

const LoginFixtureBindingSchema = new Schema<ILoginFixtureBinding>({
  mode: { type: String, enum: ['library', 'auto', 'none'], default: 'auto' },
  libraryId: String,
  libraryVersion: Number,
}, { _id: false })

/** Credential schema carries BOTH the new `steps[]` shape AND the legacy
 * top-level fields. Legacy fields are kept so reads of pre-migration docs
 * preserve the data; `normalizeCredential()` wraps those into a single-step
 * array. Writes go through `normalizeCredentialPayload()` which produces
 * only the new shape — legacy fields gradually drain as documents are
 * re-saved. */
const CredentialSchema = new Schema<ICredential & Record<string, unknown>>({
  id: { type: String, required: true },
  // Every role the login can be used for. Additive: logins saved before it
  // existed have only `role`, which `normalizeCredential` reads as a list
  // of one. No default, so an old row reads as absent rather than empty.
  roles: { type: [String], default: undefined },
  // The first role, still written on every save, so a previous version
  // rolled back to finds a role on each login. Read only when `roles` is
  // absent.
  role: String,
  // Additive: absent on logins saved before it existed. A startup update
  // fills it with the login's current role.
  key: String,
  label: { type: String, default: '' },
  steps: { type: [CredentialStepSchema], default: [] },
  loginFixtureBinding: { type: LoginFixtureBindingSchema },
  // Legacy top-level fields — read-compatibility only, never written by new code
  method: { type: String, enum: ['basic', 'bearer', 'mfa', 'oauth', 'certificate'] },
  username: String,
  password: String,
  token: String,
  totpSecret: String,
  clientId: String,
  clientSecret: String,
  tokenEndpoint: String,
}, { _id: false, strict: false })

const TestDataSchema = new Schema<ITestData>({
  _id: { type: String },  // = variantId
  workspaceId: WORKSPACE_ID_FIELD,
  credentials: [CredentialSchema],
})

// Explicit collection name to override Mongoose's auto-pluralization.
// Default for `TestData` would be `testdatas` (Mongoose just appends
// `s`), which is grammatically nonsense — "test data" is a mass noun.
// Use `testdata` (singular, same shape as `metadata`). Renamed from
// the legacy `testdatas` by `db/migrations/renameCollectionsToPlural.ts`.
export const TestData = mongoose.model<ITestData>('TestData', TestDataSchema, 'testdata')

/** Return a credential in the canonical shape: values live in
 * `steps[0..N]`, never at the credential top-level. Safe to call on any
 * shape Mongo might have stored. This is the **only** place that knows
 * about legacy top-level fields — all downstream code reads `steps[]`
 * exclusively. After a credential is re-saved through the route (which
 * writes canonical shape), legacy top-level fields are gone from
 * storage; this normalizer's legacy-handling becomes a no-op for that
 * row. */
export function normalizeCredential(raw: any): ICredential {
  const id: string = raw?.id ?? ''
  const roles = normalizeRoles(raw)
  const key: string | undefined = raw?.key || undefined
  const label: string | undefined = raw?.label || undefined
  const loginFixtureBinding = normalizeLoginFixtureBinding(raw?.loginFixtureBinding)

  // Top-level legacy values, if present. We merge these into step[0]
  // when the stored step doesn't have them. Pure legacy docs (no steps
  // at all) become a single-step credential built from these values.
  const legacy: any = {
    method: raw?.method,
    username: raw?.username,
    password: raw?.password,
    token: raw?.token,
    totpSecret: raw?.totpSecret,
    clientId: raw?.clientId,
    clientSecret: raw?.clientSecret,
    tokenEndpoint: raw?.tokenEndpoint,
  }

  const storedSteps: any[] = Array.isArray(raw?.steps) ? raw.steps : []

  if (storedSteps.length === 0) {
    return { id, roles, key, label, steps: [normalizeStep({ name: 'default', ...legacy })], loginFixtureBinding }
  }

  // Steps exist. Step values win; legacy values fill gaps in step[0]
  // only (later steps don't get legacy fallback — those values, by
  // construction, can only have come from steps[]).
  const merged = storedSteps.map((s, i) => {
    if (i !== 0) return normalizeStep(s)
    return normalizeStep({
      ...s,
      method: s.method || legacy.method,
      username: s.username || legacy.username,
      password: s.password || legacy.password,
      token: s.token || legacy.token,
      totpSecret: s.totpSecret || legacy.totpSecret,
      clientId: s.clientId || legacy.clientId,
      clientSecret: s.clientSecret || legacy.clientSecret,
      tokenEndpoint: s.tokenEndpoint || legacy.tokenEndpoint,
    })
  })
  return { id, roles, key, label, steps: merged, loginFixtureBinding }
}

/** A login's roles from whatever shape was stored or sent: a `roles` list
 * when it has names, else an old single `role` as a list of one, else
 * none. Names are trimmed, empty ones dropped, and a repeat that differs
 * only in case or spaces dropped, keeping the first spelling, which is how
 * role matching folds names. A role holding commas from before lists
 * existed is kept whole: it was saved as one name, and tests match it as
 * one. */
function normalizeRoles(raw: any): string[] {
  const listed: unknown[] = Array.isArray(raw?.roles) ? raw.roles : []
  return cleanRoleNames(listed.length > 0 ? listed : (raw?.role ? [raw.role] : []))
}

/** The shape a login is stored in: its fields, plus its first role as
 * `role`. The single field is what a previous version reads, so writing it
 * keeps a rolled-back install finding a role on every login. Every write
 * of whole logins goes through here. */
export function toStoredCredential(c: ICredential): ICredential & { role?: string } {
  return c.roles[0] ? { ...c, role: c.roles[0] } : { ...c }
}

/** Trim a SAFE field only when it is actually a string. `raw` is
 * untyped Mongo data, so guarding avoids throwing on a malformed non-string;
 * a non-string keeps the prior `value || undefined` behavior, and a
 * whitespace-only string collapses to undefined. */
function trimField(value: unknown): string | undefined {
  return typeof value === 'string' ? (value.trim() || undefined) : ((value as string) || undefined)
}

/** Parse a value into a Date, or undefined if it is absent or unparseable
 * (a malformed client string must not persist as an `Invalid Date`). */
function toValidDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value
  if (!value) return undefined
  const d = new Date(value as string | number)
  return Number.isNaN(d.getTime()) ? undefined : d
}

function normalizeStep(raw: any): ICredentialStep {
  // Bearer fields (password/token/totpSecret/clientSecret) are stored
  // encrypted at rest with the `enc:v1:` envelope. `decryptSecret` is
  // idempotent on plaintext, so values that haven't been migrated yet
  // pass through harmlessly. See infrastructure/crypto/secretField.ts.
  return {
    name: raw?.name || 'default',
    method: raw?.method ?? 'basic',
    // The safe fields (username, TOTP secret, client id, login URL,
    // token endpoint) are trimmed of leading/trailing whitespace on every
    // read and write: a stray space there is a paste artifact every time, and
    // whitespace-only collapses to undefined (not ''). Because this runs on
    // read too, an existing row with a stray space is repaired at point of
    // use with no migration. Bearer fields (password, token, client secret)
    // keep their exact bytes — a trailing space can be a real character — and
    // are flagged at entry instead (StepFieldGrid, warn-don't-trim).
    username: trimField(raw?.username),
    password: decryptSecret(raw?.password) || undefined,
    token: decryptSecret(raw?.token) || undefined,
    totpSecret: trimField(decryptSecret(raw?.totpSecret)),
    clientId: trimField(raw?.clientId),
    clientSecret: decryptSecret(raw?.clientSecret) || undefined,
    tokenEndpoint: trimField(raw?.tokenEndpoint),
    loginUrl: trimField(raw?.loginUrl),
    // Preserve discovery provenance through normalization. Without
    // this, callers that round-trip through `normalizeCredential()` would
    // see `loginUrlSource === undefined` even when Mongo carries
    // `'discovered'`, which (a) makes the credential look operator-typed
    // to the next discovery pass (defeating the auto-overwrite-precedence
    // guarantee) and (b) hides the marker the credentials card UI uses
    // to render the "discovered automatically — edit if wrong"
    // affordance.
    loginUrlSource: raw?.loginUrlSource === 'discovered' || raw?.loginUrlSource === 'operator'
      ? raw.loginUrlSource
      : undefined,
    // Carry the discovered-address suggestion through normalization so
    // the credentials card can OFFER it on read, and a normal save ROUND-TRIPS
    // it on write rather than silently dropping a pending suggestion. Only an
    // explicit "use the found address" clears it — that save sends `loginUrl`
    // with `loginUrlSource: 'operator'` and these two unset. The *At arrives as
    // a Date from Mongo (lean) or an ISO string from a PUT payload; accept both.
    suggestedLoginUrl: trimField(raw?.suggestedLoginUrl),
    suggestedLoginUrlAt: toValidDate(raw?.suggestedLoginUrlAt),
    notes: raw?.notes || undefined,
  }
}

function normalizeLoginFixtureBinding(raw: any): ILoginFixtureBinding | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const mode = raw.mode === 'library' || raw.mode === 'auto' || raw.mode === 'none' ? raw.mode : undefined
  if (!mode) return undefined
  const out: ILoginFixtureBinding = { mode }
  if (mode === 'library' && typeof raw.libraryId === 'string' && raw.libraryId.trim()) {
    out.libraryId = raw.libraryId.trim()
    // libraryVersion is stamped at bind time so seeder bumps don't
    // silently change behavior. Older docs lack the field — leave
    // unset rather than synthesizing a default, so downstream callers
    // can distinguish "explicitly stamped" from "legacy binding."
    if (typeof raw.libraryVersion === 'number' && Number.isFinite(raw.libraryVersion)) {
      out.libraryVersion = raw.libraryVersion
    }
  }
  return out
}
