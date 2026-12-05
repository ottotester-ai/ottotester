/**
 * canonicalNames — slug + path utilities for the per-app git repo.
 *
 * App slug pattern (locked v2 — id-only): `<orgId-hex8>-<appId-hex8>`.
 *
 * **Why id-only and not `<org-slug>-<app-slug>-<id8>`** (the original
 * v1 shape): the v1 derived slug embedded the
 * org's name and the app's name, then disambiguated with the first
 * 8 hex chars of the app id. That meant **renaming the org or the
 * app changed the slug**, which changed the on-disk directory path,
 * which orphaned the existing `repos/<old-slug>/` git history — the
 * next git operation would init an empty repo at `<new-slug>/` and
 * the run history was effectively gone from the running system's
 * POV.
 *
 * v2 makes the bug structurally impossible: the slug IS the id pair,
 * so renames at any level (workspace, org, app) leave the slug
 * stable. There is no derivation to drift. The cost is a less
 * human-readable on-disk path, but this is an internal storage path
 * (apps/server/repos/) that no user, no URL, and no public reference
 * touches — only the git mirror code itself and ops investigation.
 * For an internal path, the structural-safety win dominates the
 * debuggability loss; ops can still go from slug → app via one
 * Mongo lookup. The README inside each repo (see appRepo.ts
 * `readmeContent`) names the org and app explicitly so anyone who
 * clones a bare repo can still tell what it is.
 *
 * `slugify` and `testCaseFileBase` are unchanged — they're still used
 * for individual test-case file names inside the repo, where the name
 * IS the user-visible identifier and stability across renames isn't
 * a concern (a renamed test case lands in a new file; the old file
 * gets cleaned up by the same canonicalization sweep that writes the
 * new one).
 *
 * Operationally: the one-shot migration `migrateGitRepoSlugs` (boot
 * migration in `db/migrations/`) walks every existing `repos/`
 * directory on disk, looks up the matching Application doc, and
 * renames the dir to the new id-only slug. Safe to re-run.
 */

const SLUG_REPLACE_RE = /[^a-z0-9]+/g
const SLUG_TRIM_RE = /^-+|-+$/g

export function slugify(input: string): string {
  return (input || '')
    .toLowerCase()
    .replace(SLUG_REPLACE_RE, '-')
    .replace(SLUG_TRIM_RE, '')
    .slice(0, 60) || 'unnamed'
}

/** Short id segment used in the slug. 8 hex chars chosen to give a
 * collision-resistant prefix (≈4B namespace) while keeping the slug
 * short enough to read at a glance.
 *
 * Accepts either a UUID (`-` stripped) or a Mongo ObjectId (24 hex
 * chars). For Mongo ObjectIds, the first 8 chars encode the
 * timestamp so they're sequentially ordered — fine for our use,
 * since the slug is opaque downstream. */
function shortId(id: string): string {
  return (id || '').replace(/-/g, '').slice(0, 8) || 'noid'
}

/** Compose the on-disk repo slug from org + app ids.
 *
 * v2 shape: `<orgId-hex8>-<appId-hex8>` (e.g. `61b3f2a8-7c4e9d3a`).
 * Stable across renames at any tier. */
export function appRepoSlug(opts: {
  orgId: string
  appId: string
}): string {
  return `${shortId(opts.orgId)}-${shortId(opts.appId)}`
}

/** Map a TestCase name to a stable file basename. Mirrors slugify but
 * preserves the ".spec.ts" / ".yaml" suffix the caller appends.
 *
 * Test case names ARE allowed to change the file name — the canonical
 * sweep handles old-file cleanup. This is intentionally different
 * from the app slug, which must be rename-stable to preserve the git
 * history of every commit ever made under that app. */
export function testCaseFileBase(name: string): string {
  return slugify(name)
}
