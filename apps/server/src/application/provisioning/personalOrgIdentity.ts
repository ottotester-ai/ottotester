/**
 * Pure derivation of a free-tier personal org's display name + slug.
 *
 * These are split out as pure functions (no DB, no Better Auth) so the
 * naming rules can be unit-tested exhaustively — the orchestration in
 * `provisionPersonalOrg.ts` is integration-tested separately.
 *
 * Two invariants the slug must hold, both load-bearing for the
 * provisioner's idempotency (see `provisionPersonalOrg.ts`):
 *   1. **Deterministic** — the same `(name, email, userId)` always
 *      produces the same slug, so a re-run lands on the same org row
 *      (Better Auth's unique-slug index turns a retry into a no-op).
 *   2. **Distinct across users** — the `userId`-derived suffix keeps two
 *      people named "Jane Doe" apart, because Better Auth slugs are
 *      globally unique.
 *
 * The short suffix does not fully hold the second invariant. It is the
 * first 8 characters of the id, and for a Mongo ObjectId those are the
 * creation time in seconds, so two same-name signups in the same second
 * get the same short slug. So there are two slugs per user: the short one,
 * which every existing personal org already has, and a full one built from
 * the whole id, which cannot clash. The provisioner tries them in order and
 * only accepts an existing org on a slug when this user owns it.
 */

/** Title-case a single word: "jane" → "Jane". Leaves the rest of the
 * word as-is (we don't lowercase the tail, so "McAdam" stays "McAdam"). */
function titleCaseWord(word: string): string {
  if (word.length === 0) return word
  return word[0].toUpperCase() + word.slice(1)
}

/** The human display base for the org name. Prefer the user's signup
 * `name`; fall back to the email local-part, split on separators and
 * title-cased ("jane.doe@x" → "Jane Doe"). Returns `''` only
 * when there's nothing usable at all — the caller turns that into a
 * non-possessive fallback. */
function displayBase(name: string | null | undefined, email: string): string {
  const trimmed = (name ?? '').trim()
  if (trimmed.length > 0) return trimmed

  const localPart = email.split('@')[0] ?? ''
  const words = localPart
    .split(/[._\-+]+/)
    .filter((w) => w.length > 0)
    .map(titleCaseWord)
  return words.join(' ')
}

/** lowercase-and-dash slugify, identical in shape to the one the admin
 * org-create route uses, so manually-created and auto-provisioned orgs
 * slug consistently. */
function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** First 8 alphanumeric characters of the userId, lowercased. Kept
 * because every existing personal org's slug was built with it; it is not
 * unique on its own (see the file header). Works for both Better Auth's
 * 24-hex ObjectId ids and UUID strings. */
function shortIdToken(userId: string): string {
  return fullIdToken(userId).slice(0, 8) || 'user'
}

/** Every alphanumeric character of the userId, lowercased: unique per user. */
function fullIdToken(userId: string): string {
  return userId.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** The org's display name: `"<Name>'s Organization"`. When there's no
 * usable name or email base at all, falls back to a plain
 * `"My Organization"` (no dangling possessive). */
export function personalOrgName(name: string | null | undefined, email: string): string {
  const base = displayBase(name, email)
  return base.length > 0 ? `${base}'s Organization` : 'My Organization'
}

/** The org's slug: `slugify(base) + "-" + <8 of userId>`. Deterministic
 * and collision-proof (see file header). Falls back to `"org"` for the
 * slug base when the name/email produce no alphanumerics. */
export function personalOrgSlug(
  name: string | null | undefined,
  email: string,
  userId: string,
): string {
  const base = slugify(displayBase(name, email)) || 'org'
  return `${base}-${shortIdToken(userId)}`
}

/** The slugs a user's personal org may have, in the order to try them:
 * the short one first (what existing orgs carry), then the full-id one
 * for when the short one belongs to someone else. Identical when the id
 * is 8 characters or fewer, so the list is deduplicated. */
export function personalOrgSlugs(
  name: string | null | undefined,
  email: string,
  userId: string,
): string[] {
  const base = slugify(displayBase(name, email)) || 'org'
  const full = `${base}-${fullIdToken(userId) || 'user'}`
  const short = personalOrgSlug(name, email, userId)
  return short === full ? [short] : [short, full]
}
