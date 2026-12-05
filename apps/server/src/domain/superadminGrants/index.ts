/**
 * `domain/superadminGrants/` — owns the SuperadminGrant entity
 * end-to-end.
 *
 * Public surface:
 *
 *   • `superadminGrantRepository` (named function exports) —
 *     centralized access to the `SuperadminGrant` Mongoose model.
 *     Read / create / delete + the typed errors
 *     (`SuperadminGrantAlreadyExistsError`, `SuperadminGrantNotFoundError`)
 *     that route handlers translate to friendly 409 / 404 bodies.
 *
 * The User doc's `isSuperadmin` flag is NO LONGER the source of
 * truth — this collection is. The flag is still
 * projected onto the User doc for Better Auth's admin plugin's
 * `adminUserIds` allowlist and older session-flag readers; the
 * projection helper lives in `application/access/` (writes to the
 * User collection are an orchestration concern, not a domain-entity
 * concern, so the projector sits one layer up).
 *
 * Layering rule: external imports of the `SuperadminGrant` Mongoose
 * model from `db/models/SuperadminGrant.ts` are forbidden. Add new
 * query / write shapes to this module.
 */

export type { ISuperadminGrant } from '@server/db/models/SuperadminGrant.js'

export type { CreateSuperadminGrantInput } from './superadminGrantRepository.js'

export {
  SuperadminGrantAlreadyExistsError,
  SuperadminGrantNotFoundError,
  SYSTEM_BOOTSTRAP_GRANTOR,
  FIRST_ACCOUNT_GRANTOR,
  FIRST_ACCOUNT_GRANT_ID,
  findGrantByUserId,
  isSuperadminUser,
  listAllGrants,
  countAllGrants,
  createGrant,
  deleteGrantByUserId,
} from './superadminGrantRepository.js'
