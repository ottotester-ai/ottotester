/**
 * The sign-in preflight — "can every test in this run actually sign in?"
 * asked in ONE place.
 *
 * The three checks and their operator-facing wording already existed, but
 * only the generate phase ran them. A resume/replay run skips generation
 * entirely, so it went straight to execution with no check at all: a
 * sign-in that could not possibly work was launched anyway, failed inside
 * the browser, and the operator got the runtime assertion instead of the
 * sentence written for them.
 *
 * The real defect was an asymmetry, not a missing rule:
 *
 *     generate → validate sign-ins → execute
 *     resume   →                   → execute
 *
 * The execute phase assumes its inputs were validated; generation is what
 * established that. This module holds the sequence so BOTH phases restore
 * the same invariant — every path that reaches execution has passed the
 * same sign-in preflight — without either restating the rules or drifting
 * from the other's wording.
 *
 * Pure: it decides WHAT is blocked and WHY. Each phase applies its own
 * side effect through the shared `createBlockTestCase` helper.
 */
import {
  findMissingCredentialsForRoles,
  findRoleTaggedTestsWithoutSignIn,
  findFixturesWithUnresolvableEntry,
  describeRoleSignInProblem,
} from './runtime.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import { normalizeRole } from '@server/db/normalizeRole.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'

/** One test that cannot sign in, with the reason the operator reads. */
export interface SignInPreflightBlock {
  testCaseId: string
  testCaseName: string
  reason: string
}

/**
 * The operator-facing reason a curated sign-in helper has no address to
 * navigate to. Lives here rather than at a call site so the
 * generate and execute phases cannot word it differently.
 */
export function describeUnresolvableSignInEntry(role: string): string {
  return (
    `We could not find the sign-in web address for role "${role}", so this sign-in ` +
    `helper can't run. OttoTester usually finds it while exploring the app; if it could ` +
    `not this time, add the sign-in web address for this role in Test Data and run again.`
  )
}

/**
 * Every test in `testCases` that cannot sign in, each reported once.
 *
 * Runs all three checks rather than stopping at the first, so a run with
 * two different sign-in problems reports both instead of revealing them one
 * failed run at a time. The three cover disjoint situations by
 * construction — a role with no details at all is left to the credential
 * check, the missing-setup check skips those, and the entry-address check
 * only looks at curated sign-in helpers — but results are deduplicated by
 * test id defensively, so a future check that overlaps cannot produce two
 * contradictory messages for one test.
 *
 * `signInSetupRoles` is the set of roles that HAVE a sign-in fixture,
 * already folded with `normalizeRole` by the caller. Callers that
 * know no test carries a role should skip this entirely rather than
 * building an empty set — the lookup that fills it is the only expensive
 * part of the preflight.
 */
export function findSignInPreflightBlocks(
  testCases: TestCaseRow[],
  authEnv: Record<string, string>,
  signInSetupRoles: ReadonlySet<string>,
): SignInPreflightBlock[] {
  const blocks: SignInPreflightBlock[] = []
  const seen = new Set<string>()
  const add = (testCaseId: string, testCaseName: string, reason: string) => {
    if (seen.has(testCaseId)) return
    seen.add(testCaseId)
    blocks.push({ testCaseId, testCaseName, reason })
  }

  // Ordered by how actionable the answer is: missing details first (the
  // thing the operator actually supplies), then a missing setup built from
  // them, then a curated helper with nowhere to navigate.
  for (const m of findMissingCredentialsForRoles(testCases, authEnv)) {
    add(m.testCaseId, m.testCaseName, describeRoleSignInProblem(m.role, 'no-credential'))
  }
  for (const m of findRoleTaggedTestsWithoutSignIn(testCases, authEnv, signInSetupRoles)) {
    add(m.testCaseId, m.testCaseName, describeRoleSignInProblem(m.role, 'no-sign-in-setup'))
  }
  for (const m of findFixturesWithUnresolvableEntry(testCases, authEnv)) {
    add(m.testCaseId, m.testCaseName, describeUnresolvableSignInEntry(m.role))
  }
  return blocks
}

/** True when any test in the set carries a role, i.e. the preflight has
 * anything to resolve. Callers use this to skip the sign-in-fixture lookup
 * entirely: a run with no role-tagged tests must do no repository work
 * beyond establishing that no validation is required. Fixtures count —
 * a curated sign-in helper is itself role-tagged and needs its entry
 * address checked. */
export function hasRoleTaggedTests(testCases: TestCaseRow[]): boolean {
  return testCases.some(tc => !!tc.role?.trim())
}

/**
 * Which of this run's roles actually have a sign-in setup, as the folded
 * keys `findSignInPreflightBlocks` compares against.
 *
 * Resolved through `findFixturePlanByRole` — the SAME variant-scoped lookup
 * the planner's persist-time join uses, so the planner, the generate phase
 * and the execute phase cannot disagree about whether a role has a setup
 * (and it already excludes state fixtures that merely run AS a role).
 * One lookup per DISTINCT role, not per test.
 *
 * Lives here rather than at each call site because both phases need the
 * identical rule; duplicating the loop is how the two would drift.
 */
export async function resolveSignInSetupRoles(
  variantId: string,
  testCases: TestCaseRow[],
): Promise<Set<string>> {
  const roles = new Set(
    testCases
      .filter(tc => tc.type !== 'fixture' && !!tc.role?.trim())
      .map(tc => normalizeRole(tc.role)),
  )
  const withSetup = new Set<string>()
  for (const role of roles) {
    if (await testCaseRepo.findFixturePlanByRole(variantId, role)) withSetup.add(role)
  }
  return withSetup
}

/** Escape a string for literal use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Stands in for the role while building the reason templates, then becomes
 * a bounded `[^"]*` slot — so the pattern keys off the FIXED template shape
 * and matches whatever role text is embedded. The sentinel is used only at
 * build time and cannot appear in a real reason. */
const ROLE_SENTINEL = '__OTTO_ROLE__'

/** The three sign-in block reasons as worded when blocked reasons got a
 * kind. A row blocked before then has no kind and carries one of
 * these exact sentences, so they are kept here as they were: building the
 * match only from today's wording stopped matching the day the wording
 * changed, and those tests lost "Try again". */
const SIGN_IN_REASONS_BEFORE_KINDS = [
  `This test signs in as "${ROLE_SENTINEL}", but no sign-in details are saved for that name. ` +
    `Add them in Test Data — and check the spelling if you saved them under a different name.`,
  `This test signs in as "${ROLE_SENTINEL}", and the sign-in details are saved, but no sign-in ` +
    `setup was created for that name — so the test would run signed out. Run again so ` +
    `OttoTester can build the sign-in step, or add it yourself in Test Data.`,
  `We could not find the sign-in web address for role "${ROLE_SENTINEL}", so this sign-in ` +
    `helper can't run. OttoTester usually finds it while exploring the app; if it could ` +
    `not this time, add the sign-in web address for this role in Test Data and run again.`,
]

/** The sign-in block reasons as anchored regexes with a bounded role slot:
 * the wording from before blocked reasons had a kind, and today's
 * wording from the same producers the checks emit. */
const LEGACY_SIGN_IN_REASON_PATTERNS: RegExp[] = [
  ...SIGN_IN_REASONS_BEFORE_KINDS,
  describeRoleSignInProblem(ROLE_SENTINEL, 'no-credential'),
  describeRoleSignInProblem(ROLE_SENTINEL, 'no-sign-in-setup'),
  describeUnresolvableSignInEntry(ROLE_SENTINEL),
].map(t => new RegExp('^' + escapeRegExp(t).split(escapeRegExp(ROLE_SENTINEL)).join('[^"]*') + '$'))

/** True when a stored `blockedReason` is one of our own sign-in-preflight
 * messages — the fallback for rows blocked before `blockedKind`
 * existed. A bounded template match, NOT a substring test: a
 * generation-failure reason must never read as a recoverable sign-in block,
 * and the match must survive a stale reason left after the operator edits
 * the role (the role PATCH does not clear `blockedReason`). */
export function isLegacySignInBlockedReason(reason: string | null | undefined): boolean {
  if (!reason) return false
  return LEGACY_SIGN_IN_REASON_PATTERNS.some(re => re.test(reason))
}

/** Whether a test's block can be re-checked-and-cleared with "Try again"
 * — the SINGLE eligibility signal the UI reads (it never inspects
 * the reason itself). True only for a sign-in block: `blockedKind ===
 * 'sign-in'`, or — for a legacy row with no kind — a reason matching a
 * sign-in template. A `generation` block is never retryable this way. */
export function canRetrySignInBlock(
  row: Pick<TestCaseRow, 'status' | 'blockedKind' | 'blockedReason'>,
): boolean {
  if (row.status !== 'blocked') return false
  if (row.blockedKind === 'sign-in') return true
  if (row.blockedKind) return false // 'generation'
  return isLegacySignInBlockedReason(row.blockedReason)
}
