/**
 * The checks on a plan's tests as steps: what each test checks, and
 * whether it can run as the role it names. One set, read by the planner's
 * `done` (which sends a failing plan back) and by the plan audit (which
 * grades what got through), so the two find the same things.
 *
 * Here, in the plans module, because these read only the plan and context
 * that has already been read: the variant's login roles and its saved
 * sign-in steps. They lived in the plan audit's pre-scan, which only graded;
 * the planner's checks must not depend on audit-owned code. Pure: nothing
 * here reads the database or imports from `application/`.
 *
 * Each check says itself whether it stops the planner or is only recorded,
 * and whether a check a kept test inherited from the team's test is exempt.
 * Callers can't change either. A test is named by its position, not its
 * name, because two tests can share a name, even in one suite.
 */
import { checkWordsKey, renderAssertion, typedAssertionSchema } from '@server/db/models/mcpStep.js'
import { findSplitIdentityFields, type SplitIdentityPair } from '@server/db/models/plannedDataField.js'
import { normalizeRole } from '@server/db/normalizeRole.js'
import { STEPS_FINISH_CHECK } from '@server/domain/candidateTests/candidateTestSteps.js'
import { savedRoleAndType } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan, PlaywrightPlanTest } from '../types.js'
import { sentencesOf } from './oppositeOutcome.js'

// ── Whole-page targets ────────────────────────────────────────────

/** Plan targets that mean the whole page. A check that the whole page is
 * visible passes on every page that loads at all, so it proves nothing.
 * Matched exactly, ignoring case, extra spaces and a leading "the"
 * (`isWholePageTarget`). A list, not a looser pattern, so "the page
 * title" or "the order summary on the page" stays a real target.
 * "document" and "window" are left out on purpose: a PDF viewer's
 * document or a pop-up window can be the real thing under test. */
export const WHOLE_PAGE_TARGETS: readonly string[] = [
  'page',
  'page body',
  'body',
  'screen',
  'whole page',
  'entire page',
  'whole screen',
  'entire screen',
  // An app's shell: there on every page the app draws, the sign-in page
  // included. Matched exactly like the rest, so "the app's settings
  // panel" is still a real target.
  'main content',
  'app',
]

/** Selectors that mean the whole page. Kept apart from the word list on
 * purpose: words never go through this rule and selectors never go
 * through the word rule, so a selector like `screen` (an element's name)
 * is never read as the word "screen". The generator's scanner reuses
 * this list for `page.locator(...)`. */
export const WHOLE_PAGE_SELECTORS: readonly string[] = [
  'body',
  'html',
  ':root',
  // An app's shell: the element a framework draws every page into.
  '#root',
  '#app',
  '#__next',
  'main',
]

/** Lowercase, squeeze spaces, drop one leading "the". */
function normalizeTargetWords(target: string): string {
  return target.trim().replace(/\s+/g, ' ').toLowerCase().replace(/^the /, '')
}

/** True when a plan check's target means the whole page: either its
 * words are one of `WHOLE_PAGE_TARGETS`, or it is exactly one of
 * `WHOLE_PAGE_SELECTORS`. Planners are told to write targets as words,
 * but some write a selector anyway, so a plan target is tried against
 * both lists, each by its own rule. */
export function isWholePageTarget(target: string): boolean {
  return WHOLE_PAGE_TARGETS.includes(normalizeTargetWords(target))
    || WHOLE_PAGE_SELECTORS.includes(target)
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** "<whole-page noun> is visible / loads / has loaded ...", whole string.
 * "page" and "screen" may have up to two words before them ("The PIM page
 * loads"): any page that loads at all passes that check, whatever its
 * name. A check that goes on to say more ("... and shows the table") stays
 * a real check, because the pattern must match the whole string. */
function wholePageProsePattern(): RegExp {
  const nouns = WHOLE_PAGE_TARGETS
    .map(t => t.split(' ').map(escapeRe).join('\\s+'))
    .join('|')
  const named = "(?:[\\w'-]+\\s+){1,2}(?:page|screen)"
  const verbs = '(?:is\\s+visible|is\\s+shown|is\\s+displayed|displays|loads|loaded|has\\s+loaded|is\\s+loaded|renders|appears)'
  return new RegExp(
    `^\\s*(?:the\\s+)?(?:${nouns}|${named})\\s+${verbs}\\s*(?:correctly|properly|successfully|as\\s+expected)?\\s*\\.?\\s*$`,
    'i',
  )
}

/** "the <selector> element is visible / is shown", whole string, where the
 * selector is exactly one of `WHOLE_PAGE_SELECTORS`, optionally in
 * backticks or quotes. Read from that list, not copied into the word list,
 * so words and selectors stay apart. */
function wholePageSelectorProsePattern(): RegExp {
  const selectors = WHOLE_PAGE_SELECTORS.map(escapeRe).join('|')
  return new RegExp(
    `^\\s*(?:the\\s+)?([\`'"]?)(?:${selectors})\\1\\s+element\\s+is\\s+(?:visible|shown)\\s*\\.?\\s*$`,
    'i',
  )
}

/** Checks that are true on any non-empty page, as the planner's own prompt
 * calls them out. Kept conservative: only phrases whose emptiness is
 * unambiguous. Each matches the whole check, ignoring case, so a longer
 * check that only starts the same way ("the success page is visible and
 * shows the order number") stays a real check. */
export const WEAK_EXPECT_PATTERNS: readonly RegExp[] = [
  /^\s*(?:the\s+)?page\s+is\s+visible\s*\.?\s*$/i,
  /^\s*(?:the\s+)?page\s+(?:loads|loaded|is\s+loaded|renders|displays)\s*(?:correctly|properly|as\s+expected)?\s*\.?\s*$/i,
  /^\s*(?:the\s+)?list\s+is\s+populated\s*\.?\s*$/i,
  /^\s*(?:it\s+)?should\s+work\s*\.?\s*$/i,
  /^\s*(?:everything\s+)?works\s+(?:correctly|properly|as\s+expected)\s*\.?\s*$/i,
  /^\s*no\s+errors?\s*(?:(?:are\s+|is\s+)?(?:shown|displayed|visible)|appears?|occurs?)?\s*\.?\s*$/i,
  // A free-text check that the whole page shows up ("the page body
  // renders", "the whole screen loads"). Built on the same nouns as
  // `WHOLE_PAGE_TARGETS`, so the typed check and the prose check agree on
  // what "the whole page" is.
  wholePageProsePattern(),
  // "the #app element is visible": a whole-page selector named in a
  // sentence.
  wholePageSelectorProsePattern(),
]

// ── Weak checks typed in a run's request ─────────────────────────────

/** A sentence that is a typed check: after an optional bullet or number,
 * one of the six lead words, then ":" or "that". The rest is the check.
 * A fixed list, so free text is never guessed at: "The page loads." with
 * no lead word is a step, not a check. */
const TYPED_CHECK = /^\s*(?:[-*•]\s*|\d+[.)]\s*)?(?:expect|check|verify|assert|confirm|ensure)\b\s*(?::|\s+that\b)\s*(.+)$/i

/** "visible <target>": a check written kind first. */
const VISIBLE_FIRST = /^visible\s+(.+?)$/i

/** Whether a typed check's words prove nothing: a weak phrase matches all
 * of it, or it says only that a whole-page target is visible. The same two
 * lists the planner's own checks are held to, read and never copied. */
function isWeakTypedCheck(words: string): boolean {
  const visibleFirst = VISIBLE_FIRST.exec(words)
  return WEAK_EXPECT_PATTERNS.some(re => re.test(words)) || Boolean(visibleFirst && isWholePageTarget(visibleFirst[1]!.trim()))
}

/**
 * The weak checks a person typed in a run's request (its Agent Prompt and
 * other instructions), in the person's words, once each by their
 * comparison key (`checkWordsKey`). Only whole sentences of the `TYPED_CHECK` form are read, split as
 * every plan check splits text (`sentencesOf`), so a match is never fuzzy.
 * A template that keeps such checks as written passes them to the planner's
 * finish step and the save (`StepCheckContext.requestedWeakChecks`). Pure.
 */
export function findWeakRequestChecks(texts: ReadonlyArray<string | undefined>): string[] {
  const found = new Map<string, string>()
  for (const text of texts) {
    for (const sentence of sentencesOf(text ?? '')) {
      const typed = TYPED_CHECK.exec(sentence)
      if (!typed) continue
      const words = typed[1]!.trim().replace(/[.;!?]+$/, '').trim()
      const key = checkWordsKey(words)
      if (isWeakTypedCheck(words) && !found.has(key)) found.set(key, words)
    }
  }
  return [...found.values()]
}

/** A check that the sign-in page's heading, button or form shows: "the
 * Login heading is visible". A negated one says it is gone. */
const SIGN_IN_PAGE_TARGET = /\b(?:log[\s-]?in|sign[\s-]?in)\s+(?:heading|button|form)\b/i
const NEGATED = /\b(?:not|no longer|hidden|gone|disappears?)\b|n't\b/i

function isSignInPageCheck(words: string): boolean {
  return SIGN_IN_PAGE_TARGET.test(words) && !NEGATED.test(words)
}

// ── The checks ────────────────────────────────────────────────────

export type StepCheckId =
  | 'noChecks'
  | 'lastStepNoCheck'
  | 'weakCheck'
  | 'roleWithoutSignIn'
  | 'duplicateName'
  | 'splitIdentity'
  | 'signInPageCheck'

export interface StepCheck {
  /** `stop` sends the plan back; `record` only counts it. */
  decision: 'stop' | 'record'
  /** A check a kept test inherited from the team's test is recorded, not
   * stopped: the test must keep the team's checks exactly. */
  inheritedExempt: boolean
  /** A check the person typed in the run's request, kept as written because
   * the template doesn't allow replacing it, is recorded, not stopped. */
  requestedExempt: boolean
  /** Why, in a few fixed words, for the run log. Never the check's text. */
  reason: string
}

/** Every step check and its decision. The one place that says it. */
export const STEP_CHECKS: Readonly<Record<StepCheckId, StepCheck>> = {
  noChecks: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: 'checks nothing' },
  lastStepNoCheck: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: 'its last step checks nothing' },
  weakCheck: { decision: 'stop', inheritedExempt: true, requestedExempt: true, reason: 'a check passes on any page' },
  roleWithoutSignIn: { decision: 'stop', inheritedExempt: false, requestedExempt: false, reason: 'no sign-in step for its role' },
  duplicateName: { decision: 'record', inheritedExempt: false, requestedExempt: false, reason: 'shares its name with another test' },
  // Repaired when the plan is saved (`dispatcher.ts`), so only counted.
  splitIdentity: { decision: 'record', inheritedExempt: false, requestedExempt: false, reason: 'splits one value across two data fields' },
  // A diagnostic only: a test about signing out may check the sign-in page
  // for a reason, and the plan's words can't always tell.
  signInPageCheck: { decision: 'record', inheritedExempt: false, requestedExempt: false, reason: 'a check on the sign-in page' },
}

/** Where a test is in the plan. */
export interface PlanTestAt {
  suiteIndex: number
  testIndex: number
  /** For messages and the audit's citations. */
  suite: string
  testName: string
}

export interface StepFinding extends PlanTestAt {
  check: StepCheckId
  /** 0-based step, for a check on one step. */
  stepIndex?: number
  /** The check as words, for a weak check. Goes to the model and the
   * audit's grader, never to a log. */
  expect?: string
  /** The role, for a role without a sign-in step. */
  role?: string
  /** The split fields, for a split identity. */
  pairs?: SplitIdentityPair[]
}

/** What the checks need besides the plan, already read. */
export interface StepCheckContext {
  /** The variant's login roles, as the save reads them (`savedRoleAndType`). */
  availableRoles?: readonly string[]
  /** The roles the variant's saved sign-in steps sign in as. Setup steps
   * for a state are not sign-in steps and must not be here. */
  savedSignInRoles?: readonly string[]
  /** Whether the server says the test at this place is made from a team's
   * own test. Never the plan's own `keepsAllChecks`, which the model can
   * send. Omitted means no test is. */
  isKept?: (at: PlanTestAt) => boolean
  /** The weak checks the person typed in the run's request
   * (`findWeakRequestChecks`), when the template keeps them as written.
   * Omitted when it allows replacing them. */
  requestedWeakChecks?: readonly string[]
}

/** The checks a step makes, as words, leaving out a malformed one. */
function clausesOf(step: { expect?: unknown }): Array<{ words: string; clause: ReturnType<typeof typedAssertionSchema.parse> } | { malformed: true }> {
  if (!Array.isArray(step.expect)) return []
  return step.expect.map(raw => {
    const parsed = typedAssertionSchema.safeParse(raw)
    return parsed.success ? { words: renderAssertion(parsed.data), clause: parsed.data } : { malformed: true as const }
  })
}

/** Whether a step checks anything. "The steps finish without an error" is
 * not a check: it only marks where a proposed test's actions end. A
 * malformed clause still counts, as any clause did before, so a plan that
 * can't be read here isn't sent back for checking nothing. */
function stepChecksSomething(step: { expect?: unknown }): boolean {
  return clausesOf(step).some(c => 'malformed' in c || c.words.trim() !== STEPS_FINISH_CHECK)
}

/** Whether a check passes on any page that loads. A typed check is read
 * from its fields, not its prose: "is visible" on the whole page passes on
 * any page, while a text, value or count check on the page body still
 * checks something, and "is not visible" is its own claim. Free text,
 * including an older plan's migrated `freeform`, goes through the phrases. */
function isWeakCheck(words: string, clause: ReturnType<typeof typedAssertionSchema.parse>): boolean {
  const wholePageVisible = clause.kind === 'visible' && clause.value && isWholePageTarget(clause.target)
  return Boolean(wholePageVisible) || WEAK_EXPECT_PATTERNS.some(re => re.test(words))
}

/** Every test with where it is. */
function testsOf(plan: Pick<PlaywrightPlan, 'suites'>): Array<{ at: PlanTestAt; test: PlaywrightPlanTest }> {
  return (plan.suites ?? []).flatMap((suite, suiteIndex) => (suite.tests ?? []).map((test, testIndex) => ({
    at: { suiteIndex, testIndex, suite: suite.name, testName: test.name },
    test,
  })))
}

/**
 * Every step finding in a plan, in plan order. Pure.
 *
 * A sign-in step is exempt from the check-counting rules: its success is
 * the saved sign-in, not a final check. Whether a test is a sign-in step,
 * and which role it runs as, is the save's own rule (`savedRoleAndType`),
 * so a sign-in step the planner sent without `type: "fixture"` counts as
 * one, and a signed-out word in `role` means no role.
 */
export function findStepProblems(plan: Pick<PlaywrightPlan, 'suites'>, context: StepCheckContext = {}): StepFinding[] {
  const roles = context.availableRoles ?? []
  const tests = testsOf(plan).map(t => ({ ...t, saved: savedRoleAndType(t.test, roles) }))
  // Roles a sign-in step covers: one in this plan, or a saved one. A setup
  // step for a state signs in as its role too, but it makes that state;
  // it is not the sign-in the test needs. Compared by the key credential
  // and sign-in-step lookup use, so capitals and spacing don't matter.
  const covered = new Set([
    ...tests.filter(t => t.saved.type === 'fixture' && t.saved.role && !(t.test as { stateId?: unknown }).stateId).map(t => normalizeRole(t.saved.role)),
    ...(context.savedSignInRoles ?? []).map(r => normalizeRole(r)),
  ])
  const findings: StepFinding[] = []
  const names = new Map<string, number>()
  for (const { test } of tests) names.set(test.name, (names.get(test.name) ?? 0) + 1)

  for (const { at, test, saved } of tests) {
    const steps = test.steps ?? []
    // A sign-in step by the save's rule (`isSignInStep`): it checks the
    // sign-in page by design.
    const signInStep = saved.type === 'fixture' && Boolean(saved.role) && !(test as { stateId?: unknown }).stateId
    if (saved.type !== 'fixture') {
      // A test with no steps checks nothing either: the extreme case.
      if (!steps.some(stepChecksSomething)) findings.push({ ...at, check: 'noChecks' })
      // Steps with none are already "checks nothing", not this.
      else if (steps.length > 0 && !stepChecksSomething(steps[steps.length - 1])) findings.push({ ...at, check: 'lastStepNoCheck' })
      if (saved.role && !covered.has(normalizeRole(saved.role))) findings.push({ ...at, check: 'roleWithoutSignIn', role: saved.role })
    }
    steps.forEach((step, stepIndex) => {
      for (const c of clausesOf(step)) {
        if (!('malformed' in c) && isWeakCheck(c.words, c.clause)) findings.push({ ...at, check: 'weakCheck', stepIndex, expect: c.words })
        if (!signInStep && !('malformed' in c) && isSignInPageCheck(c.words)) findings.push({ ...at, check: 'signInPageCheck', stepIndex, expect: c.words })
      }
    })
    // Every place a repeated name is, so the record says where each is.
    if ((names.get(test.name) ?? 0) > 1) findings.push({ ...at, check: 'duplicateName' })
    const pairs = findSplitIdentityFields(test.plannedDataFields ?? [])
    if (pairs.length > 0) findings.push({ ...at, check: 'splitIdentity', pairs })
  }
  return findings
}

/** Whether a finding stops the planner: its check says stop, and it is
 * neither a check a kept test inherited nor one the person typed in the
 * run's request and the template keeps as written. */
export function stopsPlanner(finding: StepFinding, context: StepCheckContext = {}): boolean {
  const check = STEP_CHECKS[finding.check]
  if (check.decision !== 'stop') return false
  if (check.requestedExempt && isRequestedCheck(finding.expect, context)) return false
  return !(check.inheritedExempt && context.isKept?.(finding))
}

/** Whether a check's words are one the person typed in the run's request,
 * kept as written (`StepCheckContext.requestedWeakChecks`). */
export function isRequestedCheck(words: string | undefined, context: Pick<StepCheckContext, 'requestedWeakChecks'>): boolean {
  if (words === undefined || !context.requestedWeakChecks?.length) return false
  const key = checkWordsKey(words)
  return context.requestedWeakChecks.some(typed => checkWordsKey(typed) === key)
}
