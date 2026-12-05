/**
 * provisionPersonalOrg — self-serve provisioning of a new user's
 * personal org.
 *
 * On a user's first authenticated request with no org, this mints their
 * personal org + a default workspace + the owner's workspace grant. The
 * open engine puts no plan on the org and imposes no caps — the
 * entitlement port answers "unbounded" for a self-hoster, and a hosted
 * deployment reads the org's entitlements from the account service. See
 * ADR 0027.
 *
 * **Why the application layer, not a domain hook:** this orchestrates
 * across three domains (Better Auth's org API, the workspace repo, the
 * workspace-membership repo) — exactly what `application/` is for. It is
 * the seed of `application/provisioning/`, which later work (in-place
 * plan change, team transition) will extend.
 *
 * **Why an explicit trigger (`POST /api/signup/resolve`), not a
 * `user.create` hook:** Better Auth's `createOrganization` resolves the
 * caller's session internally, and at user-creation time no session
 * exists yet (auto-sign-in creates it *after* the user row). The first
 * authenticated request is the earliest point a real session exists to
 * forward — so the onboarding gate calls `/signup/resolve` with its own
 * request headers, and that route calls this function. (The dedicated
 * `POST /api/me/provision` that used to do the provision-half alone was
 * retired by ADR 0027 — `/resolve` is the single onboarding
 * entry point now.) Provisioning is deliberately kept OUT of the `GET
 * /me` read so that hot identity read stays pure (no org-minting side
 * effect).
 *
 * **Idempotency (the load-bearing invariant):** the personal-org slug
 * is deterministic from the userId, so every call targets the same row.
 * There are two candidate slugs (see `personalOrgSlugs`); an existing org
 * on either is only ever reused, restored or reclaimed when this user owns
 * it. One owned by someone else means the short slug clashed, and the
 * full-id slug is used instead.
 * The function is safe to call on every org-less `/me`:
 *   - org already active for the user → reuse it, only fill gaps;
 *   - slug taken but the org is soft-deleted (recovery window) → do
 *     NOT mint a duplicate; leave it for the recovery flow;
 *   - workspace / membership missing (a prior run died mid-way) →
 *     self-heal by creating only the missing piece.
 */
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import * as orgRepo from '@server/domain/orgs/orgRepository.js'
import { hardDeleteOrg } from './hardDelete.js'
import {
  createWorkspace,
  listWorkspacesInOrg,
} from '@server/domain/workspaces/workspaceRepository.js'
import {
  grantMembership,
  getDirectMembershipForUser,
  WorkspaceMembershipAlreadyExistsError,
} from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import { RECOVERY_WINDOW_MS } from '@server/domain/orgs/index.js'
import { personalOrgName, personalOrgSlugs } from './personalOrgIdentity.js'

/** The default workspace every personal org ships with. Renameable by
 * the user later; the name is not load-bearing. */
const DEFAULT_WORKSPACE_NAME = 'Default'

export interface ProvisionPersonalOrgInput {
  userId: string
  /** Signup display name; may be absent (email-only signups). */
  name?: string | null
  email: string
  /** The caller's request headers, forwarded to Better Auth's
   * `createOrganization` so its internal session resolution succeeds.
   * (The session belongs to `userId`, who becomes the org owner.) */
  headers: Headers
}

export interface ProvisionPersonalOrgResult {
  /** The personal org's id, or null when provisioning was skipped
   * because the org exists only as a soft-deleted (recovery) row still
   * inside its window. */
  orgId: string | null
  workspaceId: string | null
  /** True only when this call actually minted the org. */
  created: boolean
  /** Set when no org was provisioned: the user's personal org is
   * soft-deleted and still within its recovery window, so we left it
   * for the recovery flow. */
  skippedReason?: 'exists-soft-deleted'
  /** The soft-deleted personal org's id when `skippedReason` is set, so
   * the caller can offer a one-click restore without a second lookup.
   * Absent otherwise. */
  recoverableOrgId?: string
  /** ms-epoch when the soft-deleted personal org is permanently purged,
   * for the restore screen's "N days left" countdown. Set
   * alongside `recoverableOrgId`. */
  recoverableUntil?: number
  /** The soft-deleted org's display name, so the restore screen can name
   * it ("Restore Acme QA") while its record still exists. Set
   * alongside `recoverableOrgId`. */
  recoverableOrgName?: string
}

export async function provisionPersonalOrg(
  input: ProvisionPersonalOrgInput,
): Promise<ProvisionPersonalOrgResult> {
  const { userId, name, email, headers } = input
  const slugs = personalOrgSlugs(name, email, userId)
  const displayName = personalOrgName(name, email)

  // 1. Already own the personal org, active, on either slug? Reuse it
  //    (later steps fill any gaps). Matched by its deterministic slugs, not
  //    by "any org": a user invited to other orgs must still get their OWN.
  //    And owner only: `listOrgsForUser` includes orgs the user was merely
  //    invited to, and a colliding one of those is someone else's.
  const activeOrgs = await orgRepo.listOrgsForUser(userId)
  let orgId = activeOrgs.find((o) => slugs.includes(o.slug) && o.role === 'owner')?._id ?? null
  let created = false
  const auth = getAuth()

  /** Create the personal org on `slug`. Throws on a taken slug. */
  const mint = async (slug: string): Promise<string> => {
    const org = (await auth.api.createOrganization({
      body: { name: displayName, slug, userId },
      // Better Auth's node binding types `headers` loosely; the cast
      // matches `createOrgForTest` and the admin org-create route.
      headers: headers as never,
    })) as { id?: string; _id?: string } | null
    const id = org?.id ?? org?._id ?? null
    if (!id) throw new Error(`[provisioning] createOrganization returned no id for user ${userId}`)
    return id
  }

  // 2. Not found active: does this user own one on either slug that the
  //    read above could not return? Both slugs are checked BEFORE anything
  //    is created, so a recoverable org on the second slug is never passed
  //    over just because the first slug happens to be free. An org on a
  //    slug that someone else owns is skipped, never reused, restored or
  //    reclaimed: that would hand this user another person's organization.
  if (!orgId) {
    for (const slug of slugs) {
      const existing = await orgRepo.findOrgBySlugIncludingDeleted(slug)
      if (!existing || (await orgRepo.findOwnerUserId(existing._id)) !== userId) continue
      if (!existing.deletedAt) {
        // Active but absent from listOrgsForUser (membership read race):
        // adopt it and fall through to ensure workspace + membership.
        orgId = existing._id
        break
      }
      const pastWindow =
        Date.now() - new Date(existing.deletedAt).getTime() > RECOVERY_WINDOW_MS
      if (!pastWindow) {
        // Soft-deleted, still in its recovery window: minting a fresh org
        // would strand the recoverable one. Leave it for the recovery flow,
        // and hand back its id so the caller can offer a one-click restore.
        return {
          orgId: null,
          workspaceId: null,
          created: false,
          skippedReason: 'exists-soft-deleted',
          recoverableOrgId: existing._id,
          recoverableUntil: new Date(existing.deletedAt).getTime() + RECOVERY_WINDOW_MS,
          recoverableOrgName: existing.name,
        }
      }
      // Past its window (the sweep hasn't run yet). Reclaim the slug by
      // hard-deleting the expired row, then mint fresh on it: a suffixed
      // slug would break the one-personal-org-per-user invariant, so we
      // reclaim rather than rename. Idempotent against a concurrent sweep
      // (the cascade no-ops if already gone).
      await hardDeleteOrg(existing._id)
      orgId = await mint(slug)
      created = true
      break
    }
  }

  // 3. None at all: mint it on the first slug that is free.
  for (const slug of slugs) {
    if (orgId) break
    try {
      orgId = await mint(slug)
      created = true
    } catch (err) {
      // The unique-slug index rejected the create. Ours means a concurrent
      // provision made it a moment ago: use it. Anyone else's means the
      // short slug clashed: try the next one.
      const existing = await orgRepo.findOrgBySlugIncludingDeleted(slug)
      if (!existing) throw err // a genuine failure, not a slug collision
      if (!existing.deletedAt && (await orgRepo.findOwnerUserId(existing._id)) === userId) {
        orgId = existing._id
        break
      }
      if (slug === slugs[slugs.length - 1]) throw err
    }
  }

  // Narrow `orgId` to a definite string. Every path above either set it
  // (find / create / adopt), returned early (soft-deleted), or threw —
  // so this is unreachable at runtime; it guards the type and any future
  // refactor that adds a path leaving `orgId` null.
  if (!orgId) {
    throw new Error(`[provisioning] orgId unexpectedly null for user ${userId}`)
  }

  // 3. Ensure the default workspace (self-heal if a prior run stopped
  //    after the org but before the workspace).
  const workspaces = await listWorkspacesInOrg(orgId)
  const workspace =
    workspaces[0] ?? (await createWorkspace({ orgId, name: DEFAULT_WORKSPACE_NAME }))

  // 4. Ensure the owner's workspace membership (admin — the top
  //    workspace role). The duplicate-grant error is swallowed so a
  //    concurrent provision can't fail the request.
  const existingMembership = await getDirectMembershipForUser(workspace._id, userId)
  if (!existingMembership) {
    try {
      await grantMembership({
        workspaceId: workspace._id,
        subjectType: 'user',
        subjectId: userId,
        role: 'admin',
        grantedBy: userId,
        grantedOrigin: 'direct',
      })
    } catch (err) {
      if (!(err instanceof WorkspaceMembershipAlreadyExistsError)) throw err
    }
  }

  return { orgId, workspaceId: workspace._id, created }
}
