/**
 * Planner agent — discovers pages and creates test cases via MCP browser.
 * Input: MCP client + app context. Output: persisted test cases.
 */
import { countSaid, logRunLine, planDoneParts, planEndedEarlyParts, planStartedParts, type RunLog } from '@server/application/pipeline/runLogLines.js'
import { AgentRunner, BrowserStepTooSlowError, type AgentResult, type LogLevel } from './agentRunner.js'
import { trimMcpCatalog } from './mcp/catalogTrimmer.js'
import { stampPromptOnSpan } from './prompts/promptComposer.js'
import { PlaywrightMcpClient, BROWSER_TO_PROJECT_NAME } from '@server/infrastructure/playwright/index.js'
import {
  buildPlannerSystemPrompt,
  buildPlannerUserPrompt,
} from './prompts/planner.js'
import { getPlannerDoneTool, appUnavailableForRun, REPORT_APP_UNAVAILABLE_TOOL, planUnreadableMessage, getAuthTools, dispatchAuthTool, mailboxSince, mailboxToolForRun, READ_TEST_MAILBOX_TOOL, getFillFromTestDataTool, handleFillFromTestData, FILL_FROM_TEST_DATA_TOOL } from '@server/application/mcp/tools/index.js'
import type { KeptSavedTest, SavedProvider } from '@server/domain/testPlans/checks/linkChecks.js'
import { findWeakRequestChecks } from '@server/domain/testPlans/checks/stepChecks.js'
import { keptTestOfProposed, keptTestOfSaved, keptTestProblems, keptTestProblemsMessage, inProposedSteps, sourceChecksOf, withKeptChecks, checkTestSteps, planCheckKindsSaid, planNotSavedMessage, refusalBudget, type KeptSources, type KeptTest, type PlanCheckContext, type PlanCheckKind } from '@server/application/scriptProcessing/index.js'
import { getMailbox } from '@server/application/mailboxes/index.js'
import { getCredentials } from '@server/domain/credentials/index.js'
import { formPathLogLines, loadPickedSetsForRun, maxFormPathTests, maxPlannerTestDataColumns, pickedSetsForPrompt } from './pickedTestDataSets.js'
import { deriveFreshToken } from '@server/application/runs/freshValue.js'
import { getFixturePlans } from '@server/application/fixtures/service.js'
import type { LoginWallObserver } from '@server/application/fixtures/loginWallObserver.js'
import {
  shredPlan,
  savedRoleAndType,
  partitionPlannerOutputForDispatch,
  partitionBySemanticSimilarity,
  resolveSemanticDedupEnabled,
  resolveSemanticDedupThreshold,
  topCoverageMatch,
  buildSemanticDedupSummary,
  tryEmbedTestCase,
  testCaseRepo,
  fieldDescriptorsOf,
  type SemanticDedupRunSummary,
  type DedupAdjudicator,
  type ShreddedTestCase,
} from '@server/domain/testCases/index.js'
import {
  loadRetrievalNameMapForRun,
  normalizeName,
  resolveCandidateLink,
} from '@server/application/candidateTests/inferCandidateId.js'
import * as candidateTestRepo from '@server/domain/candidateTests/candidateTestRepository.js'
// State-fixture-to-state-fixture cycle detection
// runs at plan-time before any state-fixture row is committed.
import { detectCycles as detectStateFixtureCycles, chainOrder, linkLabels, requiredOwnCopies } from '@server/domain/testCases/stateFixtureGraph.js'
import { providesState, isPrerequisiteTest } from '@server/domain/testCases/caseRepository.js'
import { isValidStateId } from '@server/domain/testCases/stateId.js'
import { appAddressesOf, runAppAddress, stepsWithFullAddresses } from '@server/domain/testCases/appAddress.js'
// Provenance threading per resolved binding.
import type { StateRequiresProvenance } from '@server/domain/testCases/dispatcher.js'
import { TestPlanRepository, parsePlanFromToolResult, readPlan } from '@server/domain/testPlans/index.js'
import type { PlaywrightPlan, PlaywrightPlanTest } from '@server/domain/testPlans/types.js'
import type { TestCaseRow, ISignInWalk } from '@server/db/models/TestCase.js'
import type { FillLoginStepResult } from '@server/infrastructure/auth/index.js'
import type { IScanResult } from '@server/domain/variants/index.js'
import type { AgentContext } from './types.js'
import { endAndRecordAgentSpan } from '@server/application/agents/agentSpanClose.js'
import { getProvider } from '@server/infrastructure/observability/index.js'
import { context as otelContext } from '@opentelemetry/api'
import { describePlannerBudget, outOfStepsSentence, prerequisiteRoomWords, resolvePlannerBudget, type PlannerBudget } from '@server/application/budgets/index.js'
import { resolveAgentConfig } from './resolveAgentConfig.js'
import {
  checkAgentModelCapabilities,
  capabilityBlockedMessage,
  capabilityOverrideInUseMessage,
} from './agentCapabilityRequirements.js'
import { resolveInputClassesCap, resolveDedupJudgeEnabled } from '@server/db/models/AppSettings.js'
import { buildDedupAdjudicator } from './dedupJudge.js'
import { clampTestsPerRun } from '@server/application/budgets/resolver.js'
import { entitlement } from '@server/application/entitlement/index.js'
import { PLANNER_STEPS_PER_TEST_LABEL } from '@ottotester/shared-types'


/** Tools the planner needs from the MCP catalog. Mirrors the allowlist
 * in Playwright's native planner agent
 * (`packages/playwright/src/agents/playwright-test-planner.agent.md`),
 * plus `planner_setup_page` for the seed-page bootstrap. The
 * MCP catalog otherwise exposes 80+ tools — generator_*, edit_test_file,
 * and various browser_* tools Playwright deliberately omits from the
 * planner agent (browser_install, browser_resize, browser_read_log, etc).
 * Trimming to this set saves attention surface and tokens-per-iteration
 * without losing planning capability.
 *
 * NOT in this set, but still available to the planner via AgentRunner's
 * `additionalTools` parameter: `done`, `fill_login_step`,
 * `sign_in_resolver`, `match_library_fixture`, `logout`. Those come through a separate path
 * and aren't affected by `mcpClient.excludeTools()`.
 *
 * Exported for the sign-in guard's tests, which check that every tool the
 * guard blocks (`LOGIN_FILL_TOOLS`) is one of these. */
export const PLANNER_MCP_ALLOWLIST: ReadonlySet<string> = new Set([
  'planner_setup_page',
  'browser_click',
  'browser_close',
  'browser_console_messages',
  'browser_drag',
  'browser_evaluate',
  'browser_file_upload',
  'browser_handle_dialog',
  'browser_hover',
  'browser_navigate',
  'browser_navigate_back',
  'browser_network_requests',
  'browser_press_key',
  'browser_run_code_unsafe',
  'browser_select_option',
  'browser_snapshot',
  'browser_type',
  'browser_wait_for',
])

const planRepo = new TestPlanRepository()

/**
 * Fold one captured login wall into a role's running `signInWalk`.
 * Pure: returns the next walk (never mutates `current`). The first wall
 * seeds `loginUrl`; every wall appends a `step` (multi-page logins → many
 * steps); the latest wall's resulting `url` becomes `reachedUrl` (the
 * replay success oracle). Returns `current` unchanged when the
 * result carries no captured walk. Exported for unit testing. */
export function appendSignInWall(
  current: ISignInWalk | undefined,
  result: FillLoginStepResult,
): ISignInWalk | undefined {
  const walk = result.walk
  if (!walk) return current
  const step = {
    selectors: { ...walk.selectors },
    ...(walk.submit ? { submit: walk.submit } : {}),
  }
  if (current) {
    return {
      ...current,
      ...(result.url ? { reachedUrl: result.url } : {}),
      steps: [...current.steps, step],
    }
  }
  return {
    loginUrl: walk.loginUrl,
    ...(result.url ? { reachedUrl: result.url } : {}),
    steps: [step],
  }
}

/**
 * Is there nothing left to plan?
 *
 * True when the operator asked for specific tests, NONE of them survived
 * validation, and no free-text prompt remains to plan from instead. Planning
 * anyway still spends exploration budget on generic prompt and context work —
 * the waste the pick-time guard exists to remove.
 *
 * "None survived" is deliberately reason-agnostic: already covered, archived,
 * not found, or belonging to another workspace all leave nothing to plan. Each
 * skip logs its own specific reason as it happens, so this decision does not
 * need to re-derive one.
 *
 * Deliberately narrow: a run that never had picks (pure free-text) is not
 * affected, and a run whose picks were all skipped but which also carries
 * instructions proceeds on those instructions as before.
 *
 * Pure + exported so the URL of this decision is testable without mounting
 * the whole planner phase.
 */
/**
 * The planning call failed at the AI supplier, so the run cannot go on.
 *
 * The message is the plain sentence the run saves as its reason and the run
 * page shows. Its own type so the orchestrator can tell it from a crash,
 * which keeps its technical message out of that sentence.
 */
export class PlanningFailedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanningFailedError'
  }
}

/**
 * The failure that ends a run, for a planner result that cannot produce a
 * plan: the AI supplier refused or never answered the call, the model kept
 * sending tool calls that could not be read, or the planner used every
 * step it had. Null when the planner should end with an empty plan
 * (canceled). A browser action that ran over is not here: it needs the
 * client's limit to name it, and `runPlannerPhase` throws
 * `BrowserStepTooSlowError` for it first. The step-limit case needs
 * the run's budget to name it. Exported for its test.
 */
/** The run's reason when the AI supplier refuses the planning call. */
export const PLANNING_CALL_REFUSED = "The AI supplier refused the planning call. Check the planner's model under Global Admin > AI Models, then run it again."

export function planningFailureOf(
  result: Pick<AgentResult, 'failure' | 'error'> & Partial<Pick<AgentResult, 'stopReason'>>,
  budget?: Pick<PlannerBudget, 'steps' | 'perTest' | 'tests' | 'prerequisiteRoom'>,
  canChangeBudgets = false,
): PlanningFailedError | null {
  if (result.failure === 'supplierRefused') {
    // Fixed: the supplier's own text is only in the run's debug lines.
    return new PlanningFailedError(PLANNING_CALL_REFUSED)
  }
  // The runner's own words: they say whether the model kept hitting the
  // output limit or the supplier went quiet, and blaming the supplier
  // here would undo that.
  if (result.failure === 'supplierTimeout') {
    return new PlanningFailedError(result.error || 'The AI supplier did not answer the planning call in time.')
  }
  // The model's fault, not the supplier's: the reason already says what
  // happened in fixed words, so it is not dressed as a refusal.
  if (result.failure === 'malformedToolCall') {
    return new PlanningFailedError(`Planning stopped: ${result.error || 'the model sent tool calls that could not be read.'}`)
  }
  if (result.stopReason === 'max_iterations' && budget) return plannerOutOfStepsFailure(budget, canChangeBudgets)
  return null
}

/**
 * The failure that ends a run when the planner used every step it had
 * without a plan the run can read. Names the limit this run resolved (how
 * that total is worked out lives in the budgets module) and what a tester
 * can change. The Run budgets page is named only when the org's plan
 * includes it: the page is hidden otherwise, and advice to open a page
 * nobody can find is worse than none. The page and field names come from
 * the shared package the page itself reads, so a rename moves both.
 * Exported for its test.
 */
export function plannerOutOfStepsFailure(
  budget: Pick<PlannerBudget, 'steps' | 'perTest' | 'tests' | 'prerequisiteRoom'>,
  canChangeBudgets: boolean,
): PlanningFailedError {
  const tests = `${budget.tests} ${budget.tests === 1 ? 'test' : 'tests'}`
  // A limit with room for prerequisite tests names it, so "300 steps for
  // 3 tests" doesn't read as a mistake (ADR 0041).
  const room = prerequisiteRoomWords(budget)
  return new PlanningFailedError(outOfStepsSentence({
    agent: 'planner',
    steps: budget.steps,
    before: 'finished its plan',
    label: PLANNER_STEPS_PER_TEST_LABEL,
    detail: `That is ${budget.perTest} per test for ${tests}${room}.`,
    alternative: canChangeBudgets ? 'Ask for fewer tests' : 'Ask for fewer tests in the run',
    canChangeBudgets,
  }))
}

/**
 * Whether this org can change its own run budgets, for the out-of-steps
 * advice. Asked only once the planner has run out of steps, so a run that
 * finishes never pays for the check. Any failure to answer counts as no:
 * the advice without the page is right for every org, the advice with it
 * only for some.
 */
async function canChangeRunBudgets(orgId: string): Promise<boolean> {
  try {
    await entitlement().requireFeature(orgId, 'runBudgets.configure')
    return true
  } catch {
    return false
  }
}

/** The failure that ends a run when the planner sent a plan, before its
 * last step, that the run cannot read. The `done` handler reads with the
 * same rule and sends such a plan back to the planner, so this is a guard
 * for the two ever disagreeing. Exported for its test. */
export function plannerPlanUnreadableFailure(): PlanningFailedError {
  return new PlanningFailedError(
    "The planner's plan could not be read, so no tests were made. Try the run again.",
  )
}

/**
 * The planned tests with their Provides and Requires labels taken off, for
 * a template with "Automatically plan prerequisite tests" cleared (ADR
 * 0041). The save step's own check, after `done`'s: a plan sent as plain
 * text on the last step never reaches `done`. Each test keeps its steps,
 * so the run keeps its planning.
 *
 * A data setup step (a setup step with a Provides label) is left out
 * instead. It exists only to provide its label, and without one the save
 * would read it as the sign-in step for its role and write over that step.
 * One warning names every test changed, so the tester can see why a test
 * that needed data first may now fail.
 */
function withoutPrerequisiteLabels(
  cases: ShreddedTestCase[],
  log: RunLog,
): ShreddedTestCase[] {
  const unlabelled: string[] = []
  const setupSteps: string[] = []
  const kept: ShreddedTestCase[] = []
  for (const tc of cases) {
    if (tc.type === 'fixture' && tc.stateId) {
      setupSteps.push(tc.name)
      continue
    }
    // A value handed on between tests needs a chain too: a field that takes
    // one keeps its key and gets a column of its own, and one this test
    // would hand on is dropped.
    const handsValues = (tc.plannedDataFields ?? []).some(f => f.from || f.source === 'handOn')
    if (!tc.stateId && !tc.stateRequires?.length && !handsValues && !tc.ownCopies?.length) {
      kept.push(tc)
      continue
    }
    unlabelled.push(tc.name)
    const copy = { ...tc }
    delete copy.stateId
    delete copy.stateRequires
    delete copy.stateRequiresProvenance
    delete copy.ownCopies
    if (handsValues) {
      copy.plannedDataFields = tc.plannedDataFields!
        .filter(f => f.source !== 'handOn')
        .map(({ from: _from, ...field }) => field)
    }
    kept.push(copy)
  }
  const names = (list: string[]) => list.map(n => `"${n}"`).join(', ')
  const changes: string[] = []
  if (unlabelled.length > 0) changes.push(`the Provides and Requires labels, any own copies, and any values handed on between tests, were taken off ${names(unlabelled)}`)
  if (setupSteps.length > 0) {
    changes.push(`the data setup ${setupSteps.length === 1 ? 'step' : 'steps'} ${names(setupSteps)} ${setupSteps.length === 1 ? 'was' : 'were'} left out`)
  }
  if (changes.length > 0) {
    logRunLine(log, 'warn', { stage: 'plan', result: 'done', said: [`prerequisite tests are off for this template, so ${changes.join(', and ')} before saving`, 'each test sets up the data it needs in its own steps'] })
  }
  return kept
}

/**
 * The failure that ends a run when the app under test turned a role's saved
 * login down during planning. Planning past it would plan tests without ever
 * seeing the signed-in app, and every later step would retry the same wrong
 * password. The message names the role, quotes what the app said (already
 * cleaned by the sign-in tool), and says where to fix it. Exported for its
 * test.
 */
export function loginRefusedFailure(role: string, refusalText: string): PlanningFailedError {
  const said = refusalText.replace(/[\s.!]+$/, '')
  return new PlanningFailedError(
    `The app refused the saved login for the "${role}" role` +
      (said ? `. It said: "${said}"` : '') +
      '. Check that role on the Credentials tab of Test Data, then run again.',
  )
}

export function shouldSkipPlanningEntirely(input: {
  pickedCount: number
  survivingCount: number
  aiInstructions?: string
  additionalInstructions?: string
}): boolean {
  const { pickedCount, survivingCount, aiInstructions, additionalInstructions } = input
  if (pickedCount === 0 || survivingCount > 0) return false
  return !(aiInstructions?.trim() || additionalInstructions?.trim())
}

/**
 * Does this variant already have a test for this candidate?
 *
 * Three predicates, cheapest and most certain first. Each one that fires is
 * a reason NOT to spend planner budget re-planning something already covered.
 *
 *   1. The source link. `TestCase.candidateTestId` records which candidate a
 *      test was realized from, so this is exact rather than inferred — and it
 *      keeps working after either side is renamed, which name matching cannot.
 *   2. Exact name, for rows created before that link was stamped.
 *   3. Stored-vector cosine via `topCoverageMatch` — the cosine-only sibling
 *      built for the candidate picker. Both candidates and test cases
 *      carry vectors, so this costs no embedding call. A match at/above the
 *      threshold escalates to the same LLM judge the post-planner pass uses;
 *      only a `same` verdict skips.
 *
 * NOT routed through `partitionBySemanticSimilarity`: that embeds each case
 * from `{name, description, mcpSteps}`, and a candidate's steps are
 * `CandidateTestStep[]` — a different shape. Passing candidates through it
 * would compile while silently dropping their step text from the comparison,
 * asymmetric against a corpus embedded from full test-case text. That is a
 * change to the rule, not the type.
 *
 * Fails OPEN everywhere: no vector, a model mismatch, a `different` or
 * `uncertain` verdict, or a judge error all return null and keep the
 * candidate. A wrongly-kept candidate costs one planning pass; a wrongly-
 * skipped one costs coverage the operator explicitly asked for.
 *
 * Whether the existing test PASSES is deliberately not a factor. A test
 * existing is reason enough not to plan a duplicate; a broken one is fixed by
 * running or healing it, not by planning a second test beside it.
 *
 * A candidate made from a team's existing test (`sourceTest`) stops at the
 * first predicate. Every one of those tests is to be migrated, so one with
 * the name of a test the variant already has, or one that reads like it, is
 * still planned; only a test linked to it covers it. Its name is unique
 * among the app's proposed tests (`uniqueSourceTestName`), so a same-name
 * test was made from something else.
 */
export async function findExistingCoverage(
  candidate: {
    _id: string
    name: string
    description?: string
    vector?: number[]
    embeddingModel?: string
    embeddingDimensions?: number
    sourceTest?: unknown
  },
  existingCases: TestCaseRow[],
  /** Built once by the caller (it closes over the run's model, usage sink
   * and trace). `undefined` when the judge is switched off, in which case a
   * cosine match alone never skips. */
  adjudicate: DedupAdjudicator | undefined,
): Promise<{ name: string; detail: string } | null> {
  // Fixtures are deduped by role elsewhere; only regular cases can cover a
  // candidate.
  const regular = existingCases.filter(tc => tc.type !== 'fixture')

  const linked = regular.find(tc => tc.candidateTestId === candidate._id)
  if (linked) return { name: linked.name, detail: '' }

  if (candidate.sourceTest) return null

  const sameName = regular.find(tc => tc.name === candidate.name)
  if (sameName) return { name: sameName.name, detail: '' }

  if (!resolveSemanticDedupEnabled()) return null

  const match = topCoverageMatch({
    vector: candidate.vector,
    embeddingModel: candidate.embeddingModel,
    embeddingDimensions: candidate.embeddingDimensions,
    existingCases: regular.map(dedupCorpusRow),
    threshold: resolveSemanticDedupThreshold(),
  })
  if (!match) return null

  // Above the similarity threshold is a strong signal, not a verdict — the
  // judge exists because no threshold separates "same scenario" from "same
  // area, different scenario". Without a judge configured, a cosine match
  // alone does NOT skip: silently discarding an explicitly-picked candidate
  // on a score is exactly the over-suppression the judge was added to stop.
  if (!adjudicate) return null

  const verdict = await adjudicate({
    newCase: { name: candidate.name, description: candidate.description },
    existingName: match.name,
    score: match.score,
  })
  if (!verdict || verdict.verdict !== 'same') return null
  return { name: match.name, detail: `, ${match.score.toFixed(2)} similar` }
}

/** A plan's tests in the order the save step saves them: every test with
 * a Provides label before the tests that require it, chains in chain
 * order, and the rest after, each group in plan order. Saving in this
 * order is what lets a Requires resolve to a provider from the same plan.
 * Exported for test.
 *
 * A loop, which the `done` check refuses, keeps the providers in plan
 * order instead of throwing; their links then resolve to saved rows, or
 * block the test. */
export function providersFirst<T extends { stateId?: string; stateRequires?: string[] }>(cases: readonly T[]): T[] {
  return [
    ...chainOrder(cases.filter(providesState), tc => tc.stateId!, tc => tc.stateRequires),
    ...cases.filter(tc => !providesState(tc)),
  ]
}

/** A saved test as the shared near-duplicate check reads it. The one
 * mapping, used by the coverage check on explicit picks, the `done` check
 * on new prerequisite tests, and the save step. */
function dedupCorpusRow(tc: Pick<TestCaseRow, '_id' | 'name' | 'vector' | 'embeddingModel' | 'embeddingDimensions'>) {
  return {
    _id: tc._id,
    name: tc.name,
    vector: tc.vector,
    embeddingModel: tc.embeddingModel,
    embeddingDimensions: tc.embeddingDimensions,
  }
}

/**
 * New prerequisite tests that the shared near-duplicate check judges the
 * same as a test the variant already has, as one message the planner can
 * act on, or null (ADR 0041). Run by the `done` handler after
 * `planLinkProblems`, so a second test that makes a state an existing test
 * already makes goes back to the planner, even when its label is different
 * text (`worker:exists` beside `employee:exists`).
 *
 * The check is `partitionBySemanticSimilarity`, the one the save step,
 * proposed tests and hints use, with the caller's threshold and judge. It
 * compares each new test with a Provides label against the variant's saved
 * normal tests, saved setup steps that have a label, and the plan's other
 * new labeled tests. A saved test sent again under its exact name is not
 * new, so it is left out. Only a `same` verdict sends the plan back: with
 * no judge, no vector or no verdict, the label is checked by its exact text
 * only, as `planLinkProblems` does. Exported for test.
 */
export async function planNearDuplicateProblems(input: {
  cases: readonly ShreddedTestCase[]
  existingCases: readonly TestCaseRow[]
  keptNames: ReadonlySet<string>
  threshold: number
  resolveVector: Parameters<typeof partitionBySemanticSimilarity<ShreddedTestCase>>[0]['resolveVector']
  adjudicate: DedupAdjudicator | undefined
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}): Promise<string | null> {
  const { cases, existingCases, keptNames, threshold, resolveVector, adjudicate, log } = input
  if (!adjudicate) return null
  const newLabelled = cases.filter(tc =>
    isPrerequisiteTest(tc) && isValidStateId(tc.stateId) && !keptNames.has(tc.name))
  if (newLabelled.length === 0) return null
  const corpus = existingCases.filter(tc => tc.type !== 'fixture' || !!tc.stateId)
  const { suppressed } = await partitionBySemanticSimilarity({
    newCases: [...newLabelled],
    existingCases: corpus.map(dedupCorpusRow),
    threshold,
    resolveVector,
    adjudicate,
    log,
  })
  const same = suppressed.filter(s => s.mode === 'judge')
  if (same.length === 0) return null
  const savedByName = new Map(corpus.map(tc => [tc.name, tc]))
  const newByName = new Map(newLabelled.map(tc => [tc.name, tc]))
  const lines = same.map(({ case: tc, matchName }) => {
    const saved = savedByName.get(matchName)
    if (saved?.stateId) {
      const kind = saved.type === 'fixture' ? 'setup step' : 'test'
      return `- "${tc.name}" looks like the saved ${kind} "${saved.name}", which already provides "${saved.stateId}". Require "${saved.stateId}" instead of planning another test for it.`
    }
    if (saved) {
      return `- "${tc.name}" looks like the saved test "${saved.name}". Send "${saved.name}" again under its exact name with the label "${tc.stateId}", instead of planning a second test.`
    }
    const other = newByName.get(matchName)
    return `- "${tc.name}" and "${matchName}" look like the same test, but provide different labels ("${tc.stateId}" and "${other?.stateId ?? '?'}"). Keep one, and have the tests that need it require its label.`
  })
  return planNotSavedMessage({ fix: 'These new prerequisite tests look like tests that already exist. Fix them', items: lines })
}

/** Whether semantic dedup leaves a planned test alone. Setup steps dedup
 * by role, not scenario. A test that provides a label is left alone too:
 * `done` already ran it through the same check (`planNearDuplicateProblems`)
 * and the plan passed with it in place, so dropping it as a near-duplicate
 * here would leave the tests that require it with nothing to link to. Moving its label onto the kept near-duplicate was rejected,
 * since it needs rules for clashing labels and changed links (ADR 0041).
 * Exported for test. */
export function skipsSemanticDedup(tc: { type?: string; stateId?: string }): boolean {
  return tc.type === 'fixture' || providesState(tc)
}

/** The roles a variant's saved sign-in steps sign in as. A setup step for
 * a state runs as a role too, but it makes that state; it doesn't sign a
 * test in, so it is left out. */
function signInRolesOf(fixtures: ReadonlyArray<{ role?: string | null; stateId?: unknown }>): string[] {
  return fixtures.flatMap(f => (f.role && !f.stateId ? [f.role] : []))
}

export async function runPlannerPhase(
  ctx: AgentContext,
  mcpClient: PlaywrightMcpClient,
  /** Login-wall observer. Optional so direct callers/tests can
   * omit it; when present, its login-form preconditions are wired into
   * the AgentRunner so the planner cannot hand-type a login on an
   * identity provider whose curated sign-in helper is installed. The
   * observer's `onNavigation` is wired separately at MCP-client creation
   * (the orchestrator), since that hook must be in place before the
   * client spawns. */
  loginWallObserver?: LoginWallObserver,
): Promise<{
  testCases: TestCaseRow[]
  variantId: string
  /** Raw plan + fixture-role context for the planner-stage auditor.
   * Undefined on the planner-failure / parse-failure /
   * resume-skip paths — the orchestrator gates the audit call on its
   * presence rather than auditing an empty plan. */
  auditInputs?: {
    plan: import('@server/domain/testPlans/types.js').PlaywrightPlan
    existingFixtureRoles: string[]
    /** The saved tests that provide a label, and the saved tests the plan
     * sends again, as the `done` check read them (ADR 0041), so the
     * grader checks the same links. Only the kept tests this plan names:
     * the rest don't change any link, and a big variant would otherwise
     * send every saved test's name into each grading call. */
    savedProviders: SavedProvider[]
    keptSavedTests: KeptSavedTest[]
    /** Every role of every login, which the save reads to tell a sign-in
     * step from a test, so the grader's counted tests read it too. */
    availableRoles: string[]
    /** The picks the planner was seeded with, after the tenancy and
     * lifecycle checks it runs on them, with their steps and outcomes: what
     * `done`'s opposite-outcome check compared the plan with. */
    pickedCandidates?: Array<{ name: string; description?: string; intent?: string; steps?: ReadonlyArray<{ perform?: string; expect: ReadonlyArray<{ description: string }> }> }>
  }
  /** Execution-context payload for the AgentExecution row.
   * Captured at the agent's own scope (model + temperature + prompt
   * metadata + iterations + application context) so the orchestrator
   * can call `recordAgentExecution` after the agent returns. Defined
   * whenever the agent actually ran (i.e. even on planner-failure
   * paths, because the agent EXECUTED — the row records execution,
   * not outcome). */
  executionRecord?: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload
  /** Dedup judge outcome + per-suppression records for this run.
   * The orchestrator stamps it on the run doc (feeds the run-detail
   * "Skipped as duplicates" card + the RunMetrics counters). Undefined when
   * dedup didn't run (off, or no new cases). */
  semanticDedup?: SemanticDedupRunSummary
}> {
  const { request, progress, log, runDir } = ctx

  // Agent span (two-level phase→agent hierarchy).
  // The orchestrator opens the level-1 `phase:planning` OTel span and
  // wraps the planner call in `context.with(planningCtx, ...)`, so
  // `startAgentSpan` here automatically picks up `phase:planning` as
  // the active OTel parent. No explicit parent threading
  // needed.
  //
  // Body runs inside `context.with(agentCtx, ...)` so AI SDK
  // iteration spans (emitted by `AgentRunner.run`'s `generateText`
  // calls, through the AI SDK's registered telemetry) inherit `agentSpan`
  // as their OTel parent and nest correctly in the run's trace — eliminating
  // the trace-root-sibling duplication the Langfuse-SDK emission path
  // produced. The span is closed in `finally` so early-return paths
  // still record an observation; `agentSuccess` defaults to false.
  const agentStarted = getProvider().startAgentSpan({ agent: 'planner' })
  const { span: agentSpan, ctx: agentSpanCtx } = agentStarted
  let agentSuccess = false
  let agentIterations = 0
  let agentTestCaseCount = 0

 try {
  return await otelContext.with(agentSpanCtx, async () => {
  progress.phase = 'planning'
  progress.progress = 5
  ctx.onProgress(progress)

  logRunLine(log, 'info', planStartedParts())

  // Trim MCP catalog to what a planner actually needs.
  // Our `done` + auth tools come from `additionalTools` below
  // and are unaffected by this exclusion.
  trimMcpCatalog(mcpClient, PLANNER_MCP_ALLOWLIST, 'Planner', log)

  const variantId = (request.variant as any)?.id || `auto-${Buffer.from(request.variant.baseUrl).toString('base64').slice(0, 12)}`
  log('debug', `Looking for existing tests: appId=${request.applicationId}, variantId=${variantId}`)
  const existingPlan = await planRepo.find(request.applicationId, variantId)
  const existingCases = existingPlan
    ? await testCaseRepo.findByPlan(existingPlan._id)
    : []
  const existingNames = existingCases.map(tc => tc.name)
  if (existingNames.length > 0) {
    log('debug', `Found ${existingNames.length} existing test cases to avoid duplicating`)
  }

  // Run-history detection. Existing tests flagged
  // by the healer's fast-path classifier (`wasConsumed: true`) are
  // re-plan candidates: the planner should re-emit them with a
  // state fixture or per-run-unique data. The flag clears when the
  // re-emit lands (see the persistence pass below).
  const consumedPreconditionCases = existingCases
    .filter(tc => tc.wasConsumed === true && tc.type !== 'fixture')
    .map(tc => ({
      name: tc.name,
      // One made from a team's own test keeps its saved checks.
      ...(tc.keepsAllChecks
        ? { madeFromTeamTest: { steps: stepsWithFullAddresses(tc.mcpSteps ?? [], runAppAddress(request)), signsIn: Boolean(tc.role?.trim()) } }
        : {}),
      diagnosis: tc.wasConsumedDiagnosis ?? 'Precondition-consumed (no diagnosis recorded)',
      flaggedAt: tc.wasConsumedFlaggedAt ? new Date(tc.wasConsumedFlaggedAt).toISOString() : undefined,
    }))
  if (consumedPreconditionCases.length > 0) {
    log('debug',
      `Run-history signal: ${consumedPreconditionCases.length} test case(s) previously flagged ` +
      `as consumed-precondition by the healer — surfacing as re-plan candidates.`,
    )
  }

  // Thread the project name through the prompt builders so the
  // `planner_setup_page({ project })` call the LLM emits matches the
  // project the generated `playwright.config.ts` defines for this run.
  // Pre-fix the prompt hardcoded "Chromium" and Firefox / WebKit runs
  // errored at MCP setup with "Project Chromium not found".
  const projectName = BROWSER_TO_PROJECT_NAME[ctx.browserConfig.type]

  // Planner gets all three application-context fields; the summary
  // grounds it in WHAT the app exposes so it can plan against real
  // capabilities. Other agents skip summary by helper-level branching.
  // Async because the body is fetched from Mongo via
  // `promptRepo.getActive('planner.system')`. The repo
  // caches in-process so this is a single Map lookup after the first
  // call per process; the round-trip to Mongo only happens on cold
  // start or after a publish-bust / TTL expiry.
  //
  // The returned `ComposedPrompt` carries the version metadata
  // alongside the composed body. Stamp it on the agent span so a
  // Phoenix viewer can answer "which prompt version produced this
  // output" by reading the trace.
  const composedSystemPrompt = await buildPlannerSystemPrompt(
    {
      applicationSummary: ctx.applicationSummary,
      applicationDomain: ctx.applicationDomain,
      applicationUsageContext: ctx.applicationUsageContext,
    },
    projectName,
  )
  stampPromptOnSpan(agentSpan, composedSystemPrompt)
  const systemPrompt = composedSystemPrompt.body
  const scan = (request.variant as any).scan as IScanResult | undefined

  const credentials = await getCredentials(variantId)
  // The tester's picked Test Data Sets, loaded beside the credentials. Ones
  // that are gone or not this variant's drop out here, and the log says so.
  const pickedTestDataSets = await loadPickedSetsForRun(ctx.workspaceId, variantId, request.testDataSetIds, log)
  const pickedTestDataSetIds = new Set(pickedTestDataSets.map((s) => s._id))
  /** The picked Set a planned test reads, or undefined. A Set the run didn't
   * pick is dropped, and the test gets a Set OttoTester makes. */
  const chosenPickedSet = (
    tc: { name: string; chosenDataSetId?: string; plannedDataFields?: Array<{ opensWhen?: string }> },
  ): string | undefined => {
    // A test planned for one answer of a form reads its own Set, since the
    // picked Set's first row gives the main path's answer. '' clears a
    // picked Set an earlier plan of the same test saved.
    if (tc.plannedDataFields?.some((f) => f.opensWhen)) {
      if (tc.chosenDataSetId) logRunLine(log, 'warn', { stage: 'plan', result: 'done', test: tc.name, said: ['it is planned for one answer of a form, so it gets its own Test Data Set rather than the picked one'] })
      return ''
    }
    if (!tc.chosenDataSetId) return undefined
    if (pickedTestDataSetIds.has(tc.chosenDataSetId)) return tc.chosenDataSetId
    logRunLine(log, 'warn', { stage: 'plan', result: 'done', test: tc.name, said: ["it named a Test Data Set that wasn't picked for this run, so OttoTester makes a Set for it instead"] })
    return undefined
  }
  const pickedSetsShown = pickedSetsForPrompt(pickedTestDataSets, maxPlannerTestDataColumns())
  for (const s of pickedSetsShown) {
    if (s.hiddenColumns.length > 0) {
      logRunLine(log, 'info', { stage: 'plan', result: 'skipped', said: [`Test Data Set "${s.name}": ${s.hiddenColumns.length} of its ${s.columnCount} columns aren't shown to the planner, whose limit is ${maxPlannerTestDataColumns()}`] })
    }
    // A Set made from a form schema: the answers planned as extra tests,
    // and each one left out, with why, so coverage is never claimed for it.
    for (const line of formPathLogLines(s, maxFormPathTests())) logRunLine(log, 'info', { stage: 'plan', result: 'done', said: [line.trim().replace(/\.$/, '')] })
  }
  const existingFixtures = await getFixturePlans(variantId)
  // Every saved test or setup step with a Provides label, with the labels
  // its links point to. The prompt lists them so the planner requires an
  // existing prerequisite test instead of planning a second one, and the
  // `done` check counts them, so a loop or a second provider through a
  // saved test is refused too (ADR 0041).
  const savedProviders = await testCaseRepo.findProvidersForVariant(variantId)
  // A Create Tests template's "Automatically plan prerequisite tests"
  // (ADR 0041), as the run request carries it: `buildRunRequest` reads a
  // template saved without it as on. Off, the instructions say so, `done`
  // refuses Provides and Requires labels, the save takes any off, and the
  // step limit has no extra room. Saved chains still run in chain order:
  // run order doesn't read this.
  const planPrerequisiteTests = request.planPrerequisiteTests
  // Weak checks the person typed in the request ("Expect: the page loads").
  // With "Automatically replace weak checks" off, they are kept as written:
  // `done` records them instead of sending the plan back, the save marks
  // them `requested`, and the prompt says to keep them. On, none are, and
  // the planner replaces them as before.
  const requestedWeakChecks = request.replaceWeakChecks
    ? []
    : findWeakRequestChecks([request.aiInstructions, request.additionalInstructions])
  // The saved regular tests the name check below protects: a plan test with
  // one of these names is dropped and the saved test kept as it is (see the
  // dedup comment at the save step). Worked out here because the `done`
  // check needs it too: it counts the links those tests keep, not the ones
  // a re-sent copy carries, so it checks the chains that will be saved.
  const consumedNames = new Set(consumedPreconditionCases.map(c => c.name))
  const existingRegularNames = new Set(
    existingCases
      .filter(tc => tc.type !== 'fixture' && !consumedNames.has(tc.name))
      .map(tc => tc.name),
  )
  const labelByProviderId = new Map(savedProviders.map(p => [p._id, p.stateId]))
  // A used-up (consumed) test is re-planned instead: written over with the
  // Requires sent, its saved label kept. The check counts that shape too.
  const keptSavedTests = existingCases
    .filter(tc => tc.type !== 'fixture' && (existingRegularNames.has(tc.name) || consumedNames.has(tc.name)))
    .map(tc => ({
      name: tc.name,
      ...(tc.stateId ? { stateId: tc.stateId } : {}),
      requires: linkLabels(tc.dependencies, labelByProviderId),
      // The fields it keeps, which a new test's `from` can name (ADR 0041).
      fields: fieldDescriptorsOf(tc.plannedDataFields),
      // The own copies it keeps when the plan sends none.
      ...(tc.ownCopies?.length ? { ownCopies: tc.ownCopies } : {}),
      ...(consumedNames.has(tc.name) ? { replanned: true } : {}),
    }))

  // Defense in depth: the route handler rejects out-of-range values,
  // but if a caller bypasses it the planner still needs a sane floor
  // (1) and ceiling (hard cap) so the user prompt isn't built from
  // nonsense.
  const clampedMaxTestCases = clampTestsPerRun(
    Number.isFinite(request.maxTestCases) ? request.maxTestCases! : 1,
  )

  // Load the operator's explicitly-picked candidates so they can
  // SEED the planner as authoritative test intents (replacing a
  // retired bypass that copied their unverified steps straight
  // into TestCases). Each pick is rendered into the prompt's authoritative
  // `## SELECTED TESTS` block AND linked by its UUID at persist time
  // (`pickIdByName` below) when the produced test keeps the pick's name —
  // which the prompt instructs the planner to do — so the per-candidate
  // "tests created" count carries through the planner run. Tenancy +
  // lifecycle are enforced here, before the candidate's content ever
  // reaches the prompt or the log — same defenses the bypass had.
  // Per-agent model + temperature resolution. Chain:
  //   request.agentConfig.planner → PLANNER_MODEL / PLANNER_TEMPERATURE
  //   → DEFAULT_MODEL / LLM_TEMPERATURE → OPENAI_MODEL fallback (warn-once)
  //   → 'gpt-5.4-mini' / undefined.
  //
  // Resolved here rather than just before the AgentRunner is built so the
  // pick-time work below has it. Pure resolution, no side effects, so moving it
  // earlier changes nothing else.
  const plannerConfig = resolveAgentConfig('planner', request, ctx.orgAgentModels)
  // The Deduper is its own assignable agent now, so it no longer
  // piggybacks on `plannerConfig.model`. Resolve its config here (model defaults
  // to inheriting the planner's; temperature is undefined → the judge coalesces
  // it to 0) for both dedup call sites below.
  const dedupJudgeConfig = resolveAgentConfig('dedupJudge', request, ctx.orgAgentModels)
  // The near-duplicate judge, built once for this planner run and used by
  // every check below: the coverage check on explicit picks, the `done`
  // check on new prerequisite tests, and the save step. Its spend goes to
  // this run. `undefined` when the judge is off.
  const runDedupJudge: DedupAdjudicator | undefined = resolveDedupJudgeEnabled()
    ? buildDedupAdjudicator({
        model: dedupJudgeConfig.model,
        temperature: dedupJudgeConfig.temperature,
        usageSink: ctx.tokenTracker.asUsageSink(),
        traceId: ctx.runId,
        billing: { orgId: ctx.orgId },
        log,
      })
    : undefined
  // How a planned test gets its vector for those checks: the one adapter,
  // so the `done` check and the save step compare the same text.
  const embedPlannedCase = (tc: ShreddedTestCase) =>
    tryEmbedTestCase({ name: tc.name, description: tc.description, mcpSteps: tc.mcpSteps }, log, { usageSink: ctx.tokenTracker.asUsageSink() })

  const pickedIds = request.pickedCandidateIds ?? []
  const loadedPicks =
    pickedIds.length > 0 ? await candidateTestRepo.findManyByIds(pickedIds) : []
  const pickById = new Map(loadedPicks.map(c => [c._id, c]))
  /** Picks that survive tenancy + active checks, in the operator's
   * priority order (the order of `pickedCandidateIds`). Only these seed
   * the prompt and are linkable by UUID. */
  const validPicks: typeof loadedPicks = []
  // Each pick is checked with the run's judge (`runDedupJudge`). With the
  // judge off, a cosine match alone never skips an explicit pick.
  for (const id of pickedIds) {
    const candidate = pickById.get(id)
    if (!candidate) {
      log('debug', `Picked candidate ${id} not found — skipping`)
      continue
    }
    // Tenancy defense by id FIRST — `findManyByIds` loads by raw id, so a
    // crafted request could name a candidate from another workspace/app.
    // Reject before reading or logging any of its content.
    if (candidate.workspaceId !== ctx.workspaceId) {
      log('debug', `Picked candidate ${id} belongs to a different workspace — skipping`)
      continue
    }
    if (candidate.applicationId !== request.applicationId) {
      log('debug', `Picked candidate ${id} belongs to a different application — skipping`)
      continue
    }
    if (!candidate.active) {
      log('debug', `Picked candidate ${id} is archived`)
      logRunLine(log, 'warn', { stage: 'plan', result: 'skipped', test: candidate.name, said: ['this pick is archived, so it was left out', 'take it off the run'] })
      continue
    }
    // The variant may already have a test for this candidate. Dedup
    // the planner's INPUT, not just its output: every dedup we had ran after
    // the model returned, so a pick that was always going to be dropped still
    // cost a full planning run (the run that motivated this spent 50
    // iterations producing nothing). The post-planner passes stay — they
    // guard what the planner invents on its own, which this never sees.
    const covered = await findExistingCoverage(candidate, existingCases, runDedupJudge)
    if (covered) {
      logRunLine(log, 'info', { stage: 'plan', result: 'skipped', test: candidate.name, said: [`this app already has a test for it, "${covered.name}"${covered.detail}`, 'nothing to plan for it'] })
      continue
    }
    validPicks.push(candidate)
  }
  // `(normalizedName → candidateId)` for deterministic UUID linking at
  // persist time. First pick wins on a name collision (rare — two picks
  // with the same name); the loser falls back to retrieval name-inference
  // like any non-pick test, which is the conservative behavior.
  const pickIdByName = new Map<string, string>()
  for (const c of validPicks) {
    const key = normalizeName(c.name)
    if (key && !pickIdByName.has(key)) pickIdByName.set(key, c._id)
  }
  // Picks made from a team's existing tests. A test planned from one checks
  // exactly what that test checks (`keptChecks.ts`), records that it does
  // (`keepsAllChecks`), and isn't dropped as similar to another test.
  const keptChecksPicks = validPicks.filter(c => c.sourceTest)
  const keptChecksPickIds = new Set(keptChecksPicks.map(c => c._id))
  // What each planned name must keep: a pick's results, or the checks of the
  // saved test a re-plan writes over, a person's edits among them.
  const keptTests = new Map<string, KeptTest>()
  for (const c of keptChecksPicks) {
    if (pickIdByName.get(normalizeName(c.name)) === c._id) keptTests.set(normalizeName(c.name), keptTestOfProposed(c))
  }
  const replannedKept = new Map(existingCases
    .filter(tc => tc.keepsAllChecks && consumedNames.has(tc.name) && tc.type !== 'fixture')
    .map(tc => [normalizeName(tc.name), tc]))
  for (const [name, tc] of replannedKept) keptTests.set(name, keptTestOfSaved(tc))
  const keptFor = (name: string): KeptTest | undefined => (keptTests.size > 0 ? keptTests.get(normalizeName(name)) : undefined)
  const replannedFor = (name: string): TestCaseRow | undefined => (replannedKept.size > 0 ? replannedKept.get(normalizeName(name)) : undefined)
  // Signed in is having a role, and a re-plan that names none keeps its own.
  const planSignsIn = (test: PlaywrightPlanTest): boolean =>
    Boolean(savedRoleAndType({ ...test, keepsAllChecks: true }, credentials.flatMap(c => c.roles)).role)
    || Boolean(replannedFor(test.name)?.role?.trim())
  // One budget for the run: kept-test preservation and every content check
  // `done` runs (`checkTestSteps`) send the plan back from it, counted
  // together. Once it is spent `done` takes the plan, and the save leaves
  // out the tests that still fail.
  const refusals = refusalBudget()
  // Only the server says a test is made from a team's own: a
  // `keepsAllChecks` the model sends is taken off.
  const fillKeptChecks = (plan: PlaywrightPlan, skip: ReadonlySet<PlaywrightPlanTest> = new Set()) => {
    const sources = new Map<KeptTest, KeptSources>()
    const filled: PlaywrightPlan = {
      ...plan,
      suites: (plan.suites ?? []).map(suite => ({
        ...suite,
        tests: (suite.tests ?? []).map(test => {
          const kept = keptFor(test.name)
          if (!kept) return test.keepsAllChecks ? { ...test, keepsAllChecks: undefined } : test
          // `withKeptChecks` is for a test that keeps to its team's test.
          if (skip.has(test)) return test
          const made = withKeptChecks(test, kept)
          sources.set(kept, made.sources)
          return made.test
        }),
      })),
    }
    return { plan: filled, sources }
  }
  const planCheckContext: PlanCheckContext = {
    step: {
      availableRoles: credentials.flatMap(c => c.roles),
      // Read again at each check (`planCheckContextNow`): a curated sign-in
      // helper can be installed while the planner explores.
      savedSignInRoles: signInRolesOf(existingFixtures),
      isKept: at => keptFor(at.testName) !== undefined,
      ...(requestedWeakChecks.length > 0 ? { requestedWeakChecks } : {}),
    },
    savedProviders,
    keptSavedTests,
    planPrerequisiteTests: planPrerequisiteTests !== false,
    pickedTestDataSetIds,
    // The picked proposed test each plan test is made from, by its name, so
    // a step that expects the opposite of it goes back.
    proposedFor: name => validPicks.find(c => c._id === pickIdByName.get(normalizeName(name))),
  }
  const planCheckContextNow = async (): Promise<PlanCheckContext> => ({
    ...planCheckContext,
    step: { ...planCheckContext.step, savedSignInRoles: signInRolesOf(await getFixturePlans(variantId)) },
  })
  const fromKeptChecksPick = (name: string): boolean =>
    keptChecksPickIds.size > 0 && keptChecksPickIds.has(pickIdByName.get(normalizeName(name)) ?? '')
  if (validPicks.length > 0) {
    log('debug',
      `Seeding the planner with ${validPicks.length} selected candidate test(s) — ` +
      `the planner will plan and live-verify each (not copy them).`,
    )
  }

  // The operator asked for specific tests, every one of them already
  // exists, and there is no free-text prompt to plan from instead. Running the
  // planner anyway still spends exploration budget on generic prompt and
  // context work, which is the waste this guard exists to remove. Returns the
  // same empty shape the capability gate uses, so the orchestrator's existing
  // "no plan" handling applies without a new outcome.
  if (shouldSkipPlanningEntirely({
    pickedCount: pickedIds.length,
    survivingCount: validPicks.length,
    aiInstructions: request.aiInstructions,
    additionalInstructions: request.additionalInstructions,
  })) {
    logRunLine(log, 'info', { stage: 'plan', result: 'skipped', said: ['none of the tests you picked could be used, and there were no other instructions to work from', "run the tests you already have, or pick ones that aren't there yet"] })
    return { testCases: [], variantId }
  }

  // The workspace's test mailbox, so a plan for a flow that sends email
  // can type its address and read the email. A failed lookup leaves the
  // prompt without a mailbox line rather than stopping the run; the tool
  // reports the same trouble if the planner calls it.
  let testMailboxAddress: string | null | undefined
  try {
    testMailboxAddress = (await getMailbox(ctx.workspaceId))?.address ?? null
  } catch (err) {
    log('debug', `Couldn't look up the workspace's test mailbox: ${err instanceof Error ? err.name : 'error'}`)
  }
  const userPrompt = buildPlannerUserPrompt({
    ...(testMailboxAddress !== undefined ? { testMailboxAddress } : {}),
    appName: ctx.applicationName || request.applicationId,
    // The address this run opens, which the planner's browser explores.
    baseUrl: runAppAddress(request),
    projectName,
    maxTestCases: clampedMaxTestCases,
    // The prompt builder branches on the
    // augmentation outcome (rag / legacy-raw / none) computed at
    // run kickoff by `buildCandidateAugmentation`. The legacy
    // `referenceDocs` field was replaced by this discriminated
    // payload.
    augmentation: ctx.augmentation,
    // Authoritative selected-tests block. Steps pass through in
    // the candidate's freeform shape (the planner schema's `freeform`
    // assertion kind matches), which the prompt builder renders verbatim
    // as a scaffold the planner executes and corrects.
    pickedCandidates: validPicks.length > 0
      ? validPicks.map(c => ({
          name: c.name,
          description: c.description,
          intent: c.intent,
          steps: c.steps,
          ...(c.sourceTest ? { madeFromTeamTest: { ...(c.sourceTest.signsIn !== undefined ? { signsIn: c.sourceTest.signsIn } : {}), preconditions: c.preconditions } } : {}),
        }))
      : undefined,
    aiInstructions: request.aiInstructions,
    // Weak checks typed in the request that the template keeps as written.
    ...(requestedWeakChecks.length > 0 ? { keptWeakChecks: requestedWeakChecks } : {}),
    additionalInstructions: request.additionalInstructions,
    // The "Add input variations" toggle + the resolved per-field
    // cap (AppSettings → env → built-in). The prompt section renders only
    // when the toggle is on; the cap fills its "at most N" rule.
    deriveInputClasses: request.addInputVariations,
    maxInputClasses: resolveInputClassesCap().value,
    pickedTestDataSets: pickedSetsShown.length > 0 ? pickedSetsShown : undefined,
    existingTestCaseNames: existingNames.length > 0 ? existingNames : undefined,
    consumedPreconditionCases: consumedPreconditionCases.length > 0 ? consumedPreconditionCases : undefined,
    authRequired: scan?.authRequired,
    authFields: scan?.authFields,
    framework: scan?.framework,
    credentials: credentials.length > 0 ? credentials : undefined,
    fixtures: existingFixtures.length > 0
      ? existingFixtures.map(f => ({ role: f.role, name: f.name, status: f.status }))
      : undefined,
    planPrerequisiteTests,
    providers: savedProviders.length > 0
      ? savedProviders.map(p => ({ stateId: p.stateId, name: p.name, requires: p.requires, fields: p.fields }))
      : undefined,
  })

  const plannerBudget = await resolvePlannerBudget(ctx.orgId, clampedMaxTestCases, planPrerequisiteTests)
  const maxPlannerIterations = plannerBudget.steps
  log('debug', describePlannerBudget(plannerBudget))

  // Capability gate, before the AgentRunner is constructed and so
  // before the first billable call. Returns the same empty shape the planner's
  // own failure paths use, so the orchestrator's existing "no plan" handling
  // applies unchanged rather than needing a new outcome.
  const plannerGate = await checkAgentModelCapabilities('planner', plannerConfig.model)
  if (plannerGate.outcome === 'blocked') {
    // Structured model arg mirrors the `— using` line below, so the
    // activity-log row for a SKIPPED phase still carries the model that
    // caused the skip — that is the field an operator filters on.
    logRunLine(log, 'error', { stage: 'plan', result: 'skipped', said: [capabilityBlockedMessage('planner', plannerGate.modelSpec).trim().replace(/\.$/, '')] })
    return { testCases: [], variantId }
  }

  // Surface which model this phase will use so the activity-log
  // viewer can see it on the planner-attributed row. Cost rollup is
  // computed against the same model spec via TokenTracker.byModel.
  // Pass the model as the structured 5th arg so the persisted row
  // carries `modelSpec` (not just text), enabling future model-chip
  // rendering and direct queries.
  log('debug', `Planner — using ${plannerConfig.model}`, undefined, undefined, plannerConfig.model)

  if (plannerGate.outcome === 'allowed-by-override') {
    log('debug', capabilityOverrideInUseMessage('planner', plannerGate.modelSpec))
  }

  // Accumulate a replayable login per role from the planner's
  // `fill_login_step` calls. The fixture-plan row doesn't exist yet during
  // exploration (fixtures are upserted from the submitted plan, below), so
  // we buffer the walk here and attach it at the Pass 1 upsert. Each
  // successful wall appends a step (multi-page logins → multiple steps);
  // the latest wall's resulting URL is the post-login landing, the replay
  // success oracle. The saved-login replay builds on this.
  const signInWalksByRole = new Map<string, ISignInWalk>()
  const recordSignInWall = (role: string, result: FillLoginStepResult): void => {
    const key = role.trim()
    if (!key || !result.walk) return
    const next = appendSignInWall(signInWalksByRole.get(key), result)
    if (next) signInWalksByRole.set(key, next)
  }

  // The first saved login the app turned down in this pass. Setting it
  // stops the agent loop at its next stop check, before any further tool
  // or model call: asking the model to stop is not enough, because a tool
  // error does not end the loop and a retry spends a sign-in attempt. A
  // holder object, because a plain `let` assigned inside the callback is
  // narrowed to `null` at the read below.
  const loginRefusal: { first: { role: string; refusalText: string } | null } = { first: null }
  const recordLoginRefused = (role: string, refusalText: string): void => {
    if (loginRefusal.first) return
    loginRefusal.first = { role: role.trim() || role, refusalText }
    logRunLine(log, 'error', { stage: 'plan', result: 'refused', said: [`the app refused the saved sign-in for ${loginRefusal.first.role}`, 'planning stopped'] })
  }

  // The planner found a setup or error page in place of the app. Stops the
  // loop the same way as a refused login, and is thrown below. Its text
  // goes through the same hiding as every tool answer, read when the call
  // comes, so a value hidden late is hidden too.
  const appUnavailable = appUnavailableForRun({ hide: (text) => planner.hide(text), diagnose: (label, text) => planner.diagnose(label, text), stage: 'plan', log })

  // Reads the test mailbox for this run: only mail that arrived after the
  // planner started counts.
  const mailbox = mailboxToolForRun({
    workspaceId: ctx.workspaceId,
    since: mailboxSince(Date.now()),
    log: (level, msg, ...rest) => log(level, msg, ...rest),
    isCancelled: ctx.isCancelled,
  })
  const planner = new AgentRunner({
        orgId: ctx.orgId,
    // This agent loops, so the loop already does the
    // deliberating. Per-call thinking largely repeats it and is
    // billed on every iteration. The answer reserve applies
    // regardless; this is the extra ask.
    reduceThinking: true,
    mcpClient,
    tokenTracker: ctx.tokenTracker,
    systemPrompt,
    agentName: 'planner',
    runDir,
    model: plannerConfig.model,
    ...(plannerConfig.temperature !== undefined ? { temperature: plannerConfig.temperature } : {}),
    additionalTools: [
      getPlannerDoneTool(),
      ...getAuthTools(),
      mailbox.tool,
      appUnavailable.tool,
      // Types a picked Set's secret value; offered only when Sets were picked.
      ...(pickedTestDataSets.length > 0 ? [getFillFromTestDataTool()] : []),
    ],
    // An email's text, links and code reach the model but not the logs.
    // `done`'s answer too: a refusal quotes the plan's checks, the
    // customer's words, and the run log gets only its fixed reasons.
    unloggedToolResults: [READ_TEST_MAILBOX_TOOL, 'done'],
    // The page's description is logged cleaned, by its handler, and only so.
    // `done`'s arguments are the plan itself, the customer's words too.
    unloggedToolArgs: [REPORT_APP_UNAVAILABLE_TOOL, 'done'],
    // Secret values and passwords never reach the model, a page snapshot included.
    ...(ctx.hiddenValues ? { hiddenValues: ctx.hiddenValues } : {}),
    additionalToolHandler: async (name, args) => {
      if (name === READ_TEST_MAILBOX_TOOL) return mailbox.handle(args)
      if (name === REPORT_APP_UNAVAILABLE_TOOL) return appUnavailable.handle(args)
      if (name === FILL_FROM_TEST_DATA_TOOL) {
        return handleFillFromTestData({
          args,
          mcpClient,
          workspaceId: ctx.workspaceId,
          variantId,
          allowedSetIds: pickedTestDataSetIds,
          freshToken: (column: string) => deriveFreshToken([ctx.runId, 'plan', column, 'explore']),
          hideValue: (value: string) => ctx.hideValues?.([value]),
        })
      }
      if (name === 'done') {
        // A thrown `done` goes back to the model as a tool error and the
        // loop continues, so a plan the run could not read, or a comparison
        // against a number no earlier step saves, is fixed here rather than
        // failing the run or being stored. The plan is read with the same
        // rule as the read below, and the number check runs on that parsed
        // plan: a plan sent as JSON text has no suites until it is parsed.
        const read = readPlan(args)
        if ('unreadable' in read) throw new Error(planUnreadableMessage(read.unreadable))
        // A test made from a team's own keeps to that test: checked on the
        // plan as sent. The content checks run on a copy with the kept
        // checks filled in, since that is what will be saved. `done` returns
        // the plan as sent, so the save's own preservation check still reads
        // its numbered `checks`. Both send the plan back from the run's one
        // budget; the log says what kind, never the check itself.
        const unkept = keptTestProblems(read.plan, keptFor, planSignsIn)
        const checked = checkTestSteps(fillKeptChecks(read.plan, new Set(unkept.map(p => p.test))).plan, await planCheckContextNow())
        const refusal = unkept.length > 0 ? keptTestProblemsMessage(unkept) : checked.message
        if (refusal && refusals.spend()) {
          const said = unkept.length > 0
            ? `${unkept.length} test(s) don't check what the team's own test checks, in ${unkept.reduce((n, p) => n + p.problems.length, 0)} place(s)`
            : planCheckKindsSaid(checked.kinds)
          logRunLine(log, 'info', { stage: 'plan', result: 'retried', said: [`sent the plan back, try ${refusals.used} of ${refusals.max}`, said] })
          // The refusal quotes the plan's checks: the model reads it, and
          // no log the runner writes does, wherever it turns up again.
          planner.doNotLog(refusal)
          throw new Error(refusal)
        }
        // New prerequisite tests through the shared near-duplicate check, so
        // a second test for a state an existing test makes goes back too,
        // whatever its label says. Same on/off setting, threshold and judge
        // as the save step's pass.
        if (resolveSemanticDedupEnabled()) {
          const nearDuplicates = await planNearDuplicateProblems({
            // A test planned from a team's existing test is never sent back
            // as like another, a prerequisite one included: each is migrated.
            cases: shredPlan(read.plan, credentials.flatMap(c => c.roles), appAddressesOf(request)).testCases
              .filter(tc => !fromKeptChecksPick(tc.name)),
            existingCases,
            // Every saved test of the same exact name, a consumed one
            // included: the check must not compare a test with its own copy.
            keptNames: new Set(existingCases.map(tc => tc.name)),
            threshold: resolveSemanticDedupThreshold(),
            resolveVector: embedPlannedCase,
            adjudicate: runDedupJudge,
            log,
          })
          if (nearDuplicates) throw new Error(nearDuplicates)
        }
        return JSON.stringify({ ...args, plan: read.plan })
      }
      const auth = await dispatchAuthTool(name, args, {
        variantId,
        mcpClient,
        workspaceId: ctx.workspaceId,
        applicationId: request.applicationId,
        runId: ctx.runId,
        runDir,
        log: (level, msg, ...rest) => log(level, msg, ...rest),
        // Capture each walked login wall into the per-role walk.
        onWalkCaptured: recordSignInWall,
        onLoginRefused: recordLoginRefused,
      })
      if (auth !== null) return auth
      return `Unknown tool: ${name}`
    },
    // Tool gating. When the login-wall observer has installed a
    // curated sign-in helper for the identity provider the planner is
    // currently on, reject the login-form-fill tools in LOGIN_FILL_TOOLS
    // so the planner can't hand-record the login. Legitimate non-login fills (search, filters) on other
    // pages are unaffected — the precondition keys off the current URL.
    // Absent observer (direct callers/tests) => no preconditions.
    ...(loginWallObserver
      ? { toolPreconditions: loginWallObserver.buildToolPreconditions() }
      : {}),
    log: (level, msg, ...rest) => log(level, msg, ...rest),
    // A refused login, or a report that the app isn't there, stops the loop
    // through the same check a cancel uses; each is turned into the run's
    // failure below.
    isCancelled: () => loginRefusal.first !== null || appUnavailable.stopped() || Boolean(ctx.isCancelled?.()),
    logLevel: (request.logLevel as LogLevel) || undefined,
    maxIterations: maxPlannerIterations,
    // Attach per-iteration generations to the run trace.
    traceId: ctx.runId,
    notifyContext: {
      workspaceId: ctx.workspaceId,
      runId: ctx.runId,
      applicationId: request.applicationId,
      variantId,
    },
    // `parentObservationId` plumbing dropped here: with the
    // OTel-context migration the AI SDK iteration spans pick up
    // `agent:planner` as their parent via `parentSpanId` (set by the
    // OTel context active at `generateText` time), which is what
    // langfuse-vercel reads to build the observation tree.
  })

  const result = await planner.run(userPrompt)
  agentIterations = result.iterations

  // Build the AgentExecution payload once here so every return
  // path below carries it. The agent EXECUTED whether or not it
  // produced a usable plan — the row records execution context, not
  // outcome. Caller decides whether to persist on the failure path
  // (probably yes — operators want to see "the planner ran with
  // model X and prompt v3 and failed").
  const executionRecord: import('@server/application/bi/agentExecutionHelpers.js').AgentExecutionPayload = {
    agentModel: plannerConfig.model,
    temperature: plannerConfig.temperature ?? null,
    promptName: composedSystemPrompt.name,
    promptVersion: composedSystemPrompt.version,
    promptVersionId: composedSystemPrompt.versionId,
    maxIterations: maxPlannerIterations,
    iterationsConsumed: agentIterations,
    applicationContext: {
      applicationSummary: ctx.applicationSummary,
      applicationDomain: ctx.applicationDomain,
      applicationUsageContext: ctx.applicationUsageContext,
    },
    toolAllowlist: [...PLANNER_MCP_ALLOWLIST],
    // Capture this agent's OWN `agent:planner` span id so the
    // AgentExecution row's `phoenixSpanId` deep-links to the agent's
    // work, not the surrounding `phase:planning` span the
    // orchestrator has access to.
    agentSpanId: agentSpan.spanContext().spanId,
  }

  // Checked before the result: the loop reports a refusal-stop as
  // canceled, and nothing the planner wrote before it is worth reading.
  if (loginRefusal.first) {
    throw loginRefusedFailure(loginRefusal.first.role, loginRefusal.first.refusalText)
  }
  // Same for a setup or error page in place of the app: no plan is saved.
  const unavailable = appUnavailable.error()
  if (unavailable) throw unavailable

  if (!result.success) {
    log('debug', `Planner failed: ${result.error || result.stopReason}`)
    // The AI supplier refused or never answered the planning call, a
    // browser action ran past its limit, or the planner ran out of steps.
    // Ending with an empty plan here made the run finish as "completed"
    // with nothing in it, which reads as an app with nothing to test.
    // Thrown, so the run fails and says why; a canceled run ends empty.
    //
    // The loop checks for a cancel only before each step, so a run
    // canceled while its last step was running comes back as
    // `max_iterations`. It was canceled, so it gets no step-limit failure.
    const runCancelled = Boolean(ctx.isCancelled?.())
    if (!runCancelled && result.failure === 'browserTimeout') {
      throw new BrowserStepTooSlowError(mcpClient.stepTimeoutMs, 'planning')
    }
    const outOfSteps = !runCancelled && result.stopReason === 'max_iterations'
    const failure = planningFailureOf(
      result,
      runCancelled ? undefined : plannerBudget,
      outOfSteps && (await canChangeRunBudgets(ctx.orgId)),
    )
    if (failure) throw failure
    return { testCases: [], variantId, executionRecord }
  }

  const parsedPlan = parsePlanFromToolResult(result.message || '{}')
  if (!parsedPlan) {
    log('debug', 'Could not parse plan from planner output')
    // On its last step the loop takes plain text as a finished answer
    // rather than nudging for `done`, so a planner out of steps usually
    // lands here, not on `max_iterations`. Either way it ran out of steps,
    // and the tester needs the advice about the limit. Before its last
    // step, an unreadable `done` was already sent back to the planner by
    // the handler, which reads with this same rule, so the unreadable
    // reason is only a guard. A canceled run stays canceled.
    if (ctx.isCancelled?.()) return { testCases: [], variantId, executionRecord }
    throw result.iterations >= maxPlannerIterations
      ? plannerOutOfStepsFailure(plannerBudget, await canChangeRunBudgets(ctx.orgId))
      : plannerPlanUnreadableFailure()
  }
  // The tests made from a team's own get their checks, and one that doesn't
  // keep to it is left out. Then the content checks `done` runs, on what
  // will be saved, and each test that still fails one is left out too. Here
  // and not only at `done`: a plan sent as plain text on the last step never
  // went through it, and one that did may have used up its refusals. A
  // left-out prerequisite leaves the tests that require it blocked, as
  // before; a broken link or an unpicked Set is repaired by the save.
  const unkept = keptTestProblems(parsedPlan, keptFor, planSignsIn)
  const filled = fillKeptChecks(parsedPlan, new Set(unkept.map(p => p.test)))
  const sourcesOf = filled.sources
  // One read of the saved sign-in steps for the save and for the audit
  // below, so the two judge the same snapshot.
  const saveContext = await planCheckContextNow()
  const unkeptTests = new Set(unkept.map(p => p.test))
  const keyOf = (si: number, ti: number) => `${si}:${ti}`
  // Leaving a test out can leave another without what it needed: a sign-in
  // step left out leaves the tests that run as its role with no sign-in.
  // So the checks run again on what is left, until nothing more fails. A
  // test is only ever taken away, so this ends within the plan's size.
  const failed = new Set<string>()
  for (const [si, suite] of (parsedPlan.suites ?? []).entries()) {
    for (const [ti, t] of (suite.tests ?? []).entries()) if (unkeptTests.has(t)) failed.add(keyOf(si, ti))
  }
  const kinds = new Set<string>()
  // Counted on the first pass, before anything is left out.
  let keptOpposites: number | undefined
  for (;;) {
    const places: Array<[number, number]> = []
    const remaining: PlaywrightPlan = {
      ...filled.plan,
      suites: filled.plan.suites.map((suite, si) => ({
        ...suite,
        tests: suite.tests.filter((_, ti) => {
          if (failed.has(keyOf(si, ti))) return false
          places.push([si, ti])
          return true
        }),
      })),
    }
    // Back from the remaining plan's places to the plan as sent.
    const sentAt: Array<Array<[number, number]>> = remaining.suites.map(() => [])
    for (const [si, ti] of places) sentAt[si]!.push([si, ti])
    const checked = checkTestSteps(remaining, saveContext)
    if (keptOpposites === undefined) keptOpposites = checked.keptOpposites
    const fresh = checked.leaveOut.map(at => sentAt[at.suiteIndex]![at.testIndex]!).filter(([si, ti]) => !failed.has(keyOf(si, ti)))
    if (fresh.length === 0) break
    for (const [si, ti] of fresh) failed.add(keyOf(si, ti))
    for (const k of checked.kinds) kinds.add(k)
  }
  const checkedOut = (parsedPlan.suites ?? []).flatMap((suite, si) => (suite.tests ?? [])
    .filter((t, ti) => failed.has(keyOf(si, ti)) && !unkeptTests.has(t)))
  const checked = { kinds: [...kinds] as PlanCheckKind[] }
  if (keptOpposites) {
    // Count only: the checks are the team's own, and their words the customer's.
    log('debug', `Kept ${keptOpposites} check(s) of tests made from a team's own as the team wrote them, though they expect the opposite of their proposed test`)
  }
  if (checkedOut.length > 0) {
    logRunLine(log, 'warn', { stage: 'plan', result: 'not-written', said: [`left ${countSaid(checkedOut.length, 'test')} out of the plan that still failed a check after ${countSaid(refusals.used, 'try', 'tries')}`, planCheckKindsSaid(checked.kinds)] })
  }
  const playwrightPlan: PlaywrightPlan = {
    ...filled.plan,
    suites: filled.plan.suites.map((suite, si) => ({
      ...suite,
      tests: suite.tests.filter((_, ti) => {
        const sent = parsedPlan.suites[si]!.tests[ti]!
        return !unkeptTests.has(sent) && !failed.has(keyOf(si, ti))
      }),
    })),
  }
  const plannedNames = new Set(keptTests.size > 0 ? (parsedPlan.suites ?? []).flatMap(s => s.tests ?? []).map(t => normalizeName(t.name)) : [])
  const sentence = (problem: string): string => `${problem[0]!.toUpperCase()}${problem.slice(1)}.`
  const notSaved = [
    ...unkept.map(p => {
      const pickId = fromKeptChecksPick(p.test.name) ? pickIdByName.get(normalizeName(p.test.name)) : undefined
      const pick = keptChecksPicks.find(c => c._id === pickId)
      return {
        name: p.test.name,
        pickId,
        reason: "The plan for this test didn't check what your own test checks, so it wasn't saved.",
        // The log keeps the plan's numbers; the person reads the proposed
        // test's steps.
        steps: p.problems.map(sentence),
        shown: p.problems.map(problem => sentence(pick ? inProposedSteps(problem, p.test.steps ?? [], pick) : problem)),
      }
    }),
    ...checkedOut.map(t => ({
      name: t.name,
      pickId: pickIdByName.get(normalizeName(t.name)),
      reason: 'The plan for this test still had a problem with its checks after it was sent back to be fixed, so it wasn\'t saved.',
      steps: [] as string[],
      shown: [] as string[],
    })),
    ...keptChecksPicks.filter(c => !plannedNames.has(normalizeName(c.name))).map(c => ({
      name: c.name,
      pickId: c._id,
      reason: c.sourceTest?.signsIn === false
        ? 'The plan left this test out, so nothing was saved. Your own test runs signed out, and the app may have asked it to sign in.'
        : 'The plan left this test out, so nothing was saved. Its steps may not work in the app.',
      steps: [],
      shown: [],
    })),
  ]
  for (const { name, pickId, reason, steps, shown } of notSaved) {
    // The reason only: the steps quote the test's checks, which are the
    // customer's words. The person reads them where they are recorded.
    logRunLine(log, 'warn', { stage: 'plan', result: 'not-written', test: name, said: [reason.trim().replace(/\.$/, ''), ...(steps.length > 0 ? [countSaid(steps.length, 'problem')] : [])] })
    if (!pickId) continue
    try {
      await candidateTestRepo.recordWriteProblem(pickId, { reason, steps: shown, runId: ctx.runId })
    } catch (err) {
      log('debug', `Failed to record why "${name}" was not saved`, String(err instanceof Error ? err.message : String(err)))
    }
  }
  // Capture the raw plan + the fixture-roles context so the
  // orchestrator can hand them to the planner-stage auditor
  // without re-doing the parse or re-fetching the variant's
  // fixtures. We only export these when both the plan parsed AND the
  // shred succeeded — partial-failure paths return empty above and
  // the auditor gets no signal (which is correct: no plan = nothing
  // to audit).
  // Every role of every login: a test may be written for any of them.
  const availableRoles = credentials.flatMap(c => c.roles)
  const planTestNames = new Set((playwrightPlan.suites ?? []).flatMap(s => (s.tests ?? []).map(t => t.name)))
  const auditInputs = {
    plan: playwrightPlan,
    // The same snapshot the save's checks read (`saveContext`), so the audit
    // judges sign-ins as the save did, a helper installed while the planner
    // explored included. Sign-in steps only.
    existingFixtureRoles: [...(saveContext.step.savedSignInRoles ?? [])],
    savedProviders: savedProviders.map(p => ({ name: p.name, type: p.type, stateId: p.stateId, requires: p.requires })),
    keptSavedTests: keptSavedTests.filter(k => planTestNames.has(k.name)),
    availableRoles,
    ...(validPicks.length > 0 ? {
      pickedCandidates: validPicks.map(c => ({
        name: c.name,
        ...(c.description ? { description: c.description } : {}),
        ...(c.intent ? { intent: c.intent } : {}),
        ...(c.steps ? { steps: c.steps } : {}),
      })),
    } : {}),
  }

  const shredResult = shredPlan(playwrightPlan, availableRoles, appAddressesOf(request), requestedWeakChecks)
  log('debug', `Planner produced ${shredResult.testCases.length} test cases in ${shredResult.suiteSummary.length} suite(s)`)
  // With "Automatically plan prerequisite tests" cleared, no chain is
  // saved, whatever reached this point. `done` refuses labels then, but on
  // its last step the loop takes a plan sent as plain text, which skips
  // `done`. So the save takes the labels off too, rather than failing the
  // run and losing the plan (ADR 0041).
  const plannedCases = planPrerequisiteTests ? shredResult.testCases : withoutPrerequisiteLabels(shredResult.testCases, log)
  const roleInferred = shredResult.testCases.filter(tc => tc.role && !((playwrightPlan.suites || []).some(s => (s.tests || []).some(t => t.name === tc.name && (t as any).role))))
  if (roleInferred.length > 0) {
    log('debug', `Auto-inferred role on ${roleInferred.length} test case(s): ${roleInferred.map(tc => `"${tc.name}" → ${tc.role}`).join(', ')}`)
  }
  // The planner left these untagged and more than one configured
  // role could apply, so the shredder refused to guess (it used to take
  // whichever role happened to come first, signing in as the wrong persona
  // with no signal). Name each test and its candidates so the operator can
  // say which one — the test is still created, just without a sign-in.
  for (const amb of shredResult.ambiguousRoles) {
    logRunLine(log, 'warn', { stage: 'plan', result: 'skipped', test: amb.testName, said: [`it doesn't say which sign-in to use, and this app has more than one (${amb.candidates.join(', ')}), so it was left without one`, "name the one it needs in the test's instructions, then run again"] })
  }

  const planDoc = await planRepo.ensure(ctx.workspaceId, request.applicationId, variantId, ctx.runId)
  const persistedCases: TestCaseRow[] = []

  // Defense-in-depth dedup against the variant's existing regular
  // cases. The planner prompt tells the LLM the
  // existing-cases list is out of bounds, but if the planner ignores
  // that, this filter keeps `upsertByName` from silently merging the
  // duplicate over an existing case (which would re-use the
  // existing testCaseId — including its passing TestScript — and
  // the generator would skip the case as "non-failing"). Fixture
  // dedup by role happens in `upsertFixturePlanByRole`; this name-based
  // partition only affects regular cases.
  //
  // EXCEPTION: consumed-precondition cases are
  // explicitly invited to be re-emitted (the planner prompt's
  // `PRIOR PRECONDITION-CONSUMED FAILURES` section overrides the
  // "do NOT duplicate" rule for these entries). If we leave their
  // names in `existingRegularNames`, the dedup below silently drops
  // the planner's re-emits → `upsertByName` never fires → the
  // `wasConsumed` marker never clears → next plan flags the same
  // cases again, ad infinitum. Exclude them from the dedup set so
  // the re-emit path can land.
  // `existingRegularNames` is worked out before planning, beside
  // `savedProviders`, because the `done` check reads the same set.
  const { toDispatch: nameDedupedCases, duplicates: droppedDuplicates } =
    partitionPlannerOutputForDispatch(plannedCases, existingRegularNames)
  if (droppedDuplicates.length > 0) {
    for (const d of droppedDuplicates) logRunLine(log, 'warn', { stage: 'plan', result: 'skipped', test: d.name, said: ['a saved test already has this name, so the saved one is kept'] })
  }
  // A dropped repeat can still carry something new: a Provides label the
  // saved test lacks, which is how the planner turns an older test into a
  // prerequisite test (ADR 0041). The saved test stays as it is apart from
  // the label, and a saved test that already has a label keeps it. It keeps
  // its cleanup too: once tests require the label, the run removes its data
  // after the pass's tests are done.
  // A test planned from a team's existing test that shares its name with a
  // test the variant already has can't be saved: tests are saved by name,
  // so it would overwrite that one. Its pick is sent back to Proposed tests
  // with the reason instead, so the Tester can rename one, rather than the
  // test being lost behind a log line.
  for (const dup of keptChecksPickIds.size > 0 ? droppedDuplicates : []) {
    const pickId = pickIdByName.get(normalizeName(dup.name))
    if (!pickId || !keptChecksPickIds.has(pickId)) continue
    try {
      await candidateTestRepo.recordWriteProblem(pickId, {
        reason: `A test named "${dup.name}" already exists on this variant, so OttoTester didn't save a second one. Rename this proposed test or the existing test, then create it again.`,
        steps: [],
        runId: ctx.runId,
      })
    } catch (err) {
      log('debug', `Failed to record why "${dup.name}" was not saved`, String(err instanceof Error ? err.message : String(err)))
    }
  }
  for (const dup of droppedDuplicates) {
    if (!dup.stateId || !isValidStateId(dup.stateId)) continue
    const saved = existingCases.find(tc => tc.name === dup.name && tc.type !== 'fixture')
    if (saved && await testCaseRepo.addStateIdIfAbsent(saved._id, dup.stateId)) {
      log('debug', `"${saved.name}" now provides "${dup.stateId}" to the tests that require it.`)
    }
  }

  // Semantic dedup — the braces to the exact-name belt above.
  // Catches near-duplicates the planner phrased differently (e.g. a
  // new "User signs in successfully" vs an existing "Authenticated user
  // reaches dashboard") by cosine-comparing embeddings. Runs against
  // the variant's existing regular cases (their vectors are loaded with
  // `existingCases`) plus intra-batch. Best-effort + env-gated; on the
  // off switch or an embed outage it's a no-op and the name-deduped set
  // passes straight through.
  let dispatchableCases = nameDedupedCases
  // Embeddings the dedup pass computed for kept cases, keyed by the case
  // object — threaded into the persist below so create() stores the
  // vector without re-embedding. Empty when dedup is off (those rows get
  // embedded by the boot backfill instead).
  let dedupEmbeddings: Awaited<ReturnType<typeof partitionBySemanticSimilarity>>['embeddings'] =
    new Map()
  // The run-level dedup summary (counters + suppression records),
  // returned to the orchestrator to stamp on the run doc. Undefined unless
  // the dedup pass had activity.
  let semanticDedupSummary: SemanticDedupRunSummary | undefined
  if (resolveSemanticDedupEnabled() && nameDedupedCases.length > 0) {
    // When the judge is enabled (default), a top-1 match at/above
    // the threshold escalates to the LLM judge instead of auto-suppressing;
    // only a `same` verdict drops the case. The judge is injected as a port
    // so the dedup domain module stays infrastructure-free; its spend is
    // bound to this run's tracker + trace and attributes to the distinct
    // `dedupJudge` agent.
    const { toDispatch: semanticKept, suppressed, embeddings, counters } = await partitionBySemanticSimilarity({
      newCases: nameDedupedCases,
      existingCases: existingCases.filter(tc => tc.type !== 'fixture').map(dedupCorpusRow),
      threshold: resolveSemanticDedupThreshold(),
      // The planner's adapter for the now-generic engine: embed
      // each case, and skip fixtures (they dedup by role, not scenario).
      resolveVector: embedPlannedCase,
      // A test planned from a team's existing test is never dropped as like
      // another: each one is to be migrated.
      skip: tc => skipsSemanticDedup(tc) || fromKeptChecksPick(tc.name),
      adjudicate: runDedupJudge,
      log,
    })
    if (counters.escalated > 0 || suppressed.length > 0) {
      log('debug',
        `Semantic dedup: escalated ${counters.escalated} to judge · ` +
        `suppressed ${counters.suppressed} · rescued ${counters.rescued} · judge failures ${counters.judgeFailures}. ` +
        (suppressed.length > 0
          ? `Skipped: ${suppressed.map(s => `"${s.case.name}" ↔ "${s.matchName}" (${s.score.toFixed(2)}, ${s.mode})`).join('; ')}.`
          : ''),
      )
      // Capture the audit summary only when there was activity — no point
      // stamping an all-zero record on a run with no near-duplicates.
      semanticDedupSummary = buildSemanticDedupSummary(counters, suppressed)
    }
    dispatchableCases = semanticKept
    dedupEmbeddings = embeddings
  }

  // Three-pass persistence (extends the original two-pass).
  // Three distinct concerns must be resolved
  // before a regular test can be persisted with its full dependency
  // graph:
  //
  //   Pass 1 — Auth fixtures: upsert by (variantId, type='fixture',
  //            role). Unchanged from the original two-pass.
  //
  //   Pass 2 — State fixtures: upsert by (variantId, type='fixture',
  //            stateId), then resolve each state fixture's own
  //            `stateRequires` (state-fixture-to-state-fixture
  //            chains like order:paid → order:submitted). Cycle
  //            detection here, BEFORE any dependent test row is
  //            written, so the plan is rejected atomically.
  //
  //   Pass 3 — Regular tests: resolve role → auth-fixture _id AND
  //            each `stateRequires` entry → state-fixture _id;
  //            append all to `dependencies[]`. The runtime makes
  //            no distinction between the two kinds.
  const fixtureCases = dispatchableCases.filter(tc => tc.type === 'fixture')
  const regularCases = dispatchableCases.filter(tc => tc.type !== 'fixture')
  const authFixtureCases = fixtureCases.filter(tc => tc.role && !tc.stateId)
  const stateFixtureCases = fixtureCases.filter(tc => tc.stateId)

  // ── Pass 1: auth fixtures ──
  for (const testCase of authFixtureCases) {
    if (!testCase.role) {
      log('debug', `Fixture "${testCase.name}" has no role — skipping (fixtures must declare a role for dependency wiring)`)
      continue
    }
    const persisted = await testCaseRepo.upsertFixturePlanByRole({
      workspaceId: ctx.workspaceId,
      planId: planDoc._id,
      applicationId: request.applicationId,
      variantId,
      role: testCase.role,
      name: testCase.name,
      description: testCase.description,
      workflow: testCase.workflow,
      intent: testCase.intent,
      categories: testCase.categories,
      priority: testCase.priority,
      status: testCase.status,
      mcpSteps: testCase.mcpSteps,
      suite: testCase.suite,
      type: 'fixture',
      file: testCase.file,
      seedFile: testCase.seedFile,
    })
    persistedCases.push(persisted)
  }

  // Attach every login captured during exploration to its
  // fixture plan by role. This runs AFTER the auth-fixture upsert so the
  // rows exist, and it is the SINGLE attach site: it covers both
  // fixtures just upserted above AND pre-existing fixtures the planner did
  // not re-emit this run (whose walks were once dropped). Curated
  // helpers are skipped inside the repo (a curated fixture replays its
  // recipe, not a hand-walked login).
  for (const [role, walk] of signInWalksByRole) {
    const attached = await testCaseRepo.setSignInWalkByRole(variantId, role, walk)
    if (!attached) {
      log('debug', `Captured a sign-in walk for role '${role}' but found no fixture plan to attach it to.`)
    }
  }

  // ── Pass 2: state fixtures + cycle detection ──
  //
  // Detect cycles FIRST on the plan-output graph, before any state-
  // fixture rows are committed. The cycle check is over the
  // in-flight plan (in-memory), so the plan rejection is atomic —
  // no half-written rows to roll back. The detection module also
  // gates the runtime config generator (defense in depth).
  //
  // The id of every row this plan saves with a Provides label, setup steps
  // here and prerequisite tests in Pass 3, so a Requires resolves to the
  // plan's own provider before a saved one.
  const providerIdByStateId = new Map<string, string>()
  // How the run log names each of those providers.
  const providerNameByStateId = new Map<string, string>()
  if (stateFixtureCases.length > 0) {
    const graphNodes = stateFixtureCases.map(tc => ({
      stateId: tc.stateId!,
      stateRequires: tc.stateRequires ?? [],
    }))
    const cycleReport = detectStateFixtureCycles(graphNodes)
    if (cycleReport.hasCycle) {
      // Surface the diagnostic to the run log AND throw so the
      // planner phase fails with operator-readable context. No
      // state-fixture rows have been written yet — the regular
      // tests below the cycle check also haven't run, so the
      // plan rejection is whole.
      logRunLine(log, 'error', { stage: 'plan', result: 'failed', said: [cycleReport.message.trim().replace(/\.$/, '')] })
      throw new Error(cycleReport.message)
    }

    // Upsert each state fixture. First write them all with their
    // own stateRequires resolved to fixture _ids — this requires
    // a two-step inside Pass 2 because a state fixture can
    // reference another in the same plan, so we need everyone's
    // _id before populating dependencies. Step 2 runs after Pass 3,
    // since a setup step may require a label a new prerequisite test
    // provides, and that test is saved there.
    for (const testCase of stateFixtureCases) {
      const persisted = await testCaseRepo.upsertFixturePlanByStateId({
        workspaceId: ctx.workspaceId,
        planId: planDoc._id,
        applicationId: request.applicationId,
        variantId,
        stateId: testCase.stateId!,
        rerunPolicy: testCase.rerunPolicy,
        role: testCase.role,
        name: testCase.name,
        description: testCase.description,
        workflow: testCase.workflow,
        intent: testCase.intent,
        categories: testCase.categories,
        priority: testCase.priority,
        status: testCase.status,
        mcpSteps: testCase.mcpSteps,
        suite: testCase.suite,
        type: 'fixture',
        // Empty initial — dependencies populated in step 2 below
        // after all state-fixture _ids are known.
        dependencies: [],
        file: testCase.file,
        seedFile: testCase.seedFile,
      })
      providerIdByStateId.set(testCase.stateId!, persisted._id)
      providerNameByStateId.set(testCase.stateId!, `the setup step "${testCase.name}"`)
      persistedCases.push(persisted)
    }
  }

  // Step 2 of Pass 2: resolve each state fixture's own stateRequires +
  // role into the final dependencies[] and update in place. Called after
  // Pass 3, so every provider in the plan has been saved.
  const linkStateFixtures = async (): Promise<void> => {
    for (const testCase of stateFixtureCases) {
      const deps: string[] = []
      // Role → auth-fixture _id (a state fixture can run AS a role)
      if (testCase.role) {
        const authFx = await testCaseRepo.findFixturePlanByRole(variantId, testCase.role)
        if (authFx) deps.push(authFx._id)
      }
      // stateRequires → state-fixture _ids (preserve order)
      for (const req of testCase.stateRequires ?? []) {
        const id = providerIdByStateId.get(req)
        if (id) {
          deps.push(id)
        } else {
          // A saved provider on the variant, a prerequisite test or a
          // setup step — look it up. Surfaces unresolved references in
          // the log.
          const existing = await testCaseRepo.findProviderByStateId(variantId, req)
          if (existing) {
            deps.push(existing._id)
          } else {
            logRunLine(log, 'warn', { stage: 'plan', result: 'skipped', test: testCase.name, said: [`it needs "${req}", which no test provides, so that need was dropped`, 'plan again so a test provides it'] })
            log('debug',
              `State fixture "${testCase.name}" (stateId=${testCase.stateId}) ` +
              `references unknown stateRequires '${req}' — dropping.`,
            )
          }
        }
      }
      if (deps.length > 0) {
        // Re-upsert with the final dependencies. The repo's upsert
        // is idempotent on identical input apart from the
        // dependencies update.
        await testCaseRepo.upsertFixturePlanByStateId({
          workspaceId: ctx.workspaceId,
          planId: planDoc._id,
          applicationId: request.applicationId,
          variantId,
          stateId: testCase.stateId!,
          rerunPolicy: testCase.rerunPolicy,
          role: testCase.role,
          name: testCase.name,
          description: testCase.description,
          workflow: testCase.workflow,
          intent: testCase.intent,
          categories: testCase.categories,
          priority: testCase.priority,
          status: testCase.status,
          mcpSteps: testCase.mcpSteps,
          suite: testCase.suite,
          type: 'fixture',
          dependencies: deps,
          file: testCase.file,
          seedFile: testCase.seedFile,
        })
      }
    }
  }

  // ── Pass 3: regular tests ──
  // TestCase → CandidateTest attribution. Load the
  // retrieval-log lookup ONCE for the whole pass (one Mongo round
  // trip per planner phase, not per test case). The helper's
  // best-effort contract returns an empty map on DB failure — the
  // loop continues, candidateTestId stays undefined, and the
  // Candidates tab honestly shows "Not scripted" for the affected
  // candidate. Conservative match (exact name, case-insensitive,
  // trim) — false-positive attribution stays at zero in exchange
  // for some false-negative attribution that the operator sees as
  // unattributed.
  const candidateNameMap = await loadRetrievalNameMapForRun(ctx.runId)

  for (const testCase of providersFirst(regularCases)) {
    const dependencies: string[] = []
    // A Requires that still has no provider once the plan's own and the
    // saved ones are counted. The `done` check refuses these, so this only
    // catches a provider lost between that check and here.
    const unresolved: string[] = []
    // Role → auth-fixture _id (existing behavior)
    if (testCase.role) {
      const fixture = await testCaseRepo.findFixturePlanByRole(variantId, testCase.role)
      if (fixture) {
        dependencies.push(fixture._id)
      } else {
        // The role resolved to no sign-in fixture. This drop used
        // to be SILENT: the test persisted with no sign-in wired and then
        // failed at the app's login wall with nothing naming the cause.
        // Warn here (matching the sibling `stateRequires` branch below,
        // which has always warned on an unresolved dependency); the
        // generator's preflight then blocks the test with the operator-
        // facing sentence before it burns any budget. Not fatal — the plan
        // is still worth persisting, and the role may become resolvable on
        // a later run. The lookup is case-insensitive, so this
        // never fires for a mere spelling/case difference.
        logRunLine(log, 'warn', { stage: 'plan', result: 'error', test: testCase.name, said: [`it signs in as ${testCase.role}, but this app has no sign-in step for that role, so it would run signed out`, 'add a sign-in for that role in Test Data'] })
      }
    }
    // stateRequires → provider _ids. Resolve from the in-flight plan
    // first (its providers are saved before the tests that need them),
    // then fall back to a saved provider of either type on the variant
    // (ADR 0041). It also logs provenance: when a stateRequires
    // entry resolves, log its rationale alongside so the plan-run audit
    // trail shows WHY the planner thought this binding was needed.
    const provenanceByStateId = new Map<string, StateRequiresProvenance>()
    for (const p of testCase.stateRequiresProvenance ?? []) {
      provenanceByStateId.set(p.stateId, p)
    }
    // The labels that resolved to a provider: an own copy is kept only for
    // one of these (ADR 0041), since a copy of a chain the test isn't
    // linked to would never run.
    const linkedLabels: string[] = []
    for (const req of testCase.stateRequires ?? []) {
      const savedProvider = providerIdByStateId.has(req) ? null : await testCaseRepo.findProviderByStateId(variantId, req)
      const providerId = providerIdByStateId.get(req) ?? savedProvider?._id
      if (providerId) {
        dependencies.push(providerId)
        linkedLabels.push(req)
        const prov = provenanceByStateId.get(req)
        if (prov) {
          // Read by people, so it names the test that provides the state.
          const provider = providerNameByStateId.get(req)
            ?? (savedProvider?.type === 'fixture' ? `the setup step "${savedProvider.name}"` : `the prerequisite test "${savedProvider?.name}"`)
          log('debug',
            `"${testCase.name}" requires "${req}", which ${provider} provides ` +
            `(found from ${prov.source}, ${prov.confidence} confidence)`,
          )
        }
      } else {
        unresolved.push(req)
      }
    }
    // A Provides label is saved only in its valid form; the `done` check
    // refuses any other, and the schema would reject the whole save.
    const stateId = testCase.stateId && isValidStateId(testCase.stateId) ? testCase.stateId : undefined
    const candidateTestId = resolveCandidateLink(testCase.name, pickIdByName, candidateNameMap)
    const keptTest = keptFor(testCase.name)
    const sources = keptTest && sourcesOf.get(keptTest)
    const replanned = replannedFor(testCase.name)
    const persisted = await testCaseRepo.upsertByName({
      workspaceId: ctx.workspaceId,
      planId: planDoc._id,
      applicationId: request.applicationId,
      variantId,
      name: testCase.name,
      description: testCase.description,
      workflow: testCase.workflow,
      intent: testCase.intent,
      categories: testCase.categories,
      priority: testCase.priority,
      status: testCase.status,
      mcpSteps: testCase.mcpSteps,
      // Persist the semantic data-field plan so
      // provisioning seeds the Test Data Set from it (not a script
      // scrape) and the generator reads `data.<key>` against it.
      // Sent every time for a test made from a team's own: one planned again
      // with no field has none, and a save left without any keeps the old.
      plannedDataFields: sources ? testCase.plannedDataFields ?? [] : testCase.plannedDataFields,
      // Only a Set picked for this run: the planner can't bring in another.
      chosenDataSetId: chosenPickedSet(testCase),
      suite: testCase.suite,
      role: testCase.role,
      type: 'test',
      stateId,
      dependencies,
      // Sent every time, an empty list included, so a re-plan that stops
      // asking for a copy shares the chain again.
      ownCopies: requiredOwnCopies(testCase.ownCopies, linkedLabels),
      // Cleanup, sent every time for the same reason: a re-plan
      // that drops it, or now finds no way to delete, clears the old one.
      // A used-up test made from a team's own keeps what it has, so a
      // cleanup a person gave it stays.
      cleanupSteps: (replanned ?? testCase).cleanupSteps ?? [],
      noCleanupReason: (replanned ?? testCase).noCleanupReason ?? '',
      // Link by the operator's explicit pick UUID when this
      // produced test's name matches a SELECTED candidate (the prompt
      // tells the planner to keep selected-test names identical so this
      // match holds); the pick wins over the retrieval name-inference
      // used for a test the planner merely invented whose name matches a
      // retrieved candidate. See `resolveCandidateLink` for the exact
      // scope of the guarantee (deterministic on the matched name, not
      // rename-proof). `upsertByName`'s merge rule preserves an existing
      // stamp on miss (undefined → no overwrite), so a re-run can't wipe
      // a link.
      candidateTestId,
      // Planned from a pick made from a team's existing test: the test
      // records that it keeps every check, so the rule holds after that
      // pick changes or is deleted.
      ...(candidateTestId && keptChecksPickIds.has(candidateTestId) ? { keepsAllChecks: true } : {}),
      // With the code of its checks, so a script is held to it whatever
      // happens to the pick.
      ...(sources ? { sourceChecks: sourceChecksOf(testCase.mcpSteps, sources) } : {}),
      file: testCase.file,
      seedFile: testCase.seedFile,
      // Reuse the vector the dedup pass already computed for this
      // case so create() persists it without a second embed call.
      // Undefined when dedup was off / the embed failed → the boot
      // backfill embeds the row later.
      embedding: dedupEmbeddings.get(testCase),
    })
    if (stateId) {
      providerIdByStateId.set(stateId, persisted._id)
      providerNameByStateId.set(stateId, `the prerequisite test "${testCase.name}"`)
    }
    // A saved test sent again with new Requires keeps notes only for the
    // deleted tests it still needs (ADR 0041); one it no longer needs would
    // block it for good.
    if ((persisted.deletedPrerequisites?.length ?? 0) > 0) {
      await testCaseRepo.keepDeletedPrerequisites(persisted._id, testCase.stateRequires ?? [])
    }
    // Saved but blocked, never saved without the link: run without the
    // state it needs, it would fail for a reason that points nowhere.
    if (unresolved.length > 0) {
      const reason = `This test requires ${unresolved.map(r => `"${r}"`).join(', ')}, but no test provides ${unresolved.length === 1 ? 'it' : 'them'}. Plan again so a test provides ${unresolved.length === 1 ? 'it' : 'them'}.`
      await testCaseRepo.markBlocked(persisted._id, reason, 'generation')
      Object.assign(persisted, { status: 'blocked', blockedReason: reason, blockedKind: 'generation' })
      logRunLine(log, 'warn', { stage: 'plan', result: 'not-written', test: testCase.name, said: [reason.trim().replace(/\.$/, '')] })
    }
    persistedCases.push(persisted)

    // The planner's pool auto-bind pass was
    // retired with the rest of the shared-sets / pool subsystem. A
    // test's data values now flow through the unified TestDataSet
    // (provisioned from `plannedDataFields` at generation time, read at
    // runtime via `readData`); there is no per-field pool source to
    // resolve here.
  }
  await linkStateFixtures()

  // A dropped repeat of a saved test with no Requires carries some: the
  // saved test gains them, as it gains a label it lacks, so an older
  // middle-of-chain test can become a prerequisite test. One that has
  // Requires keeps them; the `done` check refused a different set.
  const keptByName = new Map(keptSavedTests.map(k => [k.name, k]))
  for (const dup of droppedDuplicates) {
    const requires = (dup.stateRequires ?? []).filter(isValidStateId)
    const kept = keptByName.get(dup.name)
    const saved = existingCases.find(tc => tc.name === dup.name && tc.type !== 'fixture')
    if (!saved || !kept) continue
    const linked: string[] = []
    if (kept.requires.length === 0 && requires.length > 0) {
      const ids: string[] = []
      for (const req of requires) {
        const id = providerIdByStateId.get(req) ?? (await testCaseRepo.findProviderByStateId(variantId, req))?._id
        if (id) { ids.push(id); linked.push(req) }
      }
      if (ids.length > 0) {
        await testCaseRepo.addDependencies(saved._id, ids)
        log('debug', `"${saved.name}" now requires ${requires.map(r => `"${r}"`).join(', ')}.`)
      }
    }
    // Own copies sent with a repeat are written over the saved test's, as
    // the `done` check counted them (ADR 0041): this is how a plan asks
    // for a copy on a test that is already saved. None sent keeps its own.
    const copies = requiredOwnCopies(dup.ownCopies, [...kept.requires, ...linked])
    if (copies.length > 0 && !saved.stateId) {
      await testCaseRepo.setOwnCopies(saved._id, copies)
      log('debug', `"${saved.name}" now runs its own copy of ${copies.map(c => `"${c.stateId}"`).join(', ')}.`)
    }
  }

  // A test this plan saved can set up what a deleted prerequisite test did
  // (ADR 0041). The tests that needed the deleted one link to it, and are
  // unblocked once nothing else in their chains is missing. The `done`
  // check already refused a plan whose relink would close a loop.
  // Best effort, like every block write: the plan is saved, and the next
  // run's checks still leave a cut-off test out.
  try {
    const restored = await testCaseRepo.relinkDeletedPrerequisites(variantId)
    if (restored.relinked.length > 0) {
      logRunLine(log, 'info', { stage: 'plan', result: 'done', said: [`linked ${countSaid(restored.relinked.length, 'test')} whose prerequisite test was deleted to the test that now takes its place`, `${restored.unblocked.length} can run again`] })
    }
  } catch (err) {
    log('debug', `Could not link the tests whose prerequisite test was deleted`, String(err instanceof Error ? err.message : String(err)))
  }

  // Clear `wasConsumed` markers on tests the
  // planner re-emitted in this pass. The marker exists to signal
  // "re-plan this test"; once a re-plan has landed (the test was
  // upserted in Pass 3 above), the remediation is in flight and a
  // stale marker would pin the test to perpetual wasConsumed status.
  // Match by name — same key the run-history block in the prompt
  // surfaces; the planner is instructed to keep names stable across
  // the re-plan so this lookup works. Idempotent and best-effort —
  // a marker that can't be cleared (test wasn't re-emitted, db
  // error) is non-fatal: the test stays flagged until the NEXT
  // planner run gets a chance to re-emit.
  if (consumedPreconditionCases.length > 0) {
    const persistedRegularByName = new Map<string, typeof persistedCases[number]>()
    for (const tc of persistedCases) {
      if (tc.type !== 'fixture') persistedRegularByName.set(tc.name, tc)
    }
    let clearedCount = 0
    for (const flagged of consumedPreconditionCases) {
      const replanned = persistedRegularByName.get(flagged.name)
      if (replanned) {
        try {
          await testCaseRepo.clearWasConsumed(replanned._id)
          clearedCount++
        } catch (e) {
          log('debug', `Planner: failed to clear wasConsumed on "${flagged.name}" — marker will surface again on next plan`, String((e as Error).message))
        }
      }
    }
    if (clearedCount > 0) {
      log('debug',
        `Run-history remediation: cleared wasConsumed on ${clearedCount} of ${consumedPreconditionCases.length} ` +
        `re-planned test case(s). Markers that remain (${consumedPreconditionCases.length - clearedCount}) ` +
        `belong to tests the planner did NOT re-emit this round — they'll surface again on the next plan.`,
      )
    }
  }

  const fixturesPersisted = fixtureCases.length
  const linkedDeps = persistedCases.filter(tc => tc.type !== 'fixture' && (tc.dependencies?.length ?? 0) > 0).length
  if (fixturesPersisted > 0 || linkedDeps > 0) {
    log('debug', `Fixtures upserted: ${fixturesPersisted}; regular tests linked to fixtures: ${linkedDeps}`)
  }

  if (shredResult.overview) {
    await planRepo.updateOverview(request.applicationId, variantId, shredResult.overview)
  }

  // Planning done — advance the progress bar. The `generating` phase
  // marker is set by `runGeneratorPhase` itself; setting the
  // next phase from here silently broke resume runs, which skip the
  // planner and so left every generator log line tagged `system`.
  progress.progress = 30
  ctx.onProgress(progress)

  // Surface any SELECTED candidate the planner produced no test
  // for. A pick that drops out (the planner judged the scaffold
  // unreachable, deduped it against an existing case, or the live flow
  // didn't exist) is NOT silently materialized from its unverified steps
  // — that would bring back the retired bypass.
  // Instead we LOG it so the dropped pick is visible to the operator and
  // in the run log. Match by the same UUID link stamped above (a produced
  // test linked to the pick's id), with a normalized-name fallback for
  // robustness. Best-effort signal, never fatal.
  if (validPicks.length > 0) {
    const producedPickIds = new Set(
      persistedCases.map(tc => tc.candidateTestId).filter((id): id is string => !!id),
    )
    const producedNames = new Set(persistedCases.map(tc => tc.name.trim().toLowerCase()))
    const droppedPicks = validPicks.filter(
      c => !producedPickIds.has(c._id) && !producedNames.has(c.name.trim().toLowerCase()),
    )
    if (droppedPicks.length > 0) {
      for (const c of droppedPicks) logRunLine(log, 'warn', { stage: 'plan', result: 'not-written', test: c.name, said: ["the planner made no test for this pick, so it wasn't created", "it couldn't plan or check it in the app: the page wasn't there, a saved test already covers it, or the app has no such screen"] })
    }
  }

  // The stage's last line: the tests the plan saved.
  logRunLine(log, 'info', planDoneParts(persistedCases.length))
  agentSuccess = true
  agentTestCaseCount = persistedCases.length
  return { testCases: persistedCases, variantId, auditInputs, executionRecord, semanticDedup: semanticDedupSummary }
  })
 } finally {
  // A planning that stopped early, failed or was canceled still ends its
  // stage. The lines before it say why.
  if (!agentSuccess) logRunLine(log, 'warn', planEndedEarlyParts())
  endAndRecordAgentSpan(agentStarted, 'planner', {
    success: agentSuccess,
    iterations: agentIterations,
    output: { testCaseCount: agentTestCaseCount },
  }, ctx.tokenTracker)
 }
}
