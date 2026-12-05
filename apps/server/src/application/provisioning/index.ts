/**
 * application/provisioning — org-lifecycle orchestration for the
 * self-serve PLG track.
 *
 * `provisionPersonalOrg`: auto-provision a free-tier user's personal org
 * on their first authenticated request. Later work (in-place plan change,
 * team transition) will extend this module.
 *
 * `deleteAccount` / `recoverAccount`: the inverse lifecycle
 * (self-service account deletion, and recovery while a recovery window is
 * set).
 *
 * `provisionSsoUser`: the workspace access a first-time company-sign-in
 * user receives, chosen by their org's admin.
 */
export {
  provisionPersonalOrg,
  type ProvisionPersonalOrgInput,
  type ProvisionPersonalOrgResult,
} from './provisionPersonalOrg.js'
export { personalOrgName, personalOrgSlug } from './personalOrgIdentity.js'
export {
  deleteAccount,
  PermanentAccountDeleteBlockedError,
  recoverAccount,
  SoleOwnerOfSharedOrgError,
  AccountNotRecoverableError,
  type DeleteAccountInput,
  type DeleteAccountResult,
} from './deleteAccount.js'
export { hardDeleteOrg, hardDeleteWorkspace } from './hardDelete.js'
export {
  provisionSsoUser,
  type ProvisionSsoUserInput,
  type ProvisionSsoUserResult,
} from './provisionSsoUser.js'
