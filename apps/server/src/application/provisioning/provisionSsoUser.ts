/**
 * provisionSsoUser — what a person gets the first time they sign in
 * through their company's own sign-in.
 *
 * **The gap this fills.** The Better Auth SSO plugin already adds a
 * first-time user to the connection's organization, with the role from
 * `organizationProvisioning.defaultRole` (`reviewer` for us). It stops
 * there. Org membership on its own is not access to anything: `/me`
 * returns org membership and workspace roles as separate maps, and the
 * frontend routes an org member with an empty workspace-role map to the
 * no-workspace-access screen. So without this, a customer's entire
 * company could sign in successfully and every one of them would land
 * on a dead end.
 *
 * **Why the org's admin chooses, rather than a rule here.** The obvious
 * rules are all wrong in some deployment: every workspace in the org
 * over-shares the moment one workspace is sensitive, and "the oldest
 * workspace" is an arbitrary pick nobody asked for. So the choice is a
 * setting on the org (`ssoDefaultWorkspaceIds`), made on the same screen
 * that sets the connection up, and an empty choice is honored as a
 * choice: those people sign in with no workspace access until someone
 * grants it.
 *
 * **Why `application/provisioning/`, not a new module.** This module
 * already exists for exactly this concern and says so — it orchestrates
 * across the org API, the workspace repo, and the membership repo, and
 * was written as the seed that later work extends. `provisionPersonalOrg`
 * is its sibling: same layering, same repositories, same swallow of the
 * duplicate-grant error. The slice's file plan originally proposed
 * `application/access/ssoProvisioning.ts`; that would have been a second
 * module for one concern.
 *
 * **Why failures here do not fail the sign-in.** The plugin calls this
 * mid-callback, after the account exists and before the session cookie
 * is set. Throwing would strand the person at the identity provider's
 * redirect with no way forward, and the failure it would report is
 * "we could not grant read access to a workspace" — recoverable by an
 * admin in ten seconds. Signing in with too little access beats not
 * signing in, so every grant is best-effort and logged.
 */
import {
  grantMembership,
  getDirectMembershipForUser,
  WorkspaceMembershipAlreadyExistsError,
} from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import { listWorkspacesInOrg } from '@server/domain/workspaces/workspaceRepository.js'
import { findByOrgId } from '@server/domain/orgs/settings/orgSettingsRepository.js'

export interface ProvisionSsoUserInput {
  /** The user the identity provider just authenticated. */
  userId: string
  /** The organization the connection is bound to. */
  orgId: string
}

export interface ProvisionSsoUserResult {
  /** Workspaces this call granted. Excludes ones already held. */
  grantedWorkspaceIds: string[]
  /** Ids the admin chose that no longer resolve to an active workspace
   * in this org — a deleted workspace leaves its id behind in the
   * setting. Surfaced so the caller can log it; not an error. */
  skippedWorkspaceIds: string[]
}

/**
 * Grant a first-time single-sign-on user the read access their org's
 * admin chose for them.
 *
 * Idempotent: an existing grant is left exactly as it is, including its
 * role. Someone who is already a workspace admin does not get demoted to
 * reviewer by signing in a second way, which is the failure mode that
 * makes an over-eager version of this function dangerous.
 */
export async function provisionSsoUser(
  input: ProvisionSsoUserInput,
): Promise<ProvisionSsoUserResult> {
  const { userId, orgId } = input
  const settings = await findByOrgId(orgId)
  const chosen = settings?.ssoDefaultWorkspaceIds ?? []
  if (chosen.length === 0) {
    return { grantedWorkspaceIds: [], skippedWorkspaceIds: [] }
  }

  // Re-read the org's live workspaces rather than trusting the stored
  // ids. The setting is a snapshot of what an admin picked, possibly
  // months ago; a workspace deleted since would otherwise be granted as
  // a dangling membership row. Filtering by the org's active set also
  // means a stored id belonging to a DIFFERENT org can never be granted,
  // which keeps a corrupted or hand-edited settings doc from reaching
  // across the tenant boundary.
  const active = new Set((await listWorkspacesInOrg(orgId)).map((w) => w._id))

  const grantedWorkspaceIds: string[] = []
  const skippedWorkspaceIds: string[] = []

  for (const workspaceId of chosen) {
    if (!active.has(workspaceId)) {
      skippedWorkspaceIds.push(workspaceId)
      continue
    }
    try {
      // Check-then-grant, matching `provisionPersonalOrg`. The check is
      // what preserves a higher existing role; the catch below covers
      // the race between the two calls.
      const existing = await getDirectMembershipForUser(workspaceId, userId)
      if (existing) continue
      await grantMembership({
        workspaceId,
        subjectType: 'user',
        subjectId: userId,
        role: 'reviewer',
        // No human actor performed this grant. The migration and the
        // personal-org provisioner both record the subject as the
        // granter in that situation; following them keeps one meaning
        // for the field rather than inventing a sentinel user id.
        grantedBy: userId,
        grantedOrigin: 'direct',
      })
      grantedWorkspaceIds.push(workspaceId)
    } catch (err) {
      if (err instanceof WorkspaceMembershipAlreadyExistsError) continue
      console.warn(
        `[provisioning] single-sign-on workspace grant failed for user=${userId} ` +
          `workspace=${workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  return { grantedWorkspaceIds, skippedWorkspaceIds }
}
