/**
 * Shared types across the monorepo.
 *
 * Types live in their current homes (apps/frontend/src/types/ and
 * apps/server/src/db/models/) until a real duplication or sync pain point
 * forces lifting them here. The operator run wire contract is the
 * first such case: it's shared between the server's operator run routes
 * and a standalone client, which has no other way to stay in sync
 * with the server's request/response shapes.
 */

export type {
  OverridableAgent,
  RunLaunchRequest,
  RunLaunchResponse,
  OperatorRunResultView,
} from './operatorRuns.js'

// Run timeout defaults — the second such case. The template
// dialogs always send a timeout on save, so the number the UI picks IS
// the default for operator-created templates; keeping a separate copy
// there made the frontend disagree with the server's schema default.
export {
  ACTION_TIMEOUT_FLOOR_MS,
  browserStepLimitProblem,
  DEFAULT_BROWSER_STEP_TIMEOUT_MS,
  DEFAULT_INTER_TEST_DELAY_MS,
  DEFAULT_PLAYWRIGHT_TIMEOUT_MS,
  DEFAULT_SLOW_MOTION_MS,
  effectiveBrowserStepTimeoutMs,
  FIXTURE_TIMEOUT_FLOOR_MS,
  MIN_BROWSER_STEP_TIMEOUT_MS,
  resolveFixturesTimeoutMs,
  SHIPPED_DEFAULT_TIMEOUTS_MS,
} from './runTimeouts.js'

// A saved login's role names: splitting the role box, and cleaning names,
// so the Credentials screen's labels and the server's save never disagree.
export { cleanRoleNames, parseRoleList, foldRoleName, describeSavedLogin, duplicateRoleMessage, loginUseWording } from './roleList.js'

// Which kind of test a row is (sign-in step or not), so the test detail
// screen labels a fixture by the same rule the server saves and heals it by.
export { isSignInStep } from './testCaseKinds.js'

// The Run budgets page's names, so the planner's out-of-steps advice names
// the page and field the screen actually shows.
export { GENERATOR_STEPS_PER_SCRIPT_LABEL, HEALER_STEPS_PER_HEAL_LABEL, PLANNER_STEPS_PER_TEST_LABEL, RUN_BUDGETS_PAGE_NAME } from './runBudgets.js'

// The issue list's search rules and its busy message, so the words the
// screen highlights are the words the server searched.
export {
  MAX_SEARCH_WORDS,
  issueKeySearched,
  issueNumberSearched,
  searchWordsOf,
  trackerBusyMessage,
} from './issueSearch.js'

// Whether a finished run failed: failed tests or a failed setup step. The
// CI status, the run alerts and the run's badges all read it, and the
// alerts and the run's card share the one sentence for a failed setup step.
export { runSummaryHasFailure, setupFailedSentence, generationFailedSentence, type RunSummaryFailures } from './runSummary.js'

// The reasons saved on a run the connection limit failed: the server
// saves them and the run page shows them without "didn't finish".
export { CONNECTION_LIMIT_REASON, CONNECTION_LIMIT_UNCHECKED_REASON, reasonIsForAFinishedRun } from './runErrorReasons.js'

// A list of names as a sentence says it, for the screens and the server's
// block reasons alike.
export { listInWords, secondsInWords } from './words.js'

// The DNS record that proves a single sign-on domain: the server passes
// the prefix to its sign-on plugin, and the screen shows the name built
// from it, so the record an admin publishes is the one the plugin checks.
export { SSO_DOMAIN_RECORD_PREFIX, ssoDomainRecordLabel, ssoDomainRecordName } from './ssoDomainRecord.js'

// OttoCloud's model recommendations: the address, the reply reader and the
// order of picks for one agent, so Show recommendations and the setup
// wizard ask and read the same way.
export {
  candidatesFor,
  cleanRecommendations,
  keyRecommendationsPath,
  recommendationsFromBody,
  type ModelRecommendation,
  type RecommendationBasis,
} from './modelRecommendations.js'

// The run log's stage and result words: the server writes them on each
// line and the run log screen filters on them.
export { RUN_LOG_STAGES, RUN_LOG_RESULTS, runLogWordsOfOldLine } from './runLogWords.js'
export type { RunLogStage, RunLogResult, RunLogTestRef, RunLogWords } from './runLogWords.js'
