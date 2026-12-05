/**
 * `domain/orgs/` — owns access to the Better Auth `organization` and
 * `member` collections plus this app's soft-delete extension.
 *
 * Note: unlike the test-domain entities, `Org` has **no Mongoose
 * model** — Better Auth's Organization plugin owns inserts via its
 * own MongoDB adapter (see `infrastructure/auth/betterAuth.ts`).
 * `db/models/Org.ts` is types-and-constants only (`OrgDoc`,
 * `OrgRole`, `RECOVERY_WINDOW_MS`, etc.). Reads, soft-deletes, role
 * lookups, and the 30-day recovery cascade go through this module's
 * `orgRepository`.
 *
 * Public surface:
 *
 *   • `orgRepository` — centralizes Mongo collection access via the
 *     raw client (`mongoose.connection.db.collection('organizations')`).
 *     Existing callers continue to use named imports
 *     (`import { getOrgById, ... } from
 *     '@server/domain/orgs/orgRepository.js'`); function names
 *     (`getOrgById`, `listOrgsForUser`, `hardDeleteOrgCascade`, etc.)
 *     are load-bearing in the auth code and were preserved verbatim
 *     during the move from `db/orgRepository.ts`.
 *
 * Layering rule (intent): nothing else outside this module reaches
 * directly into the `organizations` / `members` collections via the
 * raw Mongo client. A companion surface-widening sweep is still owed
 * — a handful of call sites still import types from
 * `db/models/Org.ts` (which is fine — types are erased at runtime),
 * but any new query or write shape should be added here first.
 */

export type {
  OrgDoc,
  MemberDoc,
  OrgRole,
  OrgWithRole,
} from '@server/db/models/Org.js'

export {
  RECOVERY_WINDOW_DAYS,
  RECOVERY_WINDOW_MS,
  ORG_ROLES,
} from '@server/db/models/Org.js'

export {
  asId,
  asIdList,
  idToString,
  listOrgsForUser,
  countOrgMembershipsForUser,
  getOrgById,
  getOrgByIdIncludingDeleted,
  getOrgsByIdsIncludingDeleted,
  getMemberRoleInActiveOrg,
  getMemberRole,
  findMemberUserId,
  softDeleteOrg,
  recoverOrg,
  listDeletedOrgsForUser,
  listOrgsPastRecoveryWindow,
  hardDeleteOrgCascade,
} from './orgRepository.js'

// ── Sub-modules ───────────────────────────────────────────────────────
//
// The folder-consolidation refactor moved `organizationSettings/` under
// this umbrella as `orgs/settings/`. Existing call sites import
// directly from `@server/domain/orgs/settings/...`; this namespace
// re-export gives the umbrella a single import seam for new call
// sites that want both Org and settings surfaces in one go.
export * as settings from './settings/index.js'
