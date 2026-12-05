/**
 * `domain/users/` — admin-tier User reads + (future) writes.
 *
 * Public surface:
 *
 *   • `adminUserRepository` (named exports) — the single seam through
 *     which the admin-tier routes resolve users for the global Users
 *     directory page and per-user detail. v1 exposes only `listUsers`
 *     and `getUserDetail`; Tier-2 actions (suspend, force-logout,
 *     password reset, impersonate) will land here as named function
 *     exports alongside the reads, matching the
 *     `domain/superadminGrants/` shape.
 *
 * Why this lives in `domain/` rather than `infrastructure/`:
 *
 *   The User collection is owned by Better Auth's MongoDB adapter
 *   (no Mongoose model exists), but admin-tier user reads are an
 *   entity-domain concern of THIS system — not a horizontal primitive
 *   like the database driver or LLM client. Mirrors the
 *   `domain/orgs/` precedent, where Better Auth also owns the Org
 *   collection but `domain/orgs/orgRepository` lives in `domain/`
 *   because org-lifecycle operations are entity operations of this
 *   system.
 *
 *   Two adjacent helper modules in `infrastructure/` keep their
 *   pre-existing scopes:
 *
 *     - `infrastructure/auth/userRepository.ts` — point lookups
 *       (`findUserByEmail`, `findUsersByIds`) used by the email-
 *       resolution paths (org create, grant create) and the audit
 *       reader's actor enrichment. NOT the admin-tier list / detail
 *       seam.
 *
 *     - `infrastructure/users/userLookups.ts` — fail-soft display
 *       enrichment (`resolveUsersByIds`, `resolveUserIdsByEmail`)
 *       with the explicit "degrades to bare-id rendering" contract.
 *       Used for audit-row actor display. NOT the admin-tier list /
 *       detail seam.
 *
 *   `domain/users/adminUserRepository` is the seam every future
 *   Tier-2 admin user action goes through. The two infrastructure
 *   helpers serve adjacent concerns and keep their existing call
 *   sites.
 *
 * Workspace-scoping carve-out: the User collection is intentionally
 * NOT registered with the workspace-scoping primitive — admin user
 * reads cross every org and workspace by design. Adding the entity
 * to the scoping primitive would structurally forbid the use case
 * the page exists for. Documented here so a future contributor
 * doesn't add a register-with-scoping pass under "consistency."
 */

export type {
  AdminUserListRow,
  AdminUserListFilter,
  AdminUserListOptions,
  AdminUserListResult,
  AdminUserOrgMembership,
  AdminUserWorkspaceMembership,
  AdminUserDetail,
  DeleteOrphanUserResult,
} from './adminUserRepository.js'

export {
  listUsers,
  getUserDetail,
  deleteOrphanUser,
  softDeleteUser,
  restoreUser,
  isUserSoftDeleted,
  getUserDeletedAt,
  listUsersPastRecoveryWindow,
  UserNotFoundError,
  UserNotOrphanError,
  UserIsSuperadminError,
} from './adminUserRepository.js'
