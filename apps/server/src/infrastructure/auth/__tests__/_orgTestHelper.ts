/**
 * Integration-test helper for provisioning an org without going
 * through the HTTP layer.
 *
 * Why direct-to-Better-Auth instead of the new `POST /api/admin/orgs`
 * route: the integration tests in this directory exercise non-org-
 * creation flows (workspace lifecycle, recovery, api keys, phase8
 * auth). Their setup blocks just need "an org exists with this user
 * as owner" — they're not validating the create-org HTTP surface
 * (that's covered by `adminOrgs.test.ts` as a unit test). Calling
 * `auth.api.createOrganization` directly mirrors what the deleted
 * `POST /api/orgs` handler did internally, with two benefits:
 *
 *   1. No need to promote the test user to superadmin + send the
 *      `x-superadmin-mode: on` header just to set up an org for an
 *      unrelated test.
 *   2. The test's calling user becomes the org's owner via the
 *      same `userId:` parameter the production admin route uses,
 *      so the membership-row shape matches production exactly.
 *
 * Filename intentionally lacks the `.test.ts` suffix so vitest's
 * include pattern (matching files that end with `.test.ts` under
 * `src/`) doesn't try to run it as a test file. Lives under
 * `__tests__/` because it's only used by neighbor test files.
 */
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Create an org and enroll `userId` as owner via the Better Auth API
 * directly. Returns the new org id + slug.
 *
 * The HTTP layer (`POST /api/admin/orgs`) is bypassed because the
 * superadmin gate isn't relevant to the calling tests — they only
 * need the side effect of "org + owner-member row exist in Mongo." */
export async function createOrgForTest(opts: {
  /** Cookie from a Better Auth signed-up user. Forwarded to
   * `auth.api.createOrganization` so the internal session resolution
   * succeeds even when Better Auth's plugin internally checks the
   * caller's session. */
  cookie: string
  /** Resolved user id of the signed-up caller — becomes the org's
   * owner. Same as the `userId:` body field the production admin
   * route passes to better-auth's createOrganization. */
  userId: string
  /** Display name; slug is derived from it. */
  name: string
}): Promise<{ orgId: string; slug: string }> {
  const auth = getAuth()
  const slug = slugify(opts.name)
  // `headers` is typed loosely by Better Auth's node binding; cast
  // through `as never` so the cookie-bearing request shape is
  // accepted without leaking the cast into callers.
  const created = (await auth.api.createOrganization({
    body: { name: opts.name, slug, userId: opts.userId },
    headers: { cookie: opts.cookie } as never,
  })) as { id?: string; _id?: string } | null
  if (!created) {
    throw new Error(
      `[orgTestHelper] auth.api.createOrganization returned null for name="${opts.name}", userId="${opts.userId}"`,
    )
  }
  const orgId = created.id ?? created._id
  if (!orgId) {
    throw new Error(
      `[orgTestHelper] created org has no id field: ${JSON.stringify(created)}`,
    )
  }
  return { orgId, slug }
}
