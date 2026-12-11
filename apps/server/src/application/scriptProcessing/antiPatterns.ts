/**
 * Anti-pattern detectors for test scripts: the script content checks.
 *
 * Here, in `scriptProcessing/`, because three places ask the same
 * question of a script: the generator's finish step (through
 * `evaluateSpecContract`), the healer's edit guard, and the script and heal
 * audits, which measure what still got through. They lived in the auditor
 * until the finish steps needed them, and a copy for the finish steps would
 * drift from the audit's. Each pattern says once whether it stops an agent
 * or is only recorded (`SCRIPT_CHECKS`), as the plan step checks do.
 *
 * Four patterns are detected deterministically by parsing the script's
 * TypeScript AST. Each detector returns a structured result (matched
 * boolean + per-match locations) so the prompt builder can cite line
 * numbers and so future flags can be added with the same shape.
 *
 *   - `emptyAssertion`   — `await expect(X)` with no matcher chained.
 *                          Reads like an assertion, runs without error,
 *                          asserts nothing.
 *   - `urlRegexOr`       — `toHaveURL(/a|b/)` regex alternation, or the
 *                          same in an `expectUrl` call's `matches`. The
 *                          alternation makes the assertion pass on either
 *                          URL, hiding "wrong page navigated to" bugs.
 *   - `silentSkipGuard`  — `if (await x.count()) { fill/click/expect }`,
 *                          or the same under `isVisible()`,
 *                          `isEnabled()` or `isChecked()`. Looks
 *                          defensive; actually means the test passes
 *                          silently when the element is missing.
 *   - `wholePageVisible` — `expect(page.locator('body')).toBeVisible()`,
 *                          or the same on `html` / `:root`. Passes on
 *                          every page that loads at all, so it proves
 *                          nothing. A text check on the body
 *                          (`toContainText`) is a real check and does
 *                          not fire.
 *   - `cantFail`         — a check that can't fail: `expect(true).toBe(true)`,
 *                          a URL pattern that matches every address,
 *                          `toContain('')` on a string, or a count
 *                          `toBeGreaterThanOrEqual(0)`. Proven cases only.
 *   - `caughtCheck`      — a check whose failure is swallowed
 *                          (`isSwallowed`), so the test goes on as if it
 *                          passed.
 *   - `yesNoCheck`       — a yes-or-no check around the script's own
 *                          function, `expect(isOrdered(rows)).toBe(true)` or
 *                          the same in `expect.poll`, with no message built
 *                          from what it read. When it fails it prints only
 *                          "Expected: true, Received: false", which tells
 *                          neither a tester nor the repair agent what was
 *                          wrong. Proven cases only (`yesNoCheck`).
 *   - `signInPageCheck`  — a check that the sign-in page's "Log in" or
 *                          "Sign in" element shows. Whether it stops is
 *                          decided with the test's context (`checkScript`):
 *                          a sign-in step, or a test about signing out, has
 *                          a reason to look at the sign-in page.
 *
 * The detector results flow into the auditor in two places: (a) injected
 * into the LLM judge's user prompt as a "System pre-scan" section so the
 * model factors them into dimension scoring without re-deriving them,
 * and (b) emitted directly as 0/1 flag scores to the scoring backend
 * (the LLM no longer emits them — see `generator.ts`).
 *
 * The compiler API is verbose, but `typescript` is already a workspace
 * dep (it powers `pnpm typecheck`), so no install cost. One parse per
 * script → all four checks against the same AST.
 */
import ts from 'typescript'
import { WHOLE_PAGE_SELECTORS } from '@server/domain/testPlans/checks/stepChecks.js'
import { hasAnyAlternative, patternTokens } from './urlChecks.js'
import { asFunction, expectNames, type OwnFunction, foundByOf, isExpect, isSwallowed, matcherOf, namesIn, standsFor, unwrap, type Names, type Value } from './parsedCode.js'

/** The script content checks, by name. */
export type AntiPatternId = 'emptyAssertion' | 'urlRegexOr' | 'silentSkipGuard' | 'wholePageVisible' | 'cantFail' | 'caughtCheck' | 'signInPageCheck' | 'yesNoCheck'

export interface ScriptCheck {
  /** `stop` sends the script or edit back; `record` only counts it. */
  decision: 'stop' | 'record'
  /** In a test made from a team's own, a check the team wrote is recorded,
   * not stopped: the script must keep the team's checks exactly. */
  inheritedExempt: boolean
  /** In a `test.step` whose plan step holds a check the person typed in the
   * run's request and the template keeps (`requested`), this check is
   * recorded, not stopped: it is that check written as code. */
  requestedExempt: boolean
  /** Why, in a few fixed words, for logs and saved failures. Never the
   * script's text. */
  reason: string
}

/** Every script content check and its decision. The one place that says it. */
export const SCRIPT_CHECKS: Readonly<Record<AntiPatternId, ScriptCheck>> = {
  emptyAssertion: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: 'a check that checks nothing' },
  urlRegexOr: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: 'a URL check that accepts other addresses' },
  // It ignores an `else` branch, so `else { throw }` would be refused wrongly.
  silentSkipGuard: { decision: 'record', inheritedExempt: false, requestedExempt: false, reason: 'steps that run only when an element exists' },
  wholePageVisible: { decision: 'stop', inheritedExempt: true, requestedExempt: true, reason: 'a check passes on any page' },
  cantFail: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: "a check that can't fail" },
  caughtCheck: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: 'a check whose failure is caught' },
  // Stops only in the narrow case `checkScript` decides with the test's
  // context. Anything else it finds is recorded.
  signInPageCheck: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: 'a check on the sign-in page, not the page under test' },
  // The fix is always at hand: compare the values, use `expectSorted` for
  // an order, or give the check a message with what it read.
  yesNoCheck: { decision: 'stop', inheritedExempt: true, requestedExempt: false, reason: "a yes-or-no check that can't say what it saw" },
}

export const ANTI_PATTERN_IDS = Object.keys(SCRIPT_CHECKS) as AntiPatternId[]

export interface AntiPatternLocation {
  /** 1-indexed line in the source the detector scanned. */
  line: number
  /** Trimmed source line for prompt-injection display. */
  snippet: string
}

export interface AntiPatternResult {
  matched: boolean
  locations: AntiPatternLocation[]
}

export interface AntiPatternScan {
  emptyAssertion: AntiPatternResult
  urlRegexOr: AntiPatternResult
  silentSkipGuard: AntiPatternResult
  wholePageVisible: AntiPatternResult
  cantFail: AntiPatternResult
  caughtCheck: AntiPatternResult
  signInPageCheck: AntiPatternResult
  yesNoCheck: AntiPatternResult
}

/**
 * Parse the script with TypeScript's compiler API and walk the AST,
 * collecting locations for each anti-pattern. Returns a complete scan
 * structure even when nothing matches (empty `locations` arrays) so
 * callers can iterate without null checks.
 *
 * Parse-error handling: `ts.createSourceFile` does not throw on
 * malformed input — it always returns a `SourceFile` (with diagnostics
 * attached) representing whatever the parser was able to recover. The
 * walker proceeds over that recovered tree, so a partial parse with an
 * unrelated typo elsewhere in the file can still surface a real
 * anti-pattern. That's intentional: dropping matches because of an
 * unrelated parse error elsewhere in the script would lose useful
 * signal. The "best effort" guarantee here is just that the function
 * never throws, not that it short-circuits on parse errors.
 */
export function scanAntiPatterns(scriptCode: string): AntiPatternScan {
  const all = findAntiPatterns(scriptCode)
  const of = (id: AntiPatternId): AntiPatternResult => {
    const locations = all.filter(f => f.id === id).map(({ line, snippet }) => ({ line, snippet }))
    return { matched: locations.length > 0, locations }
  }
  return Object.fromEntries(ANTI_PATTERN_IDS.map(id => [id, of(id)])) as unknown as AntiPatternScan
}

/** One match, with where it starts in the source (`at`), so the finish
 * steps can tell which test it is in. */
export interface AntiPatternMatch extends AntiPatternLocation {
  id: AntiPatternId
  at: number
  /** For a sign-in page check or a whole-page check: the title of the
   * `test.step` it is in, as written, which `checkScript` matches to a plan
   * step. Absent outside any step, or under a title that isn't plain text. */
  stepTitle?: string
  /** For a yes-or-no check: true when the function it calls returns true or
   * false on every path, so the failure is sure to print only that. Only a
   * proven one stops an agent (`checkScript`); the rest are recorded. */
  proven?: boolean
}

/** How to read a piece of code. `anyCallIsOwn` is for a team's saved
 * check, which keeps the `expect(...)` alone: the function it calls was
 * declared in the team's script, beside it, and was not saved. So any
 * function called by name counts as the team's own, and a yes-or-no check
 * around one is counted as theirs (`teamScriptChecks`). */
export interface FindOptions {
  anyCallIsOwn?: boolean
}

/** Every match in a script, in source order. What `scanAntiPatterns`
 * groups by pattern. Never throws, for the same reason. */
export function findAntiPatterns(scriptCode: string, opts: FindOptions = {}): AntiPatternMatch[] {
  const sourceFile = ts.createSourceFile(
    'spec.ts',
    scriptCode,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  )

  const matches: AntiPatternMatch[] = []
  const lines = scriptCode.split('\n')
  // The names `expect` goes by in this file, its import alias included.
  const expects = expectNames(sourceFile)
  const names = namesIn(sourceFile)

  function lineOf(node: ts.Node): number {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    return line + 1
  }

  function snippetOf(node: ts.Node): string {
    return (lines[lineOf(node) - 1] ?? '').trim()
  }

  function found(id: AntiPatternId, node: ts.Node): AntiPatternMatch {
    return { id, line: lineOf(node), at: node.getStart(sourceFile), snippet: snippetOf(node) }
  }

  function visit(node: ts.Node) {
    // ── emptyAssertion ──
    // `expect(X)` as a direct call with no `.toXxx()` chained on top.
    // The chained-assertion case (`expect(X).toBeVisible()`) presents
    // here as a child of a PropertyAccessExpression — we check parentage
    // to distinguish bare expect() from chained expect().toXxx().
    // Any of its names, `expect.soft` included (`isExpect`), so a soft
    // check is held to the same rule.
    if (ts.isCallExpression(node) && isExpect(node, expects)) {
      const parent = node.parent
      const isChained =
        !!parent &&
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent))
      if (!isChained) {
        matches.push(found('emptyAssertion', node))
      }
    }

    // ── urlRegexOr ──
    // `toHaveURL(/.../)`, or the `matches` of an `expectUrl(...)`, where the
    // regex has a real alternative: a `|` the regex reads as "or", in a
    // group or not. An escaped pipe or a pipe in a set matches a pipe itself.
    if (ts.isCallExpression(node)) {
      const pattern = urlPatternOf(node)
      if (pattern && ts.isRegularExpressionLiteral(pattern)) {
        // `text` includes the surrounding slashes and any flags
        // (e.g. `/foo|bar/i`). Strip them, then look for an unescaped pipe.
        const raw = pattern.text
        const innerMatch = raw.match(/^\/(.*)\/[a-z]*$/i)
        const inner = innerMatch ? innerMatch[1] : raw
        if (hasAnyAlternative(patternTokens(inner))) {
          matches.push(found('urlRegexOr', node))
        }
      }
    }

    // ── silentSkipGuard ──
    // `if (<existence-count check>) { <fill/click/expect> ... }`.
    if (ts.isIfStatement(node)) {
      if (
        testIsExistenceCheck(node.expression) &&
        consequentHasUserAction(node.thenStatement)
      ) {
        matches.push(found('silentSkipGuard', node))
      }
    }

    // ── wholePageVisible ──
    // `expect(<whole-page locator>).toBeVisible()`. The recognizer knows
    // nothing about matchers; this detector pairs it with `toBeVisible`.
    // `.not.toBeVisible()` is its own (odd) claim and does not fire, the
    // same as a "not visible" plan check on the page body.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'toBeVisible'
    ) {
      const subject = node.expression.expression
      if (
        ts.isCallExpression(subject) &&
        isExpect(subject, expects) &&
        subject.arguments.length > 0 &&
        isWholePageLocator(subject.arguments[0])
      ) {
        // Its step, so a check the person typed and kept is told apart.
        const stepTitle = stepTitleOf(node)
        matches.push({ ...found('wholePageVisible', node), ...(stepTitle !== undefined ? { stepTitle } : {}) })
      }
    }

    // ── cantFail, caughtCheck, signInPageCheck ──
    // Each reads one `expect` with its matcher, `expect.soft` included.
    if (ts.isCallExpression(node) && isExpect(node, expects)) {
      const m = matcherOf(node)
      if (m && ts.isCallExpression(m.whole)) {
        const subject = node.arguments[0]
        if (cantFail(subject, m, names)) matches.push(found('cantFail', m.whole))
        if (isSwallowed(m.whole)) matches.push(found('caughtCheck', m.whole))
        const yesNo = yesNoCheck(node, m, names, opts.anyCallIsOwn ?? false)
        if (yesNo) matches.push({ ...found('yesNoCheck', m.whole), proven: yesNo === 'proven' })
        if (subject && !m.not && SIGN_IN_MATCHERS.has(m.matcher)
          && foundByOf(subject, sourceFile, names, new Map()).foundBy.some(isSignInText)) {
          const stepTitle = stepTitleOf(node)
          matches.push({ ...found('signInPageCheck', m.whole), ...(stepTitle !== undefined ? { stepTitle } : {}) })
        }
      }
    }
    // `expectUrl(page, { matches: /.*/ })`: the helper's pattern.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'expectUrl') {
      const pattern = urlPatternOf(node)
      if (pattern && matchesEveryAddress(pattern)) matches.push(found('cantFail', node))
    }

    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return matches
}

/**
 * True when `node` is a locator for the whole page:
 * - `page.locator('<s>')`, where `<s>` is exactly one of the planner's
 *   `WHOLE_PAGE_SELECTORS` (`body`, `html`, `:root`, and an app's shell
 *   such as `#root` or `main`);
 * - `page.getByRole('main')`, the one role that names an app's shell.
 *
 * The one recognizer for whole-page locators in scripts, so every check
 * that wants "is this the whole page?" asks the same question.
 *
 * It says nothing about the matcher on purpose. `wholePageVisible` pairs
 * it with `toBeVisible()`, and a count of every whole-page check,
 * whatever the matcher, can reuse it unchanged.
 *
 * Exact match only. The selector string is compared as written: no trim,
 * no case folding, and never run through the planner's word rule, so
 * `page.locator('screen')` (an element named screen) is not the whole
 * page. A second argument (`{ hasText }`, `{ has }`, a role's `{ name }`)
 * narrows the locator to something inside the page, so it does not count
 * either, and nor does a locator chained off it (`.getByRole('table')`),
 * because only the call handed to `expect` is read.
 */
export function isWholePageLocator(node: ts.Node): boolean {
  const inner = ts.isExpression(node) ? unwrapParens(node) : node
  if (!ts.isCallExpression(inner) || inner.arguments.length !== 1) return false
  const callee = inner.expression
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== 'page'
  ) {
    return false
  }
  const arg = inner.arguments[0]
  if (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) return false
  if (callee.name.text === 'locator') return WHOLE_PAGE_SELECTORS.includes(arg.text)
  return callee.name.text === 'getByRole' && arg.text === 'main'
}

/** The pattern a call holds the page's address to: what `toHaveURL` is
 * given, or the `matches` of the `expectUrl` helper. */
function urlPatternOf(call: ts.CallExpression): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(call.expression)) {
    return call.expression.name.text === 'toHaveURL' ? call.arguments[0] : undefined
  }
  const check = call.arguments[1]
  if (!ts.isIdentifier(call.expression) || call.expression.text !== 'expectUrl' || !check || !ts.isObjectLiteralExpression(check)) return undefined
  const matches = check.properties.find(p => p.name && ts.isIdentifier(p.name) && p.name.text === 'matches')
  return matches && ts.isPropertyAssignment(matches) ? matches.initializer : undefined
}

/**
 * Does the if-statement's test expression read as an existence check?
 * A `.count()` in the bare truthy form or one of the common
 * numeric-compare variants, or a bare `await x.isVisible()`,
 * `isEnabled()` or `isChecked()`. Parentheses are unwrapped before
 * inspection so `(await x.count())` and `await x.count()` match the
 * same rule.
 */
function testIsExistenceCheck(test: ts.Expression): boolean {
  const inner = unwrapParens(test)
  // `await X.count()` or `await X.isVisible()` as a direct truthy check.
  if (ts.isAwaitExpression(inner) && (isCountCall(inner.expression) || isStateCall(inner.expression))) {
    return true
  }
  // Comparison: `(await X.count()) > 0`, `>= 1`, `!== 0`, `!= 0`.
  if (ts.isBinaryExpression(inner)) {
    const left = unwrapParens(inner.left)
    if (ts.isAwaitExpression(left) && isCountCall(left.expression)) {
      const op = inner.operatorToken.kind
      const right = inner.right
      if (
        (op === ts.SyntaxKind.GreaterThanToken && isNumericLiteralEqualTo(right, 0)) ||
        (op === ts.SyntaxKind.GreaterThanEqualsToken && isNumericLiteralEqualTo(right, 1)) ||
        (op === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
          isNumericLiteralEqualTo(right, 0)) ||
        (op === ts.SyntaxKind.ExclamationEqualsToken && isNumericLiteralEqualTo(right, 0))
      ) {
        return true
      }
    }
  }
  return false
}

function unwrapParens(node: ts.Expression): ts.Expression {
  let current: ts.Expression = node
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

/** `x.isVisible()`, `x.isEnabled()` or `x.isChecked()`: a state read that
 * says false, and doesn't fail, when the element is missing. */
function isStateCall(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ['isVisible', 'isEnabled', 'isChecked'].includes(node.expression.name.text)
  )
}

function isCountCall(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'count' &&
    node.arguments.length === 0
  )
}

function isNumericLiteralEqualTo(node: ts.Node, value: number): boolean {
  return ts.isNumericLiteral(node) && Number(node.text) === value
}

/**
 * Walk the consequent looking for any user-meaningful action — a
 * `.fill(...)`, `.click(...)`, or `expect(...)` call. These are the
 * three shapes that turn an "if-the-element-exists" guard into a
 * silent skip of test intent.
 */
function consequentHasUserAction(node: ts.Statement): boolean {
  let found = false
  function walk(n: ts.Node) {
    if (found) return
    if (ts.isCallExpression(n)) {
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        (n.expression.name.text === 'fill' || n.expression.name.text === 'click')
      ) {
        found = true
        return
      }
      if (ts.isIdentifier(n.expression) && n.expression.text === 'expect') {
        found = true
        return
      }
    }
    ts.forEachChild(n, walk)
  }
  walk(node)
  return found
}

// ── cantFail ────────────────────────────────────────────────────────

/** A literal's value, or undefined when it isn't one. */
function literalOf(e: ts.Expression | undefined): { value: string | number | boolean | null } | undefined {
  if (!e) return undefined
  const at = unwrap(e)
  if (ts.isStringLiteral(at) || ts.isNoSubstitutionTemplateLiteral(at)) return { value: at.text }
  if (ts.isNumericLiteral(at)) return { value: Number(at.text) }
  if (at.kind === ts.SyntaxKind.TrueKeyword) return { value: true }
  if (at.kind === ts.SyntaxKind.FalseKeyword) return { value: false }
  if (at.kind === ts.SyntaxKind.NullKeyword) return { value: null }
  return undefined
}

/** A pattern that matches every address: `/.*\/` or `/^.*$/`, with no flags.
 * A flag, or anything more, can say something, so it isn't judged. */
function matchesEveryAddress(e: ts.Expression): boolean {
  const at = unwrap(e)
  return ts.isRegularExpressionLiteral(at) && (at.text === '/.*/' || at.text === '/^.*$/')
}

/** Calls whose result is always a string, so `toContain('')` on it passes.
 * `textContent()` and `getAttribute()` are left out: either can be null. */
const STRING_READS = new Set(['url', 'title', 'innerText', 'inputValue'])

/** What a subject stands for, an `await` taken off. */
function readOf(subject: ts.Expression, names: Names): ts.Expression {
  let at = standsFor(subject, names)
  while (ts.isAwaitExpression(at)) at = unwrap(at.expression)
  return at
}

const callNamed = (e: ts.Expression, read: (name: string) => boolean): boolean =>
  ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && read(e.expression.name.text)

/**
 * Whether an `expect` can't fail, in the proven cases only:
 * - a literal checked against literals it equals, or a literal's truth
 *   checked as it is (`expect(true).toBe(true)`, `expect(1).toBeTruthy()`);
 * - `toHaveURL` with a pattern that matches every address;
 * - `toContain('')` on a string the page gives, its address or a read text;
 * - `toBeGreaterThanOrEqual(0)` on a `.count()`.
 * Anything uncertain isn't judged: a literal against a value the page gives,
 * a signed number against 0, `toContain('')` on a list, `/.+/`.
 */
function cantFail(subject: ts.Expression | undefined, m: { matcher: string; not: boolean; args: readonly ts.Expression[] }, names: Names): boolean {
  if (!subject || m.not) return false
  if (m.matcher === 'toHaveURL') return m.args[0] !== undefined && matchesEveryAddress(m.args[0])
  const literal = literalOf(subject)
  if (literal) {
    const v = literal.value
    if (m.matcher === 'toBeTruthy') return Boolean(v)
    if (m.matcher === 'toBeFalsy') return !v
    if (m.matcher === 'toBeDefined') return true
    if (m.matcher === 'toBeNull') return v === null
    if (['toBe', 'toEqual', 'toStrictEqual'].includes(m.matcher)) {
      const expected = literalOf(m.args[0])
      return expected !== undefined && expected.value === v
    }
    return false
  }
  const read = readOf(subject, names)
  if (m.matcher === 'toContain') {
    const empty = literalOf(m.args[0])
    return empty?.value === '' && callNamed(read, n => STRING_READS.has(n))
  }
  if (m.matcher === 'toBeGreaterThanOrEqual') {
    const zero = literalOf(m.args[0])
    return zero?.value === 0 && callNamed(read, n => n === 'count') && (read as ts.CallExpression).arguments.length === 0
  }
  return false
}

// ── yesNoCheck ──────────────────────────────────────────────────────

/** A matcher that only says yes or no: `toBeTruthy()`, `toBeFalsy()`, or
 * `toBe`, `toEqual` or `toStrictEqual` with `true` or `false`. A matcher
 * that compares whole values (`toEqual(list)`, `toBe('text')`) prints both
 * when it fails, so it says what it saw. */
function isYesNoMatcher(m: { matcher: string; args: readonly ts.Expression[] }): boolean {
  if (m.matcher === 'toBeTruthy' || m.matcher === 'toBeFalsy') return m.args.length === 0
  if (!['toBe', 'toEqual', 'toStrictEqual'].includes(m.matcher)) return false
  return typeof literalOf(m.args[0])?.value === 'boolean'
}

const isPoll = (call: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'poll'

/** What an `expect` checks: its value, or what `expect.poll`'s function
 * returns. A function with a body gives each of its own `return`s. */
function checkedValues(call: ts.CallExpression): ts.Expression[] {
  const subject = call.arguments[0]
  if (!subject) return []
  if (!isPoll(call)) return [subject]
  const fn = asFunction(subject)
  if (!fn?.body) return []
  if (!ts.isBlock(fn.body)) return [fn.body]
  const out: ts.Expression[] = []
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression)
    ts.forEachChild(n, walk)
  }
  ts.forEachChild(fn.body, walk)
  return out
}

/** What a value calls, when it is a call of one of the script's own
 * functions, with `await` and `!` taken off and a `const` followed to what
 * it holds: the function, or 'unknown' for a call counted as own without
 * its declaration (`anyCallIsOwn`). Undefined otherwise. */
function ownCallOf(e: ts.Expression, names: Names, anyCallIsOwn: boolean): OwnFunction | 'unknown' | undefined {
  let at = standsFor(e, names)
  for (let i = 0; i < 8; i++) {
    if (ts.isAwaitExpression(at)) at = standsFor(at.expression, names)
    else if (ts.isPrefixUnaryExpression(at) && at.operator === ts.SyntaxKind.ExclamationToken) at = standsFor(at.operand, names)
    else break
  }
  if (!ts.isCallExpression(at)) return undefined
  const callee = unwrap(at.expression)
  if (!ts.isIdentifier(callee)) return undefined
  return names.functionOf(callee) ?? (anyCallIsOwn ? 'unknown' : undefined)
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.InstanceOfKeyword, ts.SyntaxKind.InKeyword,
])

/** Methods that always answer true or false. */
const YES_NO_METHODS = new Set(['every', 'some', 'includes', 'startsWith', 'endsWith', 'test', 'has'])

/** Whether an expression is surely true or false: a literal, a comparison,
 * a "not", an "and" or "or" of such, or a call of a method that always
 * answers yes or no. */
function isYesNoValue(e: ts.Expression): boolean {
  let at = unwrap(e)
  if (ts.isAwaitExpression(at)) at = unwrap(at.expression)
  if (at.kind === ts.SyntaxKind.TrueKeyword || at.kind === ts.SyntaxKind.FalseKeyword) return true
  if (ts.isPrefixUnaryExpression(at)) return at.operator === ts.SyntaxKind.ExclamationToken
  if (ts.isBinaryExpression(at)) {
    const op = at.operatorToken.kind
    if (COMPARISONS.has(op)) return true
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) return isYesNoValue(at.left) && isYesNoValue(at.right)
    return false
  }
  return ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression) && YES_NO_METHODS.has(at.expression.name.text)
}

/** Whether a function returns true or false on every path: its body, or
 * each of its own returns, with the body ending in a return or a throw. */
function returnsYesNo(fn: OwnFunction): boolean {
  if (!fn.body) return false
  if (!ts.isBlock(fn.body)) return isYesNoValue(fn.body)
  const last = fn.body.statements[fn.body.statements.length - 1]
  if (!last || !(ts.isReturnStatement(last) || ts.isThrowStatement(last))) return false
  const returns: ts.ReturnStatement[] = []
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n)) returns.push(n)
    ts.forEachChild(n, walk)
  }
  ts.forEachChild(fn.body, walk)
  return returns.length > 0 && returns.every(r => r.expression !== undefined && isYesNoValue(r.expression))
}

/** Whether the check's message can say what it saw: one built from values
 * (a template with `${...}`, a `+` join, a call), or one that can't
 * be read. Only a fixed text, or none, is sure to say nothing. For
 * `expect.poll` the message is the `message` in its settings. */
function mayNameWhatItSaw(call: ts.CallExpression, names: Names): boolean {
  let said = call.arguments[1]
  if (!said) return false
  if (isPoll(call)) {
    const settings = standsFor(said, names)
    if (!ts.isObjectLiteralExpression(settings)) return true
    const message = settings.properties.find(p => p.name && !ts.isComputedPropertyName(p.name) && p.name.text === 'message')
    // A spread ({ ...details }) may hold a message this can't read.
    if (!message) return settings.properties.some(p => ts.isSpreadAssignment(p))
    if (!ts.isPropertyAssignment(message)) return true
    said = message.initializer
  }
  const at = standsFor(said, names)
  return !(ts.isStringLiteral(at) || ts.isNoSubstitutionTemplateLiteral(at))
}

/**
 * Whether an `expect` is a yes-or-no check around the script's own
 * function that can't say what it saw: a yes-or-no matcher, a value that is
 * a call of a function the script declares itself, and no message built
 * from what it read. Playwright's own reads (`isVisible()`), our helpers
 * (`expectSorted`) and a team's imported functions are not the script's
 * own, so they are left alone.
 *
 * 'proven' when that function returns true or false on every path, so the
 * failure is sure to print only that; only then does it stop an agent.
 * Otherwise 'uncertain', recorded only: `expect(readRows()).toEqual(false)`
 * prints the rows it received when they aren't `false`.
 */
function yesNoCheck(call: ts.CallExpression, m: { matcher: string; args: readonly ts.Expression[] }, names: Names, anyCallIsOwn: boolean): 'proven' | 'uncertain' | undefined {
  if (!isYesNoMatcher(m)) return undefined
  const own = checkedValues(call).map(v => ownCallOf(v, names, anyCallIsOwn)).filter(f => f !== undefined)
  if (own.length === 0 || mayNameWhatItSaw(call, names)) return undefined
  return own.some(f => f !== 'unknown' && returnsYesNo(f)) ? 'proven' : 'uncertain'
}

// ── signInPageCheck ─────────────────────────────────────────────────

/** The matchers that say an element shows: a positive check of the
 * sign-in page. A negated one, or `toBeHidden`, says it is gone. */
const SIGN_IN_MATCHERS = new Set(['toBeVisible', 'toHaveText', 'toContainText'])

/** The sign-in page's own words. */
const SIGN_IN_WORDS = ['Log in', 'Login', 'Sign in', 'Sign-in']

/** Whether an element is found by the sign-in page's words: an exact text,
 * a pattern that matches one, or a role name. One that can't be read
 * doesn't count. */
function isSignInText(v: Value): boolean {
  if ('text' in v) return SIGN_IN_WORDS.some(w => w.toLowerCase() === v.text.trim().toLowerCase())
  if ('pattern' in v) {
    try {
      const re = new RegExp(v.pattern, v.flags.replace(/[gy]/g, ''))
      return SIGN_IN_WORDS.some(w => re.test(w))
    } catch {
      return false
    }
  }
  return false
}

/** The title of the nearest `test.step('<title>', ...)` around a node, when
 * it is plain text. */
function stepTitleOf(node: ts.Node): string | undefined {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression) && at.expression.name.text === 'step') {
      const title = at.arguments[0]
      return title && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title)) ? title.text : undefined
    }
  }
  return undefined
}
