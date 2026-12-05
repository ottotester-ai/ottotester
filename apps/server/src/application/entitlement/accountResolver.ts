/**
 * Which OttoCloud account an organization bills to.
 *
 * **Why this is in `application/` and not beside the settings it reads.**
 * The install-level answer is environment, which is infrastructure. The
 * per-organization answer is a domain read through
 * `domain/orgs/settings/`. `infrastructure/` does not import `domain/`, so
 * nothing under `infrastructure/accounts/` can hold both halves. An earlier
 * plan put the whole resolution there, which would have inverted
 * the layering; this split is the correction, and it belongs here because
 * `application/` is the layer allowed to see both.
 *
 * **Two shapes, and the setting says which rather than the data implying
 * it.** Under `install` one key covers everything. Under `organization`
 * each organization carries its own and the install-level values are never
 * read. Working the shape out from whether the account key happened to be set
 * would let a multi-tenant install with a stray value bill every tenant to
 * one account, silently and looking correct.
 */
import { accountScope, installAccount, type AccountKey } from '@server/infrastructure/accounts/index.js'
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'

/**
 * The key to authenticate with for this organization, or null when we are
 * not the authority for it.
 *
 * Null is not an error and not a refusal. It means "not ours to say", the
 * same answer the port already gives for an install with no account, and
 * the caller lets the run proceed under local rules.
 */
export async function accountFor(orgId: string): Promise<AccountKey | null> {
  if (accountScope() === 'organization') {
    return orgSettingsRepo.findAccountKeyByOrgId(orgId)
  }
  return installAccount()
}
