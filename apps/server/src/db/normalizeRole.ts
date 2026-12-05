/**
 * normalizeRole — the ONE canonical normalizer for the credential /
 * fixture / role-tagged-test join key.
 *
 * The `role` string is the join key that ties a credential, its sign-in
 * fixture plan, and every role-tagged test together. The bug this fixes:
 * authoring-time lookups compared roles case-SENSITIVELY while the runtime
 * fill path compared case-INSENSITIVELY, so when the planner (an LLM)
 * emitted `applicant` for a saved `Applicant`, the authoring join silently
 * missed and the test → fixture dependency was dropped — even though the
 * login would have worked at run time. Two normalizations that drifted
 * apart is the root cause; a single canonical function is the fix.
 *
 * `normalizeRole` = trim leading/trailing whitespace + lowercase. Internal
 * whitespace stays significant (`Power User` ≠ `Power  User`). The result
 * is the ONLY value ever compared for matching or dedup. The operator's
 * DISPLAY casing is never rewritten — it is stored as typed and shown
 * unchanged; only the lookup key is folded.
 *
 * This module deliberately lives in `db/` — the shared foundation below
 * every layer — because the join key is compared in three places that sit
 * in different layers (`domain/` credential + fixture-plan repositories,
 * `infrastructure/` fill-login handler, `application/` sign-in resolver).
 * A leaf util here can be imported by all three without inverting the
 * one-directional layering (`domain`/`infrastructure` must not import
 * `application`). Its only import is the role fold in
 * `@ottotester/shared-types`, which the Credentials screen uses too.
 */
import { foldRoleName } from '@ottotester/shared-types'


/**
 * Fold a role reference to its canonical lookup key: trim surrounding
 * whitespace, lowercase, keep internal whitespace. Nullish → `''` so
 * call sites can pass a possibly-undefined stored `role` directly.
 */
export function normalizeRole(role: string | null | undefined): string {
  return foldRoleName(role)
}

/** The stem a login's `AUTH_<KEY>_*` setting names are built from: upper
 * case, every other character an underscore. The one formula for these
 * names, used by the script runtime, built-in sign-in helpers and key
 * assignment. It does not trim, so a caller holding untrimmed text trims
 * first. Generated scripts carry their own copy, since they run on their
 * own. Two keys with the same stem would share settings, so they must
 * never both exist on a variant. */
export function loginSettingStem(key: string): string {
  return key.toUpperCase().replace(/[^A-Z0-9]/g, '_')
}

/** The file-name stem a login key's built-in sign-in helper is saved
 * under, `tests/_fixtures/<stem>.spec.ts`. It folds more names together
 * than the setting stem does ("Admin A" and "Admin--A" share one), so a
 * new key is checked against both. */
export function loginFileStem(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'fixture'
}

/** The login's fixed key, or its first role while it has none yet.
 * Trimmed. */
export function loginKeyFor(credential: { key?: string; roles?: readonly string[] }): string {
  return (credential.key || credential.roles?.[0] || '').trim()
}

/**
 * The one match from a role name to a saved login. A login matches by its
 * fixed key first, then by any of its current role names, ignoring case
 * and surrounding spaces every time. The key wins so a test still finds its
 * login after a role is renamed: the test holds the key, and no role on the
 * login may equal it any more. The save route refuses a role name equal to
 * another login's key, and a role name listed on two logins, so the rules
 * can't pick different logins. Every role on a login matches the same
 * login, and so the same key: they share its one sign-in.
 * Returns undefined for an empty name or no match.
 */
export function findCredentialForRole<T extends { key?: string; roles?: readonly string[] }>(
  credentials: readonly T[],
  role: string | null | undefined,
): T | undefined {
  const wanted = normalizeRole(role)
  if (!wanted) return undefined
  return credentials.find(c => normalizeRole(loginKeyFor(c)) === wanted)
    ?? credentials.find(c => (c.roles ?? []).some(r => normalizeRole(r) === wanted))
}

/**
 * The MongoDB collation that mirrors `normalizeRole`'s case-folding for
 * INDEXED role queries and the fixture-plan unique index.
 *
 * `strength: 2` = case-insensitive, accent-SENSITIVE — the same semantics
 * as JS `.toLowerCase()` (folds `A`/`a`, keeps `é` ≠ `e`). Collation does
 * not trim, so callers query with `normalizeRole(role)` (already trimmed)
 * and every stored fixture-plan `role` is persisted trimmed; together that
 * makes the indexed match whitespace-insensitive too, matching the
 * in-memory credential-array lookup done directly with `normalizeRole`.
 *
 * Co-located with `normalizeRole` on purpose: the JS folder and the Mongo
 * folder are two faces of ONE normalization, and keeping them in one file
 * is what stops them drifting apart again — the exact failure this fixes.
 */
export const ROLE_KEY_COLLATION = { locale: 'en', strength: 2 } as const

/**
 * The small, fixed vocabulary of words an LLM planner reaches for when it
 * means "signed-out visitor / no login".
 *
 * These are NOT credential roles — the correct representation of "no login"
 * is an ABSENT role. But the planner sometimes writes one of these words
 * into the `role` field instead of leaving it empty (its own prompt says
 * "browse anonymously" repeatedly, and a fully-public app maximizes the
 * exposure because every test is signed-out). The sign-in preflight then
 * mistakes the word for a real role with a missing credential and blocks
 * the test — a hard, previously-unrecoverable stop for a test that needs no
 * sign-in at all.
 *
 * Hardcoded on purpose (NOT an operator setting): an internal safety net for
 * a model quirk, meaningless to operators and dangerous to edit — adding
 * `user`/`admin` would silently turn real login tests into no-login ones. A
 * new word is a one-line change plus a test. `default` and `user` are
 * DELIBERATELY excluded — they read like real roles as often as not.
 *
 * Keys are already folded with `noLoginRoleKey` (lowercased, spaces/hyphens
 * stripped) so every spelling of a phrase collapses to one entry.
 */
export const NO_LOGIN_ROLE_KEYS: ReadonlySet<string> = new Set([
  'anonymous', 'anon', 'guest', 'public', 'visitor', 'none',
  'unauthenticated', 'unauthed',
  // phrase forms, folded to a single token: "signed out"/"signed-out" → "signedout"
  'signedout', 'loggedout', 'notloggedin', 'notsignedin', 'nologin', 'noauth',
])

/**
 * Fold a role reference to its NO-LOGIN comparison key — DISTINCT from
 * `normalizeRole`.
 *
 * This one additionally strips ALL spaces and hyphens so phrase spellings
 * collapse together ("signed out" / "signed-out" / "signedout" →
 * "signedout"). It is used ONLY for the no-login vocabulary check; it must
 * NEVER be used as the credential / fixture join key, which deliberately
 * keeps internal whitespace significant (see `normalizeRole` above). The
 * carve-out that pairs with it folds BOTH the candidate role and each saved
 * credential name with this same key, so a real credential literally named
 * `signed-out` is matched consistently and never wrongly blanked.
 */
export function noLoginRoleKey(role: string | null | undefined): string {
  return (role ?? '').toLowerCase().replace(/[\s-]+/g, '')
}

/**
 * True when `role` is one of the reserved "no login" words, folded
 * with `noLoginRoleKey`. Callers pair this with a carve-out: a word only
 * means "no login" when no saved credential exists by that name.
 */
export function isNoLoginRole(role: string | null | undefined): boolean {
  return NO_LOGIN_ROLE_KEYS.has(noLoginRoleKey(role))
}
