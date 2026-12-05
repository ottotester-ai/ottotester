/**
 * Types for the Better Auth `organization` and `member` collections.
 *
 * No Mongoose model — Better Auth's Organization plugin owns inserts
 * via its own MongoDB adapter (see `infrastructure/auth/betterAuth.ts`).
 * This file is types-only so other modules can read/update those
 * collections through the raw Mongo client without each maintaining
 * its own copy of the shape.
 *
 * Phase 4 introduced `Workspace.orgId` (FK from this app's tenancy
 * unit to the Better Auth org). Phase 5 added the soft-delete +
 * recovery-window extension via `OrgDoc.deletedAt` — Better Auth
 * doesn't know about that field; the soft-delete is enforced at the
 * `requireWorkspaceMember` middleware seam, not by the auth library.
 * The window length is configurable (`RECOVERY_WINDOW_DAYS`).
 */

/** Length of the soft-delete recovery window, in days. Single source
 * of truth — referenced by the cron sweep, the recovery page copy,
 * the integration tests, the `/me` identity summary, and the
 * user-facing destructive-confirm dialogs. Changing it changes the
 * hold for org, workspace, AND account deletion together.
 *
 * Configurable via `RECOVERY_WINDOW_DAYS`. The default is 0:
 * no hold, so a delete is permanent on the spot and the next login
 * starts fresh. A self-hoster or local dev leaves it at 0 to "start
 * over"; an install that wants a recovery safety net (e.g. cloud)
 * sets a positive number of days. Anything unset, negative, or
 * non-numeric is 0; a fractional value is rounded DOWN to whole days
 * (e.g. 1.5 → 1), since the hold is expressed in whole days. The
 * displayed "held N days" copy can never disagree with the enforced
 * hold, because both come from this one value. */
function parseRecoveryWindowDays(raw: string | undefined): number {
  if (raw === undefined) return 0
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.floor(n)
}
export const RECOVERY_WINDOW_DAYS = parseRecoveryWindowDays(
  process.env.RECOVERY_WINDOW_DAYS,
)
export const RECOVERY_WINDOW_MS = RECOVERY_WINDOW_DAYS * 24 * 60 * 60 * 1000

/** Roles on an (org, user) membership — GOVERNANCE TIER ONLY.
 * Better Auth's role field is a free-form string, so
 * adding/removing entries is data not schema.
 *
 * Reshaped from the earlier single-tier set `owner | admin | tester
 * | reviewer` to the governance-only set below. `tester` and
 * `reviewer` moved to the workspace tier as `WorkspaceRole`; legacy
 * dev-DB rows carrying those values get migrated to `member` by
 * `migrateOrgRoleToGovernance` after `backfillWorkspaceMemberships`
 * captures their equivalent workspace grants.
 *
 *   owner   — full org control: billing, transfer ownership, delete
 *             org. Plus implicit workspace `admin` reach on every
 *             workspace in the org, audited per-access as
 *             `meta.tier = 'org-owner-implicit'`
 *   admin   — manage members + workspace lifecycle + workspace-
 *             member management on any workspace, NOT billing.
 *             No implicit workspace operational access — must
 *             explicitly grant themselves into a workspace to
 *             actually use it
 *   billing — payment, invoices, plan changes only. No member or
 *             workspace authority
 *   member  — the floor. Granted into workspaces and teams; can
 *             create workspaces (GitHub-style); no implicit org
 *             powers
 *
 * Operational concerns (test artifacts, credentials, runs) gate
 * on `WorkspaceRole`, NOT on this enum. See ADR 0010. */
export type OrgRole = 'owner' | 'admin' | 'billing' | 'member'

/** The four governance roles. Useful for UI sorting and permission
 * checks. */
export const ORG_ROLES: readonly OrgRole[] = ['owner', 'admin', 'billing', 'member']

/** Better Auth's organization document, with our soft-delete extension. */
export interface OrgDoc {
  _id: string
  name: string
  slug: string
  metadata?: Record<string, unknown>
  createdAt: Date
  /** Non-null = org is in its 30-day recovery window. Hard-deleted
   * orgs are removed from the collection entirely. */
  deletedAt?: Date | null
}

/** Better Auth's member document. */
export interface MemberDoc {
  _id: string
  organizationId: string
  userId: string
  role: OrgRole
  createdAt: Date
}

/** Return shape from "list orgs for user" — org doc plus the user's
 * role within it. Soft-deleted orgs are filtered out. */
export interface OrgWithRole extends OrgDoc {
  role: OrgRole
}
