/**
 * `infrastructure/accounts/` — talking to the account service.
 *
 * Two things and no more: the settings that say whether and where, and the
 * one HTTP call. No decisions live here. What to do when an answer does not
 * arrive is policy and belongs in `application/entitlement/`.
 *
 * Deliberately not under `infrastructure/billing/`, which held the payment
 * provider's client and has since been removed.
 */
export {
  entitlementSource,
  checkPlanSourceSetting,
  PlanSourceSettingsDisagree,
  PLAN_SOURCE_SETTING,
  accountScope,
  accountServiceUrl,
  ACCOUNT_SERVICE_DEFAULT_URL,
  withoutRetiredDomain,
  describeRetiredAddresses,
  accountServicePublicUrl,
  billingHandoffStartUrl,
  installAccount,
  ACCOUNT_KEY_SETTING,
  describeAccountSetup,
  accountSetupProblems,
  describeAccountSetupProblem,
  accountHealth,
} from './accountServiceConfig.js'
export type { EntitlementSource, AccountScope, AccountKey, AccountSetupProblem } from './accountServiceConfig.js'
export { askBillingState, askMaySpend, askOrgEntitlements } from './accountServiceClient.js'
export { askRecommendations, cleanRecommendations } from './modelRecommendations.js'
export type {
  ModelRecommendation,
  RecommendationBasis,
  RecommendationCredential,
  RecommendationsAnswer,
} from './modelRecommendations.js'
export type {
  SpendingOutcome,
  OrgEntitlementsOutcome,
  OrgEntitlementsBody,
  OrgEntitlementsLimits,
} from './accountServiceClient.js'
