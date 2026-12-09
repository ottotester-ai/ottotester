/**
 * The content checks the agents' finish steps run on what they made, and
 * the one way a refusal is put to an agent: the planner's on a plan, and
 * the generator's and the healer's on a script (`checkScript`,
 * `occurrencesAdded`).
 *
 * Here, in `scriptProcessing/`, because this module already holds the
 * finish-step checks for plans (`keptTestProblems`) and scripts. The pure
 * step and link checks live in the plans module (`domain/testPlans/checks/`)
 * so the plan audit reads the same ones; this adds the checks that need the
 * application side (a URL read with `urlPartsOf`), and writes every finding
 * as the message the model reads.
 *
 * Two audiences, kept apart on purpose. The model gets the full message, a
 * test's checks quoted in it, so it can fix them. The run log gets only
 * the fixed reasons and counts (`PLAN_CHECK_REASONS`): a check's words are
 * the customer's, and logs leave this server.
 */
import ts from 'typescript'
import { findSavedNumberProblems } from '@server/db/models/mcpStep.js'
import { isSignInStep } from '@ottotester/shared-types'
import {
  planLinkIssues,
  type KeptSavedTest,
  type PlanLinkIssue,
  type SavedProvider,
} from '@server/domain/testPlans/checks/linkChecks.js'
import {
  findStepProblems,
  stopsPlanner,
  type PlanTestAt,
  type StepCheckContext,
  type StepCheckId,
  type StepFinding,
  STEP_CHECKS,
} from '@server/domain/testPlans/checks/stepChecks.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import { planCheckOfProposed } from '@server/domain/candidateTests/candidateTestSteps.js'
import { ANTI_PATTERN_IDS, SCRIPT_CHECKS, findAntiPatterns, type AntiPatternId, type AntiPatternMatch } from './antiPatterns.js'
import { testAt, testDeclarations } from './testDeclarations.js'
import { urlPartsOf } from './urlChecks.js'
import { renderAssertion, typedAssertionSchema } from '@server/db/models/mcpStep.js'
import { oppositeOutcome, outcomeOfSentence, outcomesOf, type StatedOutcome } from '@server/domain/testPlans/checks/oppositeOutcome.js'
import { proposedStepsOf, scriptChecksIn, titleOf, type Assertion } from './keptChecks.js'

// ── The message ────────────────────────────────────────────────────────

/**
 * What an agent is told when its work is sent back: what happened to it,
 * what to fix, its own next step, and the list of what is wrong. Every
 * refusal of a plan, a script or an edit uses it, so each reads the same
 * way and keeps only its own next step. `why` follows a colon after
 * `what`, `note` comes after the next step, and `problems` after a colon
 * at the end.
 */
export function fixProblemsMessage(m: { what: string; why?: string; fix: string; nextStep: string; note?: string; problems?: readonly string[] }): string {
  const head = m.why ? `${m.what}: ${m.why}.` : `${m.what}.`
  const note = m.note ? `. ${m.note}` : ''
  const items = m.problems && m.problems.length > 0 ? `:\n${m.problems.join('\n')}` : '.'
  return `${head} ${m.fix}, then ${m.nextStep}${note}${items}`
}

/** What the planner is told when its plan is sent back. */
export function planNotSavedMessage(m: { why?: string; fix: string; note?: string; items?: readonly string[] }): string {
  return fixProblemsMessage({ what: 'The plan was not saved', nextStep: 'call done again', ...m, ...(m.items ? { problems: m.items } : {}) })
}

// ── Saved numbers ──────────────────────────────────────────────────────

/** Each test's number-check problems, by where the test is. */
export function savedNumberIssues(plan: unknown): Array<{ at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>; line: string }> {
  const suites = (plan as { suites?: Array<{ tests?: Array<{ name?: string; steps?: Array<{ expect?: unknown[] }> }> }> } | undefined)?.suites ?? []
  const lines: Array<{ at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>; line: string }> = []
  for (const [suiteIndex, suite] of suites.entries()) {
    for (const [testIndex, test] of (suite.tests ?? []).entries()) {
      for (const problem of findSavedNumberProblems(test.steps ?? [])) {
        lines.push({ at: { suiteIndex, testIndex }, line: `- "${test.name ?? '(unnamed test)'}": ${problem}` })
      }
    }
  }
  return lines
}

/**
 * The number-check rules across a whole plan, as one message the planner
 * can act on, or null when every test keeps them. The planner's `done`
 * handler throws this message, and the agent loop hands a thrown `done`
 * back to the model as a tool error, so it fixes the test and calls
 * `done` again instead of saving a comparison against nothing.
 */
export function planSavedNumberProblems(plan: unknown): string | null {
  const lines = savedNumberIssues(plan).map(i => i.line)
  return lines.length === 0 ? null : planNotSavedMessage({ fix: 'Fix the number checks below', items: lines })
}

// ── URL checks ─────────────────────────────────────────────────────────

/**
 * Why a plan's URL checks can't follow its data, as one message the planner
 * can act on, or null when they can. A `url_matches` whose parameter value is
 * one of that test's data values passes on a longer value too, and the text
 * would stay the same when the data changes; `url_param_equals` says the same
 * thing exactly and reads the data. Thrown from `done` like
 * `planSavedNumberProblems`.
 *
 * Refused rather than turned into the other kind: a "contains" check that
 * was meant as one would become exact without anyone asking for it. A fixed
 * parameter, such as `?tab=details`, is no test's data, so it stays. The
 * value counts by the rules the script's own check uses: at least 2
 * characters, not a file and not a value the test hands on.
 */
export function urlDataIssues(plan: unknown): Array<{ at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>; line: string }> {
  type Clause = { kind?: unknown; pattern?: unknown } | null
  type Test = {
    name?: string
    steps?: Array<{ expect?: Clause[] }>
    cleanupSteps?: Array<{ expect?: Clause[] }>
    plannedDataFields?: Array<{ key?: string; value?: unknown; kind?: string; source?: string }>
  }
  const suites = (plan as { suites?: Array<{ tests?: Test[] }> } | undefined)?.suites ?? []
  const lines: Array<{ at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>; line: string }> = []
  for (const [suiteIndex, suite] of suites.entries()) for (const [testIndex, test] of (suite.tests ?? []).entries()) {
    const keys = new Map<string, string>()
    for (const f of Array.isArray(test.plannedDataFields) ? test.plannedDataFields : []) {
      if (typeof f.value !== 'string' || f.value.trim().length < 2 || f.kind === 'file' || f.source === 'handOn') continue
      keys.set(f.value, f.key ?? '')
    }
    if (keys.size === 0) continue
    const steps = [...(test.steps ?? []).map((step, i) => ({ step, where: `step ${i + 1}` })), ...(test.cleanupSteps ?? []).map((step, i) => ({ step, where: `cleanup step ${i + 1}` }))]
    for (const { step, where } of steps) {
      for (const clause of Array.isArray(step?.expect) ? step.expect : []) {
        if (clause?.kind !== 'url_matches' || typeof clause.pattern !== 'string') continue
        for (const { param, value } of urlPartsOf(clause.pattern, 'pattern')) {
          if (param === undefined || !keys.has(value)) continue
          lines.push({ at: { suiteIndex, testIndex }, line: `- "${test.name ?? '(unnamed test)'}", ${where}: its url_matches holds the value of the data field "${keys.get(value)}" in the URL parameter "${param}". `
            + `Check that parameter with ${JSON.stringify({ kind: 'url_param_equals', param, value })}, and keep a url_matches for the rest of the address if the page matters.` })
        }
      }
    }
  }
  return lines
}

/** `urlDataIssues` as one message the planner can act on, or null. */
export function planUrlDataProblems(plan: unknown): string | null {
  const lines = urlDataIssues(plan).map(i => i.line)
  return lines.length === 0 ? null : planNotSavedMessage({ fix: 'Fix the URL checks below', items: lines })
}

// ── Links ──────────────────────────────────────────────────────────────

/**
 * The links between tests in a plan, checked against each other and against
 * the variant's saved tests, as one message the planner can act on, or null
 * when every link holds (ADR 0041). Thrown from the `done` handler like
 * `planSavedNumberProblems`, so a broken link goes back to the planner in
 * the same run instead of being saved with the link dropped. The check
 * itself is `planLinkIssues`; this only writes its findings for the planner.
 */
export function planLinkProblems(
  plan: unknown,
  saved: readonly SavedProvider[],
  kept: readonly KeptSavedTest[],
  planPrerequisiteTests: boolean,
): string | null {
  const issues = planLinkIssues(plan, saved, kept, planPrerequisiteTests)
  if (issues.length === 0) return null
  // The other kinds are never checked once prerequisite tests are off, so
  // this list is the whole of what was found.
  const labelled = issues.flatMap(i => (i.kind === 'prerequisites-off' ? [i.testName] : []))
  if (labelled.length > 0) {
    return planNotSavedMessage({
      fix: 'Prerequisite tests are turned off for this template, so no test can provide or require a state. '
        + 'Take the Provides (`stateId`) and Requires (`stateRequires`) labels, any own copies (`ownCopies`), and any `from` or `handOn` data field, off these tests, set up the data each needs in its own steps',
      items: labelled.map(name => `- "${name}"`),
    })
  }
  return planNotSavedMessage({ fix: 'Fix the links between tests below', items: issues.map(linkIssueLine) })
}

/** One line of `planLinkProblems`' message, naming the test and what to do. */
function linkIssueLine(issue: PlanLinkIssue): string {
  const form = 'Use lowercase words with hyphens and one colon, in the entity:state form, like employee:active.'
  switch (issue.kind) {
    case 'prerequisites-off':
      return `- "${issue.testName}"`
    case 'provides-form':
      return `- "${issue.testName}": the Provides label "${issue.label}" is not in the entity:state form. ${form}`
    case 'requires-form':
      return `- "${issue.testName}": the Requires label "${issue.label}" is not in the entity:state form. ${form}`
    case 'saved-label-kept':
      return `- "${issue.testName}" is a saved test that provides "${issue.savedLabel}", and sending it again can't change that. Keep "${issue.savedLabel}", or give "${issue.label}" to a new test.`
    case 'saved-requires-kept':
      return `- "${issue.testName}" is a saved test that requires ${issue.savedRequires.map(r => `"${r}"`).join(', ')}, and sending it again can't change that. Keep its Requires as they are, or plan the change as a new test.`
    case 'second-provider':
      return `- Only one test can provide "${issue.label}", but ${issue.testNames.map(n => `"${n}"`).join(', ')} all do. Keep one, and have the others require it.`
    case 'saved-provider':
      return `- "${issue.testName}": the saved test "${issue.savedName}" already provides "${issue.label}". Require "${issue.label}" instead of providing it again.`
    case 'nothing-provides':
      return `- "${issue.testName}": no test provides "${issue.label}". Add a prerequisite test that provides it, or take it out of Requires.`
    case 'requires-itself':
      return `- "${issue.testName}" requires "${issue.label}", which it provides itself. A test can't need the state it makes.`
    case 'loop':
      return `- These tests require each other in a loop, so none of them can run first: ${issue.loop.map(l => `"${l.testName}" (${l.label})`).join(' requires ')}. Break the loop.`
    case 'from-and-hand-on':
      return `- "${issue.testName}": the field ${issue.key} has a \`from\` and is \`handOn\`. A field either takes its value from a prerequisite test or hands one on, not both.`
    case 'hand-on-file':
      return `- "${issue.testName}": the field ${issue.key} is a file field. Only text values can be handed on, so take \`from\` and \`handOn\` off it.`
    case 'hand-on-without-label':
      return `- "${issue.testName}": the field ${issue.key} is \`handOn\`, but this test provides no label to hand it on under. Give the test a Provides label (\`stateId\`), or take \`handOn\` off the field.`
    case 'from-outside-chain':
      return `- "${issue.testName}": the field ${issue.key} takes its value from "${issue.label}", which isn't in this test's chain. Name a label this test requires, or one further up, or require "${issue.label}".`
    case 'from-unknown-key':
      return `- "${issue.testName}": the field ${issue.key} takes ${issue.fromKey} from "${issue.providerName}" (${issue.label}), which declares no field ${issue.fromKey}. Name one of its fields, or add ${issue.fromKey} to it.`
    case 'from-chained':
      return `- "${issue.testName}": the field ${issue.key} takes ${issue.fromKey} from "${issue.providerName}" (${issue.label}), which takes that value from another test itself. Name the label of the test that first types it in or hands it on.`
    case 'from-file-field':
      return `- "${issue.testName}": the field ${issue.key} takes ${issue.fromKey} from "${issue.providerName}" (${issue.label}), which is a file field. Only text values can be handed on.`
    case 'own-copy-on-provider':
      return `- "${issue.testName}" provides "${issue.label}", and only a test without a Provides label can ask for its own copy. Take \`ownCopies\` off it, or ask for the copy on the tests that require "${issue.label}".`
    case 'own-copy-not-required':
      return `- "${issue.testName}" asks for its own copy of "${issue.label}", which it doesn't require. Require "${issue.label}", or take it out of \`ownCopies\`.`
    case 'own-copy-detail-outside-copy':
      return `- "${issue.testName}": a detail for its own copy names "${issue.label}", which isn't in the chain this test copies. Name a label in that chain.`
    case 'own-copy-detail-unknown-key':
      return `- "${issue.testName}": a detail for its own copy sets ${issue.key} on "${issue.providerName}" (${issue.label}), which declares no field ${issue.key}. Name a field that test types in.`
    case 'own-copy-detail-not-typed': {
      const what = {
        handOn: 'a value that test hands on',
        from: 'a value that test takes from another test',
        file: 'a file field',
        checked: 'a value that test only checks',
      }[issue.why]
      return `- "${issue.testName}": a detail for its own copy sets ${issue.key} on "${issue.providerName}" (${issue.label}), which is ${what}. A detail can only set a field the test types in.`
    }
    case 'own-copy-detail-conflict':
      return `- "${issue.testName}": two details for its own copy set ${issue.key} on "${issue.label}" to different values. Keep one.`
    case 'own-copy-ambiguous-from':
      return `- "${issue.testName}": the field ${issue.key} takes its value from "${issue.label}", which this test reaches both through its own copy and through a chain it shares, so it isn't clear which one to read. Ask for its own copy of every Requires that leads to "${issue.label}", or of none of them.`
  }
}

// ── Test Data Sets ─────────────────────────────────────────────────────

/** The tests that name a Test Data Set not picked for this run, as one
 * message, or null. The save also takes such an id off, so after the
 * refusals run out it is fixed there, not left out. */
export function planUnpickedSetProblems(plan: Pick<PlaywrightPlan, 'suites'>, picked: ReadonlySet<string>): string | null {
  const unpicked = (plan.suites ?? []).flatMap(s => s.tests ?? [])
    .filter(t => typeof t.testDataSetId === 'string' && !picked.has(t.testDataSetId))
  if (unpicked.length === 0) return null
  return `These tests name a testDataSetId that isn't one of the picked Test Data Sets: ${unpicked.map(t => `"${t.name}"`).join(', ')}. `
    + 'Use an id from the "Test Data Sets the tester picked" list, or leave testDataSetId out.'
}

// ── Steps ──────────────────────────────────────────────────────────────

/** What the planner is told for one step finding, after the test's name. */
function stepFindingSays(f: StepFinding): string {
  switch (f.check) {
    case 'noChecks':
      return 'it checks nothing. Give its steps checks that fail when the feature is broken. "The steps finish without an error" is not a check.'
    case 'lastStepNoCheck':
      return 'its last step checks nothing. Check the outcome in its last step.'
    case 'weakCheck':
      return `step ${(f.stepIndex ?? 0) + 1} checks "${f.expect ?? ''}", which passes on any page that loads. Check something that only shows when the step worked.`
    case 'roleWithoutSignIn':
      return `it runs as "${f.role ?? ''}", and no sign-in step in this plan or saved signs in as that role. Add a sign-in step for "${f.role ?? ''}", or use a role that has one.`
    case 'duplicateName':
    case 'splitIdentity':
    case 'signInPageCheck':
      return ''
  }
}

/** One line per step finding, naming the test and what to change. The
 * planner's refusal and the proposer's retry both list these.
 *
 * `names` is every test's name, not only the failing ones': a name two
 * tests share gets the failing one's place, `which`, even when the other
 * passes, so the model knows which to fix. */
export function stepFindingLines(
  findings: readonly StepFinding[],
  names: readonly string[],
  which: (f: StepFinding) => string = f => `test ${f.testIndex + 1} of "${f.suite}"`,
): string[] {
  const repeated = new Set(names.filter((n, i, all) => all.indexOf(n) !== i))
  return findings.map(f => `- "${f.testName}"${repeated.has(f.testName) ? ` (${which(f)})` : ''}: ${stepFindingSays(f)}`)
}

/** The step findings that stop the planner, as one message, or null. */
export function stepProblemsMessage(findings: readonly StepFinding[], names: readonly string[]): string | null {
  if (findings.length === 0) return null
  return planNotSavedMessage({ fix: 'Fix the tests below', items: stepFindingLines(findings, names) })
}

/** A proposed test as the step checks read it. */
interface ProposedTest {
  name: string
  steps?: ReadonlyArray<{ perform?: string; expect: ReadonlyArray<{ description: string }> }>
}

/**
 * The step checks on the proposer's proposed tests: the same set the
 * planner's `done` runs (`findStepProblems`), on each test read as a plan
 * test, its checks through `planCheckOfProposed`. A proposal has no role, so
 * only the check-counting and weak checks can stop it. One that leaves
 * its steps out has nothing to check and is skipped; `steps: []` checks
 * nothing.
 *
 * `failing` is each failing proposal's index into `candidates`, and `note`
 * the retry's words for the model, or null. Pure.
 */
export function checkProposedSteps(candidates: readonly ProposedTest[]): { failing: Set<number>; note: string | null; findings: StepFinding[] } {
  const indexOf: number[] = []
  const tests = candidates.flatMap((c, i) => {
    if (!c.steps) return []
    indexOf.push(i)
    return [{ name: c.name, file: '', steps: c.steps.map(s => ({ ...(s.perform !== undefined ? { perform: s.perform } : {}), expect: s.expect.map(planCheckOfProposed) })) }]
  })
  const plan = { suites: [{ name: 'Proposed tests', tests }] } as unknown as PlaywrightPlan
  // Each finding by its place among all the candidates, as the model sent them.
  const findings = findStepProblems(plan).filter(f => stopsPlanner(f)).map(f => ({ ...f, testIndex: indexOf[f.testIndex]! }))
  const failing = new Set(findings.map(f => f.testIndex))
  const lines = stepFindingLines(findings, candidates.map(c => c.name), f => `candidate ${f.testIndex + 1}`)
  const note = findings.length === 0
    ? null
    : fixProblemsMessage({
      what: "These proposed tests can't fail when the feature is broken",
      fix: 'Fix each one as it says',
      nextStep: 'answer again with every candidate',
      problems: lines,
    })
  return { failing, note, findings }
}

// ── The finish step ────────────────────────────────────────────────────

/** A kind of finding, as the run log names it. Fixed words only. */
export type PlanCheckKind = StepCheckId | 'savedNumber' | 'urlData' | 'link' | 'unpickedSet' | 'oppositeOutcome'

export const PLAN_CHECK_REASONS: Readonly<Record<PlanCheckKind, string>> = {
  ...Object.fromEntries(Object.entries(STEP_CHECKS).map(([id, c]) => [id, c.reason])) as Record<StepCheckId, string>,
  savedNumber: 'a number check compares with nothing',
  urlData: "a URL check can't follow the test's data",
  link: 'a link between tests is wrong',
  unpickedSet: "names a Test Data Set that wasn't picked",
  oppositeOutcome: 'a check expects the opposite of its proposed test',
}

export interface PlanCheckContext {
  step: StepCheckContext
  savedProviders: readonly SavedProvider[]
  keptSavedTests: readonly KeptSavedTest[]
  planPrerequisiteTests: boolean
  pickedTestDataSetIds: ReadonlySet<string>
  /** The picked proposed test a plan test was made from, by the plan
   * test's name, with its steps and expected outcomes. Omitted: no test
   * has a source, and nothing is checked against one. */
  proposedFor?: (testName: string) => ProposedSource | undefined
}

export interface PlanCheckResult {
  /** The message for the planner, or null when nothing stops it. */
  message: string | null
  /** The kind of each finding that stops the planner, once each. */
  kinds: PlanCheckKind[]
  /** Where each test is that the save must leave out if the planner
   * doesn't fix it. A link or Test Data Set problem isn't here: the save
   * already repairs those (a broken link leaves its dependent blocked, an
   * unpicked id is taken off), so link behavior stays as it was. */
  leaveOut: Array<Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>>
  /** Every step finding, recorded ones included, for counting. */
  findings: StepFinding[]
  /** Checks of tests made from a team's own that expect the opposite of
   * their proposed test: the team's, so only counted. */
  keptOpposites: number
}

/**
 * Every content check the planner's finish step runs, on a plan whose kept
 * tests already carry their checks (`withKeptChecks`), so a check reads
 * what will be saved. A kept test's inherited checks only count: its number
 * and URL checks are the team's, so they aren't stopped either.
 *
 * The message is the first kind that has one, in a fixed order, so a plan
 * with several problems is fixed one kind at a time, as before. Pure.
 */
export function checkTestSteps(plan: PlaywrightPlan, context: PlanCheckContext): PlanCheckResult {
  const kept = (at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>): boolean => {
    const test = plan.suites[at.suiteIndex]?.tests?.[at.testIndex]
    return test ? context.step.isKept?.({ ...at, suite: plan.suites[at.suiteIndex]!.name, testName: test.name }) ?? false : false
  }
  const numbers = savedNumberIssues(plan).filter(i => !kept(i.at))
  const urls = urlDataIssues(plan).filter(i => !kept(i.at))
  const links = planLinkProblems(plan, context.savedProviders, context.keptSavedTests, context.planPrerequisiteTests)
  const unpicked = planUnpickedSetProblems(plan, context.pickedTestDataSetIds)
  const findings = findStepProblems(plan, context.step)
  const stopping = findings.filter(f => stopsPlanner(f, context.step))
  // A kept test's checks are the team's own: they aren't judged against the
  // proposed test either.
  const allOpposites = context.proposedFor ? oppositeStepFindings(plan, context.proposedFor) : []
  const opposites = allOpposites.filter(o => !kept(o.at))

  const kinds: PlanCheckKind[] = [
    ...(numbers.length > 0 ? ['savedNumber' as const] : []),
    ...(urls.length > 0 ? ['urlData' as const] : []),
    ...(links ? ['link' as const] : []),
    ...(unpicked ? ['unpickedSet' as const] : []),
    ...new Set(stopping.map(f => f.check)),
    ...(opposites.length > 0 ? ['oppositeOutcome' as const] : []),
  ]
  const message = (numbers.length > 0 ? planNotSavedMessage({ fix: 'Fix the number checks below', items: numbers.map(i => i.line) }) : null)
    ?? (urls.length > 0 ? planNotSavedMessage({ fix: 'Fix the URL checks below', items: urls.map(i => i.line) }) : null)
    ?? links
    ?? unpicked
    ?? stepProblemsMessage(stopping, (plan.suites ?? []).flatMap(s => (s.tests ?? []).map(t => t.name)))
    ?? (opposites.length > 0 ? planNotSavedMessage({ fix: 'Fix the checks below', items: opposites.map(o => o.line) }) : null)
  const key = (at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>) => `${at.suiteIndex}:${at.testIndex}`
  const leaveOut = new Map([...numbers.map(i => i.at), ...urls.map(i => i.at), ...stopping, ...opposites.map(o => o.at)].map(at => [key(at), { suiteIndex: at.suiteIndex, testIndex: at.testIndex }]))
  return { message, kinds, leaveOut: [...leaveOut.values()], findings, keptOpposites: allOpposites.length - opposites.length }
}

/** What the run log says about a set of kinds: fixed words, no check text. */
export function planCheckKindsSaid(kinds: readonly PlanCheckKind[]): string {
  return kinds.map(k => PLAN_CHECK_REASONS[k]).join('; ')
}

/**
 * How often in a run the planner's `done` may send a plan back for a
 * content problem: kept-test preservation and every check above, counted
 * together. After that, `done` takes the plan, and the save leaves out the
 * tests that still fail. An unreadable plan and the near-duplicate check
 * are not counted: one can't be saved at all, and the other uses a model.
 */
export const MAX_PLAN_REFUSALS = 2

export function refusalBudget(max = MAX_PLAN_REFUSALS): { spend(): boolean; readonly used: number; readonly max: number } {
  let used = 0
  return {
    spend() {
      if (used >= max) return false
      used++
      return true
    },
    get used() { return used },
    max,
  }
}

// ── Scripts ────────────────────────────────────────────────────────────

/** One script content finding (`SCRIPT_CHECKS`), with the test it is in. */
export interface ScriptFinding extends AntiPatternMatch {
  /** The test, by identity (`testDeclarations`), or undefined when it is
   * in none, or in one whose identity another test shares. Those form one
   * file-level group, which only counts. */
  test?: string
  /** What this finding does here: the check's own decision, except that a
   * check the team wrote in a kept test, or one outside any test, is only
   * recorded. */
  decision: 'stop' | 'record'
}

/** What the script checks know of the test a script is for, from its row.
 * Every caller passes the same, so the finish steps and the audits decide
 * alike. */
export interface ScriptCheckContext {
  /** Whether the test is a sign-in step (`isSignInStep`). */
  signInStep?: boolean
  /** The test's plan steps, which a check's `test.step` is matched to. */
  planSteps?: readonly PlanStepWords[]
}

/** A plan step, as the script checks read it. */
export type PlanStepWords = { perform?: string; expect?: unknown }

/**
 * A test's context for the script checks, from its row: whether it is a
 * sign-in step (`isSignInStep`), and its plan steps. Without a row, a file
 * under `tests/_fixtures/` is a sign-in step, read with either path
 * separator; with neither, it isn't one. The one place every caller gets it
 * from, so the generator, the healer and the heal audit decide alike.
 */
export function scriptCheckContextOf(
  row: { type?: string | null; role?: string | null; stateId?: string | null; mcpSteps?: readonly PlanStepWords[] | null } | null | undefined,
  file?: string,
): ScriptCheckContext {
  const signInStep = row ? isSignInStep(row) : /(?:^|[\\/])tests[\\/]_fixtures[\\/]/.test(file ?? '')
  return { signInStep, ...(row?.mcpSteps ? { planSteps: row.mcpSteps } : {}) }
}

/** Words that say a test is about leaving or being kept out: signing out,
 * an expired session, a refused sign-in, or the sign-in page itself. Such a
 * test has a reason to look at the sign-in page. */
const ABOUT_SIGNING_OUT = /\b(?:sign(?:s|ed|ing)?[\s-]?out|log(?:s|ged|ging)?[\s-]?out|expire[ds]?|expiry|timed?[\s-]?out|session|refuse[ds]?|reject(?:s|ed)?|denied|wrong password|invalid|(?:sign[\s-]?in|log[\s-]?in|login)\s+(?:page|screen|form))\b/i

/** Words that say a check is about signing in. */
const ABOUT_SIGNING_IN = /\b(?:sign(?:s|ed|ing)?[\s-]?in|log(?:s|ged|ging)?[\s-]?in|login)\b/i

/**
 * What a sign-in page check does in its test. Stopped only when it is sure
 * the test has no reason to look at the sign-in page: the test isn't a
 * sign-in step, its name and its plan step don't speak of signing out,
 * and the plan step's checks don't speak of signing in. A check whose plan
 * step can't be matched is recorded: a check is refused only when sure.
 */
function signInPageDecision(match: AntiPatternMatch, test: string, context: ScriptCheckContext): 'stop' | 'record' {
  if (context.signInStep || ABOUT_SIGNING_OUT.test(test)) return 'record'
  const steps = match.stepTitle !== undefined && context.planSteps ? planStepsTitled(context.planSteps)(titleOf(match.stepTitle.trim())) : undefined
  if (!steps) return 'record'
  const about = steps.some(s => ABOUT_SIGNING_OUT.test(s.perform ?? '') || s.words.some(w => ABOUT_SIGNING_OUT.test(w) || ABOUT_SIGNING_IN.test(w)))
  return about ? 'record' : 'stop'
}

/** Whether a check is inside the `test.step` of a plan step that holds a
 * check the person typed in the run's request, kept as written: one saved
 * with `requested: true`. Read from the test's own steps, so a resume or a
 * repair keeps that check as the first write did. A check whose step can't
 * be matched is not one. */
function inRequestedStep(match: AntiPatternMatch, context: ScriptCheckContext): boolean {
  if (match.stepTitle === undefined || !context.planSteps) return false
  return (planStepsTitled(context.planSteps)(titleOf(match.stepTitle.trim())) ?? []).some(s => s.requested)
}

/**
 * Every script content finding, in source order, with what each does.
 * `team` is how many of each check the team's own checks hold, for a test
 * made from a team's own (`teamScriptChecks` in `keptChecks.ts`): that many
 * of a check are the team's and are only recorded, in source order, and any
 * more are the agent's. `context` is what the test's row says
 * (`ScriptCheckContext`). Pure.
 */
export function checkScript(code: string, opts: { team?: Partial<Record<AntiPatternId, number>>; context?: ScriptCheckContext } = {}): ScriptFinding[] {
  const declarations = testDeclarations(code)
  const left = { ...opts.team }
  return findAntiPatterns(code).map(match => {
    const check = SCRIPT_CHECKS[match.id]
    const test = testAt(declarations, match.at)
    // Outside any test first: it is only counted, so it never uses up one
    // of the team's checks, which are in the test.
    let decision = test === undefined ? 'record' : check.decision
    if (decision === 'stop' && match.id === 'signInPageCheck') decision = signInPageDecision(match, test!, opts.context ?? {})
    if (decision === 'stop' && check.requestedExempt && inRequestedStep(match, opts.context ?? {})) decision = 'record'
    if (decision === 'stop' && check.inheritedExempt && (left[match.id] ?? 0) > 0) {
      left[match.id]! -= 1
      decision = 'record'
    }
    return { ...match, ...(test === undefined ? {} : { test }), decision }
  })
}

/** What the model is told for one finding: where, what, and what to do.
 * Holds the script's line, so it goes to the model and nowhere else. */
export function scriptFindingSays(f: AntiPatternMatch): string {
  const where = `line ${f.line}: \`${f.snippet}\``
  switch (f.id) {
    case 'emptyAssertion':
      return `${where} is an expect with no matcher, so it checks nothing. Add the matcher the step needs, such as toBeVisible() or toHaveText(...)`
    case 'urlRegexOr':
      return `${where} accepts more than one address, because its pattern has an alternative (|). Check the one address the step leads to`
    case 'wholePageVisible':
      return `${where} passes on any page that loads. Check something that only shows when the step worked`
    case 'silentSkipGuard':
      return `${where} runs its steps only when the element exists, so the test passes without them`
    case 'cantFail':
      return `${where} can't fail, whatever the page shows. Check something that only holds when the step worked`
    case 'caughtCheck':
      return `${where} has its failure caught, so the test goes on as if it passed. Let the check fail the test`
    case 'signInPageCheck':
      return `${where} checks the sign-in page, not the page this test is about. Check something on the page the step leads to`
  }
}

/** The findings as fixed words and counts, for logs and saved failures:
 * each check's reason, never the script's text. */
export function scriptFindingsSaid(findings: readonly Pick<ScriptFinding, 'id'>[]): string[] {
  return ANTI_PATTERN_IDS.flatMap(id => {
    const n = findings.filter(f => f.id === id).length
    return n === 0 ? [] : [n === 1 ? SCRIPT_CHECKS[id].reason : `${SCRIPT_CHECKS[id].reason} (${n})`]
  })
}

/** How many of each check a test holds, by what each does there, the
 * file-level group under ''. */
function countsByTest(code: string, context: ScriptCheckContext): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  for (const f of checkScript(code, { context })) {
    const key = f.test ?? ''
    const row = out.get(key) ?? new Map<string, number>()
    const what = `${f.id} ${f.decision}`
    row.set(what, (row.get(what) ?? 0) + 1)
    out.set(key, row)
  }
  return out
}

/** One check a script gained in one test, or in the file-level group. */
export interface AddedOccurrence {
  id: AntiPatternId
  /** The test, by identity; undefined for the file-level group. */
  test?: string
  before: number
  after: number
  /** Whether the ones gained stop there. A sign-in page check stops only in
   * some places (`checkScript`), so this is read per occurrence. */
  stops: boolean
}

/**
 * The checks an edit adds: each test where `after` holds more of a check
 * than `before` did, matched by identity, so moving one to another line or
 * leaving an old one alone adds nothing, and two tests are never netted
 * against each other. The file-level group is compared by count too. The
 * one rule the healer's edit guard and the heal audit share. Pure.
 */
export function occurrencesAdded(before: string, after: string, context: ScriptCheckContext = {}): AddedOccurrence[] {
  const was = countsByTest(before, context)
  const out: AddedOccurrence[] = []
  for (const [key, row] of countsByTest(after, context)) {
    for (const [what, n] of row) {
      const had = was.get(key)?.get(what) ?? 0
      const [id, decision] = what.split(' ') as [AntiPatternId, 'stop' | 'record']
      if (n > had) out.push({ id, ...(key === '' ? {} : { test: key }), before: had, after: n, stops: decision === 'stop' })
    }
  }
  return out
}

/** The added occurrences that stop an edit: a stop check, in a test. */
export function stoppingOccurrences(added: readonly AddedOccurrence[]): AddedOccurrence[] {
  return added.filter(a => a.test !== undefined && a.stops)
}

// ── Opposite outcomes ──────────────────────────────────────────────────

/** A picked proposed test, as the opposite-outcome check reads its source. */
export interface ProposedSource {
  name: string
  description?: string
  steps?: ReadonlyArray<{ perform?: string; expect: ReadonlyArray<{ description: string }> }>
}

/** A plan test's checks, as words. A malformed clause says nothing. */
function checkWordsOf(step: { expect?: unknown }): string[] {
  return (Array.isArray(step.expect) ? step.expect : []).flatMap(raw => {
    const parsed = typedAssertionSchema.safeParse(raw)
    return parsed.success ? [renderAssertion(parsed.data)] : []
  })
}

/**
 * Each plan step check that expects the opposite of its proposed test
 * (`oppositeOutcome`), with where it is and the line the planner is told.
 *
 * A step's source is the proposed step that holds one of the step's own
 * checks (`proposedStepsOf`, its own positions only), and the proposed
 * test's outcomes as a whole when no step does: a test proposed from a
 * document, whose checks the planner rewords, or a step it gives to a
 * neighbor. A proposed test without steps is its description. Its words
 * are read as plan checks read them (`planCheckOfProposed`). Pure.
 */
export function oppositeStepFindings(
  plan: Pick<PlaywrightPlan, 'suites'>,
  proposedFor: (testName: string) => ProposedSource | undefined,
): Array<{ at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>; stepIndex: number; line: string }> {
  const out: Array<{ at: Pick<PlanTestAt, 'suiteIndex' | 'testIndex'>; stepIndex: number; line: string }> = []
  for (const [suiteIndex, suite] of (plan.suites ?? []).entries()) {
    for (const [testIndex, test] of (suite.tests ?? []).entries()) {
      const proposed = proposedFor(test.name)
      if (!proposed) continue
      const wordsOf = (expects: ReadonlyArray<{ description: string }>) => expects.map(e => planCheckOfProposed(e).text)
      const whole = proposed.steps ? proposed.steps.flatMap(s => wordsOf(s.expect)) : [proposed.description ?? '']
      const own = proposed.steps ? proposedStepsOf(test.steps ?? [], { name: proposed.name, steps: proposed.steps }, { ownOnly: true }) : []
      for (const [stepIndex, step] of (test.steps ?? []).entries()) {
        const at = own[stepIndex]
        const source = at !== undefined ? wordsOf(proposed.steps![at - 1]!.expect) : whole
        for (const check of checkWordsOf(step)) {
          if (!oppositeOutcome(source, outcomeOfSentence(check))) continue
          const said = source.find(w => outcomesOf([w]).size > 0) ?? source[0] ?? ''
          out.push({
            at: { suiteIndex, testIndex },
            stepIndex,
            line: `- "${test.name}": step ${stepIndex + 1} expects "${check}", but its proposed test says "${said}". Check the outcome the proposed test asks for.`,
          })
        }
      }
    }
  }
  return out
}

/** The outcome a script's check states, from a fixed table of its written
 * forms: a locator found by an empty-results text that `toBeVisible()`, or
 * `toHaveText`/`toContainText` of one. Anything else, any written `not`
 * and `toBeHidden` among it, is unjudged. */
function scriptOutcomeOf(a: Assertion): StatedOutcome | undefined {
  if (a.written.not) return undefined
  // A text, or a pattern's own words: `/No Records Found/` says the same.
  const texts = (values: readonly unknown[]) => values.flatMap(v => (v && typeof v === 'object' && 'text' in v && typeof v.text === 'string' ? [v.text]
    : v && typeof v === 'object' && 'pattern' in v && typeof v.pattern === 'string' ? [v.pattern.replace(/\\s[+*]?/g, ' ').replace(/[\\^$]/g, '')] : []))
  const said = a.written.matcher === 'toBeVisible' ? texts(a.foundBy)
    : a.written.matcher === 'toHaveText' || a.written.matcher === 'toContainText' ? texts(a.values)
      : []
  return said.some(t => outcomeOfSentence(t) === 'empty') ? 'empty' : undefined
}

/**
 * The plan steps a script's `test.step` title names: by the step's action,
 * or by its first check's words, as the generator titles a step. Every one
 * a title names, or undefined for none. The one way the script checks find
 * a check's plan step.
 */
/** The titles a script's `test.step` can give a plan step: its action, and
 * its first check's words, each as titles are compared (`titleOf`). The one
 * rule for both the script checks and the run log's lines. */
function titlesOfPlanStep(step: PlanStepWords, words: readonly string[] = checkWordsOf(step)): Set<string> {
  return new Set([step.perform, words[0]].flatMap(t => (t?.trim() ? [titleOf(t.trim())] : [])))
}

function planStepsTitled(planSteps: readonly PlanStepWords[]): (title: string) => Array<{ perform?: string; words: string[]; requested: boolean }> | undefined {
  const byTitle = new Map<string, Array<{ perform?: string; words: string[]; requested: boolean }>>()
  for (const step of planSteps) {
    const words = checkWordsOf(step)
    // Whether the step holds a check the person typed in the run's request.
    const requested = Array.isArray(step.expect) && step.expect.some(a => (a as { requested?: unknown } | null)?.requested === true)
    for (const title of titlesOfPlanStep(step, words)) {
      byTitle.set(title, [...(byTitle.get(title) ?? []), { ...(step.perform !== undefined ? { perform: step.perform } : {}), words, requested }])
    }
  }
  return title => byTitle.get(title)
}

/**
 * The plan step a script's `test.step` title names, by the same rule the
 * script checks use (`titlesOfPlanStep`): its number (from 1) and its words,
 * the action or else its first check. Undefined when no step has that title,
 * or when two different steps do, so a line never names the wrong one. Pure.
 */
export function planStepOfTitle(
  planSteps: readonly PlanStepWords[],
  title: string,
): { number: number; words: string } | undefined {
  const wanted = titleOf(title.trim())
  if (!wanted) return undefined
  const named = planSteps.flatMap((step, i) => {
    const checks = checkWordsOf(step)
    if (!titlesOfPlanStep(step, checks).has(wanted)) return []
    const words = (step.perform?.trim() || checks[0]?.trim() || '').replace(/\s+/g, ' ')
    return [{ number: i + 1, words }]
  })
  return named.length === 1 ? named[0] : undefined
}

/**
 * The number (from 1) of the plan step some words name. As a `test.step`
 * title (`of: 'title'`): the step that title is (`planStepOfTitle`), or else
 * the one step that holds a check in those words, as a test made from a
 * team's own titles each check's step. As a check's words (`of: 'check'`):
 * the one step holding that check first, so a step whose action has the
 * same words never takes it. Undefined when no step, or more than one, has
 * them. Pure.
 */
export function planStepNumberOf(planSteps: readonly PlanStepWords[], words: string, of: 'title' | 'check' = 'title'): number | undefined {
  const holder = (): number | undefined => {
    const wanted = titleOf(words.trim())
    if (!wanted) return undefined
    const holding = planSteps.flatMap((step, i) => (checkWordsOf(step).some(w => titleOf(w.trim()) === wanted) ? [i + 1] : []))
    return holding.length === 1 ? holding[0] : undefined
  }
  if (of === 'check') return holder() ?? planStepOfTitle(planSteps, words)?.number
  return planStepOfTitle(planSteps, words)?.number ?? holder()
}

/**
 * The plan steps a script's lines fall in: each line's innermost
 * `test.step` with a plain title, named by `planStepNumberOf`. `all` says
 * whether every line found one. Each number once, in order. Lines are from
 * 1, as the compiler gives them. Pure.
 */
export function planStepsOfLines(
  code: string,
  lines: readonly number[],
  planSteps: readonly PlanStepWords[],
): { steps: number[]; all: boolean } {
  const sf = ts.createSourceFile('script.ts', code, ts.ScriptTarget.Latest, true)
  const spans: Array<{ from: number; to: number; depth: number; step: number | undefined }> = []
  let depth = 0
  const visit = (node: ts.Node): void => {
    let inStep = false
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'step') {
      const title = node.arguments[0]
      if (title && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) {
        spans.push({
          from: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          to: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
          depth,
          step: planStepNumberOf(planSteps, title.text),
        })
        inStep = true
        depth++
      }
    }
    ts.forEachChild(node, visit)
    if (inStep) depth--
  }
  visit(sf)
  const found = lines.map(line => spans
    .filter(s => s.from <= line && line <= s.to)
    // The innermost: the shortest, and of two on the same lines, the deeper.
    .sort((a, b) => (a.to - a.from) - (b.to - b.from) || b.depth - a.depth)[0]?.step)
  const steps = [...new Set(found.filter((n): n is number => n !== undefined))].sort((a, b) => a - b)
  return { steps, all: lines.length > 0 && found.every(n => n !== undefined) }
}

/**
 * Each script check that expects the opposite of its plan step: the plan
 * step whose words title the script's `test.step`. A step whose title
 * matches no plan step is left unjudged and counted. Pure.
 */
export function scriptOutcomeFindings(
  code: string,
  planSteps: readonly PlanStepWords[],
): { problems: string[]; unjudgedSteps: number } {
  // Two plan steps that share a title but say different things leave that
  // title unjudged, rather than one silently winning.
  const titled = planStepsTitled(planSteps)
  const sourceOf = (title: string): string[] | undefined => {
    const all = titled(title)?.map(s => s.words)
    if (!all) return undefined
    return all.every(w => JSON.stringify(w) === JSON.stringify(all[0])) ? all[0] : undefined
  }
  const problems: string[] = []
  let unjudgedSteps = 0
  for (const step of scriptChecksIn(code).steps) {
    const source = sourceOf(step.title)
    if (!source) {
      unjudgedSteps++
      continue
    }
    for (const a of step.assertions) {
      if (oppositeOutcome(source, scriptOutcomeOf(a))) {
        problems.push(`the step "${step.said}" checks \`${a.code}\`, which expects the opposite of the plan step: "${source.find(w => outcomesOf([w]).size > 0) ?? source[0] ?? ''}". Check the outcome the plan step asks for`)
      }
    }
  }
  return { problems, unjudgedSteps }
}
