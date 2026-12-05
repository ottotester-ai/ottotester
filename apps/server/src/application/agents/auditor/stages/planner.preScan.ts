/**
 * Deterministic pre-scan for the planner-stage auditor.
 *
 * Mirrors the generator-stage `scriptProcessing/antiPatterns.ts` pattern:
 * pure functions that detect identifiable failure shapes in the
 * planner's JSON output, returning structured results the LLM judge
 * treats as authoritative facts. Cost is zero per call (no LLM tokens),
 * variance is zero across runs (deterministic), and the catch surface
 * is the most egregious planner failures — leaving the LLM to grade
 * the subjective dimensions.
 *
 * Seven flags implemented:
 *
 * The step flags are the shared step checks (`findStepProblems`), the same
 * ones the planner's `done` runs, so the two can't disagree. "The steps
 * finish without an error" counts as no check in both.
 *
 *   - `testWithNoExpects`        — a test whose every step has `expect: []`.
 *                                  Asserts nothing, passes on any non-
 *                                  crashing run.
 *   - `outcomeStepMissingExpect` — a non-fixture test where the LAST step
 *                                  has `expect: []`. The outcome assertion
 *                                  is the whole point of a test; an empty
 *                                  final step means the test walked away
 *                                  without verifying its result. (Fixtures
 *                                  are setup steps; the implicit
 *                                  "did login succeed" assertion comes
 *                                  from the storage-state write, not from
 *                                  a final expect — so we skip them.)
 *   - `weakExpect`            — an expect string that matches a known-
 *                                  weak-check pattern ("page is visible",
 *                                  "list is populated", etc.), or a typed
 *                                  visible check on the whole page ("the
 *                                  page body"). Passes on any non-empty
 *                                  page; proves nothing. Patterns mined
 *                                  from the planner system prompt's
 *                                  anti-pattern examples.
 *   - `duplicateTestNames`       — two or more tests with the same `name`.
 *                                  The planner is supposed to dedupe; an
 *                                  exact-name duplicate is unambiguous
 *                                  padding.
 *   - `missingFixtureForRole`    — a regular test runs as a role that no
 *                                  sign-in step in the plan, and none of
 *                                  the variant's saved ones, signs in as.
 *                                  Role and type by the save's own rule
 *                                  (`savedRoleAndType`), roles compared as
 *                                  the sign-in lookup compares them, and a
 *                                  setup step for a state is not cover.
 *   - `splitIdentityFields`      — a test that split one identity across
 *                                  a `fill` and an `assertion` data field.
 *                                  Forensic only; see its detector.
 *   - `requiresNothingProvides`  — a test that requires a label (ADR 0041)
 *                                  that no test in the plan and no saved
 *                                  test provides. It is the planner
 *                                  `done` tool's own link check
 *                                  (`planLinkIssues`), not a copy, so the
 *                                  two can't disagree. `done` refuses such
 *                                  a plan, so this catches the planner's
 *                                  last-step answer, which skips `done`.
 *                                  Shown to the grader only; like
 *                                  `splitIdentityFields`, it isn't saved
 *                                  with the scores.
 *
 * Two flags ADR 0014 lists but defers from PR 2:
 *
 *   - `tagSpam` — would require knowing each test's category tags, but
 *     the planner output schema doesn't include per-test categories.
 *     The dispatcher's `inferCategories(name, mcpSteps)` is the only
 *     path today, and pre-scan that relied on inference would not be
 *     deterministic in the spirit of the rubric. Deferred until either
 *     (a) the planner emits categories explicitly (same prompt + rollout
 *     dance as PR 1's intent), or (b) we accept inference noise.
 *
 *   - `unknownCategory` — same shape problem as `tagSpam`. Same deferral.
 *
 * Output shape: every flag has a uniform `matched: boolean` (uniform
 * "did this fire?" axis for the rubric prose) plus flag-specific detail.
 * The detail shapes differ across flags because each flag's natural
 * signal is different (a list of offending tests, a list of expect
 * locations, a list of duplicate-name groups). The generator's uniform
 * `{ matched, locations }` shape worked because all three generator
 * flags are line-position matches in source; planner output isn't
 * source, so the locations metaphor doesn't apply cleanly.
 */
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import type { SplitIdentityPair } from '@server/db/models/plannedDataField.js'
import { isValidStateId, pickTestsWithChains, savedRoleAndType } from '@server/domain/testCases/index.js'
import {
  planLinkIssues,
  planLinksOnceSaved,
  providersOnceSaved,
  type KeptSavedTest,
  type SavedProvider,
} from '@server/domain/testPlans/checks/linkChecks.js'
import { findStepProblems, type StepFinding } from '@server/domain/testPlans/checks/stepChecks.js'
import { oppositeStepFindings, type ProposedSource } from '@server/application/scriptProcessing/outputChecks.js'
import { normalizeName } from '@server/application/candidateTests/inferCandidateId.js'

// The lists moved to the shared step checks with the predicates; kept
// exported from here for the audit's own callers and tests.
export { WHOLE_PAGE_TARGETS, WHOLE_PAGE_SELECTORS, WEAK_EXPECT_PATTERNS, isWholePageTarget } from '@server/domain/testPlans/checks/stepChecks.js'

// ── Per-flag result types ─────────────────────────────────────────

/** Identifies a test offending some plan-shape rule. */
export interface TestOffender {
  /** Test name as declared in the plan. */
  testName: string
  /** Containing suite name (for human-readable citation). */
  suite: string
}

/** Identifies a specific expect clause at a (test, step) coordinate. */
export interface WeakExpectLocation {
  testName: string
  suite: string
  /** 0-indexed step within the test. */
  stepIndex: number
  /** The rendered expect clause that matched a weak-check pattern (typed
   * assertions are rendered via `renderAssertion` before the pattern
   * test, so the citation reads as English prose). */
  expect: string
}

/** Identifies a duplicate test name and which suites it appears in. */
export interface DuplicateNameEntry {
  name: string
  /** Names of suites this duplicate appears in (length ≥ 2 by definition). */
  suites: string[]
}

/** A test that split one identity across separate `plannedDataFields`
 * — e.g. a `searchUsername` fill and a `createdUsername` assertion of
 * the same value. Forensic signal for planner adherence;
 * the shred path repairs the equal-value case deterministically, so
 * this measures how often the raw planner still emits the split. */
export interface SplitIdentityOffender extends TestOffender {
  pairs: SplitIdentityPair[]
}

/** Identifies a role declared on a regular test with no fixture coverage. */
export interface MissingFixtureOffender extends TestOffender {
  /** The role string the test declared. */
  role: string
}

/** A test that requires a label nothing provides, in the plan or saved. */
export interface RequiresNothingProvidesOffender extends TestOffender {
  /** The label the test requires. */
  label: string
}

export interface PlannerPreScanResult {
  testWithNoExpects: { matched: boolean; offenders: TestOffender[] }
  outcomeStepMissingExpect: { matched: boolean; offenders: TestOffender[] }
  weakExpect: { matched: boolean; locations: WeakExpectLocation[] }
  /** A plan check on the sign-in page's heading, button or form, in a test
   * that isn't a sign-in step. A diagnostic: it caps no score. */
  signInPageCheck: { matched: boolean; locations: WeakExpectLocation[] }
  duplicateTestNames: { matched: boolean; duplicates: DuplicateNameEntry[] }
  missingFixtureForRole: { matched: boolean; offenders: MissingFixtureOffender[] }
  splitIdentityFields: { matched: boolean; offenders: SplitIdentityOffender[] }
  requiresNothingProvides: { matched: boolean; offenders: RequiresNothingProvidesOffender[] }
  /** A plan step check that expects the opposite of the picked proposed
   * test it came from: the planner's `done` check (`oppositeStepFindings`),
   * so the two agree. Present only when the plan had picked proposed
   * tests. */
  oppositeOutcome?: { matched: boolean; locations: Array<TestOffender & { stepIndex: number }> }
}

/** The variant's saved tests as the link checks read them: the ones that
 * provide a label, and the ones a same-named plan test leaves as they are.
 * The same lists the planner's `done` check reads. */
export interface PlanLinkContext {
  savedProviders?: readonly SavedProvider[]
  keptSavedTests?: readonly KeptSavedTest[]
  /** The template's "Automatically plan prerequisite tests". Off, the save
   * takes every label off, so no link is checked. Omitted means on. */
  planPrerequisiteTests?: boolean
  /** The variant's login roles, as the save reads them to work out a test's
   * role and whether it is a sign-in step (`savedRoleAndType`), so the
   * counted tests leave out the sign-in steps the save makes. */
  availableRoles?: readonly string[]
}

export interface PlannerPreScanInput {
  plan: PlaywrightPlan
  /** Variant-level context the scan needs. Optional — when omitted, the
   * relevant flags fall back to plan-only inspection. Specifically,
   * `missingFixtureForRole` without `existingFixtureRoles` will report
   * any test whose role isn't covered by an in-plan fixture, even if
   * the variant has an existing fixture for that role outside the plan,
   * and `requiresNothingProvides` without `savedProviders` will report a
   * Requires that only a saved test provides. */
  context?: PlanLinkContext & {
    /** The roles the variant's saved sign-in steps sign in as. Not setup
     * steps for a state, which make a state rather than sign in. */
    existingFixtureRoles?: string[]
    /** The picked proposed tests, with their steps and outcomes, as the
     * planner's `done` compared the plan with. */
    pickedCandidates?: readonly ProposedSource[]
  }
}

// ── Public entry point ────────────────────────────────────────────

/** Run every flag against the plan. Pure — no I/O, no side effects.
 * Returns a complete result object (every flag present, empty offenders/
 * locations arrays when nothing fires) so callers can iterate without
 * null checks. Mirrors the shape contract of `scanAntiPatterns` in
 * `scriptProcessing/antiPatterns.ts`. */
export function scanPlannerPlan(input: PlannerPreScanInput): PlannerPreScanResult {
  // The same checks, with the same rules, as the planner's `done` runs
  // (`findStepProblems`). The audit grades what was saved, so every
  // finding counts here, a kept test's inherited ones included.
  const findings = findStepProblems(input.plan, {
    availableRoles: input.context?.availableRoles ?? [],
    savedSignInRoles: input.context?.existingFixtureRoles ?? [],
  })
  const of = (check: StepFinding['check']) => findings.filter(f => f.check === check)
  const offender = (f: StepFinding): TestOffender => ({ testName: f.testName, suite: f.suite })
  const noExpects = of('noChecks').map(offender)
  const lastStep = of('lastStepNoCheck').map(offender)
  const weak = of('weakCheck').map(f => ({ ...offender(f), stepIndex: f.stepIndex ?? 0, expect: f.expect ?? '' }))
  const signInPage = of('signInPageCheck').map(f => ({ ...offender(f), stepIndex: f.stepIndex ?? 0, expect: f.expect ?? '' }))
  const missingRole = of('roleWithoutSignIn').map(f => ({ ...offender(f), role: f.role ?? '' }))
  const split = of('splitIdentity').map(f => ({ ...offender(f), pairs: f.pairs ?? ([] as SplitIdentityPair[]) }))
  const duplicates = duplicateNamesOf(of('duplicateName'))
  const requires = scanRequiresNothingProvides(input.plan, input.context ?? {})
  return {
    testWithNoExpects: { matched: noExpects.length > 0, offenders: noExpects },
    outcomeStepMissingExpect: { matched: lastStep.length > 0, offenders: lastStep },
    weakExpect: { matched: weak.length > 0, locations: weak },
    signInPageCheck: { matched: signInPage.length > 0, locations: signInPage },
    duplicateTestNames: { matched: duplicates.length > 0, duplicates },
    missingFixtureForRole: { matched: missingRole.length > 0, offenders: missingRole },
    splitIdentityFields: { matched: split.length > 0, offenders: split },
    requiresNothingProvides: requires,
    ...(input.context?.pickedCandidates ? { oppositeOutcome: oppositeOf(input.plan, input.context.pickedCandidates) } : {}),
  }
}

/** The opposite-outcome findings, by test and step, from the same check
 * the planner's `done` runs. */
function oppositeOf(plan: PlaywrightPlan, picked: readonly ProposedSource[]): NonNullable<PlannerPreScanResult['oppositeOutcome']> {
  // Matched by name the way the planner matches a pick (`normalizeName`).
  const byName = new Map(picked.map(p => [normalizeName(p.name), p]))
  const locations = oppositeStepFindings(plan, name => byName.get(normalizeName(name))).map(f => {
    const suite = plan.suites[f.at.suiteIndex]!
    return { testName: suite.tests[f.at.testIndex]!.name, suite: suite.name, stepIndex: f.stepIndex }
  })
  return { matched: locations.length > 0, locations }
}

/** Each repeated name once, with the suite of every place it is, in plan
 * order. */
function duplicateNamesOf(found: readonly StepFinding[]): DuplicateNameEntry[] {
  const byName = new Map<string, string[]>()
  for (const f of found) byName.set(f.testName, [...(byName.get(f.testName) ?? []), f.suite])
  return [...byName].map(([name, suites]) => ({ name, suites }))
}

/**
 * How many of a plan's tests count toward "Max test cases", by the one
 * counting rule, `pickTestsWithChains`: a normal test counts unless
 * something else in the plan requires it, through the plan's own links or
 * a saved test's. Setup steps don't count, and nor do the prerequisite
 * tests the counted tests need. A test with a label that nothing requires
 * still counts.
 *
 * Each part reads the rule the save uses, not a copy: a test's links are
 * the ones it will be saved with (`planLinksOnceSaved`), a label's
 * provider is the one the save links to (`providersOnceSaved`), and
 * whether a test is a sign-in step is the save's own inference
 * (`savedRoleAndType`), so a sign-in step the planner sent without
 * `type: "fixture"` doesn't count. With prerequisite tests turned off the
 * save takes every label off, so every normal test counts.
 *
 * The rows are the plan's tests, keyed by position. A saved test is never
 * a row, so it never counts, but its links are followed: a plan test that
 * a saved prerequisite needs is required.
 */
export function countTestsTowardMax(plan: PlaywrightPlan, context: PlanLinkContext = {}): number {
  const linksOn = context.planPrerequisiteTests !== false
  const saved = linksOn ? context.savedProviders ?? [] : []
  const planTests = (plan.suites ?? []).flatMap(suite => suite.tests ?? [])
  const tests = planLinksOnceSaved(plan, context.keptSavedTests ?? []).map((t, i) => ({ ...t, key: `plan:${i}` }))
  const providers = linksOn ? providersOnceSaved(tests, saved) : new Map()
  const idOf = (label: string): string | undefined => {
    const provider = providers.get(label)
    if (!provider) return undefined
    return 'planTest' in provider ? provider.planTest.key : `saved:${label}`
  }
  // A test's own label is not a link: `done` refuses that shape, and it
  // must not stop the test counting.
  const idsOf = (labels: readonly string[], self: string) => labels
    .filter(label => linksOn && isValidStateId(label))
    .flatMap(label => {
      const id = idOf(label)
      return id && id !== self ? [id] : []
    })
  const roles = context.availableRoles ?? []
  const rows = tests.map((t, i) => ({
    _id: t.key,
    type: savedRoleAndType(planTests[i], roles).type,
    dependencies: idsOf(t.requires, t.key),
  }))
  const savedById = new Map(saved.map(s => [`saved:${s.stateId}`, s]))
  const linksOf = (id: string) => {
    const s = savedById.get(id)
    return s ? idsOf(s.requires, id) : undefined
  }
  return pickTestsWithChains(rows, Number.POSITIVE_INFINITY, [], linksOf).countable
}

// ── Per-flag detectors ────────────────────────────────────────────

/** A Requires that no test in the plan and no saved test provides, read
 * from the planner `done` check's own list (`planLinkIssues`), so the
 * grader and `done` find the same broken links. The test's suite is the
 * first one holding a test of that name. */
function scanRequiresNothingProvides(
  plan: PlaywrightPlan,
  context: PlanLinkContext,
): { matched: boolean; offenders: RequiresNothingProvidesOffender[] } {
  const suiteOf = new Map<string, string>()
  for (const suite of plan.suites ?? []) {
    for (const test of suite.tests ?? []) {
      if (!suiteOf.has(test.name)) suiteOf.set(test.name, suite.name)
    }
  }
  const issues = planLinkIssues(
    plan,
    context.savedProviders ?? [],
    context.keptSavedTests ?? [],
    context.planPrerequisiteTests !== false,
  )
  const offenders = issues.flatMap(issue => (issue.kind === 'nothing-provides'
    ? [{ testName: issue.testName, suite: suiteOf.get(issue.testName) ?? '', label: issue.label }]
    : []))
  return { matched: offenders.length > 0, offenders }
}
