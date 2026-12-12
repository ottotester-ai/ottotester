import express from 'express'
import cors from 'cors'
import path from 'path'
import { WebSocketServer, WebSocket } from 'ws'
import { createServer } from 'http'
import { config } from 'dotenv'
import { v4 as uuid } from 'uuid'

import * as testRunner from '@server/application/pipeline/orchestrator.js'
// MAX_TEST_CASES_HARD_CAP was removed from index.ts — the per-run cap
// validation moved into buildRunRequest (template-level max is read from the
// template's maxTestCases field) and is enforced by the orchestrator.
import * as promptRepo from '@server/domain/prompts/promptRepository.js'
import {
  validateModelOverrides,
  isModelOverridesAllowed,
} from '@server/application/agents/modelOverrides.js'
import {
  REMOVED_TRIGGER_FIELDS,
  type TriggerInput,
} from '@server/application/runs/buildRunRequest.js'
import { launchRun } from '@server/application/runs/launchRun.js'
import { createLiveProgressSender, toCustomerRunProgress } from '@server/application/runs/customerRunView.js'
import { warnRetiredRunBudgetSettings } from '@server/application/budgets/index.js'
import { warnRetiredAddressSetting } from '@server/infrastructure/web/frontendUrl.js'
import { createTrailingThrottle } from '@server/infrastructure/web/trailingThrottle.js'
import { serveWebPages } from '@server/infrastructure/web/webPages.js'
import { respondLaunchError } from './routes/launchRunErrors.js'
import type { TestRunRequest, TestRunProgress } from './types/index.js'
import type { BrowserConfig } from '@server/infrastructure/playwright/index.js'
import { applyPlaywrightReportRewrites } from '@server/infrastructure/playwright/reportRewrites.js'
import { checkTestIsolationAtStartup } from '@server/infrastructure/playwright/testUser.js'
import { getReposRoot, getStateDir } from '@server/infrastructure/git/stateLayout.js'
import { removeCheckoutsFromBeforeTheMove } from '@server/infrastructure/git/appRepo.js'
import { diskRunArtifactDir } from '@server/infrastructure/runArtifacts/storeFactory.js'
import { diskSharedSetFileDir } from '@server/infrastructure/runArtifacts/sharedSetFileStoreFactory.js'
import { sentLogPath } from '@server/infrastructure/telemetry/sender.js'
import { listenForTestRuntime, onlyRuntimeRoutesOnRuntimePort } from '@server/infrastructure/web/testRuntimePort.js'

// MongoDB
import { checkDatabaseAtStartup, connectDB, OwnDatabaseOpenError } from './db/connection.js'
import { connectBiDB } from './db/biConnection.js'
import { seedModelPricingIfEmpty, ensureModelPriced, getMetricsRepository } from './infrastructure/bi/index.js'
import { Application } from './db/models/index.js'
import { loadAppSettingsCache, readInternalAddressesEnv, readTracingSettings, flattenTracingGroup } from './db/models/AppSettings.js'
import { DataTooNewError, scheduleVersionCommit } from './db/versionGuard.js'
import * as variantRepo from './domain/variants/variantRepository.js'
import * as runRepo from './domain/testRuns/runRepository.js'
import { reapRunsCutOffByRestart } from './application/runs/restartedRuns.js'
import { reapInterruptedVariantScans } from './application/agents/variantScan.js'
import { TestData } from './db/models/TestData.js'
import applicationsRouter from './routes/applications.js'
import testCasesRouter from './routes/testCases.js'
import testScriptsRouter from './routes/testScripts.js'
import testReviewsRouter from './routes/testReviews.js'
import testPlansRouter from './routes/testPlans.js'
import testSuitesRouter from './routes/testSuites.js'
import ciIntegrationsRouter from './routes/ciIntegrations.js'
import issueTrackersRouter from './routes/issueTrackers.js'
import mailboxesRouter from './routes/mailboxes.js'
import triggerRulesRouter from './routes/triggerRules.js'
import githubIntegrationRouter, { githubWorkspaceScopedRouter } from './routes/githubIntegration.js'
import slackRouter from './routes/slack.js'
import slackOAuthRouter from './routes/slackOAuth.js'
import testRunsRouter from './routes/testRuns.js'
import testReportingRouter from './routes/testReporting.js'
import pdfReportsRouter from './routes/pdfReports.js'
import printSnapshotsRouter from './routes/printSnapshots.js'
import { createAdminBiRouter, createWorkspaceBiRouter } from './routes/bi.js'
import variantsRouter from './routes/variants.js'
import hintsRouter from './routes/hints.js'
import testDataRouter from './routes/testData.js'
import testDataSetsRouter from './routes/testDataSets.js'
import dataBindingsRouter from './routes/dataBindings.js'
import scheduledRunsRouter from './routes/scheduledRuns.js'
import replayTemplatesRouter from './routes/replayTemplates.js'
import runTemplatesRouter from './routes/runTemplates.js'
import systemFixturesRouter from './routes/systemFixtures.js'
import buildInfoRouter from './routes/buildInfo.js'
import ssoRouter from './routes/sso.js'
import publicSettingsRouter from './routes/publicSettings.js'
import evalRouter from './routes/eval.js'
import { startDispatcher } from '@server/application/scheduling/dispatcher.js'
import { seedCatalog as seedScheduledJobsCatalog } from '@server/application/scheduling/seedCatalog.js'
import { startJobRunner as startScheduledJobsRunner } from '@server/application/scheduling/jobRunner.js'
import { catchUpAtBoot } from '@server/application/scheduling/modelPricingRefresh.js'
import { loadAvailability } from '@server/application/modelVerification/availability.js'
// Side-effect import — registers every scheduled job at module load.
// MUST come before seedCatalog so the registry is populated when the
// seeder reads it. This includes the maintenance sweepers (hard-delete,
// worktree, signal-extraction, pool-claim, model-pricing) which run
// ONLY via the catalog runner now — their standalone boot timers were
// retired.
import '@server/application/scheduling/jobs/index.js'
import {
  startNotificationDispatcher,
  startSlackDispatcher,
} from '@server/application/notifications/index.js'
import { startCiWebhookDispatcher } from '@server/application/ci/dispatcher.js'
import { registerDefaultReporters } from '@server/application/ci/reporters/index.js'
import {
  startCandidateProposerDispatcher,
  startCandidateGradingDispatcher,
  startProposerBackfillOnBoot,
} from '@server/application/candidateProposer/index.js'
import { startExternalIssueProposerDispatcher } from '@server/application/externalIssueProposer/index.js'
import { startTelemetryDispatcher } from '@server/application/telemetry/dispatcher.js'
import { startCallChargeLookupDispatcher } from '@server/application/spend/callChargeLookupDispatcher.js'
import { describeTelemetry, resolveTelemetry } from '@server/domain/telemetry/enabled.js'
import { startCandidatePriorityBackfillOnBoot } from '@server/domain/candidateTests/index.js'
import { startTestCaseEmbedBackfillOnBoot } from '@server/domain/testCases/index.js'
import { recoverUnfinishedCopies } from '@server/application/testCopy/copyTests.js'
import { seedSystemFixtures } from '@server/application/fixtures/seed.js'
import { migrateDefaultWorkspace } from './db/migrations/defaultWorkspace.js'
import { renameCollectionsToPlural } from './db/migrations/renameCollectionsToPlural.js'
import { backfillWelcomeEmailSentAt } from './db/migrations/backfillWelcomeEmailSentAt.js'
import { backfillRunType } from './db/migrations/backfillRunType.js'
import { backfillTestRunSource } from './db/migrations/backfillTestRunSource.js'
import { backfillTestScriptId } from './db/migrations/backfillTestScriptId.js'
import { backfillHintSourceArtifact } from './db/migrations/backfillHintSourceArtifact.js'
import { retypeDedupJudgePrompt } from './db/migrations/retypeDedupJudgePrompt.js'
import { backfillCandidateTestId } from './db/migrations/backfillCandidateTestId.js'
import { backfillDataBindingTestCaseId } from './db/migrations/backfillDataBindingTestCaseId.js'
import { backfillDeleteOrphanedTestScripts } from './db/migrations/backfillDeleteOrphanedTestScripts.js'
import { backfillTestDataSetVariantId } from './db/migrations/backfillTestDataSetVariantId.js'
import { backfillDropHeadedMode } from './db/migrations/backfillDropHeadedMode.js'
import { relocateRunTags } from './db/migrations/relocateRunTags.js'
import { migrateGitRepoSlugs } from './db/migrations/migrateGitRepoSlugs.js'
import { cleanDeletedAtNulls } from './db/migrations/cleanDeletedAtNulls.js'
import { backfillMcpSteps } from './db/migrations/backfillMcpSteps.js'
import { backfillFixtureScriptedStatus } from './db/migrations/backfillFixtureScriptedStatus.js'
import { migrateMcpStepExpects } from './db/migrations/migrateMcpStepExpects.js'
import { seedNotificationPreferences } from './db/migrations/seedNotificationPreferences.js'
import { resweepCanonicalYaml } from './db/migrations/resweepCanonicalYaml.js'
import { flattenTestFilePaths } from './db/migrations/flattenTestFilePaths.js'
import { relativizeSavedAppAddresses } from './db/migrations/relativizeAppAddresses.js'
import { saveAppAddressesAsPaths } from '@server/application/scriptProcessing/index.js'
import { backfillTestDocs } from './db/migrations/backfillTestDocs.js'
import { backfillRunMetricsOrgId } from './db/migrations/backfillRunMetricsOrgId.js'
import { renamePlanWeakExpectFlag } from './db/migrations/renamePlanWeakExpectFlag.js'
import { linkOlderReviewsToTests } from './db/migrations/linkOlderReviewsToTests.js'
import { testDeclarations } from '@server/application/scriptProcessing/testDeclarations.js'
import { reviewedTestOf } from '@server/application/agents/auditor/stages/planner.js'
import { backfillRunMetricsModelAgentArrays } from './db/migrations/backfillRunMetricsModelAgentArrays.js'
import { backfillRunMetricsTestScriptCount } from './db/migrations/backfillRunMetricsTestScriptCount.js'
import { backfillHintHealerCounters } from './db/migrations/backfillHintHealerCounters.js'
import { retireRateLimitHints } from './db/migrations/retireRateLimitHints.js'
import { rewriteRunCodeHints } from './db/migrations/rewriteRunCodeHints.js'
import { releasePinnedModelPrices } from './db/migrations/releasePinnedModelPrices.js'
import { backfillSlackChannelRoutingRules } from './db/migrations/backfillSlackChannelRoutingRules.js'
import { raiseLegacyTemplateTimeouts } from './db/migrations/raiseLegacyTemplateTimeouts.js'
import { removeSavedInterTestPause } from './db/migrations/removeSavedInterTestPause.js'
import { removeAsIsImportedTests } from './db/migrations/removeAsIsImportedTests.js'
import { backfillDocumentParts } from './db/migrations/backfillDocumentParts.js'
import { assignRunTemplatePools } from './db/migrations/assignRunTemplatePools.js'
import { dropScanDiscoveredPages } from './db/migrations/dropScanDiscoveredPages.js'
// migrateMemberRoleToTester (Phase 8 one-shot rename of 'member' → 'tester')
// was removed from the boot sequence — under the new
// governance-tier OrgRole 'member' is a VALID role, and re-running the
// legacy migration would silently rewrite legitimate newer Members
// to 'tester'. Combined with backfillWorkspaceMemberships that would
// then grant those users workspace access on every workspace in their
// org. The migration file itself stays in the repo as historical
// documentation of the Phase 8 transition but is no longer wired.
import { initOtel, prepareTracing, commitTracing } from '@server/infrastructure/observability/index.js'
// Error reporter adapter. All app-code
// capture + the express error middleware route through this; the
// master toggle `ERROR_REPORTER_ENABLED` (default false) and
// provider param `ERROR_REPORTER_PROVIDER` determine whether
// captures actually ship or no-op. `@sentry/*` is never imported
// here — the adapter dynamically loads the Sentry-backed branch only
// when the operator opts in.
import {
  initErrorReporter,
  getErrorReporter,
  expressErrorHandler,
} from '@server/infrastructure/errorReporter/index.js'
import { fetchScoresForRun } from '@server/application/agents/auditor/index.js'
import workspacesRouter from './routes/workspaces.js'
import orgsRouter from './routes/orgs.js'
import usageRouter from './routes/usage.js'
import orgAuditRouter from './routes/orgAudit.js'
import teamsRouter from './routes/teams.js'
import meRouter from './routes/me.js'
import accountRouter from './routes/account.js'
import onboardingRouter from './routes/onboarding.js'
import recoverRouter from './routes/recover.js'
import invitationsRouter from './routes/invitations.js'
import adminAppSettingsRouter from './routes/admin/appSettings.js'
import adminPricingRouter from './routes/admin/pricing.js'
import adminAuditRouter from './routes/admin/audit.js'
import adminOrgsRouter from './routes/admin/orgs.js'
import adminOrgAccountsRouter from './routes/admin/orgAccounts.js'
import adminSuperadminGrantsRouter from './routes/admin/superadminGrants.js'
import adminUsersRouter from './routes/admin/users.js'
import adminInvitationsRouter from './routes/admin/invitations.js'
import adminPromptsRouter from './routes/admin/prompts.js'
import adminRagRouter from './routes/admin/rag.js'
import adminBiPickersRouter from './routes/admin/biPickers.js'
import adminRunArtifactsRouter from './routes/admin/runArtifacts.js'
import adminSystemFixturesRouter from './routes/admin/systemFixtures.js'
import adminScheduledJobsRouter from './routes/admin/scheduledJobs.js'
import adminObservabilityRouter from './routes/admin/observability.js'
import adminModelVerificationRouter from './routes/admin/modelVerification.js'
import adminModelRecommendationsRouter from './routes/admin/modelRecommendations.js'
import adminOperatorTokensRouter from './routes/admin/operatorTokens.js'
import adminRunsRouter from './routes/admin/runs.js'
import { dataRuntimeRouter } from './routes/runtime/data.js'
import { scanRuntimeRouter, isScanRequestPath } from './routes/runtime/scan.js'
import { mailRuntimeRouter } from './routes/runtime/mail.js'
import { resultsRuntimeRouter } from './routes/runtime/results.js'
import { oneTimeCodeRuntimeRouter } from './routes/runtime/oneTimeCode.js'
import v1Router from './routes/v1/index.js'
import mcpRouter, { protectedResourceMetadata } from './routes/mcp.js'
import agentConnectionsRouter from './routes/agentConnections.js'
import {
  requireWorkspaceMember,
  requirePermission,
  requireWorkspacePermission,
  requireSession,
  requireSuperadmin,
  resolveRunWorkspace,
  requireBrowserSessionForAuthAdmin,
  requireUnlimitedTokenForOrgAuth,
} from '@server/infrastructure/auth/middleware.js'
import { fromNodeHeaders } from 'better-auth/node'
import { getMemberRole, listOrgsForUser } from './domain/orgs/orgRepository.js'
import { isSuperadminUser } from './domain/superadminGrants/superadminGrantRepository.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import { hasWorkspacePermission, type WorkspaceRole } from '@ottotester/permissions'
import { getRunWorkspaceId } from '@server/application/pipeline/orchestrator.js'
import {
  deletedRunAnswer,
  getRunArtifactStore,
  runAgeDays,
  type DeletedRunAnswer,
  reportFileRelPath,
  runArtifactContentType,
  type RunArtifactRef,
} from '@server/infrastructure/runArtifacts/index.js'
import { softCapDecision } from '@server/infrastructure/runArtifacts/softCap.js'
import { assertSafeRelPath } from '@server/infrastructure/pathSafety.js'
import { getWorkspaceByIdIncludingDeleted } from './domain/workspaces/workspaceRepository.js'
import { assertMasterKey } from '@server/infrastructure/crypto/secretField.js'
import { isOriginPolicyActive as isOriginPolicyActiveForBoot } from '@server/application/agents/modelOriginPolicy.js'
import { preflightOriginPolicy } from '@server/application/agents/originPolicyPreflight.js'
import { migrateEncryptCredentials } from './db/migrations/encryptCredentials.js'
import { renameIssueSourceFilter } from './db/migrations/renameIssueSourceFilter.js'
import { linkTestsToLogins } from './db/migrations/linkTestsToLogins.js'
import { moveSavedIssueTokens } from './application/issueTracking/moveSavedIssueTokens.js'
import { backfillWorkspaceMemberships } from './db/migrations/backfillWorkspaceMemberships.js'
import { migrateOrgRoleToGovernance } from './db/migrations/migrateOrgRoleToGovernance.js'
import { assertLegalDocumentUrls } from '@server/domain/users/legalDocuments.js'
import { assertBetterAuthSecret, betterAuthAdminGate, createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import { seedAccountServiceOAuthClient } from '@server/infrastructure/auth/seedAccountServiceClient.js'
import { describeEmailSetup } from '@server/infrastructure/email/transport.js'
import { describeAccountSetup, describeRetiredAddresses, accountServicePublicUrl, accountSetupProblems, describeAccountSetupProblem, checkPlanSourceSetting } from '@server/infrastructure/accounts/index.js'
import { healthRouter } from './routes/health.js'
import { describeNoteSigning } from '@server/infrastructure/auth/deploymentNote.js'
import { assertEmbeddingSupplierCanEmbed } from '@server/infrastructure/embed/index.js'
import { ssoEntitlementGate } from '@server/infrastructure/auth/ssoEntitlementGate.js'
import { setModelReasoningResolver, parseModelSpec } from '@server/infrastructure/llm/index.js'
import {
  apiKeyFor,
  apiKeyNames,
  readSetting,
  warnOnLegacySettings,
  DEFAULT_MODEL_NAMES,
} from '@server/infrastructure/llm/supplierSettings.js'
import { resolveModelReasons } from '@server/application/agents/getModelCapabilities.js'
import {
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import {
  ensureSuperadminIndexes,
  listSuperadminUserIds,
  reconcileSuperadminFlags,
  runSuperadminGrantSeed,
} from '@server/infrastructure/auth/superadminBootstrap.js'
import { ensureUniqueEmailIndex } from '@server/infrastructure/auth/userRepository.js'
import { toNodeHandler } from 'better-auth/node'
import { describeDeploymentType } from '@server/infrastructure/deploymentType.js'
import { passClientAddress, trustProxySetting } from '@server/infrastructure/web/clientAddress.js'
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from '@better-auth/oauth-provider'
import { entitlement, billingHandoffGapWarning } from '@server/application/entitlement/index.js'
import { githubInstallCheckWarning } from '@server/infrastructure/github/githubAppConfig.js'

// Load environment variables
config({ path: '../.env' })

const PORT = process.env.PORT || 3001

// A default model must be set at boot. The wrapper's hardcoded final
// fallback exists to keep tests and dev shells alive when nothing is set,
// not to silently boot production against an unintended default.
//
// Read through the shared helper, which prefers the canonical name, falls
// back to the superseded one and warns once. Trimming and
// whitespace-is-absence live there too.
const _defaultModelSpec = readSetting(DEFAULT_MODEL_NAMES)
const _defaultModelEnvName = process.env[DEFAULT_MODEL_NAMES.canonical]?.trim()
  ? DEFAULT_MODEL_NAMES.canonical
  : DEFAULT_MODEL_NAMES.legacy[0]
if (!_defaultModelSpec) {
  console.error('ERROR: DEFAULT_MODEL (preferred) or OPENAI_MODEL (legacy) not set in .env (e.g. gpt-5.4-mini, gpt-4o, gpt-4o-mini, anthropic:claude-3-5-haiku-20241022, google:gemini-2.0-flash, openrouter:anthropic/claude-3.5-sonnet)')
  process.exit(1)
}
// Credential gate, conditional on whichever supplier the default model
// resolves to. Before this, both the check and its message named one
// supplier, so a deployment defaulting to any of the other three booted
// with no key at all and failed at its first call instead. The setting
// names come from the same derivation the reader will see in `.env.example`.
const _defaultSupplier = (() => {
  try {
    return parseModelSpec(_defaultModelSpec).provider
  } catch {
    // An unparseable spec is not this gate's error to report; `resolveModel`
    // raises a better one naming the supported prefixes at first use.
    return null
  }
})()
if (_defaultSupplier && !apiKeyFor(_defaultSupplier)) {
  const keyName = apiKeyNames(_defaultSupplier).canonical
  console.error(
    `ERROR: ${keyName} not set in .env (required because ` +
    `${_defaultModelEnvName}='${_defaultModelSpec}' resolves to the ${_defaultSupplier} supplier). ` +
    `Either set ${keyName} or change ${_defaultModelEnvName} to a spec for a supplier you have a key for.`,
  )
  process.exit(1)
}

// Say once, at boot, when a setting is still on a superseded name.
// Here rather than at each read: a supplier configured but not exercised on
// a given run would otherwise never tell anyone its name is going away.
const _legacySettings = warnOnLegacySettings()
if (_legacySettings > 0) {
  console.warn(
    `[settings] ${_legacySettings} setting(s) are still using a superseded name; see the warnings above.`,
  )
}
// The agent step settings were renamed, one per agent, when the planner's
// meaning changed from a run total to a per-test number. The old names are
// ignored rather than read as a fallback. Said here for the same reason as
// the line above.
warnRetiredRunBudgetSettings()
// Run links used to be built from APP_BASE_URL. It is ignored now, and an
// install that still sets it is told so here.
warnRetiredAddressSetting()

// Where plans and limits come from (`PLAN_ENTITLEMENT_SOURCE`, once
// `ENTITLEMENT_SOURCE`). The old name still works, with a warning. Both
// names set to different values stop the server here, before the
// database, so it never runs on the wrong plans and limits.
try {
  const planSourceWarning = checkPlanSourceSetting()
  if (planSourceWarning) console.warn(planSourceWarning)
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// Whether this server is self-hosted or hosted (`DEPLOYMENT_TYPE`), which
// sets the defaults for how test code may reach the network
// (`infrastructure/deploymentType.ts`). A value that is neither stops the
// server here, before the database.
try {
  console.log(describeDeploymentType())
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// Master key for credential field encryption. Validated at boot so a
// misconfigured deploy fails immediately rather than at the first
// credential read/write. See server/src/infrastructure/crypto/secretField.ts.
try {
  assertMasterKey()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// Better Auth secret — validated at boot for the same reason. Auth
// instance itself is built lazily after Mongo connects (see
// startServer() below). Refusing to start without the secret is the
// same strict-fail posture as MASTER_KEY.
try {
  assertBetterAuthSecret()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// The terms and privacy pages signup links to, when set. A value that is not
// a web address would put a broken link on the signup screen, so it stops
// the server here instead.
try {
  assertLegalDocumentUrls()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// The starting value for which sites reference-doc links can reach. A
// value other than `blocked` or `allowed` stops the server here, so a
// typo can't leave the install more open, or more closed, than intended.
try {
  readInternalAddressesEnv()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// The chosen embedding supplier has to actually serve
// embeddings. Same strict-fail posture as the two above, and for the same
// reason: the alternative is finding out at the first retrieval, an hour
// into a run, where it reads as a retrieval bug rather than a setting.
try {
  assertEmbeddingSupplierCanEmbed()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// The model-origin policy, if one is configured. Validated here for
// the same reason as the two above: a typo in the value would otherwise leave
// the deployment looking restricted while enforcing nothing, which on this
// setting is the worst available outcome. Unset is valid and means no
// restriction; only an unrecognized value stops the boot.
try {
  if (isOriginPolicyActiveForBoot()) {
    console.log(
      '[modelOriginPolicy] on — models from excluded countries are kept out of the catalog and refused',
    )
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

// LLM calls flow through `callLlm` / `resolveModel`, which build a client
// per supplier from the adapter table and read their settings through the
// shared helper. The credential gate above covers whichever supplier the
// default model resolves to, for all four rather than one.
//
// A PER-AGENT override still fails at first call, not at boot: setting an
// auditor model for a supplier with no key is only discoverable by
// resolving every agent's model, which needs the database. The
// model-verification screen is where an operator sees that, and it names
// the exact setting to fill in.

// Create Express app
const app = express()
// The proxies in front of this server (`TRUSTED_PROXIES`), so `req.ip` is
// the caller's address and not the proxy's. Blank trusts no proxy: the
// address is the connection's own, whatever headers say
// (`infrastructure/web/clientAddress.ts`). A value that isn't a list of
// addresses stops the server here.
try {
  app.set('trust proxy', trustProxySetting())
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
// The run-key routes alone on their own loopback port, for test code
// behind the fence (`infrastructure/web/testRuntimePort.ts`). First, so no
// other route ever answers there.
app.use(onlyRuntimeRoutesOnRuntimePort())
app.use(cors({
  origin: (process.env.CORS_ORIGINS || 'http://localhost:8090')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean),
  credentials: true,
}))

// JSON body parser — but explicitly skip /api/auth/* so Better Auth
// can read its own raw request bodies. Per Better Auth's Express
// integration docs, mounting express.json() before the auth handler
// causes the client to hang on "pending" because the body is consumed
// twice. The handler itself is mounted in startServer() after Mongo
// connects.
const jsonParser = express.json({ limit: '10mb' })
app.use((req, res, next) => {
  if (req.path.startsWith('/api/auth/')) return next()
  // The GitHub webhook receiver verifies an HMAC over the EXACT raw
  // body — it mounts its own `raw()` parser, so skip JSON parsing
  // here (parsing + re-serializing would change the bytes). Trailing
  // slashes are stripped before comparing: Express routes
  // `/webhook/` to the same handler, so that variant must skip too.
  if (req.path.replace(/\/+$/, '') === '/api/integrations/github/webhook') return next()
  // The virus check for a test's downloaded file reads its body as raw
  // bytes. Parsed as JSON here, the file's bytes would never reach it.
  if (isScanRequestPath(req.path)) return next()
  return jsonParser(req, res, next)
})

// Create HTTP server
const server = createServer(app)

// Create WebSocket server
const wss = new WebSocketServer({ server, path: '/ws' })

// Store active WebSocket connections by run ID
const wsConnections = new Map<string, Set<WebSocket>>()

/** Authorize a WebSocket upgrade by reading the Better Auth session
 * cookie from the upgrade request and confirming the caller has
 * workspace-tier `testRuns.read` permission on the run's workspace.
 *
 * The role consulted here is the **workspace-tier**
 * role (`WorkspaceRole`), not the org-tier role — same as the HTTP
 * path's `requireWorkspaceMember` + `requireWorkspacePermission`
 * stack. Resolution mirrors `requireWorkspaceMember`:
 *   1. Direct WorkspaceMembership row for this user → its role
 *   2. Org Owner → implicit workspace `admin`
 *   3. Otherwise null → reject the WS connection
 *
 * Returns `null` on any failure (no session, run unknown, not a
 * workspace member, role lacks permission). Caller closes the WS
 * with a policy-violation code (1008) on null. */
async function authorizeWsConnection(
  req: import('http').IncomingMessage,
  runId: string,
): Promise<{ userId: string; workspaceRole: WorkspaceRole } | null> {
  try {
    const auth = getAuth()
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
    if (!session?.user) return null

    // Resolve workspace via in-memory state first, fall back to Mongo.
    let workspaceId: string | null = getRunWorkspaceId(runId)
    if (!workspaceId) {
      const auth = await runRepo.findRunForAuth(runId)
      workspaceId = auth?.workspaceId || null
    }
    if (!workspaceId) return null

    // Workspace must exist + not soft-deleted; fetch via repo for
    // the same active-org guarantee the route middleware uses.
    const workspace = await getWorkspaceByIdIncludingDeleted(workspaceId)
    if (!workspace || workspace.deletedAt) return null

    // Org membership gate (required for the implicit-Owner fallback
    // resolution and for the workspaceMembership lookup to be
    // meaningful). `getMemberRole` (not the active-org variant)
    // also validates the parent org isn't soft-deleted — keeps WS
    // tenancy in lockstep with the HTTP middleware which 410s on
    // a deleted org.
    const orgRole = await getMemberRole(workspace.orgId, session.user.id)
    if (!orgRole) return null

    // Workspace-tier role resolution (same shape as the HTTP
    // middleware's requireWorkspaceMember).
    const { getDirectMembershipForUser } = await import(
      '@server/domain/workspaces/memberships/index.js'
    )
    const directMembership = await getDirectMembershipForUser(workspace._id, session.user.id)
    let workspaceRole: WorkspaceRole | null = directMembership ? directMembership.role : null
    if (orgRole === 'owner') {
      workspaceRole = 'admin'
    }
    if (!workspaceRole) return null
    if (!hasWorkspacePermission(workspaceRole, 'testRuns.read')) return null

    return { userId: session.user.id, workspaceRole }
  } catch {
    return null
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '', `http://localhost:${PORT}`)
  const runId = url.searchParams.get('runId')

  if (!runId) {
    // No runId means there's nothing to authorize against and
    // nothing to subscribe to. Close immediately rather than
    // accepting a zombie connection.
    ws.close(1008, 'runId is required')
    return
  }

  // Auth happens AFTER accept (the WHATWG WebSocket spec doesn't
  // surface an upgrade-time hook, and `ws` accepts before we can
  // run async checks). Subscribe + register the close handler only
  // if the auth check passes; otherwise close with 1008
  // (policy violation). Run progress events are only ever pushed
  // via wsConnections so an unsubscribed socket receives nothing
  // even before we close it.
  void (async () => {
    const result = await authorizeWsConnection(req, runId)
    if (!result) {
      ws.close(1008, 'Unauthorized')
      return
    }

    if (url.searchParams.get('logs') === 'new') newLinesOnly.add(ws)
    if (!wsConnections.has(runId)) {
      wsConnections.set(runId, new Set())
    }
    wsConnections.get(runId)!.add(ws)

    ws.on('close', () => {
      wsConnections.get(runId)?.delete(ws)
      if (wsConnections.get(runId)?.size === 0) {
        wsConnections.delete(runId)
      }
    })

    // Role resolved at handshake — re-checked per write-shaped
     // message below so a reviewer (read-only at handshake) can't
     // cancel a run by sending {type:'cancel'} after subscribing.
    const workspaceRole = result.workspaceRole
    ws.on('message', (data) => {
      try {
        const message = JSON.parse(data.toString())
        if (message.type === 'cancel' && message.runId === runId) {
          if (!hasWorkspacePermission(workspaceRole, 'testRuns.write')) {
            // Reviewer-shaped role: silently ignore. Could 4xx-equivalent
            // by sending an error frame, but the HTTP path returns 403
            // and we'd just be forwarding that — closing the WS for one
            // unauthorized message would punish the rest of the
            // subscription. Drop is correct.
            return
          }
          testRunner.cancelTestRun(message.runId)
        }
      } catch {
        // Ignore invalid messages
      }
    })
  })()
})

// Throttle progress broadcasts to reduce WebSocket message frequency. An
// update held back by the limit is sent when it runs out rather than
// dropped, so the last state of a burst always reaches the page.
const BROADCAST_THROTTLE_MS = 500
const progressThrottle = createTrailingThrottle<TestRunProgress>(BROADCAST_THROTTLE_MS, sendProgress)

/** Sends each open socket the log lines it hasn't had yet, cut from the
 * run's whole log at send time (`createLiveProgressSender`). A socket's
 * first message carries every line, so a page that connects or reconnects
 * catches up; then only new lines go. */
/** The sockets whose page asked for new log lines only (`logs=new` on the
 * address it connected to). Any other socket gets the whole log each time,
 * so a tab left open across an upgrade keeps its lines. */
const newLinesOnly = new WeakSet<WebSocket>()
const sendLiveProgress = createLiveProgressSender<WebSocket>((ws, text) => ws.send(text), (ws) => newLinesOnly.has(ws))

function sendProgress(runId: string, progress: TestRunProgress) {
  const connections = wsConnections.get(runId)
  if (!connections) return
  // The live stream is customer-facing — strip the raw cent cost.
  // Only the terminal update carries costCents, so skip the copy on the many
  // mid-run updates that have nothing to strip.
  const data = progress.costCents === undefined ? progress : toCustomerRunProgress(progress)
  // Each socket gets the lines it hasn't had, cut from the whole log now,
  // so a message the throttle held back loses no line.
  sendLiveProgress([...connections].filter((ws) => ws.readyState === WebSocket.OPEN), data)
}

function broadcastProgress(runId: string, progress: TestRunProgress) {
  if (!wsConnections.get(runId)) return
  // Always broadcast completion/failure immediately, then forget the run.
  const isTerminal = progress.status === 'completed' || progress.status === 'failed' || progress.status === 'cancelled'
  progressThrottle.push(runId, progress, { immediate: isTerminal })
  if (isTerminal) progressThrottle.clear(runId)
}

// API Routes

// Health check: always 200 while serving, problems in the body (healthRouter).
app.use('/api/health', healthRouter)

// Build info — public, no auth. Surfaces the running build's version,
// commit SHA, and build timestamp for diagnosability.
app.use('/api/build-info', buildInfoRouter)
// Public sign-in lookup: does this email's domain belong to a
// customer who has connected their own company sign-in? Runs before
// anyone is signed in, so it sits with the other public routes.
app.use('/api/sso', ssoRouter)
// Public facts a signed-out screen needs, such as the terms and privacy
// pages signup asks people to agree to.
app.use('/api/public-settings', publicSettingsRouter)

// Identity surface — frontend reads this on boot to learn user + orgs
// + needsOnboarding in one shot.
app.use('/api/me', meRouter)
// Self-service account lifecycle — delete my account (30-day hold) +
// explicit restore. Session-gated; delete re-authenticates inline.
app.use('/api/account', accountRouter)

// Onboarding — the verify-email branch that gives a new user somewhere
// to land (invite-wins, else provision their personal org + workspace).
app.use('/api/onboarding', onboardingRouter)

// Recovery surface — soft-deleted orgs/workspaces eligible for
// restore within the 30-day window.
app.use('/api/recover', recoverRouter)

// Invitation surface — token-based, may be hit by users who don't
// yet have a session or aren't a member of any org.
app.use('/api/invitations', invitationsRouter)

// GitHub App integration — install flow + webhook
// receiver. Mixed trust model (session-gated install/setup,
// signature-verified webhook); the router mounts its own middleware
// per route. The `/webhook` path is excluded from the global JSON
// parser above so its raw-body signature check works.
app.use('/api/integrations/github', githubIntegrationRouter)

// Slack OAuth callback. Mounted at a fixed,
// workspace-AGNOSTIC path because Slack hits a single registered
// redirect URI for every install — the `workspaceId` rides in the
// signed `state` token (the CSRF gate) rather than the URL. The
// workspace-scoped half of the Slack surface (initiate, list,
// channels, integrations, test-message) mounts at
// `/api/workspaces/:workspaceId/slack/*` further below.
app.use('/api/slack/oauth', slackOAuthRouter)

// Admin-tier — superadmin-only runtime config.
// `requireSession` + `requireSuperadmin` are mounted INSIDE the router so
// the boundary is at the route file, not split between the mount and
// the file. Sibling of `/api/orgs` / `/api/workspaces`, not under either.
app.use('/api/admin/appSettings', adminAppSettingsRouter)
// Admin-tier — model-pricing edits. Same auth gate (requireSession +
// requireSuperadmin mounted inside the router).
app.use('/api/admin/pricing', adminPricingRouter)
// Admin-tier — read-only audit-log reader.
// Same `requireSession` gate but uses `requireSuperadminWithoutAccessLog`
// inside the router (NOT the default `requireSuperadmin`) so the
// audit-log reader doesn't write `superadmin.access` rows into the
// same collection on every paginated load — would recurse, bloat
// the reader's audit footprint, and make the page render its own
// reads. See the `requireSuperadmin` jsdoc for the locked rationale.
app.use('/api/admin/audit', adminAuditRouter)

// Admin-tier — org provisioning (create-org is a
// privileged tenant-spawning action, not a self-serve affordance).
// `requireSession` + `requireSuperadmin` mounted inside the router.
// Sibling routes (`/api/orgs/*` for member/workspace management
// under existing orgs) stay in `routes/orgs.ts` with their per-org
// permission gates — only the creation surface lives here.
app.use('/api/admin/orgs', adminOrgsRouter)

// Admin-tier — point an org at its OttoCloud account. Needed by
// `ACCOUNT_SCOPE=organization`, where the pair lives on each org and, until
// OttoCloud's signup writes it, nothing else can put one there.
// `requireSession` + `requireSuperadmin` are mounted inside the router.
app.use('/api/admin/orgs', adminOrgAccountsRouter)

// Admin-tier — superadmin grant management. List /
// create / revoke superadmin grants. The grant collection is the
// source of truth for `requireSuperadmin`; env (INITIAL_SUPERADMINS)
// is bootstrap-only. `requireSession` + `requireSuperadmin` mounted
// inside the router.
app.use('/api/admin/superadmin-grants', adminSuperadminGrantsRouter)

// Admin-tier — global Users directory.
// List + detail over every signed-up user, cross-tenant by design.
// The one write so far is deleting a user who belongs to no org; other
// Tier-2 actions (suspend, force-logout, password reset, impersonate)
// will land on this router alongside the reads.
// Both endpoints are audited (`user.list_viewed`, `user.detail_viewed`)
// — cross-tenant visibility is a privileged operation that leaves a
// trail before any Tier-2 write follows. `requireSession` +
// `requireSuperadmin` mounted inside the router.
app.use('/api/admin/users', adminUsersRouter)

// Admin-tier — cross-org invitations directory.
// Read-only v1: lists pending / accepted / expired invitations
// across every org with status, inviting-org, and free-text email
// filters. The per-org `GET /api/orgs/:orgId/invitations` flow stays
// where it is (org-permission gated). `requireSession` +
// `requireSuperadmin` mounted inside the router.
app.use('/api/admin/invitations', adminInvitationsRouter)

// Prompt management. Superadmin-only CRUD over the
// `Prompt` + `PromptVersion` collections that the agent layer reads
// at runtime via `promptRepo.getActive(name)`. Auth chain mounted
// inside the router (matches the sibling admin route shape). The
// runtime fetch the agents use is in-process, NOT through this API.
app.use('/api/admin/prompts', adminPromptsRouter)

// RAG inspector. Read-only Global Admin diagnostic: runs all
// four hint retrievers (top-K, dense, lexical, hybrid) side-by-side
// for an ad-hoc (variant, agent, query) tuple. Bypasses
// HINT_RETRIEVAL_MODE so the inspector works in prod where mode=topk
// would otherwise skip RAG. Auth chain mounted inside the router.
app.use('/api/admin/rag', adminRagRouter)

// Run-artifact retention admin. Operator-tunable
// `maxAgeDays` knob — backend persists, then synchronizes the S3
// bucket's lifecycle rule. Single endpoint pair under the same
// requireSession + requireSuperadmin chain mounted inside the
// router. Disk-store local dev: the lifecycle sync is a no-op.
app.use('/api/admin/run-artifacts', adminRunArtifactsRouter)

// System Fixtures viewer. Read-only superadmin surface for the
// single-fixture detail view that surfaces the `specTemplate` field
// the public `GET /api/system-fixtures` catalog endpoint omits. The
// public list still powers the variant credential picker + planner
// MCP tool — the admin viewer reuses it for the list view and uses
// this admin-tier route only for the detail drill-down (the trust
// boundary that scopes specTemplate disclosure to superadmins).
app.use('/api/admin/system-fixtures', adminSystemFixturesRouter)
// Scheduled-jobs admin surface. Catalog list + per-
// job detail + edit / run-now / delete. Read straight from the
// `ScheduledJob` collection; mutations write audit rows. Trust
// boundary (requireSession + requireSuperadmin) mounts inside the
// router.
app.use('/api/admin/scheduled-jobs', adminScheduledJobsRouter)

// Global Admin → Observability: which tracing tool traces go to, and
// the newest runs with their trace links. Trust boundary
// (requireSession + requireSuperadmin) mounts inside the router.
app.use('/api/admin/observability', adminObservabilityRouter)

// Model-verification surface. Backs the Admin → Models catalog
// — every target's current resolved config plus its most recent
// persisted health row, and a per-row "Check now" affordance. The
// "Check all now" banner goes through `/api/admin/scheduled-jobs/
// verifyAllModels/run-now` instead of duplicating the orchestrator
// behind a second route. Trust boundary mounts inside the router.
app.use('/api/admin/model-verification', adminModelVerificationRouter)
app.use('/api/admin/model-recommendations', adminModelRecommendationsRouter)

// Operator-token minting. Superadmin-only create/list/revoke of
// capability-scoped tokens for headless automation. Trust boundary
// (requireSession + requireSuperadmin) mounts inside the router. The
// tokens themselves are honored only by `requireOperatorCapability` on
// the operator run routes below and denied everywhere else.
app.use('/api/admin/operator-tokens', adminOperatorTokensRouter)

// Operator-tier run launch + results poll. The two routes
// an operator token reaches — gated INSIDE the router by
// `requireOperatorCapability` (operator token OR superadmin session), the
// only gate that honors an operator token. POST launches a run with a
// per-agent model override; GET /:runId is the results poll.
app.use('/api/admin/runs', adminRunsRouter)

// Runtime surface. Bearer-token-gated routes called by
// the Playwright test subprocess — distinct trust boundary from every
// other route group. The `requireRunToken` middleware lives inside
// the router; the subprocess's per-run token (born in
// `runRepository.create()`, stored on `TestRun.subprocessToken`,
// propagated via `OTTOTESTER_RUN_TOKEN`) authenticates the call.
// The unified data-read endpoint. The legacy shared-data-set
// claim/inputs/expected-values endpoints were retired. Other runtime
// callbacks join this same mount.
app.use('/api/runtime/runs', dataRuntimeRouter)
// The virus check for every file a test downloads, behind the same token.
app.use('/api/runtime/runs', scanRuntimeRouter)
// A test's look in the workspace's test mailbox, behind the same token.
app.use('/api/runtime/runs', mailRuntimeRouter)
// The window a sign-in's next one-time code may use, behind the same token.
app.use('/api/runtime/runs', oneTimeCodeRuntimeRouter)
// Each test's result and the run's totals, from the run's reporter,
// which is never given the database (it shares its process with test
// code a model wrote). Behind the same token.
app.use('/api/runtime/runs', resultsRuntimeRouter)

// Org-scoped surface (list/delete orgs, create workspaces under an
// org, membership management). Membership and role gates live inside
// the router. Create-org used to live here too but moved to
// `routes/admin/orgs.ts` when provisioning was locked to superadmins.
app.use('/api/orgs', orgsRouter)
// Org-facing plan-usage view. `GET
// /api/orgs/:orgId/usage` — read-only, gated by
// `requireOrgPermission('billing.read')` inside the router. Mounts on
// the same `/api/orgs` base as `orgsRouter`; kept a separate router
// because plan usage is a distinct billing concern (its own composer +
// the `billing.read` permission). The cross-org superadmin view is
// `/api/admin/billing/usage`, not here.
app.use('/api/orgs', usageRouter)
// Org-facing audit log. `GET /api/orgs/:orgId/audit` — read-only,
// gated by `requireOrgPermission('audit.read')` inside the router. Separate
// router because the customer audit read is its own concern (its own
// permission + redaction use-case); the superadmin cross-org view stays at
// `/api/admin/audit`.
app.use('/api/orgs', orgAuditRouter)
// Teams nest under their parent org. The teams router uses
// `mergeParams: true` so it can read `:orgId` from this mount.
app.use('/api/orgs/:orgId/teams', teamsRouter)

// Workspaces — top-level CRUD + /me, NOT scoped under :workspaceId
app.use('/api/workspaces', workspacesRouter)

// Slack notifications surface. Uses :workspaceId path
// params internally; mounted on the same `/api/workspaces` base as
// the workspaces router. The router handles its own
// `requireWorkspaceMember` + `chatIntegrations` permission per-endpoint
// so each route can also gate by `entitlement().requireFeature(orgId, 'integration.slack')` where the
// design calls for it (initiate / create-integration / test-message).
app.use('/api/workspaces', slackRouter)

// All workspace-scoped resources live under /api/workspaces/:workspaceId/...
// `requireWorkspaceMember` enforces session + membership in the
// workspace's parent org + non-soft-deleted org, and injects
// req.user / req.org / req.workspace / req.role.
const scoped = '/api/workspaces/:workspaceId'
app.use(`${scoped}/applications`, requireWorkspaceMember, applicationsRouter)
app.use(`${scoped}/variants`, requireWorkspaceMember, variantsRouter)
app.use(`${scoped}/hints`, requireWorkspaceMember, hintsRouter)
app.use(`${scoped}/test-data`, requireWorkspaceMember, testDataRouter)
// Unified Test Data surface. Mounted alongside the
// legacy /test-data router; both surfaces are now always on (the
// feature flag was removed).
app.use(`${scoped}/test-data-sets`, requireWorkspaceMember, testDataSetsRouter)
// DataBinding CRUD surface. Mounts under the
// workspace-scoped seam so the binding-detail page reads + writes
// through
// `${scoped}/data-bindings/...`.
app.use(`${scoped}/data-bindings`, requireWorkspaceMember, dataBindingsRouter)
app.use(`${scoped}/scheduled-runs`, requireWorkspaceMember, scheduledRunsRouter)
app.use(`${scoped}/test-cases`, requireWorkspaceMember, testCasesRouter)        // legacy merge shim
app.use(`${scoped}/test-scripts`, requireWorkspaceMember, testScriptsRouter)
app.use(`${scoped}/test-reviews`, requireWorkspaceMember, testReviewsRouter)
app.use(`${scoped}/test-plans`, requireWorkspaceMember, testPlansRouter)
app.use(`${scoped}/test-suites`, requireWorkspaceMember, testSuitesRouter)
app.use(`${scoped}/replay-templates`, requireWorkspaceMember, replayTemplatesRouter)
// Unified RunTemplate read+CRUD surface (all three kinds). The existing
// /replay-templates route still handles replay-specific CRUD; this new
// route is the unified endpoint for the Start page's template list and
// for generation/resume template CRUD.
app.use(`${scoped}/run-templates`, requireWorkspaceMember, runTemplatesRouter)
app.use(`${scoped}/test-runs`, requireWorkspaceMember, testRunsRouter)
// Workspace analytics — the run drill-down only. Before this, a run's quality
// scores and cost existed solely behind the superadmin BI mount, so a member
// could not see how good their own run's tests were or what it cost, and any
// automation wanting those numbers needed a superadmin-minted token. Gated on
// `testRuns.read` because the subject is a run: cost rides in the payload but
// this is not a billing surface.
app.use(
  `${scoped}/bi`,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  createWorkspaceBiRouter(),
)
app.use(`${scoped}/ci-integrations`, requireWorkspaceMember, ciIntegrationsRouter)
app.use(`${scoped}/issue-trackers`, requireWorkspaceMember, issueTrackersRouter)
// The workspace's test mailbox, which tests read the app's emails from.
app.use(`${scoped}/mailbox`, requireWorkspaceMember, mailboxesRouter)
// Trigger-rule CRUD — provider-agnostic. The discriminator on the body
// selects the GitHub sub-schema in v1; future GitLab/Bitbucket rules
// use the same endpoint with provider: 'gitlab'/'bitbucket'.
app.use(`${scoped}/trigger-rules`, requireWorkspaceMember, triggerRulesRouter)
// GitHub installation-details endpoint — workspace-scoped so
// `requireWorkspaceMember` validates the caller's workspace before the
// handler performs its own installationId → workspace ownership check.
app.use(`${scoped}/github`, requireWorkspaceMember, githubWorkspaceScopedRouter)
// Global, workspace-agnostic resources stay at flat /api paths.
app.use('/api/system-fixtures', systemFixturesRouter)

// BI / Analytics dashboards — admin-tier mount. Cross-org scope,
// gated by `requireSuperadmin` (which enforces both the
// `isSuperadmin` flag AND the opt-in `x-superadmin-mode: on`
// header). The previous
// `/api/workspaces/:wid/bi/*` mount was removed when Analytics
// moved to `/admin/analytics`; the workspace run drill-down above
// is a separate mount, built by `createWorkspaceBiRouter`.
app.use('/api/admin/bi', requireSuperadmin, createAdminBiRouter())

// Admin-tier — Analytics FilterBar picker endpoints.
// Cascade dropdowns (org → workspace → app → variant → test-case
// typeahead) source their options here. `requireSession` +
// `requireSuperadmin` mounted at this scope (same shape as the BI
// router above; the picker router itself doesn't re-mount the gate).
app.use('/api/admin/bi-pickers', requireSession, requireSuperadmin, adminBiPickersRouter)

// Eval-harness study runner endpoints. Cross-tenant — no
// workspace context needed. See `routes/eval.ts` for the auth + body
// contract.
app.use('/api/eval', evalRouter)

// External CI/CD API. Versioned surface for triggering runs
// and reading results from CI systems. Auth is uniform `requireSession`
// (cookie OR API token); per-route handlers attach the rest of the
// permission chain. Internal `/api/runs` stays as the in-app surface.
app.use('/api/v1', v1Router)

// Coding agents (Claude Code, Cursor and the like) reach OttoTester's tools
// here over MCP. The door signs the caller in with their personal access
// token only; each tool then calls the API above with that token, so the
// API's own permission checks decide what an agent may do. See
// routes/mcp.ts.
app.use('/mcp', mcpRouter)
// Where a coding agent finds out how to sign in to /mcp (RFC 9728), at
// the root form and the form for the /mcp path. Public by design: it
// names the sign-in provider and nothing about any account (ADR 0042).
app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], protectedResourceMetadata)
// The approve screen's two calls when a coding agent signs in.
app.use('/api/agent-connections', agentConnectionsRouter)

/** Resolves the workspace context for `POST /api/runs` from the
 * templateId in the request body. Rewrites
 * `req.params.workspaceId` so the standard `requireWorkspaceMember`
 * runs unchanged. Also validates that the body does not carry any of
 * the fields that were removed from the trigger surface
 * (variantId, suiteId, testCaseIds, browser flags, capture flags). */
async function resolveStartRunWorkspace(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  try {
    const body = req.body as Record<string, unknown>
    const templateId = body?.templateId
    if (typeof templateId !== 'string' || templateId.length === 0) {
      res.status(400).json({ error: 'templateId is required' })
      return
    }

    // Defense-in-depth: reject bodies carrying the removed trigger
    // fields so callers discover the breakage immediately rather than
    // silently losing settings they think they're passing.
    for (const key of REMOVED_TRIGGER_FIELDS) {
      if (key in body) {
        res.status(400).json({
          error: `field '${key}' is no longer accepted — every execution setting is now owned by the RunTemplate. Send only { templateId, callbackUrl?, buildTag?, buildMetadata? }.`,
          removed: key,
        })
        return
      }
    }

    // Load the template to derive workspaceId. RunTemplate.workspaceId
    // is the workspace the template belongs to — same as the variant's.
    const { findById } = await import('@server/domain/runTemplates/runTemplateRepository.js')
    const template = await findById(templateId)
    if (!template) {
      res.status(404).json({ error: `template '${templateId}' not found` })
      return
    }
    if (!template.variantId) {
      res.status(410).json({
        error: `template '${templateId}' is orphaned — its variant was deleted`,
        orphaned: true,
        templateId,
      })
      return
    }
    req.params.workspaceId = template.workspaceId
    next()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to resolve workspace for start-run request',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

// Start a test run — gated by membership in the run's target workspace
// + testRuns.write permission. Workspace is resolved from templateId.
// Body shape: { templateId, callbackUrl?, buildTag?, buildMetadata? }.
// Per-run model overrides are still accepted via modelOverrides (eval harness).
app.post('/api/runs', requireSession, resolveStartRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.write'), async (req, res) => {
  try {
    const { modelOverrides: rawModelOverrides, ...triggerBody } = req.body as TriggerInput & { modelOverrides?: unknown }

    // Per-run model overrides. The eval harness sets these
    // per-cell to A/B model variants without touching server env. Validate
    // wire format first (400 on malformed shape); then enforce the
    // authorization gate before handing the override to the launcher.
    const overridesResult = validateModelOverrides(rawModelOverrides)
    if (!overridesResult.ok) {
      return res.status(400).json({ error: overridesResult.error })
    }
    if (overridesResult.value !== undefined && !isModelOverridesAllowed(req)) {
      return res.status(403).json({
        error:
          'Changing the model for a run requires an API token or superadmin access.',
      })
    }

    // The shared launcher builds the request, applies the
    // override, pre-creates the run row, fires the reporter hooks, and
    // starts the orchestrator — the same path the operator-tier
    // `POST /api/admin/runs` uses. WS broadcast is wired via `onProgress`
    // (the operator route omits it). Typed launch errors are mapped by
    // `respondLaunchError`.
    const { runId } = await launchRun(triggerBody, {
      modelOverrides: overridesResult.value,
      actorEmail: req.user?.email,
      // Capture the acting user's stable id (NOT the email) so
      // this run's spend attributes to them on TestRun + RunMetrics.
      triggeredByUserId: req.user?.id,
      onProgress: broadcastProgress,
    })

    res.json({ runId, status: 'started' })
  } catch (error) {
    if (respondLaunchError(error, res)) return
    console.error('Error starting test run:', error)
    res.status(500).json({
      error: 'Failed to start test run',
      message: error instanceof Error ? error.message : String(error),
    })
  }
})

/** Resolve the RunArtifactRef for a runId. The TestRun document
 * supplies workspace / application / variant ids; `orgId` is passed in
 * by the caller — the route already loaded the run's workspace (with
 * orgId) via the requireWorkspaceMember middleware, so no extra DB
 * round-trip is needed here. Returns null when the run is missing —
 * treated as 404. The ref is handed to the RunArtifactStore, which
 * owns the physical layout; this route layer never builds a key.
 *
 * `deleted` is true when the daily cleanup already deleted the run's
 * files; `ageDays` is then the run's age (null when it has no start
 * time). The routes check it before asking the store, because a missing
 * file would otherwise answer 404 for a run that exists. */
type ResolvedRunArtifacts =
  | { ref: RunArtifactRef; deleted: false }
  | { ref: RunArtifactRef; deleted: true; ageDays: number | null }

async function resolveRunArtifactRef(
  runId: string,
  orgId: string,
): Promise<ResolvedRunArtifacts | null> {
  const run = await runRepo.findRunForArtifactsLookup(runId)
  if (!run) return null
  const ref: RunArtifactRef = {
    orgId,
    workspaceId: run.workspaceId,
    applicationId: run.applicationId,
    variantId: run.variantId,
    runId,
  }
  if (run.artifactsDeletedAt) return { ref, deleted: true, ageDays: runAgeDays(run.startedAt) }
  return { ref, deleted: false }
}

/** Send the 410 answer for a run whose files the daily cleanup deleted.
 * Not cached, so a page reloaded later never shows a stale answer. */
function sendDeletedRunAnswer(res: express.Response, answer: DeletedRunAnswer): void {
  res.set('Cache-Control', 'no-store').status(410)
  if (answer.kind === 'html') res.type('html').send(answer.body)
  else res.json(answer.body)
}

/** Collect a readable stream into a UTF-8 string. Used only for the
 * report's top-level index.html, which is read whole so the
 * "Project:" → "Browser:" label patch can be applied before sending. */
async function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** True for a relative artifact path that's safe to request. Delegates
 * to the shared `assertSafeRelPath` so the route-layer check can't
 * drift from the store-layer rule — an explicit early call here just
 * turns a bad URL into a clean 400 instead of letting the store throw. */
function isSafeArtifactRelPath(relPath: string): boolean {
  try {
    assertSafeRelPath(relPath)
    return true
  } catch {
    return false
  }
}

// Serve test artifacts (screenshots, traces) from the RunArtifactStore.
// Streamed through the backend — never a presigned URL — so the auth
// chain (requireSession + resolveRunWorkspace + requireWorkspaceMember
// + requirePermission) gates every byte.
//
// `app.get` with a named wildcard, like the report route below, not
// `app.use`: under Express 5 each function given to `app.use` gets the
// route's parameters afresh, so the workspace `resolveRunWorkspace` puts
// there was gone by the time `requireWorkspaceMember` looked, and every
// request was refused. The wildcard's parts arrive already decoded.
app.get('/api/runs/:runId/artifacts/*file', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  const runId = req.params.runId as string
  if (!/^[a-f0-9-]+$/i.test(runId)) {
    return res.status(400).json({ error: 'Invalid run ID' })
  }
  const fileParam = req.params.file
  const relPath = Array.isArray(fileParam) ? fileParam.join('/') : (fileParam ?? '')
  if (!isSafeArtifactRelPath(relPath)) {
    return res.status(400).json({ error: 'Invalid path' })
  }
  const orgId = req.workspace?.orgId
  if (!orgId) {
    return res.status(500).json({ error: 'Workspace context missing' })
  }
  try {
    const resolved = await resolveRunArtifactRef(runId, orgId)
    if (!resolved) return res.status(404).json({ error: 'Run artifacts not found' })
    if (resolved.deleted) return sendDeletedRunAnswer(res, deletedRunAnswer(resolved.ageDays, false))
    const { ref } = resolved
    const store = getRunArtifactStore()
    const stat = await store.head(ref, relPath)
    if (!stat.exists) return res.status(404).json({ error: 'Run artifacts not found' })
    // Backend soft cap: refuse to serve objects
    // older than `maxAgeDays - 7` even if the S3 lifecycle hasn't
    // deleted them yet. Defensive against lifecycle misconfiguration.
    const cap = softCapDecision(stat)
    if (cap.blocked) {
      return res.status(410).json({
        error: 'Run artifacts retired',
        ageDays: cap.ageDays,
        softCapDays: cap.softCapDays,
      })
    }
    res.type(runArtifactContentType(relPath))
    const stream = await store.openReadStream(ref, relPath)
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end()
      else res.destroy()
    })
    stream.pipe(res)
  } catch (err) {
    console.error(`[artifacts] ${runId}/${relPath}: ${err instanceof Error ? err.message : String(err)}`)
    if (!res.headersSent) res.status(500).json({ error: 'Failed to read artifact' })
  }
})

// Serve the Playwright HTML report from the RunArtifactStore: the run's
// own, or a later data row's, which keeps its own report in a run that
// uses every row of its Set. One handler, so both get the same checks and
// the same rewrites of the report's first page.
// Express 5 / path-to-regexp 6+ uses named wildcards (*name).
async function serveRunReport(req: express.Request, res: express.Response, row?: string) {
  const runId = req.params.runId as string
  const fileParam = req.params.file
  const file = Array.isArray(fileParam) ? fileParam.join('/') : (fileParam ?? '')
  if (!/^[a-f0-9-]+$/i.test(runId)) {
    return res.status(400).json({ error: 'Invalid run ID' })
  }
  const within = file || 'index.html'
  if (!isSafeArtifactRelPath(within)) {
    return res.status(400).json({ error: 'Invalid path' })
  }
  const relPath = reportFileRelPath(within, row)
  if (relPath === null) {
    return res.status(400).json({ error: 'Invalid data row' })
  }
  const orgId = req.workspace?.orgId
  if (!orgId) {
    return res.status(500).json({ error: 'Workspace context missing' })
  }
  try {
    const resolved = await resolveRunArtifactRef(runId, orgId)
    if (!resolved) return res.status(404).json({ error: 'Report not found' })
    // The report's own page gets a plain explanation, since the run
    // report page shows whatever this answers. Its other files get JSON.
    if (resolved.deleted) {
      return sendDeletedRunAnswer(res, deletedRunAnswer(resolved.ageDays, within === 'index.html'))
    }
    const { ref } = resolved
    const store = getRunArtifactStore()
    const stat = await store.head(ref, relPath)
    if (!stat.exists) return res.status(404).json({ error: 'Report not found' })
    // Backend soft cap. Same rule as the
    // /artifacts/* route — refuse to serve past the operator's
    // intended cutoff regardless of lifecycle state.
    const cap = softCapDecision(stat)
    if (cap.blocked) {
      return res.status(410).json({
        error: 'Report retired',
        ageDays: cap.ageDays,
        softCapDays: cap.softCapDays,
      })
    }

    if (within === 'index.html') {
      // Apply every report-index rewrite in one pass — the relabel
      // ("Project:" → "Browser:"), the browser-tab title rewrite,
      // and the chrome-strip CSS that hides PW's branded hero so
      // the iframe-wrapping OttoTester chrome can stand on its
      // own. See `infrastructure/playwright/reportRewrites.ts` for
      // the full inventory of patches + license / trademark notes.
      // Sub-resources stream through unmodified.
      const html = await streamToString(await store.openReadStream(ref, relPath))
      res.type('html').send(applyPlaywrightReportRewrites(html))
      return
    }
    res.type(runArtifactContentType(within))
    const stream = await store.openReadStream(ref, relPath)
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end()
      else res.destroy()
    })
    stream.pipe(res)
  } catch (err) {
    console.error(`[report] ${runId}/${relPath}: ${err instanceof Error ? err.message : String(err)}`)
    if (!res.headersSent) res.status(500).json({ error: 'Failed to read report' })
  }
}

app.get('/api/runs/:runId/report/*file', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), (req, res) => serveRunReport(req, res))
app.get('/api/runs/:runId/rows/:row/report/*file', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), (req, res) => serveRunReport(req, res, req.params.row as string))

// Get test run status — membership in the run's workspace required.
app.get('/api/runs/:runId', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  const runId = req.params.runId as string
  // Pass the resolved workspace so getTestProgress can fall back to
  // the persisted run once it has left memory (otherwise a finished run 404s
  // and the results page hangs on "Loading…").
  const progress = await testRunner.getTestProgress(runId, req.workspaceId)

  if (progress) {
    // Customers never see the raw cent cost; superadmin tooling (the
    // eval harness / admin dashboards the field was added for) still does.
    res.json(req.user?.isSuperadmin === true ? progress : toCustomerRunProgress(progress))
  } else {
    res.status(404).json({ error: 'Test run not found' })
  }
})

// Get auditor quality scores for a run. Proxies to Langfuse's
// public scores API using the server's configured credentials and
// returns a flattened {scores, summary} envelope. Score persistence
// lives in Langfuse, not the ottotester DB — see
// application/agents/auditor/scoresService.ts for the choice rationale and
// the future migration path to server-side persistence.
//
// Auth chain mirrors the rest of /api/runs/:runId/*: workspace
// membership + testRuns.read permission.
app.get('/api/runs/:runId/scores', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  const runId = req.params.runId as string
  try {
    const body = await fetchScoresForRun(runId)
    res.json(body)
  } catch (err) {
    res.status(502).json({
      error: 'Failed to fetch auditor scores',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// Cancel a test run — testRuns.write since canceling is a mutation.
app.post('/api/runs/:runId/cancel', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.write'), (req, res) => {
  const runId = req.params.runId as string
  const cancelled = testRunner.cancelTestRun(runId)

  if (cancelled) {
    res.json({ status: 'cancelled' })
  } else {
    res.status(404).json({ error: 'Test run not found or already completed' })
  }
})

// ── Test-reporting routes ─────────────────────────────────────────────
// The five read-only endpoints behind the customer "Reports" menu —
// trends / flaky / triage / regression-delta / failure-summary. The
// handlers + query-param parsers were extracted to
// `routes/testReporting.ts`. Mounted under `/api/runs`; the
// variant-keyed and run-keyed routes coexist with the run-CRUD routes
// above because Express matches by the literal path suffix. The router
// calls `next()` for any non-reporting `/api/runs/*` path, so requests
// fall through to the run-CRUD handlers.
app.use('/api/runs', testReportingRouter)

// PDF report platform. One endpoint per report type under
// /api/reports/*; each authenticates the caller, orchestrates the
// view model, snapshots it, and renders via headless Chromium.
app.use('/api/reports', pdfReportsRouter)

// Public snapshot retrieval for print-route render. The only
// endpoint the headless browser's print page fetches from — the
// opaque snapshot id is its cap. No session, no workspace gate.
app.use('/api/print', printSnapshotsRouter)

// There is no flat list of running runs. It answered for every workspace
// in the caller's organizations, so a page in one workspace could pick up
// another's run. A workspace's running runs are listed by
// `GET /api/workspaces/:wid/test-runs/active`, behind the membership check.

// Dev-only error smoke route. Gated on NODE_ENV !== 'production'
// so it's a no-op in real deploys. Synthesizes a fingerprinted event the
// operator can use to verify the Sentry wiring end-to-end (DSN
// reachable, GitHub integration auto-files, dedup count comments on
// repeat hits). Not workspace-scoped — anyone running locally can hit
// it; in prod it 404s like any unmounted path.
if (process.env.NODE_ENV !== 'production') {
  app.get('/api/dev/error-smoke', (req, res) => {
    const kind = typeof req.query.kind === 'string' ? req.query.kind : 'default'
    const err = new Error(`smoke 1241 [${kind}]`)
    // The captured event carries the active OTel trace ID as a
    // `trace_id` tag (via Sentry's OTel span processor). The auto-
    // filed GitHub issue body deep-links to the tracing tool from there.
    getErrorReporter().captureException(err, {
      tags: { component: 'route:dev-smoke' },
      extra: { kind, queryString: req.url },
    })
    res.json({
      captured: true,
      kind,
      note: 'Event sent to Sentry. Check the configured project for the new fingerprint; the GitHub integration auto-files the issue on first occurrence.',
    })
  })
}

// The built web pages, for a self-hosted install that runs the app
// container alone. The image sets WEB_PAGES_DIR; local development
// leaves it unset because Vite serves the pages. Where a web server in
// front already serves the pages, this answers nothing. Mounted after the API routes
// above; the auth routes mounted later at startup still work because
// the page fallback never answers an `/api` address.
if (serveWebPages(app, process.env.WEB_PAGES_DIR)) {
  console.log(`Serving web pages from ${process.env.WEB_PAGES_DIR}`)
}

// Express error middleware. MUST be mounted AFTER all
// routes — Express picks the four-arg signature only when nothing
// before it has handled the error. Forwards to the default error
// handler via `next(err)` after capturing.
app.use(expressErrorHandler())

/** Boot-time scan over `<AGENT>_MODEL` env vars. For every
 * such variable that's set, calls `ensureModelPriced` so a placeholder
 * row lands in `bi.modelPricing` before the first run executes. Models
 * configured via env that the upstream seed file doesn't cover surface
 * as "discovered unpriced" rows in the admin UI the
 * moment the server boots, rather than as run-end "no rate-card row"
 * warnings several minutes later.
 *
 * Best-effort throughout: `ensureModelPriced` is internally
 * fail-soft, so any single-var failure logs a warn and the scan
 * keeps going.
 *
 * Env-var enumeration intentionally covers more than the six known
 * agents — a future agent that adds its own `<NEW>_MODEL` knob is
 * picked up automatically. The pattern is `*_MODEL` with no leading
 * digits/underscore and no other underscores after `_MODEL` (so
 * `DEFAULT_MODEL_NAME` doesn't slip in). Plus the legacy
 * `OPENAI_MODEL`. */
async function scanEnvForModelDiscovery(): Promise<void> {
  const seen = new Set<string>()
  for (const [key, raw] of Object.entries(process.env)) {
    if (!/^[A-Z][A-Z0-9_]*_MODEL$/.test(key)) continue
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    await ensureModelPriced(
      trimmed,
      `boot-scan:${key}`,
      (level, msg) => console.log(`[bi.discovery] ${level}: ${msg}`),
    )
  }
}

// Start server
async function startServer() {
  try {
    // OpenTelemetry init. Must run before any
    // LLM call fires so the AI SDK's telemetry spans
    // pick up the registered global tracer provider. No-op when no
    // tracing tool is on (`TRACING_TOOL`, see the observability module's
    // `tracingTools.ts`), so contributors without one still boot cleanly.
    await initOtel()

    // Error reporter. Routes through the adapter so the
    // master toggle (`ERROR_REPORTER_ENABLED`) + provider param
    // (`ERROR_REPORTER_PROVIDER`) decide whether the underlying
    // Sentry SDK boots at all. When enabled+sentry-saas, the adapter
    // dynamically imports the Sentry-backed reporter which in turn
    // calls `initErrorTracking()` for the SDK init (OTel span
    // processor + scrub pipeline). Must run AFTER initOtel.
    initErrorReporter()

    // Connect to MongoDB, with the release version check between
    // connecting and the index sync, and before anything below writes:
    // an older release stops here rather than removing a newer release's
    // indexes or misreading data a newer one has updated. A build that
    // isn't an exact release skips it. See db/versionGuard.ts.
    try {
      // The password check comes after the version check, which says
      // whether this release is already confirmed: only then may a
      // database with no password stop the server.
      await connectDB({ beforeIndexSync: async () => { await checkDatabaseAtStartup() } })
    } catch (err) {
      if (err instanceof DataTooNewError) {
        console.error(`[version] ${err.message}`)
        process.exit(1)
      }
      if (err instanceof OwnDatabaseOpenError) {
        console.error(`[db] ${err.message}`)
        process.exit(1)
      }
      throw err
    }

    // Prompt-store seeding. Idempotent
    // per-name: each agent's `registerPromptDefault` call at module
    // load populated an in-process registry; this iterates the
    // registry and inserts a v1 PromptVersion + Prompt row for every
    // name not yet present in Mongo. Without this, the admin UI is
    // empty on first deploy — operators have no way to discover or
    // edit prompts the agent layer is already serving from code.
    // Operator-edited prompts are never overwritten. A prompt no
    // operator has touched, whose code-bundled default has since
    // changed, is re-seeded forward as a fresh system-authored
    // version so a code-side prompt revision propagates without a
    // manual republish. Best-effort: a seed/reseed failure logs and
    // continues, since the agent layer falls back to the registered
    // default on a missing row anyway.
    try {
      await promptRepo.seedDefaults({
        log: (level, msg) => console.log(`[prompts.seed] ${level}: ${msg}`),
      })
    } catch (err) {
      console.warn('[prompts.seed] failed; agents will continue serving from registered fallbacks:', err)
    }

    // AppSettings cache load. Pulls the
    // singleton doc into an in-process snapshot so the four sync
    // resolvers (feature flag, per-agent model defaults, default run
    // budgets, email template overrides) can consult it without a
    // Mongo round-trip per call. The admin PUT route refreshes the
    // cache inline after every successful write so live mutations
    // propagate without a restart. Best-effort: if Mongo is healthy
    // we cache, otherwise the consumers cascade to env / built-in.
    await loadAppSettingsCache()

    // Tracing settings saved on Global Admin → Observability. Until now
    // traces went where the settings file says (`initOtel` above); from
    // here the saved values apply, with no restart. A failure keeps the
    // settings file's setup and says so once.
    try {
      commitTracing(prepareTracing(flattenTracingGroup(await readTracingSettings())))
    } catch (err) {
      console.warn(`[tracing] Saved tracing settings could not be used, so the settings file's apply: ${err instanceof Error ? err.message : String(err)}`)
    }

    // Which agents the origin policy refuses, reported only NOW.
    //
    // Deliberately after the settings cache rather than beside the boot-time
    // validation above: `resolveAgentModelEffective` reads the admin doc
    // through that cache, so running this earlier would see env vars and
    // built-in defaults only and report "every agent assignment is allowed"
    // while several admin-set assignments were in fact refused. A compliance
    // report that is confidently wrong is worse than none, and this was
    // exactly what it said when first wired up.
    try {
      const preflight = preflightOriginPolicy()
      if (preflight.policy) {
        for (const r of preflight.refused) {
          console.error(
            `[modelOriginPolicy] ${r.agent} is set to ${r.modelSpec}, which this policy refuses ` +
            `(${r.maker ? `${r.maker}, ` : ''}${r.country}). Runs using this agent will not start ` +
            `until an administrator picks a different model.`,
          )
        }
        console.log(
          preflight.refused.length === 0
            ? '[modelOriginPolicy] every agent assignment is allowed under this policy'
            : `[modelOriginPolicy] ${preflight.refused.length} agent assignment(s) refused — see above`,
        )
      }
    } catch (err) {
      // Reporting must never stop a boot the validation already approved.
      console.warn(`[modelOriginPolicy] could not check assignments: ${err instanceof Error ? err.message : String(err)}`)
    }

    // BI connection + one-time seed. Separate
    // Mongoose connection against `ottotester_bi` for the runMetrics /
    // modelPricing collections. Seed runs once on first install
    // (no-op when the collection already has entries) so a fresh
    // environment has pricing data before the first run produces a
    // rollup. Failures here are hard startup errors — the rollup is
    // part of the run-end contract.
    await connectBiDB()

    // Which models this install can use, read before the job seed (whose
    // boot listing step reads it) and long before the server accepts a run,
    // so the first run is checked like every later one. Never throws.
    await loadAvailability()

    // With EXCLUDE_FOREIGN_ADVERSARY_MODELS on, drop every catalog row the
    // policy excludes BEFORE anything writes to the catalog. Ordering is the
    // point: the seed below and the env-discovery scan after it both insert,
    // and purging afterwards would leave whatever they had just added.
    // No-op when no policy is configured.
    const purged = await getMetricsRepository().purgeExcludedOriginModelPricing()
    if (isOriginPolicyActiveForBoot()) {
      const removed = purged.removedExcludedCountry + purged.removedUnknownOrigin
      // Logged even when nothing went. A silent boot cannot be told apart from
      // one where the purge never ran, and this line is the operator's only
      // evidence either way.
      console.log(
        removed === 0
          ? '[bi.originPolicy] policy in force; no models to remove from the catalog'
          : `[bi.originPolicy] removed ${purged.removedExcludedCountry} model(s) from excluded ` +
            `countries and ${purged.removedUnknownOrigin} whose maker could not be placed. ` +
            `e.g. ${purged.sample.join(', ')}`,
      )
    }

    // Hand the four hand-pinned prices back to a refresh, drop the
    // pin flag from every row that still carries it, and fold the two old
    // freshness dates into `lastCheckedAt`. Runs BEFORE the seeder so a row
    // released to the LiteLLM source is picked up on this very boot rather
    // than waiting a day. Idempotent; writes nothing once done.
    const releasedPins = await releasePinnedModelPrices(
      (level, msg) => console.log(`[releasePinnedModelPrices] ${level}: ${msg}`),
    )
    if (releasedPins.released > 0 || releasedPins.unpinned > 0 || releasedPins.datesFolded > 0) {
      console.log(
        `[releasePinnedModelPrices] migration complete: ${releasedPins.released} released, ` +
        `${releasedPins.unpinned} unpinned, ${releasedPins.datesFolded} date(s) folded`,
      )
    }

    await seedModelPricingIfEmpty(
      (level, msg) => console.log(`[bi.seed] ${level}: ${msg}`),
    )

    // Discovery scan. Enumerate every `<AGENT>_MODEL` env var
    // (PLANNER_MODEL, GENERATOR_MODEL, etc.) plus DEFAULT_MODEL /
    // OPENAI_MODEL, and call `ensureModelPriced` once for each so a
    // model configured via env but missing from the seed file lands
    // a placeholder row visible in the admin pricing UI.
    //
    // Best-effort: `ensureModelPriced` never throws — failures land
    // as warnings in its own log channel. Running it here at boot
    // surfaces missing pricing before the first run actually fires,
    // which means an operator sees "discovered unpriced model" in
    // the boot log rather than "no rate-card row" warnings on the
    // first run-end.
    await scanEnvForModelDiscovery()
    // Read again now the seed and the scan above have written price rows: a
    // model the scan just found with no price must be refused from the
    // first run, not from the next refresh.
    await loadAvailability()

    // Standardize collection names — must run BEFORE Better Auth's
    // adapter binds, otherwise the adapter would create the (now)
    // expected `users`/`sessions`/etc. as new empty collections while
    // the legacy `user`/`session`/etc. still hold the live data.
    const renameResults = await renameCollectionsToPlural(
      (level, msg) => console.log(`[renameCollections] ${level}: ${msg}`),
    )
    const renamed = renameResults.filter(r => r.action === 'renamed').length
    const conflicts = renameResults.filter(r => r.action === 'skipped-conflict').length
    console.log(
      `[renameCollections] complete: ${renamed} renamed, ${conflicts} skipped-conflict, ` +
      `${renameResults.length - renamed - conflicts} no-op/already-migrated`,
    )

    // Superadmin bootstrap.
    // Must run BEFORE `createBetterAuth` so the admin plugin's
    // `adminUserIds` allowlist reflects the current state of the `users`
    // collection and AFTER `renameCollectionsToPlural` so we target the
    // right collection name. Three steps:
    //   1. Partial indexes on isSuperadmin / isInternalSupport.
    //   2. Run the unified grant seed pass. On a first
    //      boot of a fresh deployment, this (a) upgrades pre-existing
    //      `users.isSuperadmin: true` rows into grants, (b) flips the
    //      flag + creates a grant for every email in
    //      `INITIAL_SUPERADMINS`, and (c) leaves the env permanently
    //      ignored once any grant exists. On every subsequent boot
    //      the gate short-circuits — env is consulted only when the
    //      grant collection is empty.
    //   3. Snapshot the current allowlist of superadmin user ids
    //      (read from `users.isSuperadmin: true`, which the seed
    //      keeps in sync with the grant collection).
    await ensureSuperadminIndexes(
      (level, msg) => console.log(`[superadmin] ${level}: ${msg}`),
    )
    // One account per email, enforced by the database under Better
    // Auth's own check. Never stops the start (see the function).
    await ensureUniqueEmailIndex(
      (level, msg) => console.log(`[users] ${level}: ${msg}`),
    )
    const grantSeedResult = await runSuperadminGrantSeed(
      (level, msg) => console.log(`[superadmin] ${level}: ${msg}`),
    )
    if (grantSeedResult.seeded) {
      console.log(
        `[superadmin] grants seeded on first boot: ${grantSeedResult.grantsCreated} grant(s) created, ${grantSeedResult.envPromoted} env-promoted, ${grantSeedResult.envMissing.length} env-missing (${grantSeedResult.envMissing.join(', ') || '—'})`,
      )
    } else {
      console.log(
        `[superadmin] grants seed skipped: ${grantSeedResult.skippedReason ?? 'unknown'} — env (INITIAL_SUPERADMINS) is no longer consulted; manage grants via the admin UI`,
      )
    }
    const flagsRepaired = await reconcileSuperadminFlags()
    if (flagsRepaired > 0) {
      console.log(`[superadmin] marked ${flagsRepaired} account(s) that held a grant but were not marked as global admins`)
    }
    const superadminUserIds = await listSuperadminUserIds()
    console.log(`[superadmin] ${superadminUserIds.length} user(s) carry isSuperadmin=true at boot`)

    // Better Auth handler — must mount AFTER Mongo connects (the adapter
    // needs the live MongoClient) and the json-parser already exempts
    // /api/auth/* paths up top. The handler covers sign-in, sign-up,
    // sign-out, password reset, email verification, OAuth callbacks, and
    // the Organization plugin endpoints. See infrastructure/auth/betterAuth.ts.
    //
    // Express 5 / path-to-regexp 6 uses named wildcards (`*splat`); the
    // bare `*` form silently fails to match in v5.
    const auth = createBetterAuth({
      superadminUserIds,
      // While nobody is a global admin, each new account re-runs the seed,
      // so the first person to sign up on a fresh install is one.
      afterUserCreated: async () => {
        // Warnings only: once an admin exists, every sign-up would otherwise
        // log that the seed was skipped.
        const r = await runSuperadminGrantSeed((level, msg) => {
          if (level === 'warn') console.warn(`[superadmin] ${msg}`)
        })
        if (r.seeded) {
          console.log(`[superadmin] global admin granted at sign-up: ${r.firstAccount ?? `${r.grantsCreated} listed account(s)`}`)
        }
      },
      // The OAuth handoff's ID-token claims need the person's
      // organizations. Wired here so infrastructure/auth never imports
      // domain/orgs.
      resolveUserOrgs: async (userId) =>
        (await listOrgsForUser(userId)).map((o) => ({
          id: String(o._id),
          role: String(o.role),
        })),
      // The handoff's internal-staff claim. Wired to the same
      // grant lookup requireSuperadmin uses per request, so it reads the
      // superadminGrants collection, not the lagging isSuperadmin flag.
      resolveIsGlobalAdmin: async (userId) => isSuperadminUser(userId),
    })
    setAuthSingleton(auth)
    // Register the account service as this install's one OAuth
    // client, if this install hands customers over. Idempotent and a
    // no-op otherwise, so it is safe to run on every boot before the
    // handler starts serving. After setAuthSingleton so the adapter is
    // reachable, before the routes so a sign-in cannot arrive first.
    await seedAccountServiceOAuthClient(auth)
    // Say once, plainly, how mail leaves this install. An install
    // with `EMAIL_PROVIDER=none` sends nothing and does not make new users
    // verify their address; without this line that reads as broken later
    // rather than as a setting somebody chose.
    console.log(describeEmailSetup())
    // Say once where entitlement answers come from. Under
    // `install` scope this names the account every organization on the box
    // will bill to, which is the only place a multi-tenant install left on
    // that scope becomes visible before an invoice does.
    console.log(describeAccountSetup())
    // A remote setup with a missing or malformed piece says so
    // loudly, naming the setting and never its value, and `/api/health`
    // reports it. The server still starts: refusing comes once the hosted
    // settings are confirmed complete, so this release can't take an
    // install down over a setting nobody could see.
    for (const problem of accountSetupProblems()) console.error(describeAccountSetupProblem(problem))
    // An address left on the domain earlier releases defaulted to is read as
    // OttoCloud's current one; say so once, naming the setting to change.
    for (const line of describeRetiredAddresses()) console.warn(line)
    // Validate OttoCloud's browser address at boot, even when the
    // OAuth provider is not configured, so a bad value is a boot refusal and
    // not a per-request 500 later. `/api/me`'s catch would otherwise bury it.
    accountServicePublicUrl()
    // Billing on, but nowhere to send a customer. Said once here so it reads
    // as a setting nobody finished rather than a missing feature later; the
    // check and its wording live in `billingHandoffGapWarning` so they are
    // testable without a boot. Null when there is nothing to warn about.
    const billingGap = billingHandoffGapWarning()
    if (billingGap) console.warn(billingGap)
    // GitHub App set up without its client settings: Connect GitHub can't
    // confirm an install is the person's, only that no other workspace
    // has it. Said once, naming what to set.
    const githubCheckGap = githubInstallCheckWarning()
    if (githubCheckGap) console.warn(githubCheckGap)
    // Whether this deployment signs notes for the account service, and under
    // which name. A deployment that meant to sign and is misconfigured looks
    // healthy until a customer's first AI call, so it says so here instead.
    console.log(await describeNoteSigning())
    // Hand the LLM gate its model-capability lookup. Injected
    // rather than imported because the catalog read is an application
    // concern and `infrastructure/` must not import upward. The gate
    // defaults to "unknown", which reserves, so a boot path that skipped
    // this is safe rather than silently unguarded.
    setModelReasoningResolver(resolveModelReasons)
    // Admin-plugin endpoint allowlist
    // and stop-impersonation telemetry. Mounted BEFORE the Better Auth
    // handler so disallowed admin endpoints 404 at the Express layer
    // before the plugin sees them. See `betterAuthAdminGate` jsdoc.
    // ADR 0042 — tokens are managed, and admin actions taken, from a
    // browser session only. Ahead of the admin gate and the auth handler,
    // so a token (a coding agent's included) never reaches either.
    app.use(['/api/auth/api-key', '/api/auth/admin'], requireBrowserSessionForAuthAdmin)
    // The auth library's organization and single-sign-on endpoints take a
    // key as a full session of its owner and check only the org role. A key
    // limited to some workspaces, or an operator key, is refused here, as it
    // is at `requireOrgPermission`. Sessions and unrestricted keys carry on.
    app.use(['/api/auth/organization', '/api/auth/sso'], requireUnlimitedTokenForOrgAuth)
    app.use('/api/auth/admin', betterAuthAdminGate())
    // The single-sign-on plugin mounts its own connection
    // endpoints and authorizes them by org role alone. `sso` is a paid
    // plan feature, so the entitlement check goes in front of the
    // handler, same shape and same reason as the admin gate above.
    // The plan lookup is injected rather than imported because that
    // import direction (infrastructure to application) is backwards.
    app.use(
      '/api/auth/sso',
      ssoEntitlementGate({
        resolveOrgId: async (req) => {
          const orgId = (req.body as { organizationId?: unknown } | null)?.organizationId
          return typeof orgId === 'string' && orgId ? orgId : null
        },
        assertEntitled: (orgId) => entitlement().requireFeature(orgId, 'sso'),
        audit: async ({ req, orgId, action }) => {
          const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
          // No session means the plugin is about to refuse the request
          // anyway. Skipping beats inventing a sentinel actor, which
          // would make the audit log lie about who acted.
          if (!session?.user?.id) return
          await auditRepo.record({
            action: {
              created: AUDIT_ACTIONS.sso.connection_created,
              updated: AUDIT_ACTIONS.sso.connection_updated,
              removed: AUDIT_ACTIONS.sso.connection_removed,
            }[action],
            actorUserId: session.user.id,
            actorOrgId: orgId,
            targetType: AUDIT_TARGET_TYPES.sso_connection,
            targetId: orgId,
            meta: {
              domain: (req.body as { domain?: unknown } | null)?.domain ?? null,
              providerId: (req.body as { providerId?: unknown } | null)?.providerId ?? null,
              via: req.originalUrl,
            },
            result: 'success',
          })
        },
      }),
    )
    // The OAuth provider's documents, at this install's own auth address
    // (`…/api/auth`), which is also its issuer on every install (ADR 0042).
    // A coding agent reads `/mcp`'s protected-resource document, which names
    // that address, and looks for the provider's document at the RFC 8414
    // path form, which sits outside the auth mount. The OttoCloud handoff
    // reads the OpenID document at `<auth address>/.well-known/openid-configuration`.
    // Both go through the provider's own handlers, served here so the
    // address does not depend on how the issuer is set. Those carry its
    // short cache lifetime, so no cached copy outlasts an issuer change by
    // more than a few seconds.
    //
    // Nothing is served at the root `/.well-known/openid-configuration` or
    // `/.well-known/oauth-authorization-server`. Those are where the handoff
    // read its document while the issuer was a fixed address with no path.
    // The provider serves its documents only under its issuer's path, so
    // both answer 404.
    app.get('/.well-known/oauth-authorization-server/api/auth', toNodeHandler(oauthProviderAuthServerMetadata(auth)))
    app.get('/api/auth/.well-known/openid-configuration', toNodeHandler(oauthProviderOpenIdConfigMetadata(auth)))
    const authRoute = '/api/auth/*splat'
    // The auth library reads the caller's address, for its sign-in rate
    // limit and the session list, from a header set here from `req.ip`.
    app.all(authRoute, passClientAddress, toNodeHandler(auth))
    console.log(`Better Auth mounted at ${authRoute}`)

    // Phase 2 migration: drop legacy collections that are incompatible with the new schema.
    // Marker is stored in the 'schemaversions' collection. Runs only once.
    const conn = (await import('mongoose')).default.connection
    if (conn.db) {
      const versions = conn.db.collection('schemaversions')
      const phase2Marker = await versions.findOne({ _id: 'phase2-testscript-split' as any })
      if (!phase2Marker) {
        const dropIfExists = async (name: string) => {
          try {
            await conn.db!.collection(name).drop()
            console.log(`Phase 2 migration: dropped legacy collection '${name}'`)
          } catch (err: any) {
            if (err.codeName !== 'NamespaceNotFound') throw err
          }
        }
        // Old TestCase collection had English + script in one doc — incompatible with split schema
        await dropIfExists('testcases')
        // TestPlans had old shape (scenarios, no variantId) — drop and let new ones be created
        await dropIfExists('testplans')
        // TestSuites referenced old TestCase IDs — drop
        await dropIfExists('testsuites')
        // TestRuns reference old test cases by ID — drop for clean slate
        await dropIfExists('testruns')
        await versions.insertOne({ _id: 'phase2-testscript-split' as any, appliedAt: new Date() })
        console.log('Phase 2 migration: complete (marker recorded)')
      }

      // Credential-id migration: backfill stable id for embedded TestData credentials.
      // The id is required by the schema so the model rejects saves without it;
      // existing docs may pre-date the field. Direct collection update bypasses
      // Mongoose validation. Idempotent — only writes docs that need it.
      const credIdsMarker = await versions.findOne({ _id: 'credential-ids-122' as any })
      if (!credIdsMarker) {
        const docs = await TestData.collection.find({ 'credentials.0': { $exists: true } }).toArray()
        let backfilled = 0
        for (const doc of docs) {
          const creds = (doc.credentials as any[]) || []
          const needsBackfill = creds.some((c) => !c.id)
          if (!needsBackfill) continue
          const updated = creds.map((c) => (c.id ? c : { ...c, id: uuid() }))
          await TestData.collection.updateOne({ _id: doc._id }, { $set: { credentials: updated } })
          backfilled++
        }
        await versions.insertOne({ _id: 'credential-ids-122' as any, appliedAt: new Date() })
        console.log(`Credential-id migration: credential ids backfilled in ${backfilled} doc(s)`)
      }
    }

    // Clean up orphaned "running" test runs from previous server crashes
    // Each gets a saved reason and a last line saying to run it again.
    const orphanedCount = await reapRunsCutOffByRestart()
    if (orphanedCount > 0) {
      console.log(`Cleaned up ${orphanedCount} orphaned running test runs`)
    }
    // Same for variant scans started through the API: one still marked
    // running was interrupted, so it reads failed and a new one can start.
    const interruptedScans = await reapInterruptedVariantScans()
    if (interruptedScans > 0) {
      console.log(`Marked ${interruptedScans} interrupted variant scan(s) as failed`)
    }

    // Reconcile SystemFixture collection with code-defined library
    // catalog. Code is source of truth; this upserts every entry and
    // logs any orphans (Mongo entries no longer present in code).
    // Orphan deletion is opt-in via the listSystemFixtures CLI to avoid
    // surprise data loss on a transient code-rename.
    const seedResult = await seedSystemFixtures({
      log: (level, msg) => console.log(`[systemFixtures] ${level}: ${msg}`),
    })
    console.log(`[systemFixtures] seed complete: ${seedResult.upserted.length} upserted, ${seedResult.orphansFound.length} orphan(s)`)

    // Workspace tenancy backfill. Sets workspaceId on legacy docs that
    // pre-date scoping. No-op when the migration workspace doesn't
    // exist yet (fresh install before Phase 5 onboarding ships).
    const workspaceMigration = await migrateDefaultWorkspace(
      (level, msg) => console.log(`[workspace] ${level}: ${msg}`),
    )
    const totalBackfilled = workspaceMigration.perModel.reduce((s, m) => s + m.backfilled, 0)
    console.log(
      `[workspace] migration complete: workspaceId=${workspaceMigration.workspaceId ?? '(none — fresh install)'}; ` +
      `${totalBackfilled} doc(s) backfilled across ${workspaceMigration.perModel.length} collection(s)`,
    )

    // Drop literal `deletedAt: null` from rows that picked it up
    // before the field-presence schema fix landed. Critical: must
    // run before the hard-delete sweep ticks, because the sweep's
    // `$type: 'date'` guard ignores nulls but a misclassified
    // active row would still appear in the recovery list with the
    // wrong status until cleaned.
    const dnCleanup = await cleanDeletedAtNulls(
      (level, msg) => console.log(`[cleanDeletedAtNulls] ${level}: ${msg}`),
    )
    console.log(
      `[cleanDeletedAtNulls] complete: ${dnCleanup.workspacesCleaned} workspace(s), ${dnCleanup.orgsCleaned} org(s) cleaned`,
    )

    // migrateMemberRoleToTester was removed from boot — see
    // import-block note for the over-grant safety rationale. Phase 8
    // legacy data (any DB with `role: 'member'` predating the rename)
    // is no longer reachable through this boot path. If a future
    // operator finds such a row, they should treat it as the new
    // governance Member role, not the pre-Phase-8 placeholder.

    // Suppress welcome-email sends for users who pre-date the
    // session-create hook. Stamps `welcomeEmailSentAt` to a sentinel
    // date so the hook's gate sees the field and skips. Idempotent
    // (only stamps users without the field).
    const welcomeBackfill = await backfillWelcomeEmailSentAt(
      (level, msg) => console.log(`[welcomeBackfill] ${level}: ${msg}`),
    )
    console.log(`[welcomeBackfill] complete: ${welcomeBackfill.stamped} pre-existing user(s) suppressed`)

    // Encrypt any plaintext bearer credential fields. Idempotent — values
    // already carrying the `enc:v1:` prefix are left alone.
    const credEncMigration = await migrateEncryptCredentials(
      (level, msg) => console.log(`[crypto] ${level}: ${msg}`),
    )
    console.log(
      `[crypto] credential encryption migration complete: ${credEncMigration.fieldsEncrypted} field(s) encrypted ` +
      `across ${credEncMigration.testDataDocsTouched}/${credEncMigration.testDataDocsScanned} TestData doc(s)`,
    )

    // The issue-source scope filter was stored as `filterJql`; it is
    // now `scopeFilter`, because not every tracker writes JQL. Idempotent:
    // nothing matches once every row is renamed.
    await renameIssueSourceFilter(
      (level, msg) => console.log(`[renameIssueSourceFilter] ${level}: ${msg}`),
    )

    // Saved logins get a fixed key and tests get their login's id, so a
    // renamed role no longer cuts tests loose. Only fills missing values,
    // so a re-run writes nothing.
    await linkTestsToLogins(
      (level, msg) => console.log(`[linkTestsToLogins] ${level}: ${msg}`),
    )

    // Move each app's saved GitHub issue token onto the workspace's GitHub
    // Issues connection. It calls GitHub, so it runs without holding up
    // boot; it is safe to rerun, and what it defers is tried next start.
    void moveSavedIssueTokens((level, msg) => console.log(`[moveSavedIssueTokens] ${level}: ${msg}`))
      .catch((err) => console.error('[moveSavedIssueTokens] failed:', err))

    // Note: a one-time migration that folded per-credential auth
    // bindings into a variant-level binding ran here previously. It
    // was removed along with the variant-level surface
    // — per-credential is now canonical and the only surface, so the
    // fold is no longer meaningful.

    // Stamp `runType` on older TestExecution + RunExecutionSummary
    // docs so the dashboard's new default filter ('replay') doesn't
    // silently hide legacy regression data. Idempotent — re-running
    // skips docs already carrying the field.
    const runTypeBackfill = await backfillRunType(
      (level, msg) => console.log(`[backfillRunType] ${level}: ${msg}`),
    )
    console.log(
      `[backfillRunType] migration complete: ${runTypeBackfill.testExecutionsStamped} TestExecution(s) + ` +
      `${runTypeBackfill.runSummariesStamped} RunExecutionSummary doc(s) stamped`,
    )

    // Backfill `source` on legacy TestRun docs. Stamps every
    // row missing the field with `'manual'` — the conservative default
    // the reporting surface treats as "not a CI-origin run". Idempotent
    // ($exists:false filter). Greenfield prod is a no-op.
    const testRunSourceBackfill = await backfillTestRunSource(
      (level, msg) => console.log(`[backfillTestRunSource] ${level}: ${msg}`),
    )
    console.log(
      `[backfillTestRunSource] migration complete: ${testRunSourceBackfill.stamped} TestRun doc(s) stamped`,
    )

    // Backfill WorkspaceMembership rows for existing org members so
    // workspace-level route enforcement doesn't strip access from
    // older dev DBs. Idempotent. Greenfield prod is a no-op.
    const wmBackfill = await backfillWorkspaceMemberships(
      (level, msg) => console.log(`[workspaceMemberships] ${level}: ${msg}`),
    )
    console.log(
      `[workspaceMemberships] backfill complete: ${wmBackfill.rowsWritten} row(s) written ` +
      `(${wmBackfill.rowsSkippedExisting} skipped existing, ${wmBackfill.membersSkippedOwner} owner(s) skipped per implicit-reach rule)`,
    )

    // Convert legacy org-tier tester/reviewer rows to 'member'.
    // MUST run AFTER the WorkspaceMembership backfill —
    // the backfill needs the legacy role to map to the workspace
    // tier; this step then strips the org-tier value once the
    // workspace grant has been captured.
    const orgRoleMigration = await migrateOrgRoleToGovernance(
      (level, msg) => console.log(`[orgRoleGovernance] ${level}: ${msg}`),
    )
    console.log(
      `[orgRoleGovernance] migration complete: converted ${orgRoleMigration.testersConverted} tester + ` +
      `${orgRoleMigration.reviewersConverted} reviewer member row(s); ` +
      `${orgRoleMigration.invitationTestersConverted} tester + ` +
      `${orgRoleMigration.invitationReviewersConverted} reviewer pending invitation(s)`,
    )

    // Stamp `testScriptId` on older TestExecution docs so the
    // triage endpoint can join `TestExecution → TestScript`
    // to reach the stable `testCaseId` group key. Best-effort —
    // unresolved rows land in `null` and the triage endpoint falls
    // back to `(testFile, testName)` identity. Idempotent —
    // re-running skips docs already carrying the field (even those
    // stamped null).
    const scriptIdBackfill = await backfillTestScriptId(
      (level, msg) => console.log(`[backfillTestScriptId] ${level}: ${msg}`),
    )
    console.log(
      `[backfillTestScriptId] migration complete: ${scriptIdBackfill.testExecutionsStamped} TestExecution(s) stamped ` +
      `(${scriptIdBackfill.testExecutionsResolved} resolved, ${scriptIdBackfill.testExecutionsOrphaned} null)`,
    )

    // `Hint.source` stops naming a writer and names the artifact
    // that taught the lesson. Logs only when it moved something.
    await backfillHintSourceArtifact()

    // The Deduper's prompt (`dedup.judge`) moved from the `planner`
    // PromptType to its own `dedupJudge` type so it groups under "Deduper" in
    // the Prompts admin UI. seedDefaults re-seeds by body, never by type, so an
    // already-seeded row keeps the old type without this. Idempotent.
    await retypeDedupJudgePrompt(
      (level, msg) => console.log(`[retypeDedupJudgePrompt] ${level}: ${msg}`),
    )

    // Backfill `candidateTestId` on historical TestCases. The
    // planner stamps it on every NEW TestCase; this closes
    // the historical gap — TestCases written before that
    // stamping (and any rows the planner couldn't match in real
    // time) get re-examined here using the same name-match heuristic
    // (`injected: true` results from `candidateretrievals` scoped
    // per-application). Best-effort: rows with no confident match
    // stay unstamped (operator sees "Not scripted" honestly). Re-
    // running is safe + opportunistic — already-stamped rows are
    // excluded by the `$exists: false` cursor filter, and fresh
    // retrieval logs can resolve previously-missed attributions.
    const candidateIdBackfill = await backfillCandidateTestId(
      (level, msg) => console.log(`[backfillCandidateTestId] ${level}: ${msg}`),
    )
    console.log(
      `[backfillCandidateTestId] migration complete: ${candidateIdBackfill.stamped} TestCase(s) stamped, ` +
      `${candidateIdBackfill.missed} left unstamped, ${candidateIdBackfill.applicationsScanned} app(s) scanned`,
    )

    // Give every link between a test and a Test Data Set its test's id,
    // which runs find it by, and hold each test to one. Idempotent. It
    // logs what it can't repair rather than throwing. A throw from here
    // once kept the server from starting, so anything else it throws is
    // caught too: the next start tries again.
    try {
      const links = await backfillDataBindingTestCaseId(
        (level, msg) => console.log(`[backfillDataBindingTestCaseId] ${level}: ${msg}`),
      )
      if (links.bindingsBackfilled > 0 || links.bindingsSetAside > 0 || links.testsFailed > 0) {
        console.log(
          `[backfillDataBindingTestCaseId] migration complete: ${links.bindingsBackfilled} given an id, ` +
          `${links.bindingsSetAside} set aside, ${links.testsFailed} test(s) not repaired`,
        )
      }
    } catch (err) {
      console.error('[backfillDataBindingTestCaseId] failed; the server starts without it:', err)
    }

    // Delete orphaned TestScripts — scripts whose TestCase was deleted.
    // Idempotent; deletes nothing once converged.
    const orphanScripts = await backfillDeleteOrphanedTestScripts(
      (level, msg) => console.log(`[backfillDeleteOrphanedTestScripts] ${level}: ${msg}`),
    )
    if (orphanScripts.scriptsDeleted > 0) {
      console.log(
        `[backfillDeleteOrphanedTestScripts] migration complete: ${orphanScripts.scriptsDeleted} orphaned script(s) deleted ` +
        `(${orphanScripts.orphanTestCaseIds} dead testCaseIds).`,
      )
    }

    // Stamp each TestDataSet with its owning variant + app so the
    // Test Data catalog can filter by app/variant. Runs AFTER the binding
    // re-key above — it walks Set → binding.testCaseId → test → variant,
    // so the bindings must carry testCaseId first. Idempotent.
    const setScoping = await backfillTestDataSetVariantId(
      (level, msg) => console.log(`[backfillTestDataSetVariantId] ${level}: ${msg}`),
    )
    if (setScoping.setsBackfilled > 0 || setScoping.setsUnresolved > 0) {
      console.log(
        `[backfillTestDataSetVariantId] migration complete: ${setScoping.setsBackfilled} stamped, ` +
        `${setScoping.setsUnresolved} left unstamped`,
      )
    }

    // Drop the dead `headedMode` field from existing ReplayTemplates.
    // The field was retired because the toggle
    // silently never worked in production (no X server in the Docker
    // image). Idempotent — the `$exists: true` filter excludes
    // already-cleared docs on subsequent boots.
    const headedModeDrop = await backfillDropHeadedMode(
      (level, msg) => console.log(`[backfillDropHeadedMode] ${level}: ${msg}`),
    )

    if (headedModeDrop.cleared > 0) {
      console.log(
        `[backfillDropHeadedMode] migration complete: ${headedModeDrop.cleared} ReplayTemplate doc(s) cleared`,
      )
    }

    // Templates created before the timeout default was raised are
    // still on 5s or 10s, neither of which can complete a federated
    // sign-in. Raises ONLY rows sitting on a value this codebase shipped as
    // a default; an operator's own number is left alone. Best-effort: a
    // short timeout degrades sign-in, a failed boot takes the service down.
    await raiseLegacyTemplateTimeouts(
      (level, msg) => console.log(`[raiseLegacyTemplateTimeouts] ${level}: ${msg}`),
    )

    // Tests saved while OttoTester ran a team's own tests as they were, and
    // what they carried, go: that code is removed, and a suite now comes
    // in as proposed tests. Before the passes below that rewrite saved
    // tests and scripts, which no longer skip these. A normal start finds
    // nothing and writes nothing. Best-effort.
    await removeAsIsImportedTests(
      (level, msg) => console.log(`[removeAsIsImportedTests] ${level}: ${msg}`),
    )

    // A heal on a paced run used to save the run's pause between tests into
    // the stored test, where it outlived the setting. Takes it off those
    // tests and writes each changed app's download again. A normal start
    // reads only the scripts holding the marker and writes nothing.
    // Best-effort.
    await removeSavedInterTestPause(
      (level, msg) => console.log(`[removeSavedInterTestPause] ${level}: ${msg}`),
    )

    // Documents read before parts existed get parts built from their test
    // ideas' section labels, so requirement and defect coverage counts them
    // without a re-read. Resumes a document an earlier run left half
    // assigned; a normal boot writes nothing. Best-effort.
    await backfillDocumentParts(
      (level, msg) => console.log(`[backfillDocumentParts] ${level}: ${msg}`),
    )

    // A run template now belongs to exactly one of the three ways
    // a run starts (by hand, on a schedule, from CI) so that editing one
    // cannot change what the other two do. Existing rows carry no pool;
    // this assigns each from what actually references it, copying a row
    // two pools both use rather than picking a winner. Idempotent.
    await assignRunTemplatePools(
      (level, msg) => console.log(`[assignRunTemplatePools] ${level}: ${msg}`),
    )

    // The "Areas to test" chips this fed were removed — the extraction read
    // every anchor on the landing page, so the chips were link prose rather
    // than areas. Clears the leftover field so no row carries data nothing
    // reads. Idempotent; a second boot matches nothing.
    await dropScanDiscoveredPages(
      (level, msg) => console.log(`[dropScanDiscoveredPages] ${level}: ${msg}`),
    )

    // Relocate run tagging from RunExecutionSummary to TestRun.tags.
    // Idempotent — once the legacy buildTag /
    // environmentTag fields are unset, a re-run matches zero docs.
    const tagRelocation = await relocateRunTags(
      (level, msg) => console.log(`[relocateRunTags] ${level}: ${msg}`),
    )
    console.log(
      `[relocateRunTags] migration complete: ${tagRelocation.summariesCleared} summary doc(s) cleared, ` +
      `${tagRelocation.runsTagged} TestRun(s) tagged`,
    )

    // Rename git-mirror directories from the v1 name-derived slug
    // (`<orgName>-<appName>-<id8>`) to the v2 id-only slug
    // (`<orgId8>-<appId8>`). Safe to re-run — idempotent. See
    // canonicalNames.ts for the rationale (renames broke v1).
    const slugMigration = await migrateGitRepoSlugs(
      (level, msg) => console.log(`[migrateGitRepoSlugs] ${level}: ${msg}`),
    )
    console.log(
      `[migrateGitRepoSlugs] migration complete: ${slugMigration.renamed} renamed, ` +
      `${slugMigration.alreadyMigrated} already-v2, ${slugMigration.ambiguous} skipped-ambiguous, ` +
      `${slugMigration.conflicts} skipped-conflict`,
    )

    // Backfill `mcpSteps` from legacy `steps` + `expectedResult` on
    // every TestCase doc that lacks the structured field, then $unset
    // the legacy fields. Refuses to return if any doc still lacks
    // mcpSteps after the pass — the schema invariant is mandatory.
    // Must run BEFORE resweepCanonicalYaml below, because the YAML
    // re-sweep serializes from Mongo and expects mcpSteps to be the
    // source of truth.
    const mcpStepsBackfill = await backfillMcpSteps(
      (level, msg) => console.log(`[backfillMcpSteps] ${level}: ${msg}`),
    )
    console.log(
      `[backfillMcpSteps] migration complete: ${mcpStepsBackfill.mcpStepsBackfilled} TestCase(s) backfilled, ` +
      `${mcpStepsBackfill.legacyFieldsUnset} legacy field(s) $unset`,
    )

    // Reconcile sign-in helpers stranded at status='planned'
    // (with a passing script) back to 'scripted'. An older planner
    // re-walk could reset a working fixture to 'planned'; the generator
    // never rebuilt it, and the fixtures menu hid it, blocking every
    // dependent test. Idempotent reconcile of rows already in that
    // state; no-op once corrected.
    const fixtureStatusReconcile = await backfillFixtureScriptedStatus(
      (level, msg) => console.log(`[backfillFixtureScriptedStatus] ${level}: ${msg}`),
    )
    if (fixtureStatusReconcile.promoted > 0) {
      console.log(
        `[backfillFixtureScriptedStatus] reconcile complete: ${fixtureStatusReconcile.promoted} fixture(s) ` +
        `promoted planned → scripted (of ${fixtureStatusReconcile.scanned} planned with a script)`,
      )
    }

    // Convert legacy free-text `mcpSteps[].expect` strings
    // to typed assertion clauses (`{ kind: 'freeform', text }`).
    // Lossless — a freeform clause renders verbatim to the original
    // prose. Must run AFTER backfillMcpSteps (every doc now has an
    // mcpSteps array) and BEFORE resweepCanonicalYaml (the YAML re-sweep
    // serializes the typed shape from Mongo).
    const expectsMigration = await migrateMcpStepExpects(
      (level, msg) => console.log(`[migrateMcpStepExpects] ${level}: ${msg}`),
    )
    console.log(
      `[migrateMcpStepExpects] migration complete: ${expectsMigration.expectsConverted} expect string(s) ` +
      `converted to freeform across ${expectsMigration.docsMigrated} TestCase(s)`,
    )

    // Rewrite every TestCase's canonical YAML so the legacy
    // `steps:` / `expectedResult:` lines disappear in a single commit
    // per app. Idempotent — when on-disk content already matches the
    // serializer's output, no write or commit happens.
    // Runs after backfillDataBindingTestCaseId above: each test's file holds
    // its data link, found by the link's testCaseId, so the re-key must land
    // first or the first boot writes the files without their links.
    const yamlResweep = await resweepCanonicalYaml(
      (level, msg) => console.log(`[resweepCanonicalYaml] ${level}: ${msg}`),
    )
    console.log(
      `[resweepCanonicalYaml] migration complete: ${yamlResweep.appsScanned} app(s) scanned, ` +
      `${yamlResweep.filesRewritten} file(s) rewritten across ${yamlResweep.appsCommitted} commit(s) ` +
      `(${yamlResweep.appsSkippedNoRepo} skipped-no-repo, ${yamlResweep.appsErrored} errored)`,
    )

    // Flatten the model-invented category sub-folders out of every
    // non-fixture TestCase's `file` (and rewrite the linked specs' `../`
    // imports to `./`), then re-materialize affected apps' main. Idempotent;
    // aborts on a path collision; snapshots changed rows for rollback.
    const flatten = await flattenTestFilePaths(
      (level, msg) => console.log(`[flattenTestFilePaths] ${level}: ${msg}`),
    )
    console.log(
      `[flattenTestFilePaths] migration complete: ${flatten.casesFlattened}/${flatten.casesFoldered} case(s) flattened, ` +
      `${flatten.scriptsRewritten} script(s) rewritten, ${flatten.skippedUnhandledImport} skipped` +
      `, ${flatten.appsResynced} app(s) re-synced` +
      (flatten.aborted ? ' (ABORTED on path collision)' : '') +
      (flatten.rollbackCollection ? ` (rollback: ${flatten.rollbackCollection})` : ''),
    )

    // Saved tests and plan steps name pages of the app by path, so each run
    // supplies the address. Rewrites the ones saved with the full address,
    // with the same rewrite the agents run on what they save, then re-syncs
    // each changed app's download. Idempotent; copies a row for rollback
    // only when it changes.
    const appAddresses = await relativizeSavedAppAddresses(
      (code, file, address) => saveAppAddressesAsPaths(code, file, [address]).code,
      (level, msg) => console.log(`[relativizeSavedAppAddresses] ${level}: ${msg}`),
    )
    console.log(
      `[relativizeSavedAppAddresses] migration complete: ${appAddresses.scriptsRewritten} script(s) and ` +
      `${appAddresses.casesRewritten} test case(s) rewritten across ${appAddresses.variantsScanned} variant(s), ` +
      `${appAddresses.appsResynced} app(s) re-synced` +
      (appAddresses.rollbackCollection ? ` (rollback: ${appAddresses.rollbackCollection})` : ''),
    )

    // Materialize the human-readable Markdown docs (tests/_docs/) into
    // existing repos so the download carries them without waiting for a run.
    // Idempotent — an app with current docs produces no commit.
    const docsBackfill = await backfillTestDocs(
      (level, msg) => console.log(`[backfillTestDocs] ${level}: ${msg}`),
    )
    console.log(
      `[backfillTestDocs] complete: ${docsBackfill.appsScanned} app(s) scanned, ` +
      `${docsBackfill.appsCommitted} committed, ${docsBackfill.appsSkipped} skipped, ${docsBackfill.appsErrored} errored`,
    )

    // Materialize the default notification preferences matrix
    // for every existing user so the `Account → Notifications`
    // settings page renders with their actual current state instead
    // of an empty matrix. Idempotent — users who already have a doc
    // (newer sign-ups) are skipped.
    const notifPrefsSeed = await seedNotificationPreferences(
      (level, msg) => console.log(`[seedNotificationPreferences] ${level}: ${msg}`),
    )
    console.log(
      `[seedNotificationPreferences] migration complete: ${notifPrefsSeed.created} pref doc(s) created ` +
      `(of ${notifPrefsSeed.checked} user(s) checked)`,
    )

    // Rename the plan audit's weak-check count to the name the screens
    // use. Reads the BI connection, so it runs after connectBiDB(). Awaited,
    // and not caught: nothing reads both names, so startup stops if it fails.
    const planWeakExpectRename = await renamePlanWeakExpectFlag(
      (level, msg) => console.log(`[renamePlanWeakExpectFlag] ${level}: ${msg}`),
    )
    if (planWeakExpectRename.renamed + planWeakExpectRename.droppedDuplicate > 0) {
      console.log(
        `[renamePlanWeakExpectFlag] migration complete: ${planWeakExpectRename.renamed} renamed, ` +
        `${planWeakExpectRename.droppedDuplicate} duplicate(s) dropped`,
      )
    }

    // Link reviews saved before reviews recorded their test, so the Tests
    // page's badges find them. Reads the BI connection, so it runs after
    // connectBiDB(). Its matching rules are passed in because migrations
    // sit below `application/`.
    await linkOlderReviewsToTests(
      {
        testTitlesOf: code => testDeclarations(code).map(d => d.title).filter(Boolean),
        reviewedTestOf: (name, tests) => reviewedTestOf(name, tests).testCaseId,
      },
      (level, msg) => console.log(`[linkOlderReviewsToTests] ${level}: ${msg}`),
    )

    // Backfill `orgId` on older RunMetrics
    // rollups (resolved from each run's workspace) so org-level usage
    // reconciliation has a complete history. Reads the RunMetrics
    // collection off the BI connection — must run AFTER connectBiDB().
    // Idempotent — docs already carrying orgId are skipped.
    const runMetricsOrgIdBackfill = await backfillRunMetricsOrgId(
      (level, msg) => console.log(`[backfillRunMetricsOrgId] ${level}: ${msg}`),
    )
    console.log(
      `[backfillRunMetricsOrgId] migration complete: ${runMetricsOrgIdBackfill.stamped} RunMetrics doc(s) stamped, ` +
      `${runMetricsOrgIdBackfill.orphaned} orphaned (workspace not found)`,
    )

    // Backfill the queryable modelSpecs[]/runAgents[] arrays on
    // older RunMetrics rows (derived from each row's own byModel/
    // byAgent keys) so the new Analytics model/agent filters work on
    // historical runs. Idempotent — stamped docs are skipped.
    //
    // Fire-and-forget on purpose: a large BI collection
    // shouldn't delay `server.listen`. Until it finishes the new model/
    // agent filters simply degrade to "rows already stamped" — never
    // wrong, just incomplete for a moment — so it's safe to let it run
    // after the server is already accepting traffic.
    void backfillRunMetricsModelAgentArrays(
      (level, msg) => console.log(`[backfillRunMetricsModelAgentArrays] ${level}: ${msg}`),
    )
      .then(r =>
        console.log(
          `[backfillRunMetricsModelAgentArrays] migration complete: ${r.stamped} RunMetrics doc(s) stamped`,
        ),
      )
      .catch(err =>
        console.warn(`[backfillRunMetricsModelAgentArrays] migration failed: ${err}`),
      )

    // Backfill `testScriptCount` on RunMetrics rows written while
    // the field was hardcoded to 0, from each run's `generatedCount`. The
    // Model Leaderboard divides agent cost by scripts generated; without
    // this, every historical generate-only run reports no cost at all.
    // Fire-and-forget for the same reason as the migration above — a large
    // BI collection shouldn't delay `server.listen`, and until it finishes
    // those runs simply keep the behavior they already had.
    void backfillRunMetricsTestScriptCount(
      (level, msg) => console.log(`[backfillRunMetricsTestScriptCount] ${level}: ${msg}`),
    )
      .then(r =>
        console.log(
          `[backfillRunMetricsTestScriptCount] migration complete: ${r.stamped} RunMetrics doc(s) stamped, `
          + `${r.noGeneratedCount} left at zero (no generated count), ${r.orphaned} orphaned`,
        ),
      )
      .catch(err =>
        console.warn(`[backfillRunMetricsTestScriptCount] migration failed: ${err}`),
      )

    // Backfill the per-phase HEAL efficacy counters
    // (injectedCountHealer/adoptedCountHealer/effectiveCountHealer) on
    // older Hint rows so the honest heal-scoped adoption rate has a
    // history. Fire-and-forget — derives the heal denominator from the
    // hintRetrievals log; idempotent ($exists-gated, never fights the
    // live auditor's $inc). Generator counters are separate fields.
    void backfillHintHealerCounters(
      (level, msg) => console.log(`[backfillHintHealerCounters] ${level}: ${msg}`),
    )
      .then(r =>
        console.log(
          `[backfillHintHealerCounters] migration complete: ${r.stamped} Hint doc(s) stamped`,
        ),
      )
      .catch(err =>
        console.warn(`[backfillHintHealerCounters] migration failed: ${err}`),
      )

    // Turn off hints learned from the site under test rate-limiting a run.
    // New ones can't be made since extraction skips rate-limited failures.
    // Once per hint (`rateLimitReviewedAt`), so a hint a person turns back
    // on stays on. Fire-and-forget like the backfill above.
    void retireRateLimitHints(
      (level, msg) => console.log(`[retireRateLimitHints] ${level}: ${msg}`),
    ).catch(err =>
      console.warn(`[retireRateLimitHints] migration failed: ${err}`),
    )

    // Bring saved hints about running code in the browser up to date: the
    // catalog once named a tool that doesn't exist and gave advice that
    // fails on the real one. Exact old texts only, once each. Fire-and-forget
    // like the passes above.
    void rewriteRunCodeHints(
      (level, msg) => console.log(`[rewriteRunCodeHints] ${level}: ${msg}`),
    ).catch(err =>
      console.warn(`[rewriteRunCodeHints] migration failed: ${err}`),
    )

    // Materialize the Slice 2 `eventSubscriptions` map into explicit
    // `SlackChannelRoutingRule` rows — one row per (channel, app,
    // variant) pair in the workspace. Lossless on the deploy day:
    // every (app, variant) the channel implicitly covered gets an
    // explicit row carrying the channel's current event-subscription
    // map. Idempotent; channels already carrying routing rows are
    // skipped.
    const slackRoutingBackfill = await backfillSlackChannelRoutingRules(
      (level, msg) => console.log(`[backfillSlackChannelRoutingRules] ${level}: ${msg}`),
    )
    console.log(
      `[backfillSlackChannelRoutingRules] migration complete: ${slackRoutingBackfill.rowsCreated} row(s) created ` +
      `across ${slackRoutingBackfill.channelsBackfilled} channel(s), ` +
      `${slackRoutingBackfill.channelsSkipped} channel(s) already populated ` +
      `(of ${slackRoutingBackfill.channelsChecked} checked)`,
    )

    // Put back any copy of tests between variants, or Undo, that was cut
    // off partway, from the record it kept. Awaited before the server
    // listens and before scheduled runs start, so no run reads a variant
    // that is half copied. A copy cut off in the last ten minutes might
    // still be running on another server, so it is left to the scheduled
    // copy check. A failure here is logged, not fatal: the record stays and
    // is tried again.
    try {
      const recovered = await recoverUnfinishedCopies()
      if (recovered > 0) console.log(`[testCopy] put back ${recovered} copy(ies) of tests cut off partway`)
    } catch (err) {
      console.error('[testCopy] putting back unfinished copies failed:', err)
    }

    // Whether a team's test code can be kept apart from the server
    // (`testUser.ts`). Logged once here, so an administrator sees a missing
    // piece before the first run refuses to start. Never stops the server.
    // The run-key listener first: the fence leaves its port open only once
    // this server listens on it.
    await listenForTestRuntime(app)
    // Run checkouts from before they moved out of the saved state.
    const oldCheckouts = await removeCheckoutsFromBeforeTheMove()
    if (oldCheckouts.removed > 0) console.log(`[appRepo] Removed old run checkouts from ${oldCheckouts.removed} app repo(s).`)
    // The saved state is closed to test code here, in the folders actually
    // in use (an install's `./data`, dev's separate mounts), not only in
    // the image.
    await checkTestIsolationAtStartup(process.env, [
      getStateDir(), getReposRoot(), diskRunArtifactDir(), diskSharedSetFileDir(), path.dirname(sentLogPath()),
    ])

    server.listen(PORT, () => {
      console.log(`
╔═══════════════════════════════════════════════════════════╗
║                     OttoTester Server                     ║
╠═══════════════════════════════════════════════════════════╣
║  HTTP API:    http://localhost:${PORT}/api                   ║
║  WebSocket:   ws://localhost:${PORT}/ws                      ║
║  MongoDB:     Connected                                   ║
║  Workflow:    ${(process.env.WORKFLOW_MODE === 'mcp' ? 'MCP (Playwright native)' : 'Legacy').padEnd(41)}║
╚═══════════════════════════════════════════════════════════╝
      `)
      startDispatcher()
      // Startup has finished. If the update helper never confirms this
      // release, it confirms itself after a while of uptime.
      scheduleVersionCommit()
      // The hard-delete, pool-claim, signal-extraction, model-pricing,
      // and worktree sweepers are no longer started as standalone boot
      // timers — they run via the scheduled-jobs catalog runner below.
      // The seeder upserts their `code-owned-schedule` rows.
      // Scheduled-jobs catalog reconciliation.
      // Idempotent. Runs once at boot — every registered job upserts
      // a catalog row; jobs no longer in code flip to
      // `registered: false`. Best-effort: a seed failure logs and
      // skips, but the runner still starts (operators see the stale
      // catalog and can recover via the admin UI).
      void seedScheduledJobsCatalog()
        // After the seed, because a run needs its catalog row. A set-up
        // supplier whose models were never listed is listed now, and a
        // price list that has never applied is refreshed now, rather than at
        // the next daily run, so a fresh install knows what it can call and
        // has prices for it.
        .then(() => catchUpAtBoot())
        .catch((err) => {
          console.warn(
            `[scheduledJobs/seed] boot reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      startScheduledJobsRunner()
      startNotificationDispatcher()
      startSlackDispatcher()
      startCiWebhookDispatcher()
      // Register terminal-run reporters. Called after
      // startCiWebhookDispatcher so the CI surface is fully up before
      // reporter dispatch can fire. registerDefaultReporters is idempotent
      // (re-registration overwrites the same instances).
      registerDefaultReporters()
      // Candidate-proposer. Dispatcher drains
      // the proposer outbox; backfill enqueues older reference
      // docs without an `extractionStatus === 'done'` marker. Order
      // matters: start the dispatcher BEFORE the backfill so newly
      // enqueued rows have a poll loop ready to claim them.
      startCandidateProposerDispatcher()
      // Grading the proposed candidates. Its own channel and its
      // own poll loop, so a grade running for minutes no longer keeps the
      // next document waiting to be proposed.
      startCandidateGradingDispatcher()
      // Asks OttoCloud what a call cost after a run gave up on it, and adds
      // the charge to that run. Lookups are queued at run finalize.
      startCallChargeLookupDispatcher()
      startProposerBackfillOnBoot()
      // Inbound issue-ingest dispatcher — drains the
      // external-issue proposal outbox (manual import + future sync).
      startExternalIssueProposerDispatcher()
      // Scrubbed run measurements for the pool. The line above
      // the dispatcher is how an operator learns what this
      // install sends, and how to stop it, without opening a config
      // file. Printed whether telemetry is on or off, because somebody
      // reading "off" wants to know how to help just as much as somebody
      // reading "on" wants to know how to stop.
      console.log(describeTelemetry(resolveTelemetry()))
      startTelemetryDispatcher()
      // Stamp `priority` on candidates created before the field existed.
      // Idempotent + non-blocking; a re-run after the first pass
      // updates nothing.
      startCandidatePriorityBackfillOnBoot()
      // Embed regular test cases created before the embedding fields
      // existed (or whose live embed failed) so plan-time semantic
      // dedup compares against the full existing corpus.
      // Idempotent + non-blocking; a clean pass embeds nothing.
      startTestCaseEmbedBackfillOnBoot()
    })
  } catch (error) {
    // Surface boot failures to the configured error reporter BEFORE
    // process.exit so the operator gets a fingerprinted event with
    // the stack instead of having to grep container logs. Best-effort
    // flush gives the transport ~2s; exit happens regardless.
    // Routes through the adapter — no-op when capture is disabled.
    console.error('Failed to start server:', error)
    const reporter = getErrorReporter()
    reporter.captureException(error, { tags: { component: 'server:boot' } })
    void reporter.flush(2000).finally(() => process.exit(1))
    return
  }
}

startServer()

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('Shutting down...')
  server.close()
  // Flush in-flight error events before the process exits. Bounded
  // so a stuck transport never blocks the SIGTERM-to-exit window
  // docker-compose / k8s give us. Routes through the adapter so a
  // disabled deploy doesn't wait on a transport that doesn't exist.
  void getErrorReporter().flush(2000).finally(() => process.exit(0))
})
