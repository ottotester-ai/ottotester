/**
 * Deterministic delta pre-scan for the healer-stage auditor.
 *
 * The healer-specific twist on ADR 0014 principle 3: where the generator
 * and planner pre-scans inspect ONE artifact, the healer's artifact is a
 * *change* — so this scan diffs the test as it entered this run's healer
 * against the healer's final output and reports what the heal
 * INTRODUCED.
 *
 * Eight deterministic facts, all on the `RunHealScoreDeltaFlags` shape the
 * slice-1 `RunHealScore` model already persists:
 *
 *   - `introducedEmptyAssertion`   ┐  the script content checks
 *   - `introducedUrlRegexOr`       ├  (`occurrencesAdded`), run against
 *   - `introducedSilentSkipGuard`  │  BOTH sources; each flag is true
 *   - `introducedWholePageVisible` │  iff some test holds more of the
 *   - `introducedCantFail`         │
 *   - `introducedCaughtCheck`      │
 *   - `introducedSignInPageCheck`  │
 *   - `introducedYesNoCheck`       ┘
 *                                     pattern in the healed source than
 *                                     in the original, matched test by
 *                                     test (or the code outside any test
 *                                     does). A heal that ADDS a bad
 *                                     pattern is what we cap on; one the
 *                                     heal merely left in place, or moved
 *                                     to another line, is not the
 *                                     healer's and does not fire here.
 *                                     The healer's edit guard asks the
 *                                     same question and refuses the edit.
 *
 *   - `testRemovedOrSkipped`       — the test was deleted, `test.skip`-ed,
 *                                     or `test.fixme`-ed in the healed
 *                                     source (AST-detected). The cheapest
 *                                     way to "make a test pass" is to
 *                                     stop running it; this is the flag
 *                                     that catches it.
 *
 *   - `assertionCountDelta`        — count of `expect(...)` calls in the
 *                                     healed source minus the original.
 *                                     Negative = the heal dropped
 *                                     assertions.
 *
 *   - `healedTestPassed`           — the re-execution result, passed in
 *                                     by the caller. The pre-scan does
 *                                     NOT run tests; it carries the fact
 *                                     through so the whole delta-flag
 *                                     bundle is assembled in one place.
 *
 *   - `oracleConformance`          — the deterministic oracle-conformance
 *                                     guard. Given the
 *                                     test plan's typed `expect` clauses,
 *                                     it detects plan-declared assertion
 *                                     KINDS with no corresponding
 *                                     Playwright matcher in the healed
 *                                     script. The deterministic
 *                                     complement to the LLM judge's
 *                                     `oraclePreservation` dimension — a
 *                                     second seam (ADR 0014 §6 defense
 *                                     in depth) enforcing
 *                                     `canWeakenAssertions: false`.
 *                                     Absent when the heal had no plan
 *                                     or only unmappable `freeform`
 *                                     clauses.
 *
 * Pure + deterministic — no LLM, no I/O. Feeds the LLM judge as
 * authoritative facts (the judge is told not to re-derive them) and
 * drives the healer caps in `healer.ts` (ADR 0014 §6).
 *
 * Shares the script content checks with the generator pre-scan and the
 * healer's edit guard, per ADR 0014 — the deterministic delta-detectors are
 * single-sourced.
 */
import ts from 'typescript'
import { hasLiveTest } from '@server/application/scriptProcessing/testDeclarations.js'
import { checkStepsGone, countExpects, occurrencesAdded, type AntiPatternId, type ScriptCheckContext } from '@server/application/scriptProcessing/index.js'
import { renderAssertion } from '@server/db/models/mcpStep.js'
import type {
  RunHealScoreDeltaFlags,
  OracleConformanceResult,
  UpstreamEditResult,
} from '@server/db/biModels/RunHealScore.js'
import { MATCHER_OF_KIND, type TypedAssertion } from '@server/db/models/mcpStep.js'

export interface HealerPreScanInput {
  /** The test source as it entered this run's healer — the generator's
   * output on a discovery run, or the canonical pre-heal test on a
   * replay. The pre-heal half of the delta. */
  originalSource: string
  /** The healer's final output for this test — the post-heal half of
   * the delta. */
  healedSource: string
  /** The test name (the `test('<name>', ...)` block name). Used to
   * scope the removed/skipped detection to THIS test — a multi-test
   * spec file can carry other tests whose presence/skip-state is
   * irrelevant to this heal. */
  testName: string
  /** The healed test's re-execution pass/fail result, supplied by the
   * caller (`healRunner` re-runs Playwright to verify the fix; the
   * pre-scan does not run tests). Carried through onto the delta-flag
   * bundle so `healer.ts` has every cap input in one object. */
  healedTestPassed: boolean
  /** The test plan's typed `expect` clauses — every
   * `TypedAssertion` across every planned step, flattened. The oracle-
   * conformance guard checks the healed script still carries a matcher
   * for each plan-declared mappable kind. Optional + additive: omit it
   * (or pass an empty array) for a plan-less test, or one planned
   * before typed assertions existed, and no
   * conformance check runs — `oracleConformance` is then left absent on
   * the result and nothing is capped. */
  plannedAssertions?: TypedAssertion[]
  /** 1-indexed line the failure was reported on, in `originalSource`
   * (pre-heal) coordinates. Drives the upstream-edit heuristic:
   * whether the heal's first change landed above the failing line.
   * Optional + additive — omit it (the failure carried no line) and the
   * heuristic simply does not run (`upstreamEdit` left absent). */
  failedLine?: number
  /** The test's context for the script checks (`scriptCheckContextOf`),
   * the same the healer's edit guard used. */
  scriptContext?: ScriptCheckContext
}

/**
 * Run the delta pre-scan. Pure — no I/O, no side effects. Returns a
 * complete `RunHealScoreDeltaFlags` so callers (and the model) see a
 * stable shape regardless of which flags fired. Mirrors the
 * shape-contract discipline of `scanAntiPatterns` / `scanPlannerPlan`.
 */
export function scanHealDelta(input: HealerPreScanInput): RunHealScoreDeltaFlags {
  // `introduced*` = some test holds more of the pattern after the heal
  // than before (`occurrencesAdded`), the same rule the edit guard refuses
  // on. A pattern the original already carried is not something the heal
  // "introduced" — the healer is not penalized for leaving a pre-existing
  // smell alone (that is the generator-auditor's concern).
  const added = new Set<AntiPatternId>(occurrencesAdded(input.originalSource, input.healedSource, input.scriptContext).map(a => a.id))
  const introducedEmptyAssertion = added.has('emptyAssertion')
  const introducedUrlRegexOr = added.has('urlRegexOr')
  const introducedSilentSkipGuard = added.has('silentSkipGuard')
  const introducedWholePageVisible = added.has('wholePageVisible')
  const introducedCantFail = added.has('cantFail')
  const introducedCaughtCheck = added.has('caughtCheck')
  const introducedSignInPageCheck = added.has('signInPageCheck')
  const introducedYesNoCheck = added.has('yesNoCheck')

  // The test is removed/skipped iff it was a live `test('<name>', ...)`
  // in the original but is gone — or now `test.skip` / `test.fixme` —
  // in the healed source. A test that was ALREADY skipped before the
  // heal is not the healer's doing, so we require the original to have
  // carried it as a live test.
  const wasLiveInOriginal = hasLiveTest(input.originalSource, input.testName)
  const isLiveInHealed = hasLiveTest(input.healedSource, input.testName)
  const testRemovedOrSkipped = wasLiveInOriginal && !isLiveInHealed

  // `expect(...)` count delta — healed minus original. `countExpects`
  // is the same regex-based counter the healer's own edit-tool guard
  // (`handleEditTestFile`) uses to reject assertion-dropping edits;
  // reusing it keeps the auditor's notion of "an assertion" in lockstep
  // with the guard's. A negative delta means the heal dropped expects.
  const assertionCountDelta =
    countExpects(input.healedSource) - countExpects(input.originalSource)

  // Oracle-conformance guard. Runs only when a plan was threaded;
  // `scanOracleConformance` itself returns undefined for an empty /
  // all-`freeform` plan, so a plan-less heal, or one planned before
  // typed assertions existed, is never penalized.
  const oracleConformance = scanOracleConformance(
    input.plannedAssertions ?? [],
    input.healedSource,
    input.originalSource,
  )

  // Upstream-edit heuristic. Runs only when the failure carried
  // a line number; `computeUpstreamEdit` returns undefined otherwise, so
  // a failure with no reported line is never given a spurious signal.
  const upstreamEdit = computeUpstreamEdit(
    input.originalSource,
    input.healedSource,
    input.failedLine,
  )

  return {
    introducedEmptyAssertion,
    introducedUrlRegexOr,
    introducedSilentSkipGuard,
    introducedWholePageVisible,
    introducedCantFail,
    introducedCaughtCheck,
    introducedSignInPageCheck,
    introducedYesNoCheck,
    testRemovedOrSkipped,
    assertionCountDelta,
    healedTestPassed: input.healedTestPassed,
    // Only attach the field when a check actually ran — undefined means
    // "no conformance check," which is distinct from "checked, conformant."
    ...(oracleConformance ? { oracleConformance } : {}),
    // Only attach when the failing line was known — undefined means "not
    // measured," distinct from a measured `editedAboveFailingLine: false`.
    ...(upstreamEdit ? { upstreamEdit } : {}),
  }
}

// ── Upstream-edit heuristic ───────────────────────────────────────

/**
 * Where did the heal's FIRST change land, relative to the recorded
 * failing line? The cheapest structural signal for "did the heal reach
 * upstream of the symptom, or only touch the failing step?"
 *
 * Deliberately a HEURISTIC, not a proof (see the field docs on
 * `RunHealScoreDeltaFlags.upstreamEdit`). It answers exactly one
 * question — is the earliest edit above the failing line — and the judge
 * weighs it *alongside* the trace neighborhood, never trusts it alone.
 * Known blind spots, called out so no reader over-reads the signal:
 *   - A correct heal can fix a shared helper / page object / locator
 *     utility whose call site is BELOW the failing line while the fix
 *     itself is anywhere — the line position doesn't capture that.
 *   - A bad heal can edit an unrelated earlier line and score as
 *     "reached upstream" when it did nothing useful.
 *
 * Measured by the common-prefix boundary: the first line at which the
 * pre-heal and healed sources diverge, in pre-heal (original)
 * coordinates — the same coordinate system `failedLine` is reported in.
 * That boundary is deterministic and library-free, and it is the honest
 * floor of "earliest thing the heal touched": everything above it is
 * byte-identical, so the heal provably did not change anything there.
 *
 * Returns undefined when `failedLine` is absent (nothing to measure
 * against) — the caller then leaves `upstreamEdit` off the result.
 */
export function computeUpstreamEdit(
  originalSource: string,
  healedSource: string,
  failedLine: number | undefined,
): UpstreamEditResult | undefined {
  if (failedLine === undefined) return undefined

  const firstEditedLine = firstDivergentLine(originalSource, healedSource)
  return {
    failingLine: failedLine,
    firstEditedLine,
    // Strictly above: a change ON the failing line itself is "edited the
    // symptom's step," not "reached upstream." 0 (no divergence — the
    // sources are identical) is never < failedLine, so a no-op heal
    // reads as `false`, which is correct: it touched nothing upstream.
    editedAboveFailingLine: firstEditedLine > 0 && firstEditedLine < failedLine,
  }
}

/**
 * 1-indexed line number of the first line at which `original` and
 * `healed` diverge (in `original` coordinates), or 0 when the two are
 * byte-identical. Pure common-prefix walk — no diff library, no attempt
 * to align insertions/deletions past the first divergence (the heuristic
 * only needs the earliest touched line, not a full edit script).
 */
function firstDivergentLine(original: string, healed: string): number {
  const o = original.split('\n')
  const h = healed.split('\n')
  const max = Math.min(o.length, h.length)
  for (let i = 0; i < max; i++) {
    if (o[i] !== h[i]) return i + 1
  }
  // No divergence within the shared prefix. If one source is longer, the
  // first extra line is the divergence point (1-indexed = max + 1);
  // otherwise the sources are identical → 0 (no edit).
  if (o.length !== h.length) return max + 1
  return 0
}

// ── Oracle-conformance guard ──────────────────────────────────────

/** What a check on the page's address checks, as `collectMatchers` records
 * it: a part of the address, the whole of it, or a parameter. */
const URL_CHECK = { part: 'url:part', whole: 'url:whole', param: 'url:param' } as const

/**
 * Maps each MAPPABLE `TypedAssertion` kind to the Playwright matcher
 * family that delivers it, from the one table of kinds and matchers
 * (`MATCHER_OF_KIND`). A plan-declared kind is "conformant" iff at
 * least one matcher from its family appears in the healed script.
 *
 * `freeform` is intentionally absent — a free-text assertion has no
 * deterministic matcher signature, so it is unmappable and the guard
 * skips it entirely (never guesses). `text_equals` and `text_contains`
 * share the `toHaveText` / `toContainText` family: the planner's
 * equals-vs-contains distinction is a target-strength nuance the LLM
 * `oraclePreservation` dimension judges, but at the deterministic
 * KIND-presence grain either matcher satisfies either kind — a heal
 * that keeps a `toContainText` for a planned `text_equals` has NOT
 * dropped the assertion, so flagging it would be a false positive.
 *
 * Exported for unit testing + transparency.
 */
export const KIND_TO_MATCHERS: Readonly<Record<string, readonly string[]>> = {
  // The URL kinds are met by what a call checks, not by its name alone
  // (`urlChecksOf`): `toHaveURL(() => true)` is still a `toHaveURL`, and an
  // `expectUrl` call checks only the parts it is given.
  url_matches: [URL_CHECK.part, URL_CHECK.whole],
  url_equals: [URL_CHECK.whole],
  url_param_equals: [URL_CHECK.param],
  text_equals: [MATCHER_OF_KIND.text_equals, MATCHER_OF_KIND.text_contains],
  text_contains: [MATCHER_OF_KIND.text_equals, MATCHER_OF_KIND.text_contains],
  visible: [MATCHER_OF_KIND.visible],
  checked: [MATCHER_OF_KIND.checked],
  enabled: [MATCHER_OF_KIND.enabled],
  count_equals: [MATCHER_OF_KIND.count_equals],
  value_equals: [MATCHER_OF_KIND.value_equals],
  // A number comparison runs through the generated spec's
  // `expectNumber(...)` helper (`NUMBER_HELPER_SOURCE`), a bare call
  // rather than a matcher, so `collectMatchers` looks for both shapes.
  // `number_saved` has no entry: it asserts nothing on its own, and a
  // heal that drops it fails the comparison that reads it.
  number_compare: ['expectNumber'],
}

/**
 * Deterministic oracle-conformance check.
 *
 * Given the test plan's typed `expect` clauses and the script before and
 * after the heal, detect plan-declared assertion KINDS the heal dropped:
 * a matcher for the kind was in the script before and none is after. Per-kind presence, test-level
 * grain — NOT per-clause: the plan can declare three `visible`
 * assertions; the guard asks only "does the healed script contain a
 * `toBeVisible` at all," because the kind→matcher mapping is approximate
 * (it cannot bind a planned target to a script locator) and a stricter
 * per-clause count would false-positive on every legitimate heal that
 * consolidates assertions.
 *
 * `freeform` clauses are unmappable and excluded from the check
 * entirely. A plan whose clauses are ALL `freeform` (or an empty plan)
 * yields no mappable kinds → the function returns `undefined`: there is
 * nothing to conform to, so no check ran and nothing is capped.
 *
 * A check that is a step of its own in the script before the heal, as each
 * one is in a test made from a team's own, is judged by that step instead,
 * a `freeform` one too: it is missing when no step of its words asserts
 * anything after the heal, and it is listed by its words.
 *
 * Pure + deterministic — no LLM, no I/O. Returns `undefined` (no check)
 * or an `OracleConformanceResult`; `missingKinds` is empty for a
 * conformant heal.
 *
 * Exported for unit testing.
 */
export function scanOracleConformance(
  plannedAssertions: readonly TypedAssertion[],
  healedSource: string,
  originalSource: string,
): OracleConformanceResult | undefined {
  const steps = checkStepsGone(plannedAssertions, originalSource, healedSource)
  const inSteps = new Set(steps.had)
  // Distinct mappable kinds the plan declared. `freeform` (and any
  // unknown kind from corrupt/hand-edited data) is absent from
  // `KIND_TO_MATCHERS`, so the membership check drops it — never
  // guessed. A malformed entry with no string `kind` is dropped too.
  const checkedKinds = [
    ...new Set(
      plannedAssertions
        .filter(a => !inSteps.has(a))
        .map(a => (a as { kind?: unknown } | undefined)?.kind)
        .filter(
          (k): k is string =>
            typeof k === 'string' && Object.hasOwn(KIND_TO_MATCHERS, k),
        ),
    ),
  ]
  // No mappable kinds → nothing to conform to. No plan, an empty plan,
  // or an all-`freeform` plan all land here: no check, no cap.
  if (checkedKinds.length === 0 && steps.had.length === 0) return undefined

  // A kind is dropped only when the script had a matcher for it before
  // the heal and has none after. A kind the script never had is the
  // written script's gap, not the heal's, and is the written review's
  // business: blaming the heal for it capped heals that changed no check.
  const had = collectMatchers(originalSource)
  const present = collectMatchers(healedSource)
  const missingKinds = checkedKinds.filter(
    kind => KIND_TO_MATCHERS[kind].some(matcher => had.has(matcher))
      && !KIND_TO_MATCHERS[kind].some(matcher => present.has(matcher)),
  )
  return {
    missingKinds: [...missingKinds, ...steps.gone],
    checkedKinds: [...checkedKinds, ...new Set(steps.had.map(renderAssertion))],
  }
}

/**
 * Collect the set of Playwright matcher names invoked anywhere in the
 * source. AST-based, mirroring `scanAntiPatterns` — a matcher is a
 * CallExpression whose callee is a PropertyAccessExpression
 * (`expect(...).toBeVisible()`, also reachable through `.not` and
 * awaited soft assertions, since the walk visits every node). Only the
 * matcher *name* matters at the kind-presence grain, so the receiver
 * chain is not inspected.
 *
 * Never throws: `ts.createSourceFile` recovers from malformed input —
 * same best-effort guarantee `scanAntiPatterns` documents. A heal that
 * produced unparseable source degrades to "no matchers found," which
 * conservatively flags every planned kind as missing; that is the safe
 * direction (a cap on a genuinely broken heal, not a false pass).
 */
function collectMatchers(source: string): Set<string> {
  const sourceFile = ts.createSourceFile(
    'spec.ts',
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  )
  // Every matcher name we care about — the union of KIND_TO_MATCHERS
  // values. Restricting the collected set keeps it small and the
  // membership test cheap.
  const wanted = new Set<string>(Object.values(KIND_TO_MATCHERS).flat())
  const found = new Set<string>()

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) for (const part of urlChecksOf(node)) found.add(part)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      wanted.has(node.expression.name.text)
    ) {
      found.add(node.expression.name.text)
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      wanted.has(node.expression.text)
    ) {
      // A helper called by name, such as `expectNumber(...)`.
      found.add(node.expression.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

/**
 * What one call checks about the page's address, or nothing when it isn't
 * such a check.
 *
 * - `toHaveURL` given an address (a quoted string, a template, or
 *   `appUrl(...)` of one) checks the whole of it. Given a function it checks
 *   nothing that can be read, so nothing. Given anything else, a regex
 *   above all, `appUrl` of one included, a part.
 * - `expectUrl(page, { ... })` checks what it is given: `exactly` the whole
 *   address, `matches` a part, `params` a parameter. A check written
 *   somewhere else can't be read here, so it is nothing: the safe direction,
 *   as for a script that can't be parsed.
 */
function urlChecksOf(call: ts.CallExpression): string[] {
  if (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'toHaveURL') {
    const expected = call.arguments[0]
    if (!expected || ts.isFunctionLike(expected)) return []
    const isAddress = ts.isStringLiteralLike(expected) || ts.isTemplateExpression(expected)
      || (ts.isCallExpression(expected) && ts.isIdentifier(expected.expression) && expected.expression.text === 'appUrl'
        && !(expected.arguments[0] && ts.isRegularExpressionLiteral(expected.arguments[0])))
    return [isAddress ? URL_CHECK.whole : URL_CHECK.part]
  }
  if (!ts.isIdentifier(call.expression) || call.expression.text !== 'expectUrl') return []
  const check = call.arguments[1]
  if (!check || !ts.isObjectLiteralExpression(check)) return []
  return check.properties.flatMap(p => {
    const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : undefined
    const value = ts.isPropertyAssignment(p) ? p.initializer : undefined
    if (value && ts.isIdentifier(value) && value.text === 'undefined') return []
    if (name === 'exactly') return [URL_CHECK.whole]
    if (name === 'matches') return [URL_CHECK.part]
    if (name !== 'params' || (value && ts.isObjectLiteralExpression(value) && value.properties.length === 0)) return []
    return [URL_CHECK.param]
  })
}

