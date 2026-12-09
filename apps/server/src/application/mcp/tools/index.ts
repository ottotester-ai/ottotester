/**
 * Custom MCP tool surface — schemas exposed to agents in addition to
 * the Playwright MCP server's built-in tools.
 *
 * Each agent imports the variant of `done` it expects to receive (the
 * schema differs by agent because each one returns a different output
 * shape). `editTestFile` is healer-only.
 *
 * Each tool module exports BOTH the AI-SDK-shaped tool object
 * (`xxxTool`, used through `callLlm`) AND a back-compat factory
 * (`getXxxTool()`, returning the legacy ChatCompletionTool shape used
 * by `AgentRunner`). The two coexist until `AgentRunner` takes AI-SDK
 * tools. The `xxxInputSchema` zod schemas + their
 * inferred `XxxInput` types live alongside, ready to type call-site
 * `result.toolCalls[0].args` reads.
 */
export {
  plannerDoneTool,
  plannerDoneInputSchema,
  getPlannerDoneTool,
  planUnreadableMessage,
  type PlannerDoneInput,
} from './done.planner.js'
export {
  generatorDoneTool,
  generatorDoneInputSchema,
  generatorLearningSchema,
  getGeneratorDoneTool,
  type GeneratorDoneInput,
  type GeneratorLearning,
} from './done.generator.js'
export {
  analyzerDoneTool,
  analyzerDoneInputSchema,
  analyzerHintSchema,
  getAnalyzerDoneTool,
  type AnalyzerDoneInput,
  type AnalyzerHint,
} from './done.analyzer.js'
export {
  healerDoneTool,
  healerDoneInputSchema,
  getHealerDoneTool,
  type HealerDoneInput,
} from './done.healer.js'
export {
  editTestFileTool,
  editTestFileInputSchema,
  getEditTestFileTool,
  type EditTestFileInput,
} from './editTestFile.js'
export {
  getMakeSampleFileTool,
  handleMakeSampleFile,
  generateSampleFile,
  SAMPLE_FILE_TYPES,
  type SampleFileType,
  type SampleFile,
} from './sampleFile.js'
export {
  getAddTestDataFieldTool,
  handleAddTestDataField,
  ADD_TEST_DATA_FIELD_TOOL,
} from './addTestDataField.js'
export {
  getReadTestMailboxTool,
  handleReadTestMailbox,
  mailboxSince,
  mailboxToolForRun,
  READ_TEST_MAILBOX_TOOL,
  READ_TEST_MAILBOX_WAIT_MS,
  type MailboxToolContext,
} from './readTestMailbox.js'
export {
  fillLoginStepTool,
  fillLoginStepInputSchema,
  getFillLoginStepTool,
  handleFillLoginStep,
  type FillLoginStepInput,
  type HandleFillLoginStepParams,
} from './fillLoginStep.js'
export {
  getFillFromTestDataTool,
  handleFillFromTestData,
  FILL_FROM_TEST_DATA_TOOL,
} from './fillFromTestData.js'
export {
  logoutTool,
  logoutInputSchema,
  getLogoutTool,
  handleLogout,
  type LogoutInput,
  type HandleLogoutParams,
} from './logout.js'
export {
  matchLibraryFixtureTool,
  matchLibraryFixtureInputSchema,
  getMatchLibraryFixtureTool,
  handleMatchLibraryFixture,
  type MatchLibraryFixtureInput,
  type HandleMatchLibraryFixtureParams,
} from './matchLibraryFixture.js'
export {
  REPORT_APP_UNAVAILABLE_TOOL,
  APP_UNAVAILABLE_RULE,
  PAGE_SHOWS_MAX_CHARS,
  getReportAppUnavailableTool,
  cleanPageShows,
  appUnavailableForRun,
  AppUnavailableError,
} from './reportAppUnavailable.js'
export {
  signInResolverTool,
  signInResolverInputSchema,
  getSignInResolverTool,
  handleSignInResolver,
  type SignInResolverInput,
  type SignInResolverParams,
  type SignInResolverResult,
} from './signInResolver.js'
export {
  updatePlanTool,
  updatePlanInputSchema,
  generatorUpdatePlanInputSchema,
  generatorUpdatePlanInputSchemaFor,
  getUpdatePlanTool,
  type UpdatePlanInput,
} from './updatePlan.js'

import { getFillLoginStepTool, handleFillLoginStep } from './fillLoginStep.js'
import type { FillLoginStepResult } from '@server/infrastructure/auth/index.js'
import { getLogoutTool, handleLogout } from './logout.js'
import { getMatchLibraryFixtureTool, handleMatchLibraryFixture } from './matchLibraryFixture.js'
import { getSignInResolverTool, handleSignInResolver } from './signInResolver.js'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'
import type { RunLog } from '@server/application/pipeline/runLogLines.js'

/** Tool schemas for the auth surface (fill_login_step + logout +
 * match_library_fixture + sign_in_resolver). Spread into an agent's
 * `additionalTools` to expose all auth-related tools at once. */
export function getAuthTools() {
  return [getFillLoginStepTool(), getLogoutTool(), getMatchLibraryFixtureTool(), getSignInResolverTool()]
}

export interface AuthDispatchContext {
  variantId: string
  mcpClient: PlaywrightMcpClient
  /** Application + run scope, required by match_library_fixture for
   * the copy-on-select path. The other auth tools don't need them so
   * they're optional. workspaceId travels with applicationId/runId
   * since the same write path needs all three to land a TestCase /
   * TestScript. */
  workspaceId?: string
  applicationId?: string
  runId?: string
  runDir?: string
  log?: RunLog
  /** Forwarded to `fill_login_step` so the planner can accumulate
   * a replayable `signInWalk` per role. Only the planner supplies it. */
  onWalkCaptured?: (role: string, result: FillLoginStepResult) => void
  /** Forwarded to `fill_login_step` and to `sign_in_resolver`'s saved-login
   * replay: called when the app turns a role's saved login down, so the
   * planner can stop. Only the planner supplies it. */
  onLoginRefused?: (role: string, refusalText: string) => void
}

/** Dispatcher counterpart to getAuthTools. Returns the JSON tool result
 * if the call is one of the auth tools; returns null otherwise so the
 * agent's handler can fall through to its own tool dispatch. */
export async function dispatchAuthTool(
  name: string,
  args: Record<string, unknown>,
  ctx: AuthDispatchContext,
): Promise<string | null> {
  if (name === 'fill_login_step') return handleFillLoginStep({ args, variantId: ctx.variantId, mcpClient: ctx.mcpClient, onWalkCaptured: ctx.onWalkCaptured, onLoginRefused: ctx.onLoginRefused })
  if (name === 'logout') return handleLogout({ mcpClient: ctx.mcpClient })
  if (name === 'sign_in_resolver') return handleSignInResolver({ args, variantId: ctx.variantId, workspaceId: ctx.workspaceId, mcpClient: ctx.mcpClient, log: ctx.log, onLoginRefused: ctx.onLoginRefused })
  if (name === 'match_library_fixture') {
    if (!ctx.workspaceId || !ctx.applicationId || !ctx.runId || !ctx.log) {
      return JSON.stringify({
        matched: false,
        reason: 'match_library_fixture is only available in the planner context (needs workspaceId/applicationId/runId/log).',
      })
    }
    return handleMatchLibraryFixture({
      args,
      workspaceId: ctx.workspaceId,
      applicationId: ctx.applicationId,
      variantId: ctx.variantId,
      runId: ctx.runId,
      runDir: ctx.runDir,
      log: ctx.log,
    })
  }
  return null
}
