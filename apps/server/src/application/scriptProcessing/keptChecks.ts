/**
 * What a test made from a team's own test must check: exactly what that
 * test checks, as strictly, and nothing else.
 *
 * One owner for the rule. Its words are `KEPT_CHECKS_RULE`, which every
 * prompt that states it includes, and its decision is `compareChecks`: what
 * one stage made, against what the stage before it has. A stage only points
 * at the checks of the stage before, so the two are compared by what they
 * point at, never by how they are worded.
 *
 * The stage that starts it reads the team's code: `checksIn` finds every
 * place that checks something, and the round that sends the code numbers
 * them. Read with the TypeScript parser, as the suite reader reads them: the
 * text scanner of the rewrites beside this doesn't know a class from a
 * block, and a page object's locator is a field of its class.
 *
 * A proposed test's checks then go to the plan by number
 * (`keptTestProblems`), to the script as steps titled with their words
 * (`scriptCheckProblems`), and through a heal as those same steps
 * (`healCheckProblems`). A person's edit of any of them is what the next
 * stage keeps.
 *
 * Here rather than in `application/mcp/tools/`, where the planner's `done`
 * check is, because the proposer, the write check and the healer need the
 * same rule.
 */
import ts from 'typescript'
import type { ICandidateSourceTest } from '@server/db/models/CandidateTest.js'
import { renderAssertion, type AssertionInCode, type IMcpStep, type TypedAssertion } from '@server/db/models/mcpStep.js'
import { onlyChecked } from '@server/db/models/plannedDataField.js'
import type { ISavedSourceCheck } from '@server/db/models/TestCase.js'
import { STEPS_FINISH_CHECK, planCheckOfProposed } from '@server/domain/candidateTests/candidateTestSteps.js'
import type { PlaywrightPlan, PlaywrightPlanTest } from '@server/domain/testPlans/types.js'
import { parseCode } from '@server/infrastructure/playwright/importGraph.js'
import {
  around, asFunction, expectNames, isCaught, isExpect, isSwallowed, isTestBody, isUsed, matcherOf, namesIn, RUNS_LATER, runsSometimes, standsFor, unwrap,
  WAITING_MATCHERS, WAITS, isPlaywrightMatcher, type Names, type OwnFunction,
  dataKeyOf, foundByOf, patternOf, readValue, shortCode, type DataValues, type Value,
} from './parsedCode.js'
import { findAppAddressChecks, relativizeAppAddresses } from './sanitizeGotoUrls.js'
// What a test's data fields read as, now beside the value reader; kept on
// this module's surface so its callers don't change.
export type { DataValues } from './parsedCode.js'
import { withAwait } from './unawaitedCode.js'
import { planNotSavedMessage } from './outputChecks.js'
import { urlPartsOf } from './urlChecks.js'
import { isSkipCall } from './testDeclarations.js'
import { CHECK_HELPERS } from './ensureHelperImports.js'
import { findAntiPatterns, type AntiPatternId } from './antiPatterns.js'
import { isWholePageTarget } from '@server/domain/testPlans/checks/stepChecks.js'

/** The rule, as a prompt states it. One text: a second wording drifts. */
export const KEPT_CHECKS_RULE = "A test made from the team's own test checks exactly what that test checks, as strictly, and nothing else: "
  + 'never drop a check, add one, or make one looser. It is signed in only when that test is.'

/** A place in code that fails the test when something isn't so. */
export interface CodeCheck {
  start: number
  end: number
  /** The code, with each name in it written out as the file gives it, and
   * the `await` it needs. */
  code: string
  /** Set for an `expect`. A throw, a wait and an `assert` check something
   * too. */
  assertion?: AssertionInCode
  /** A proposed test may leave it out: it isn't an `expect`, it only runs
   * sometimes, its failure is caught, or what it checks is inside it. */
  optional: boolean
  /** Whether it runs, and fails the test, every time the test does. Absent
   * where the code doesn't say: a helper's is run by whatever calls it, and
   * a throw by what it is under. */
  runs?: CheckRuns
  /** Whether its failure is swallowed where it stands (`isSwallowed`): a
   * team's check written that way is theirs, and kept as it is. Not the
   * same as `runs: 'sometimes'`, which a condition also gives. Set on
   * every check read, so a saved check without it was read before this
   * was kept. */
  swallowed: boolean
}

/** `sometimes` for one that is under a condition, or whose failure is
 * caught. */
export type CheckRuns = 'always' | 'sometimes'

/** Longest code kept for one check. */
export const CHECK_CODE_MAX = 1000

/** Longest initializer written out in place of its name. */
const NAME_MAX = 300

/** Settings of a matcher that say how long it waits, not what it checks. */
const WAIT_SETTINGS = new Set(['timeout', 'intervals', 'message'])

/** A value as the code says it, following its names. `other` is one the
 * code works out: text or a number, as far as can be told. */
function valueIn(e: ts.Expression, names: Names): AssertionInCode['value'] {
  const at = standsFor(e, names)
  if (ts.isStringLiteralLike(at)) return { text: at.text }
  if (ts.isNumericLiteral(at)) return { number: Number(at.text) }
  if (ts.isRegularExpressionLiteral(at)) return patternOf(at)
  if (ts.isArrayLiteralExpression(at) || ts.isObjectLiteralExpression(at) || ts.isNewExpression(at) || ts.isFunctionLike(at)) return { unreadable: true }
  const type = ts.isIdentifier(at) ? names.parameterOf(at)?.type : undefined
  return type && /RegExp|\[|Array|=>/.test(type.getText()) ? { unreadable: true } : { other: true }
}

const holdsAwait = (node: ts.Node): boolean => ts.isAwaitExpression(node) || (ts.forEachChild(node, holdsAwait) ?? false)

/** The text of some code with each name in it written out. `settings` is a
 * matcher's, which are an object. */
function writtenOut(node: ts.Node, sf: ts.SourceFile, names: Names, settings?: ts.Node, depth = 0): string {
  const start = node.getStart(sf)
  const text = node.getText(sf)
  if (depth >= 3) return text
  const edits: Array<{ start: number; end: number; text: string }> = []
  const put = (n: ts.Node, value: ts.Expression | undefined): boolean => {
    if (!value) return false
    const bare = unwrap(value)
    // Only what reads the same wherever it stands. Not what was read at one
    // time, which a check compares with a later reading, nor a list that
    // fills up.
    if (ts.isFunctionLike(bare) || ts.isArrayLiteralExpression(bare) || (ts.isObjectLiteralExpression(bare) && n !== settings) || ts.isNewExpression(bare)
      || ts.isConditionalExpression(bare) || ts.isBinaryExpression(bare) || holdsAwait(bare)) return false
    const full = writtenOut(value, sf, names, undefined, depth + 1)
    if (full.length > NAME_MAX) return false
    edits.push({ start: n.getStart(sf) - start, end: n.getEnd() - start, text: full })
    return true
  }
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && put(n, names.fieldOf(n)?.value)) return
    if (ts.isIdentifier(n)) {
      if (isUsed(n) && !ts.isShorthandPropertyAssignment(n.parent)) put(n, names.valueOf(n))
      return
    }
    ts.forEachChild(n, visit)
  }
  if (ts.isIdentifier(node)) put(node, names.valueOf(node))
  else visit(node)
  return edits.sort((a, b) => b.start - a.start).reduce((out, e) => out.slice(0, e.start) + e.text + out.slice(e.end), text)
}

/** The calls that run a function for each of a list. */
const EACH: ReadonlySet<string> = new Set(['forEach', 'map', 'flatMap', 'reduce'])

/** What a function handed to a call goes over, as in `rows.forEach(...)`. */
const goneOver = (at: ts.Node, p: ts.Node): ts.Expression | undefined =>
  (ts.isCallExpression(p) && p.expression !== at && ts.isPropertyAccessExpression(p.expression) && EACH.has(p.expression.name.text) ? p.expression.expression : undefined)

/** Whether a list the code goes over is known to hold something. */
function holdsSome(list: ts.Expression, names: Names): boolean {
  const at = standsFor(list, names)
  if (ts.isArrayLiteralExpression(at)) return at.elements.some(e => !ts.isSpreadElement(e) || holdsSome(e.expression, names))
  if (ts.isObjectLiteralExpression(at)) return at.properties.some(p => !ts.isSpreadAssignment(p))
  if (!ts.isCallExpression(at) || !ts.isPropertyAccessExpression(at.expression)) return false
  const { name, expression: of } = at.expression
  const [first] = at.arguments
  // `Object.entries(...)`
  if (ts.isIdentifier(of) && of.text === 'Object') return !!first && ['entries', 'keys', 'values'].includes(name.text) && holdsSome(first, names)
  // Text split by something has a part, whatever it holds. Split by nothing,
  // or up to a limit, it may have none.
  if (name.text === 'split') return !!first && at.arguments.length === 1 && isSomething(standsFor(first, names))
  return ['map', 'entries', 'keys', 'values', 'reverse', 'sort', 'concat'].includes(name.text) && holdsSome(of, names)
}

/** Whether a text or a pattern can't be found where there is no text. */
function isSomething(e: ts.Expression): boolean {
  if (ts.isStringLiteralLike(e)) return e.text !== ''
  if (!ts.isRegularExpressionLiteral(e)) return false
  const { pattern, flags } = patternOf(e)
  return !new RegExp(pattern, flags.replace(/[gy]/g, '')).test('')
}

/** Whether `for (let i = 0; i < 3; ...)` runs at least once. */
function startsSo(loop: ts.ForStatement, names: Names): boolean {
  const { initializer, condition } = loop
  if (!condition) return true
  const [first] = initializer && ts.isVariableDeclarationList(initializer) ? initializer.declarations : []
  if (!first?.initializer || !ts.isBinaryExpression(condition) || condition.left.getText() !== first.name.getText()) return false
  const [from, to] = [standsFor(first.initializer, names), standsFor(condition.right, names)]
  if (!ts.isNumericLiteral(from) || !ts.isNumericLiteral(to)) return false
  const [a, b] = [Number(from.text), Number(to.text)]
  const op = condition.operatorToken.kind
  return op === ts.SyntaxKind.LessThanToken ? a < b
    : op === ts.SyntaxKind.LessThanEqualsToken ? a <= b
    : op === ts.SyntaxKind.GreaterThanToken ? a > b
    : op === ts.SyntaxKind.GreaterThanEqualsToken && a >= b
}

/** Whether code may not run where it stands: it is in a loop that may go over
 * nothing, or in a function handed to what runs it later. */
function mayNotRun(node: ts.Node, names: Names): boolean {
  for (const { at, p } of around(node)) {
    const list = ts.isForOfStatement(p) || ts.isForInStatement(p) ? (p.statement === at ? p.expression : undefined) : goneOver(at, p)
    if (list && !holdsSome(list, names)) return true
    if (ts.isFunctionLike(at) && ts.isCallExpression(p) && p.expression !== at && RUNS_LATER.test(p.expression.getText())) return true
    if (ts.isForStatement(p) && p.statement === at && !startsSo(p, names)) return true
    if (ts.isWhileStatement(p) && p.statement === at && p.expression.kind !== ts.SyntaxKind.TrueKeyword) return true
  }
  return false
}

/** Whether a check runs, and fails the test, every time its test runs. */
function runsOf(node: ts.Node, names: Names): CheckRuns | undefined {
  if (runsSometimes(node)) return 'sometimes'
  if (mayNotRun(node, names)) return undefined
  for (const { at, p } of around(node)) {
    if (isTestBody(at, p)) return 'always'
    // A function handed to a call, such as a step's, runs where it stands.
    if (ts.isFunctionLike(at) && !(ts.isCallExpression(p) && p.expression !== at)) return undefined
  }
  return undefined
}

/** Whether code is waited for where it stands. */
const isAwaited = (node: ts.Node): boolean => {
  let at = node
  while (ts.isParenthesizedExpression(at.parent)) at = at.parent
  return ts.isAwaitExpression(at.parent)
}

/** Whether an `expect` lets the test go on after it fails: `expect.soft`, or
 * one configured that way. */
function isSoft(call: ts.CallExpression, names: Names): boolean {
  const c = unwrap(call.expression)
  if (ts.isPropertyAccessExpression(c)) return c.name.text === 'soft'
  const made = ts.isIdentifier(c) ? standsFor(c, names) : c
  if (!ts.isCallExpression(made) || !ts.isPropertyAccessExpression(made.expression) || made.expression.name.text !== 'configure') return false
  const [settings] = made.arguments
  return !!settings && ts.isObjectLiteralExpression(settings)
    && settings.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText() === 'soft' && p.initializer.kind === ts.SyntaxKind.TrueKeyword)
}

/**
 * Every place in some code that fails a test when something isn't so, in
 * the order they are written: each `expect`, and each throw, wait and
 * `assert`. One in a comment or a string isn't there. Pure.
 */
export function checksIn(source: string, filePath = 'code.ts'): CodeCheck[] {
  const sf = parseCode(filePath, source)
  const names = namesIn(sf)
  const called = expectNames(sf)
  const out: CodeCheck[] = []
  const add = (node: ts.Node, whole: ts.Node, rest: Pick<CodeCheck, 'assertion' | 'optional'>, settings?: ts.Node) => {
    const runs = ts.isThrowStatement(node) ? undefined : runsOf(node, names)
    const swallowed = !ts.isThrowStatement(node) && isSwallowed(whole)
    const code = writtenOut(whole, sf, names, settings)
    out.push({ start: node.getStart(sf), end: whole.getEnd(), code: (isAwaited(whole) ? `await ${code}` : withAwait(code)).slice(0, CHECK_CODE_MAX), ...rest, ...(runs ? { runs } : {}), swallowed })
  }
  const visit = (n: ts.Node): void => {
    if (ts.isThrowStatement(n)) add(n, n, { optional: true })
    else if (ts.isCallExpression(n)) {
      const m = isExpect(n, called) ? matcherOf(n) : undefined
      if (m) {
        const [subject] = n.arguments
        const { values: [first, ...more], settings } = argumentsOf(m.matcher, m.args, names)
        const value = first ? valueIn(first, names) : undefined
        const said = settings ? readSettings(settings, sf, names, new Map()) : undefined
        const waitsOnly = !said || (said.unread === undefined && Object.keys(said.settings).length === 0)
        // What it checks is inside it, as in `expect(async () => ...).toPass()`.
        const holdsOne = n.arguments.some(a => checkInside(a, called))
        add(n, m.whole, {
          optional: holdsOne || runsSometimes(n),
          assertion: {
            matcher: m.matcher,
            not: m.not,
            plain: waitsOnly && more.length === 0,
            onPage: !!subject && /^(?:this\.)?page$/.test(unwrap(subject).getText(sf)),
            ...(value ? { value } : {}),
          },
        }, WAITING_MATCHERS.has(m.matcher) ? settings : undefined)
      } else {
        const c = n.expression
        const name = ts.isPropertyAccessExpression(c) ? c.name.text : ''
        const asserts = ts.isIdentifier(c) ? c.text === 'assert' : ts.isPropertyAccessExpression(c) && c.expression.getText(sf) === 'assert'
        if (WAITS.has(name) || asserts) add(n, n, { optional: true })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out.sort((a, b) => a.start - b.start)
}

function checkInside(node: ts.Node, names: ReadonlySet<string>): boolean {
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(n) && isExpect(n, names) && matcherOf(n)) found = true
    else ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

/** A check as `compareChecks` knows it: what it is pointed at by. */
export interface PointedCheck {
  key: string
  /** The stage after may leave it out. */
  optional?: boolean
}

/**
 * The rule as a decision: what one stage made, against what the stage before
 * it has. `missing` is what it left out, `added` what it points at nothing
 * for, and `changed` what it points at but checks differently, as `differs`
 * says. One check may be made several times, as a check in a loop is, so a
 * repeat is neither missing nor added. Pure.
 */
export function compareChecks<K extends PointedCheck, M extends PointedCheck>(
  kept: readonly K[],
  made: readonly M[],
  differs: (kept: K, made: M) => string | undefined = () => undefined,
): { missing: K[]; added: M[]; changed: Array<{ kept: K; made: M; how: string }> } {
  const keptByKey = new Map(kept.map(c => [c.key, c]))
  const madeKeys = new Set(made.map(c => c.key))
  return {
    missing: kept.filter(c => !c.optional && !madeKeys.has(c.key)),
    added: made.filter(c => !keptByKey.has(c.key)),
    changed: made.flatMap(m => {
      const k = keptByKey.get(m.key)
      const how = k && differs(k, m)
      return k && how !== undefined ? [{ kept: k, made: m, how }] : []
    }),
  }
}

// ── What a test keeps ─────────────────────────────────────────────────

/** A check a test keeps, as it is saved. */
export interface KeptCheck extends PointedCheck {
  /** As a person reads it, which is also its step's title in the script. */
  words: string
  clause: TypedAssertion
  /** The check in the team's code, when it is known and the check is still
   * theirs. */
  code?: string
  /** Whether the team's always runs. Absent where it isn't known. */
  runs?: CheckRuns
  /** Whether the team's code swallows its failure. Absent on a check
   * saved before this was kept. */
  swallowed?: boolean
  /** The plan step it is in, from 1, for a test read from its saved plan
   * (`keptTestOfSaved`). */
  planStep?: number
}

/** A test made from a team's own: its checks, numbered by `key` from 1. */
export interface KeptTest {
  name: string
  checks: KeptCheck[]
  /** Whether it is signed in. Unknown compares nothing. */
  signsIn?: boolean
}

/** Gives each code to the words it was saved with, once: a person who
 * changes a check's words makes it theirs. */
function codeTaker<C extends { words: string }>(checks: readonly C[] | undefined): (words: string) => C | undefined {
  const left = [...(checks ?? [])]
  return words => {
    const at = left.findIndex(c => c.words === words)
    return at < 0 ? undefined : left.splice(at, 1)[0]
  }
}

/** What a kept check says of the team's code. One kept before its `await` was
 * kept is read with it. */
const ofSource = (source: Omit<ISavedSourceCheck, 'words'> | undefined): Pick<KeptCheck, 'code' | 'runs' | 'swallowed'> =>
  (source ? { code: withAwait(source.code), ...(source.runs ? { runs: source.runs } : {}), ...(source.swallowed !== undefined ? { swallowed: source.swallowed } : {}) } : {})

/** What a plan made from a proposed test keeps. */
export function keptTestOfProposed(c: {
  name: string
  steps?: ReadonlyArray<{ expect: ReadonlyArray<{ description: string }> }>
  sourceTest?: Pick<ICandidateSourceTest, 'checks' | 'signsIn'>
}): KeptTest {
  const take = codeTaker(c.sourceTest?.checks)
  return {
    name: c.name,
    checks: (c.steps ?? []).flatMap(s => s.expect).map((e, i) => {
      const words = e.description.trim()
      const source = take(words)
      return { key: String(i + 1), words, clause: source?.check ?? planCheckOfProposed(e), ...ofSource(source) }
    }),
    ...(c.sourceTest?.signsIn !== undefined ? { signsIn: c.sourceTest.signsIn } : {}),
  }
}

/** What a script, a heal or a new plan of a saved test keeps: the saved
 * test as it stands, a person's edits among it. Given the app's addresses,
 * the code of its checks names its pages with `appUrl`, as a saved script's
 * does. */
export function keptTestOfSaved(
  t: {
    name: string
    mcpSteps?: ReadonlyArray<Pick<IMcpStep, 'expect'>>
    sourceChecks?: readonly ISavedSourceCheck[]
    role?: string
  },
  appAddresses: ReadonlyArray<string | undefined> = [],
): KeptTest {
  const take = codeTaker(t.sourceChecks?.map(c => ({ ...c, code: relativizeAppAddresses(c.code, appAddresses).code })))
  return {
    name: t.name,
    checks: (t.mcpSteps ?? []).flatMap((s, at) => (s.expect ?? []).map(clause => ({ clause, planStep: at + 1 }))).map(({ clause, planStep }, i) => {
      const words = renderAssertion(clause)
      const source = take(words)
      return { key: String(i + 1), words, clause, ...ofSource(source), planStep }
    }),
    signsIn: Boolean(t.role?.trim()),
  }
}

// ── The plan ──────────────────────────────────────────────────────────

/** One planned test that doesn't keep to the test it is made from. */
export interface KeptTestProblem {
  test: PlaywrightPlanTest
  kept: KeptTest
  /** In plain words, each a whole clause. */
  problems: string[]
}

const quoted = (text: string): string => `"${text.length > 120 ? `${text.slice(0, 120)}...` : text}"`

/** The results a step lists, each once, as the keys of `KeptTest.checks`. */
function numbersOf(step: { checks?: unknown }): string[] {
  return Array.isArray(step.checks) ? [...new Set(step.checks.map(n => String(n).trim()))] : []
}

/** A clause as the planner sent it, whatever shape that is. */
function wordsOf(clause: unknown): string {
  if (typeof clause === 'string') return clause
  try {
    return renderAssertion(clause as TypedAssertion) || JSON.stringify(clause)
  } catch {
    return String(JSON.stringify(clause))
  }
}

/**
 * The planned tests that don't keep to the test each is made from. A step
 * points at results by number (`checks`) and writes no check of its own;
 * any step may hold any of them, and a step may hold none so long as a later
 * one does. Pure.
 *
 * `keptFor` gives the test a planned name is made from, and `signsIn`
 * whether a planned test is signed in.
 */
export function keptTestProblems(
  plan: Pick<PlaywrightPlan, 'suites'>,
  keptFor: (name: string) => KeptTest | undefined,
  signsIn: (test: PlaywrightPlanTest) => boolean,
): KeptTestProblem[] {
  return (plan.suites ?? []).flatMap(s => s.tests ?? []).flatMap(test => {
    const kept = keptFor(test.name)
    if (!kept) return []
    const steps = test.steps ?? []
    const last = steps.reduce((found, s, i) => (numbersOf(s).length > 0 ? i : found), -1)
    type Made = PointedCheck & { says: string }
    const made: Made[] = steps.flatMap((step, i): Made[] => [
      ...numbersOf(step).map(key => ({ key, says: `step ${i + 1} checks result ${key}, and there is no such result` })),
      ...(Array.isArray(step.expect) ? step.expect : []).map(clause => ({ key: 'own check', says: `step ${i + 1} adds a check of its own, ${quoted(wordsOf(clause))}` })),
      ...(last >= 0 && i > last ? [{ key: 'own step', says: `step ${i + 1} comes after its last check, ${quoted(step.perform ?? '')}` }] : []),
    ])
    const cleanup = (test as { cleanupSteps?: unknown }).cleanupSteps
    if (Array.isArray(cleanup) && cleanup.length > 0) made.push({ key: 'cleanup', says: 'it adds cleanup steps' })
    const wanted: Array<PointedCheck & { words?: string }> = [...kept.checks]
    if (kept.signsIn !== undefined) {
      const now = signsIn(test)
      wanted.push({ key: `signed in: ${kept.signsIn}`, optional: true })
      made.push({ key: `signed in: ${now}`, says: now ? 'it signs in, and the test it is made from runs signed out' : "it isn't signed in, and the test it is made from is" })
    }
    const { missing, added } = compareChecks(wanted, made)
    const problems = [
      ...missing.map(m => `no step checks result ${m.key}, ${quoted(m.words ?? '')}`),
      ...new Set(added.map(a => a.says)),
    ]
    return problems.length > 0 ? [{ test, kept, problems }] : []
  })
}

/** A plan that breaks the rule, as the planner is told of it. */
export function keptTestProblemsMessage(problems: readonly KeptTestProblem[]): string {
  return planNotSavedMessage({
    fix: `${KEPT_CHECKS_RULE} Fix the tests below`,
    note: "In these tests, list every result by its number in a step's `checks`, and leave `expect` empty",
    items: problems.map(p => `- "${p.test.name}": ${p.problems.join('; ')}`),
  })
}

// ── Naming a proposed test's step ─────────────────────────────────────

/** A proposed test, as far as naming its steps goes. */
type ProposedSteps = Parameters<typeof keptTestOfProposed>[0] & {
  steps?: ReadonlyArray<{ perform?: string; expect: ReadonlyArray<{ description: string }> }>
}

/** A planned step: one `done` sent, with the result numbers it `checks`, or
 * one saved, whose checks are the results' own clauses. */
type PlannedStep = { perform?: string; expect?: unknown; checks?: unknown }

/**
 * The step of the proposed test that each planned step is part of, from 1:
 * the one holding the first of its checks that is the proposed test's own. A
 * step that carries none is part of the next step's, or the last one's when
 * none comes after it. All undefined when no step carries one, as is usual
 * for a test proposed from a document, whose checks the planner rewords.
 *
 * A plan `done` sent lists result numbers (`checks`). A saved plan no longer
 * does, but each of its checks is the result's own clause, so it is found by
 * its words, each result once while one is left. Pure.
 */
export function proposedStepsOf(planSteps: readonly PlannedStep[], proposed: ProposedSteps, { ownOnly = false }: { ownOnly?: boolean } = {}): Array<number | undefined> {
  const kept = keptTestOfProposed(proposed)
  const stepOfKey = new Map<string, number>()
  // Results are numbered across the steps in order, as `keptTestOfProposed`
  // numbers them.
  let key = 0
  for (const [i, s] of (proposed.steps ?? []).entries()) for (const _ of s.expect) stepOfKey.set(String(++key), i + 1)
  const keysOf = planSteps.some(s => Array.isArray(s.checks))
    ? (step: PlannedStep) => numbersOf(step)
    : (() => {
      const words = kept.checks.map(c => ({ key: c.key, words: renderAssertion(c.clause) }))
      const left = [...words]
      return (step: PlannedStep) => (Array.isArray(step.expect) ? step.expect : []).flatMap(clause => {
        const said = wordsOf(clause)
        const at = left.findIndex(c => c.words === said)
        const found = at >= 0 ? left.splice(at, 1)[0] : words.find(c => c.words === said)
        return found ? [found.key] : []
      })
    })()
  const own = planSteps.map(step => keysOf(step).map(k => stepOfKey.get(k)).find((s): s is number => s !== undefined))
  // Only the steps found by a check of their own, with no neighbor's filled
  // in: what a check that needs the exact source step reads.
  if (ownOnly) return own
  const last = [...own].reverse().find(s => s !== undefined)
  const out: Array<number | undefined> = []
  let next: number | undefined
  for (let i = own.length - 1; i >= 0; i--) {
    if (own[i] !== undefined) next = own[i]
    out[i] = own[i] ?? next ?? last
  }
  return out
}

/** Most words a step is quoted by. */
const STEP_WORDS_SHOWN = 8

/** A step's first words: its action, or its first check when it only checks. */
function firstWordsOf(step: { perform?: string; expect?: unknown } | undefined, said: (clause: unknown) => string): string {
  const text = step?.perform?.trim() || (Array.isArray(step?.expect) && step.expect.length > 0 ? said(step.expect[0]) : '')
  const words = text.trim().split(/\s+/).filter(Boolean)
  return words.length > STEP_WORDS_SHOWN ? `${words.slice(0, STEP_WORDS_SHOWN).join(' ').replace(/[,;:.]+$/, '')}…` : words.join(' ')
}

/** "step 9", and only that form: a range, a list or "step 2 of 4" is left
 * as written. */
const STEP_NUMBER = /(?<![\w-])(step) (\d+)\b(?!\s*(?:[-–—]\s*\d|to\s+\d|through\s+\d|of\s+\d|and\s+\d|or\s+\d|,\s*\d))/gi

/**
 * Planned step `n`, from 1, as the person knows it: the proposed test's own
 * step it is part of, with that step's first words, or, where no step of
 * the proposed test is known (or there is no proposed test), no number and
 * the planned step's own first words. Undefined when `n` isn't one of
 * `planSteps`. `mapped` is `proposedStepsOf`, when it is already worked
 * out. Pure.
 */
export function proposedStepOf(
  n: number,
  planSteps: readonly PlannedStep[],
  proposed: ProposedSteps | null | undefined,
  mapped: ReadonlyArray<number | undefined> = proposed ? proposedStepsOf(planSteps, proposed) : [],
): { number?: number; words: string } | undefined {
  if (!Number.isInteger(n) || n < 1 || n > planSteps.length) return undefined
  const to = mapped[n - 1]
  if (to !== undefined && proposed) {
    return { number: to, words: firstWordsOf(proposed.steps?.[to - 1], clause => (clause as { description: string }).description) }
  }
  return { words: firstWordsOf(planSteps[n - 1], wordsOf) }
}

/**
 * A reason a model or a check wrote, with each "step N" in it, where N is one
 * of `planSteps` as they were numbered for it, named as the proposed test's
 * own step and its first words: `step 5 ("Open the filter drawer and…")`.
 * Where no step of the proposed test is known, the planned step's own first
 * words stand in for the number. A number that isn't one of the plan's steps,
 * and any other form, is left as written: the text is the model's. Pure.
 */
export function inProposedSteps(text: string, planSteps: readonly PlannedStep[], proposed: ProposedSteps): string {
  const mapped = proposedStepsOf(planSteps, proposed)
  return text.replace(STEP_NUMBER, (whole: string, word: string, digits: string, at: number) => {
    const step = proposedStepOf(Number(digits), planSteps, proposed, mapped)
    if (!step) return whole
    const { number: to, words } = step
    if (to !== undefined) return words ? `${word} ${to} ("${words}")` : `${word} ${to}`
    if (!words) return whole
    // After "the", only the number goes.
    return /\bthe\s+$/i.test(text.slice(0, at)) ? `${word} "${words}"` : `${word[0] === 'S' ? 'The' : 'the'} ${word.toLowerCase()} "${words}"`
  })
}

/**
 * A planned test with its checks filled in: each step's are the kept test's
 * own, by the numbers it lists. Its data is what its steps type or pick: a
 * value only a check names is the team's own, so a field made for one isn't
 * the test's (`onlyChecked`). `sources` is what the team's code says of
 * each, in order, so the save can put it beside the words the check is saved
 * with. For a test `keptTestProblems` finds nothing wrong with. Pure.
 */
export function withKeptChecks(test: PlaywrightPlanTest, kept: KeptTest): { test: PlaywrightPlanTest; sources: KeptSources } {
  const byKey = new Map(kept.checks.map(c => [c.key, c]))
  const steps = test.steps ?? []
  const perStep = steps.map(step => numbersOf(step).flatMap(key => byKey.get(key) ?? []))
  return {
    test: {
      ...test,
      keepsAllChecks: true,
      ...(Array.isArray(test.plannedDataFields) ? { plannedDataFields: test.plannedDataFields.filter(f => !onlyChecked(f)) } : {}),
      steps: steps.map(({ checks: _checks, ...step }, i) => ({ ...step, expect: perStep[i]!.map(c => c.clause) })),
    },
    sources: perStep.flat().map(c => (c.code === undefined ? undefined : { code: c.code, ...(c.runs ? { runs: c.runs } : {}), ...(c.swallowed !== undefined ? { swallowed: c.swallowed } : {}) })),
  }
}

/** What the team's code says of each check of a test, in order. */
export type KeptSources = ReadonlyArray<Omit<ISavedSourceCheck, 'words'> | undefined>

/** That, beside the words each check is saved with. */
export function sourceChecksOf(steps: ReadonlyArray<Pick<IMcpStep, 'expect'>>, sources: KeptSources): ISavedSourceCheck[] {
  return steps.flatMap(s => s.expect ?? []).flatMap((clause, i) => {
    const source = sources[i]
    return source ? [{ words: renderAssertion(clause), ...source }] : []
  })
}

// ── The script ────────────────────────────────────────────────────────

/** What an assertion checks, read from the code around it. */
export interface Assertion {
  code: string
  /** `toBeHidden` is `not` `toBeVisible`, and so on. */
  matcher: string
  not: boolean
  values: Value[]
  /** But for how long it waits. */
  settings: Record<string, Value>
  /** The code of settings that can't be read. */
  unread?: string
  /** For a check on the page's address: the whole of it, a part, or its
   * parameters. */
  address?: { exactly?: Value; matches?: Value; params?: Record<string, Value> }
  /** The patterns and texts in what it looks at, and whether one differs
   * each run. */
  patterns: Array<{ pattern: string; flags: string }>
  texts: string[]
  anyText?: boolean
  /** It is under a condition, in a loop that may go over nothing or a
   * function that runs later, or its failure is caught. */
  sometimes: boolean
  caught: boolean
  /** The test goes on after it fails. */
  soft: boolean
  /** The matcher and `not` as written, before `toBeHidden` is read as a
   * negated `toBeVisible`. For rules that judge the written form. */
  written: { matcher: string; not: boolean }
  /** The text its element is found by: `getByText` and its siblings,
   * `getByRole`'s `name`, `hasText`, and `text=` or `:has-text()` in a
   * selector. Empty when it is found by structure alone, like
   * `locator('span')`, which `texts` can't tell apart. */
  foundBy: Value[]
  /** The options the finding call itself is given, such as
   * `getByText(..., { exact: true })`, by call and name. */
  locatorOptions: Record<string, Value>
}

/** The planned value each `data.<key>` of a test reads. A value made new
 * each run, or one another test hands on, has none. */
export function dataValuesOf(fields: ReadonlyArray<{ key: string; value?: string; source?: string; from?: unknown; freshPerRun?: boolean }> | undefined): DataValues {
  return new Map((fields ?? []).map(f => [f.key, f.freshPerRun || f.from || f.source === 'handOn' ? undefined : f.value]))
}

/** A matcher's arguments told apart: its values, and its settings, which come
 * after them. Told by their place, since settings given by name don't look
 * like any. */
function argumentsOf(matcher: string, args: readonly ts.Expression[], names: Names): { values: readonly ts.Expression[]; settings?: ts.Expression } {
  const takes = WAITING_MATCHERS.get(matcher)
  if (takes !== undefined && args.length > takes) return { values: args.slice(0, takes), settings: args[takes] }
  // One that leaves a value out, `toHaveAttribute('open', { timeout })`, or
  // that isn't known.
  // Only a matcher or a wait (`waitForURL(url, { timeout })`) takes
  // settings. Any other's object argument, `toEqual({ ... })`'s, is the
  // value it compares.
  const last = matcher === 'toHaveAttribute' || WAITS.has(matcher) ? args.at(-1) : undefined
  return last && ts.isObjectLiteralExpression(standsFor(last, names)) ? { values: args.slice(0, -1), settings: last } : { values: args }
}

/** The ones that read a run of spaces as one. Any other compares its text as
 * it is written. */
const SPACES_AS_ONE: ReadonlySet<string> = new Set([
  'toContainText', 'toHaveAccessibleDescription', 'toHaveAccessibleErrorMessage', 'toHaveAccessibleName', 'toHaveText', 'toHaveTitle',
])

const OPPOSITE: Readonly<Record<string, string>> = { toBeHidden: 'toBeVisible', toBeDisabled: 'toBeEnabled' }

/** A setting that turns a matcher into its opposite when it is `false`. */
const TURNS: Readonly<Record<string, string>> = { toBeVisible: 'visible', toBeEnabled: 'enabled', toBeChecked: 'checked', toBeAttached: 'attached', toBeEditable: 'editable' }

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** What a backslash and a letter mean in text that words never hold. */
const ESCAPED: Readonly<Record<string, string>> = { '\\': '', '\b': 'b', '\f': 'f', '\v': 'v', '\0': '0' }

/** A check's words and the title of its step, as the two are compared: a
 * title is words written as text in code, so an escape or a kind of quote
 * mark doesn't tell one check from another. */
export const titleOf = (words: string): string =>
  oneLine([...words].map(ch => ESCAPED[ch] ?? ch).join('')).replace(/["'`‘’“”]/g, "'")

/** A matcher's settings but for how long it waits. `unread` is the code of
 * any the code around them doesn't say. */
function readSettings(e: ts.Expression, sf: ts.SourceFile, names: Names, data: DataValues): { settings: Record<string, Value>; unread?: string } {
  const at = standsFor(e, names)
  const unread = shortCode(at, sf)
  if (ts.isIdentifier(at) && at.text === 'undefined') return { settings: {} }
  if (ts.isConditionalExpression(at)) {
    const [one, other] = [readSettings(at.whenTrue, sf, names, data), readSettings(at.whenFalse, sf, names, data)]
    return JSON.stringify(one) === JSON.stringify(other) ? one : { settings: {}, unread }
  }
  if (!ts.isObjectLiteralExpression(at)) return { settings: {}, unread }
  return at.properties.reduce<{ settings: Record<string, Value>; unread?: string }>((all, p) => {
    if (ts.isSpreadAssignment(p)) {
      const rest = readSettings(p.expression, sf, names, data)
      return { ...all, ...rest, settings: { ...all.settings, ...rest.settings } }
    }
    const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined
    if (!value || ts.isComputedPropertyName(p.name!)) return { ...all, unread }
    const name = p.name!.getText(sf).replace(/^['"]|['"]$/g, '')
    return WAIT_SETTINGS.has(name) ? all : { ...all, settings: { ...all.settings, [name]: readValue(value, sf, names, data) } }
  }, { settings: {} })
}

/** A value with each run of spaces in its texts as one. */
function withOneSpace(v: Value): Value {
  if ('text' in v) return { text: oneLine(v.text) }
  return 'list' in v ? { list: v.list.map(withOneSpace) } : v
}

/** The patterns and texts in what an assertion looks at. */
function lookedFor(node: ts.Node, sf: ts.SourceFile, names: Names, data: DataValues): Pick<Assertion, 'patterns' | 'texts' | 'anyText'> {
  const out: Pick<Assertion, 'patterns' | 'texts' | 'anyText'> = { patterns: [], texts: [] }
  const visit = (n: ts.Node, depth: number): void => {
    if (ts.isIdentifier(n) || ts.isRegularExpressionLiteral(n) || ts.isStringLiteralLike(n) || ts.isTemplateExpression(n) || ts.isNewExpression(n) || dataKeyOf(n) !== undefined) {
      const value = readValue(n as ts.Expression, sf, names, data)
      if ('pattern' in value) return void out.patterns.push(value)
      if ('text' in value) return void out.texts.push(value.text)
      if ('unknown' in value && value.any) out.anyText = true
      const at = standsFor(n as ts.Expression, names)
      if (at !== n && depth < 4) return visit(at, depth + 1)
    }
    if (ts.isPropertyAccessExpression(n)) return visit(n.expression, depth)
    if (ts.isPropertyAssignment(n)) return visit(n.initializer, depth)
    ts.forEachChild(n, child => visit(child, depth))
  }
  visit(node, 0)
  return out
}

/** The rule's reading of one assertion: `expect(subject).matcher(args)`. */
function readAssertion(
  whole: ts.Node,
  subject: ts.Expression | undefined,
  m: { matcher: string; not: boolean; args: readonly ts.Expression[]; soft?: boolean },
  sf: ts.SourceFile,
  names: Names,
  data: DataValues,
): Assertion {
  const matcher = OPPOSITE[m.matcher] ?? m.matcher
  let not = m.not !== (matcher !== m.matcher)
  const given = argumentsOf(m.matcher, m.args, names)
  const values = given.values.map(a => readValue(a, sf, names, data)).map(v => (SPACES_AS_ONE.has(matcher) ? withOneSpace(v) : v))
  const said = given.settings ? readSettings(given.settings, sf, names, data) : undefined
  const settings: Record<string, Value> = {}
  for (const [key, value] of Object.entries(said?.settings ?? {})) {
    if (key !== TURNS[matcher] || !('text' in value)) settings[key] = value
    else if (value.text === 'false') not = !not
  }
  return {
    code: shortCode(whole, sf),
    matcher,
    not,
    values,
    settings,
    ...(said?.unread !== undefined ? { unread: said.unread } : {}),
    ...(matcher === 'toHaveURL' && values[0] ? { address: 'pattern' in values[0] ? { matches: values[0] } : { exactly: values[0] } } : {}),
    ...(subject ? lookedFor(subject, sf, names, data) : { patterns: [], texts: [] }),
    ...(subject ? foundByOf(subject, sf, names, data) : { foundBy: [], locatorOptions: {} }),
    written: { matcher: m.matcher, not: m.not },
    sometimes: runsSometimes(whole) || mayNotRun(whole, names),
    caught: isCaught(whole),
    soft: m.soft ?? false,
  }
}

/** The assertion in some of the team's code, when that is what it is. Not
 * one cut short, which no longer says all it checks. */
function assertionIn(code: string): Assertion | undefined {
  if (code.length >= CHECK_CODE_MAX) return undefined
  const { root, whole, matcher, not, args, sf } = expectIn(code) ?? {}
  if (!root || !WAITING_MATCHERS.has(matcher!)) return undefined
  const names = namesIn(sf!)
  return readAssertion(whole!, root.arguments[0], { matcher: matcher!, not: not!, args: args!, soft: isSoft(root, names) }, sf!, names, new Map())
}

/** Whether some of the team's code is an `expect` that stops the test when it
 * fails. */
function stopsTest(code: string): boolean {
  const { root, sf } = expectIn(code) ?? {}
  return root !== undefined && !isSoft(root, namesIn(sf!))
}

/** The parts of an `expect(...)` that some code is. */
function expectIn(code: string) {
  const sf = parseCode('check.ts', code)
  const [statement] = sf.statements
  if (!statement || !ts.isExpressionStatement(statement)) return undefined
  const written = unwrap(statement.expression)
  const top = ts.isAwaitExpression(written) ? unwrap(written.expression) : written
  if (!ts.isCallExpression(top)) return undefined
  // Down to the `expect(...)`, by whatever name the team calls it.
  let at: ts.Expression = top.expression
  let not = false
  let matcher = ''
  while (ts.isPropertyAccessExpression(at)) {
    if (at.name.text === 'not') not = !not
    else if (matcher === '') matcher = at.name.text
    at = at.expression
  }
  return ts.isCallExpression(at) ? { root: at, whole: top, matcher, not, args: top.arguments, sf } : undefined
}

/** One step of a script that checks something. */
interface CheckStep {
  /** As it is compared (`titleOf`), and as the script says it. */
  title: string
  said: string
  assertions: Assertion[]
  /** Its waits, throws and `assert`s: a check of the team's that isn't an
   * `expect` may be written as one. */
  otherwise: Assertion[]
  inLoop: boolean
  /** Set when the check can't read its title as words: `said` is then its
   * code. */
  unreadTitle?: boolean
  /** Where its `test.step` call is in the script, as source offsets. */
  at: { start: number; end: number }
}

/** What a script checks, and where. */
export interface ScriptChecks {
  /** Every `test.step`, in the order they are written. */
  steps: CheckStep[]
  /** Assertions in no step. */
  loose: Assertion[]
  /** What keeps the test from running, or from failing: `test.skip(...)` and
   * the like. */
  skips: string[]
}

/** What a script is read with. */
export interface ScriptReading {
  data?: DataValues
  /** The test has cleanup of its own, so what its cleanup hook asserts is
   * the cleanup's. */
  cleanup?: boolean
  /** The app's addresses, whose own path `appUrl` leaves out. */
  appAddresses?: ReadonlyArray<string | undefined>
}

/** Where a script is read: as it stands, or a function of its own from
 * where it is used. */
interface ReadFrom {
  names: Names
  step?: CheckStep
  /** In the test's own cleanup, whose steps aren't the test's. */
  cleanup?: boolean
  inLoop: boolean
  sometimes: boolean
  caught: boolean
  /** The functions it is in, so one that calls itself is read once. */
  inside: ReadonlySet<ts.Node>
}

/** The names of a file, where a function's parameters are what one call
 * gives them. */
function namesInCall(names: Names, fn: OwnFunction, call: ts.CallExpression): Names {
  const spread = call.arguments.findIndex(a => ts.isSpreadElement(a))
  const given = spread < 0 ? call.arguments : call.arguments.slice(0, spread)
  const of = new Map(fn.parameters.flatMap((p, i): Array<[ts.ParameterDeclaration, ts.Expression]> => {
    const value = p.dotDotDotToken ? undefined : given[i] ?? (spread < 0 ? p.initializer : undefined)
    return value ? [[p, value]] : []
  }))
  const givenTo = (use: ts.Identifier) => {
    const p = names.parameterOf(use)
    return p && of.get(p)
  }
  return {
    ...names,
    valueOf: use => names.valueOf(use) ?? givenTo(use),
    functionOf: (use) => {
      const given = givenTo(use)
      return names.functionOf(use) ?? (given && ts.isIdentifier(unwrap(given)) ? names.functionOf(unwrap(given) as ts.Identifier) : asFunction(given))
    },
  }
}

/**
 * The steps of a script and what each asserts. An assertion belongs to the
 * nearest `test.step` around it. One in a function of the script's own
 * belongs to the steps that use the function, so it is read there, as often
 * and as surely as the function runs; of a function nothing uses, it is in no
 * step. One whose failure is caught checks nothing outside a step, and is
 * marked in one. Pure.
 */
export function scriptChecksIn(script: string, { data = new Map(), cleanup = false }: ScriptReading = {}): ScriptChecks {
  const sf = parseCode('script.ts', script)
  const names = namesIn(sf)
  const called = expectNames(sf)
  const steps: CheckStep[] = []
  const loose: Assertion[] = []
  const skips: string[] = []
  const written: Array<{ fn: OwnFunction; from: ReadFrom }> = []
  const followed = new Set<OwnFunction>()
  const read = (from: ReadFrom, whole: ts.Node, subject: ts.Expression | undefined, m: Parameters<typeof readAssertion>[2]): Assertion =>
    surely(from, readAssertion(whole, subject, m, sf, from.names, data))
  const surely = (from: ReadFrom, a: Assertion): Assertion => ({ ...a, sometimes: a.sometimes || from.sometimes, caught: a.caught || from.caught })
  const put = (from: ReadFrom, assertion: Assertion) => {
    if (from.step) from.step.assertions.push(assertion)
    else if (!assertion.caught) loose.push(assertion)
  }
  const newStep = (n: ts.Node, said: string, from: ReadFrom): CheckStep =>
    ({ title: titleOf(said), said: oneLine(said), assertions: [], otherwise: [], inLoop: from.inLoop || isLooped(n), at: { start: n.getStart(sf), end: n.getEnd() } })
  const functionOf = (e: ts.Expression, from: ReadFrom): OwnFunction | undefined => {
    const at = unwrap(e)
    return ts.isIdentifier(at) ? from.names.functionOf(at) : asFunction(at)
  }
  /** Whether a function's name stands where the function runs: it is called,
   * or handed to what calls it. Not where it is only named, as in
   * `await look`. One handed to a function of the script's own runs where
   * that calls it. */
  const runsHere = (use: ts.Identifier): boolean => {
    let at: ts.Node = use
    while (ts.isParenthesizedExpression(at.parent)) at = at.parent
    const p = at.parent
    if (!ts.isCallExpression(p)) return false
    if (p.expression === at) return true
    const callee = p.expression.getText(sf)
    const matcher = isExpect(p, called) ? matcherOf(p)?.matcher ?? '' : ''
    return callee.endsWith('.poll') || /^to(?:Pass|Throw)/.test(matcher)
      || goneOver(at, p) !== undefined || /\.then$/.test(callee) || /^test(?:\.\w+)*$/.test(callee)
  }
  /** Whether some code checks something, in a function it uses included. */
  const holdsCheck = (node: ts.Node, from: ReadFrom, seen: ReadonlySet<ts.Node> = new Set()): boolean => {
    if (ts.isCallExpression(node) && isExpect(node, called) && matcherOf(node)) return true
    const fn = ts.isIdentifier(node) && isUsed(node) && runsHere(node) ? from.names.functionOf(node) : undefined
    if (fn && !seen.has(fn)) return holdsCheck(fn, from, new Set([...seen, fn]))
    return ts.forEachChild(node, child => holdsCheck(child, from, seen)) ?? false
  }
  /** Reads a function of the script's own from where its name stands. */
  const follow = (use: ts.Identifier, fn: OwnFunction, from: ReadFrom): void => {
    if (from.inside.has(fn)) return
    followed.add(fn)
    let call: ts.Node = use
    while (ts.isParenthesizedExpression(call.parent)) call = call.parent
    const by = ts.isCallExpression(call.parent) && call.parent.expression === call ? call.parent : undefined
    const inside: ReadFrom = {
      ...from,
      names: by ? namesInCall(from.names, fn, by) : from.names,
      inLoop: from.inLoop || isLooped(use),
      sometimes: from.sometimes || runsSometimes(use) || mayNotRun(use, from.names),
      caught: from.caught || isCaught(use),
      inside: new Set([...from.inside, fn]),
    }
    ts.forEachChild(fn, child => visit(child, inside))
  }
  const visit = (n: ts.Node, from: ReadFrom): void => {
    // Where one is written it only gets its name.
    const name = ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n) ? n.name : undefined
    const own = name && ts.isIdentifier(name) ? from.names.functionOf(name) : undefined
    if (own && (own === n || own === asFunction((n as ts.VariableDeclaration).initializer))) {
      written.push({ fn: own, from: { ...from, step: undefined } })
      return
    }
    if (ts.isIdentifier(n)) {
      const fn = isUsed(n) && runsHere(n) ? from.names.functionOf(n) : undefined
      if (fn) follow(n, fn, from)
      return
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf)
      if (isSkipCall(n, sf)) skips.push(shortCode(n, sf).slice(0, 60))
      // What its cleanup hook asserts, in a function it uses too, is the
      // cleanup's.
      if (cleanup && !from.cleanup && callee === 'test.afterEach') {
        ts.forEachChild(n, child => visit(child, { ...from, cleanup: true, step: newStep(n, '', from) }))
        return
      }
      if (callee === 'test.step') {
        const title = n.arguments[0]
        const given = title ? readValue(title, sf, from.names, new Map()) : undefined
        const said = given && 'text' in given ? given.text : shortCode(title ?? n, sf)
        const step = newStep(n, said, from)
        if (title && !(given && 'text' in given)) step.unreadTitle = true
        if (!from.cleanup) steps.push(step)
        ts.forEachChild(n, child => visit(child, { ...from, step }))
        return
      }
      const m = isExpect(n, called) ? matcherOf(n) : undefined
      const helper = ts.isIdentifier(n.expression) ? n.expression.text : ''
      // `expect(async () => ...).toPass()` only runs what is inside it again.
      const again = m?.matcher === 'toPass' && !m.not && n.arguments.some(a => holdsCheck(a, from))
      if (m && !again) put(from, read(from, m.whole, n.arguments[0], { ...m, soft: isSoft(n, from.names) }))
      else if (CHECK_HELPERS.has(helper)) put(from, read(from, n, n.arguments[0], { matcher: helper, not: false, args: n.arguments.slice(1) }))
      else if (helper === 'expectUrl') put(from, surely(from, urlAssertion(n, sf, from.names, data)))
      else if (!m) {
        const c = n.expression
        const method = ts.isPropertyAccessExpression(c) ? c.name.text : ''
        if (WAITS.has(method) && ts.isPropertyAccessExpression(c)) from.step?.otherwise.push(read(from, n, c.expression, { matcher: method, not: false, args: n.arguments }))
        else if (callee === 'assert' || callee.startsWith('assert.')) from.step?.otherwise.push(read(from, n, undefined, { matcher: callee, not: false, args: n.arguments }))
      }
      // A function handed to one of the script's own runs where that uses it.
      const fn = functionOf(n.expression, from)
      if (fn && !from.inside.has(fn)) {
        visit(n.expression, from)
        n.arguments.forEach((a, i) => {
          const p = fn.parameters[i]
          const handed = p && ts.isIdentifier(p.name) && !p.dotDotDotToken ? functionOf(a, from) : undefined
          if (handed) written.push({ fn: handed, from: { ...from, step: undefined } })
          else visit(a, from)
        })
        return
      }
    } else if (ts.isThrowStatement(n)) {
      from.step?.otherwise.push(read(from, n, undefined, { matcher: 'throw', not: false, args: [] }))
    }
    ts.forEachChild(n, child => visit(child, from))
  }
  visit(sf, { names, inLoop: false, sometimes: false, caught: false, inside: new Set() })
  for (const { fn, from } of written) if (!followed.has(fn)) ts.forEachChild(fn, child => visit(child, from))
  return { steps, loose, skips }
}

/** `expectUrl(page, { ... })` checks the same as `toHaveURL`, by parts. */
function urlAssertion(call: ts.CallExpression, sf: ts.SourceFile, names: Names, data: DataValues): Assertion {
  const asked = call.arguments[1] ? readValue(call.arguments[1], sf, names, data) : undefined
  const given = asked && 'settings' in asked ? asked.settings : undefined
  const params = given?.params
  return {
    code: shortCode(call, sf),
    matcher: 'toHaveURL',
    not: false,
    values: [],
    settings: {},
    written: { matcher: 'toHaveURL', not: false },
    foundBy: [],
    locatorOptions: {},
    address: {
      ...(given ? {} : { exactly: asked ?? { unknown: '' } }),
      ...(given?.exactly ? { exactly: given.exactly } : {}),
      ...(given?.matches ? { matches: given.matches } : {}),
      ...(params && 'settings' in params ? { params: params.settings } : {}),
    },
    patterns: [],
    texts: [],
    sometimes: runsSometimes(call) || mayNotRun(call, names),
    caught: isCaught(call),
    soft: false,
  }
}

/** Whether code stands in a loop of its test. */
function isLooped(node: ts.Node): boolean {
  for (const { at, p } of around(node)) {
    if (ts.isForStatement(p) || ts.isForInStatement(p) || ts.isForOfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) return true
    if (goneOver(at, p)) return true
  }
  return false
}

/** A pattern without the escapes that change nothing (`\/` is `/`). */
const plainPattern = (source: string): string => source.replace(/\\([^\w.*+?^${}()|[\]\\])/g, '$1')

/**
 * Whether a value is the one kept. One that can't be read on the kept side
 * is the team's own name for it, which the script can't share, so it is left
 * alone; `exact` compares a script with itself, so there its code must stay.
 */
function sameValue(kept: Value, made: Value, exact: boolean): boolean {
  if ('unknown' in kept) return exact ? 'unknown' in made && made.unknown === kept.unknown : true
  if ('unknown' in made) return Boolean(made.any)
  if ('pattern' in kept) return 'pattern' in made && Boolean(kept.own) === Boolean(made.own) && plainPattern(kept.pattern) === plainPattern(made.pattern) && [...kept.flags].sort().join('') === [...made.flags].sort().join('')
  if ('list' in kept) return 'list' in made && kept.list.length === made.list.length && kept.list.every((k, i) => sameValue(k, made.list[i]!, exact))
  if ('settings' in kept) return 'settings' in made && sameSettings(kept.settings, made.settings, exact)
  const asText = (v: Value) => ('text' in v ? v.text : 'number' in v ? String(v.number) : undefined)
  return asText(kept) === asText(made)
}

function sameSettings(kept: Record<string, Value>, made: Record<string, Value>, exact: boolean): boolean {
  const keys = Object.keys(kept)
  return keys.length === Object.keys(made).length && keys.every(k => made[k] !== undefined && sameValue(kept[k]!, made[k]!, exact))
}

/** An address in parts that can be compared, or undefined for text that is
 * none. A path has no host of its own: the team's address and the app's are
 * the same. */
function addressOf(text: string): { host?: string; path: string; hash: string; params: Array<[string, string]> } | undefined {
  try {
    const url = new URL(text, 'http://app')
    return { ...(/^[a-z][a-z0-9+.-]*:/i.test(text) ? { host: url.host } : {}), path: url.pathname, hash: url.hash, params: [...url.searchParams] }
  } catch {
    return undefined
  }
}

const paramsOf = (text: string, form: 'address' | 'pattern') => urlPartsOf(text, form).filter(p => p.param !== undefined)
const pathOf = (text: string, form: 'address' | 'pattern') => urlPartsOf(text, form).filter(p => p.param === undefined).map(p => p.value)

/** Whether two checks on the page's address check the same of it. `appPaths`
 * are the paths the app is known to be under. */
function sameAddress(kept: NonNullable<Assertion['address']>, made: NonNullable<Assertion['address']>, exact: boolean, appPaths: readonly string[]): boolean {
  const params = Object.entries(made.params ?? {})
  if (exact) {
    const same = (k: Value | undefined, m: Value | undefined) => (k && m ? sameValue(k, m, true) : k === m)
    return same(kept.exactly, made.exactly) && same(kept.matches, made.matches) && sameSettings(kept.params ?? {}, made.params ?? {}, true)
  }
  if (kept.matches && 'pattern' in kept.matches) {
    if (made.exactly) return false
    if (params.length === 0) return made.matches !== undefined && sameValue(kept.matches, made.matches, false)
    const want = paramsOf(kept.matches.pattern, 'pattern')
    const path = made.matches && 'pattern' in made.matches ? made.matches.pattern : undefined
    const own = made.matches && 'pattern' in made.matches ? made.matches.own : undefined
    return Boolean(kept.matches.own) === Boolean(own) && want.length === params.length
      && want.every(w => params.some(([name, value]) => name === w.param && sameValue({ text: w.value }, value, false)))
      && (made.matches === undefined || path !== undefined)
      && JSON.stringify(pathOf(kept.matches.pattern, 'pattern')) === JSON.stringify(path === undefined ? [] : pathOf(path, 'pattern'))
  }
  const want = kept.exactly ?? kept.matches
  if (!want || 'unknown' in want) return true
  if (made.matches || !made.exactly) return false
  if (!('text' in want) || !('text' in made.exactly)) return 'unknown' in made.exactly && Boolean(made.exactly.any)
  // A `*` stands for anything, so there are no parts to compare.
  if (want.text.includes('*')) return want.text === made.exactly.text
  const [a, b] = [addressOf(want.text), addressOf(made.exactly.text)]
  if (!a || !b) return want.text === made.exactly.text
  if (a.host !== undefined && b.host !== undefined && a.host !== b.host) return false
  // The app may be under a path of its own, which `appUrl` leaves out.
  const samePath = a.path === b.path || appPaths.some(own => a.path === own + b.path || (b.path === '/' && a.path === own))
  const pairs = b.params.filter(([name]) => !(name in (made.params ?? {}))).map(([name, text]): [string, Value] => [name, { text }]).concat(params)
  return samePath && a.hash === b.hash && a.params.length === pairs.length
    && a.params.every(([name, text]) => pairs.some(([n, v]) => n === name && sameValue({ text }, v, false)))
}

/** The kept patterns an assertion no longer looks for: neither one of its
 * own nor matched by a text it looks for. */
function lostPatterns(kept: Pick<Assertion, 'patterns'>, made: Pick<Assertion, 'patterns' | 'texts' | 'anyText'>): string[] {
  return kept.patterns.filter(k => {
    if (made.anyText || made.patterns.some(m => sameValue(k, m, true))) return false
    try {
      const re = new RegExp(k.pattern, k.flags.replace(/[gy]/g, ''))
      return !made.texts.some(t => re.test(t))
    } catch {
      return true
    }
  }).map(k => `/${k.pattern}/${k.flags}`)
}

/** How an assertion checks something other than the kept one does, or
 * undefined. Only how it finds its element, and how long it waits, may
 * differ. Settings the team's code doesn't say are taken for how long it
 * waits, so a script adds none of its own. */
function assertionDiffers(kept: Assertion, made: Assertion, opts: { exact?: boolean; patterns?: Pick<Assertion, 'patterns'>; appPaths?: readonly string[] } = {}): string | undefined {
  const exact = opts.exact ?? false
  const sameChecked = kept.matcher === made.matcher && kept.not === made.not && (kept.address && made.address
    ? sameAddress(kept.address, made.address, exact, opts.appPaths ?? [])
    : kept.values.length === made.values.length && kept.values.every((k, i) => sameValue(k, made.values[i]!, exact)))
    && sameSettings(kept.settings, made.settings, exact) && made.unread === (exact ? kept.unread : undefined)
  if (!sameChecked) return `it has ${shortened(made.code)} for ${shortened(kept.code)}`
  if (made.soft && !kept.soft) return `the test goes on after ${shortened(made.code)} fails`
  if (exact && made.sometimes && !kept.sometimes) return `${shortened(made.code)} only runs sometimes now`
  const lost = lostPatterns(opts.patterns ?? kept, made)
  return lost.length > 0 ? `what it looks at no longer says ${lost.join(' or ')}` : undefined
}

const shortened = (code: string): string => (code.length > 200 ? `${code.slice(0, 200)}...` : code)

/** The checks of a kept test that a script has a step for. "The steps finish
 * without an error" is checked by any step, and a saved number by the check
 * that compares with it. */
export function checkStepsOf(kept: Pick<KeptTest, 'checks'>): KeptCheck[] {
  return kept.checks.filter(c => c.clause.kind !== 'number_saved' && c.words !== STEPS_FINISH_CHECK)
}

/**
 * How many of each script content check the team's own checks hold, for a
 * test made from a team's own: the script must keep those checks exactly,
 * so that many are the team's and are only recorded (`checkScript`). Read
 * from each check's code where it is known, and otherwise from its typed
 * clause: a visible check on the whole page is a whole-page check. A check
 * whose failure the team's code swallowed is a caught check: its saved code
 * is the check alone, so that is read from what was kept beside it.
 *
 * Fail safe for a check saved before that was kept (no `swallowed` at all):
 * one that may not always run could be caught, so it counts as the team's
 * caught check. A kept test must keep the team's checks, and refusing an
 * older one's caught check would break that until it is read again.
 */
export function teamScriptChecks(kept: Pick<KeptTest, 'checks'>): Partial<Record<AntiPatternId, number>> {
  const counts: Partial<Record<AntiPatternId, number>> = {}
  const add = (id: AntiPatternId) => { counts[id] = (counts[id] ?? 0) + 1 }
  for (const check of checkStepsOf(kept)) {
    if (check.code !== undefined) {
      // The saved check is its `expect(...)` alone, without the team's own
      // functions beside it, so a call by name counts as theirs.
      for (const m of findAntiPatterns(check.code, { anyCallIsOwn: true })) add(m.id)
      if (check.swallowed ?? check.runs !== 'always') add('caughtCheck')
    } else if (check.clause.kind === 'visible' && check.clause.value && isWholePageTarget(check.clause.target)) add('wholePageVisible')
  }
  return counts
}

/** Whether some code of the team's checks the page's address against the
 * app's own in a way that can't be said with `appUrl`. No script may hold
 * that, so there is nothing to hold it to but the words. */
function holdsAppAddress(code: string, appAddresses: ReadonlyArray<string | undefined> = []): boolean {
  return findAppAddressChecks(`test('', async () => {\n${code}\n})`, appAddresses).length > 0
}

/** Those of a step's assertions that check something: not one whose failure
 * is caught, unless the team's is or may be. */
const counted = (assertions: readonly Assertion[], runs?: CheckRuns): Assertion[] => assertions.filter(a => !a.caught || runs === 'sometimes')

/** Whether a check of the team's is a throw, a wait or an `assert`, which may
 * be one in the script too. */
function isOtherwise(check: Pick<KeptCheck, 'code'>): boolean {
  const [first] = check.code === undefined ? [] : checksIn(check.code, 'check.ts')
  return first !== undefined && !first.assertion
}

/** The titles of the steps those checks have. */
const otherwiseTitles = (kept: Pick<KeptTest, 'checks'>): ReadonlySet<string> =>
  new Set(checkStepsOf(kept).filter(isOtherwise).map(c => titleOf(c.words)))

/** Whether a step's check is one the team's code runs only sometimes. */
function sometimesTitles(kept: Pick<KeptTest, 'checks'>): (title: string) => CheckRuns | undefined {
  const titles = new Set(checkStepsOf(kept).filter(c => c.runs === 'sometimes').map(c => titleOf(c.words)))
  return title => (titles.has(title) ? 'sometimes' : undefined)
}

/** Keys for things told apart by their words: the nth with the same words
 * is another one. */
function nthKey(): (words: string) => string {
  const seen = new Map<string, number>()
  return words => {
    const n = (seen.get(words) ?? 0) + 1
    seen.set(words, n)
    return `${words}\n${n}`
  }
}

/** The steps of a script by the same keys: the nth step of some words is the
 * nth check of them, one in a loop is all of them, and one more than there
 * are is the last again. */
function stepKeys(steps: readonly CheckStep[], keptCount: (words: string) => number): Array<PointedCheck & { step: CheckStep }> {
  const seen = new Map<string, number>()
  return steps.flatMap(step => {
    const count = keptCount(step.title)
    const n = (seen.get(step.title) ?? 0) + 1
    seen.set(step.title, n)
    const which = step.inLoop ? Array.from({ length: count }, (_, i) => i + 1) : [Math.min(n, count)]
    return which.map(i => ({ key: `${step.title}\n${i}`, step }))
  })
}

/** What is said of a check that is under a condition and may not be. */
const ONLY_SOMETIMES = "only runs sometimes, and the team's always runs"

/** One way a script doesn't check what its test does. `says` is the whole
 * clause for the writer. `about` is what it is about on the plan's side: the
 * check that is missing or changed, the step that is extra by its words,
 * never the script's code. A step whose title the check can't read has only
 * code for a title, so all of them are one fault. A retry that finds an
 * element another way, or names a title another way, gives other words for
 * the same fault, and the same `about`. */
export interface ScriptCheckFault {
  says: string
  about: string
  /** Set when the fault is one of the test's own checks: its words, and
   * whether the script dropped it or checks it another way. */
  check?: { planStep?: number; how: 'dropped' | 'changed' }
}

/** What is said of a step that asserts something and isn't a check's. One
 * whose title the check can't read is told what to write instead, since
 * "no check has that title" doesn't say what to change. */
function extraStepSays(s: CheckStep, a: Assertion): string {
  if (s.unreadTitle) return `the check can't read the title of the step ${quoted(s.said)}: its title must be the check's words, written at the test.step call or passed straight to it`
  return `the step ${quoted(s.said)} asserts ${shortened(a.code)}, and no check has that title`
}

/** Each once, by what it says, the first one kept. */
function onceEach(faults: readonly ScriptCheckFault[]): ScriptCheckFault[] {
  const seen = new Set<string>()
  return faults.filter(f => !seen.has(f.says) && Boolean(seen.add(f.says)))
}

/**
 * What a script checks that its test doesn't, or the reverse, each a whole
 * clause for the writer. Each of the test's checks is a `test.step` of its
 * own, titled with the check's words, around its assertion. Where the team's
 * code is known, that assertion is the team's, with its own way of finding
 * the element. Pure.
 */
export function scriptCheckProblems(kept: Pick<KeptTest, 'checks'>, script: string, opts: ScriptReading = {}): string[] {
  return scriptCheckFaults(kept, script, opts).map(f => f.says)
}

/** The same, each with what it is about (`ScriptCheckFault`). Pure. */
export function scriptCheckFaults(kept: Pick<KeptTest, 'checks'>, script: string, opts: ScriptReading = {}): ScriptCheckFault[] {
  const { steps, loose, skips } = scriptChecksIn(script, opts)
  const appPaths = (opts.appAddresses ?? []).flatMap(address => {
    const own = addressOf(address ?? '')
    return own?.host === undefined ? [] : own.path.replace(/\/+$/, '') || []
  })
  const key = nthKey()
  const wanted = checkStepsOf(kept).map(c => ({ ...c, key: key(titleOf(c.words)), team: c.code === undefined || holdsAppAddress(c.code, opts.appAddresses) ? undefined : assertionIn(c.code) }))
  const titles = new Set(wanted.map(w => titleOf(w.words)))
  const countOf = (title: string) => wanted.filter(w => titleOf(w.words) === title).length
  const otherwise = new Set(wanted.filter(isOtherwise).map(w => w.key))
  const byKey = new Map(wanted.map(w => [w.key, w]))
  type Made = PointedCheck & { step?: CheckStep; says: string; about: string }
  const made: Made[] = [
    ...stepKeys(steps.filter(s => titles.has(s.title)), countOf)
      .filter(m => counted([...m.step.assertions, ...(otherwise.has(m.key) ? m.step.otherwise : [])], byKey.get(m.key)?.runs).length > 0)
      .map((m): Made => ({ ...m, says: '', about: '' })),
    ...steps.filter(s => !titles.has(s.title)).flatMap(s => counted(s.assertions).slice(0, 1).map((a): Made =>
      ({ key: 'own step', says: extraStepSays(s, a), about: s.unreadTitle ? 'a step whose title the check can\'t read' : `extra step ${s.title}` }))),
    ...loose.map((a): Made => ({ key: 'own assertion', says: `${shortened(a.code)} is in no check's step`, about: 'an assertion in no step' })),
  ]
  const { missing, added, changed } = compareChecks(wanted, made, (k, m) => {
    const asserted = m.step ? counted(m.step.assertions, k.runs) : []
    const waited = m.step && otherwise.has(k.key) ? counted(m.step.otherwise, k.runs) : []
    // One wait or throw that always runs is enough: others only get the page
    // ready. A throw is under what it checks.
    const unsure = asserted.find(a => a.sometimes) ?? (asserted.length === 0 && waited.every(a => a.sometimes && a.matcher !== 'throw') ? waited[0] : undefined)
    if (k.runs === 'always' && unsure) return `${shortened(unsure.code)} ${ONLY_SOMETIMES}`
    const soft = k.code !== undefined && stopsTest(k.code) ? asserted.find(a => a.soft) : undefined
    if (soft) return `the test goes on after ${shortened(soft.code)} fails, and it stops after the team's`
    for (const a of k.team ? asserted : []) {
      const how = assertionDiffers(k.team!, a, { appPaths })
      if (how !== undefined) return how
    }
    return undefined
  })
  return [
    ...missing.map((m): ScriptCheckFault => {
      const own = steps.filter(s => s.title === titleOf(m.words))
      return {
        says: own.length === 0 ? `no step is titled ${quoted(m.words)}`
          : `the step ${quoted(m.words)} has no assertion${own.some(s => s.assertions.some(a => a.caught)) ? ' that fails the test' : ''}${countOf(titleOf(m.words)) > 1 ? ', or the script has fewer of it than the plan' : ''}`,
        about: `missing ${m.key}`,
        check: { ...(m.planStep !== undefined ? { planStep: m.planStep } : {}), how: 'dropped' },
      }
    }),
    ...onceEach(added.map(a => ({ says: a.says, about: a.about }))),
    ...onceEach(changed.map((c): ScriptCheckFault => ({ says: `the step ${quoted(c.kept.words)} isn't the team's check: ${c.how}`, about: `changed ${c.kept.key}`, check: { ...(c.kept.planStep !== undefined ? { planStep: c.kept.planStep } : {}), how: 'changed' } }))),
    ...onceEach(skips.map(s => ({ says: `${s} keeps the test from failing`, about: 'a skip' }))),
  ]
}

/** Whether a script has steps for its test's checks. One written before
 * they were has none. */
export function hasCheckSteps(kept: Pick<KeptTest, 'checks'>, script: string): boolean {
  const titles = new Set(checkStepsOf(kept).map(c => titleOf(c.words)))
  const otherwise = otherwiseTitles(kept)
  const runs = sometimesTitles(kept)
  return scriptChecksIn(script).steps.some(s => titles.has(s.title) && counted([...s.assertions, ...(otherwise.has(s.title) ? s.otherwise : [])], runs(s.title)).length > 0)
}

/** The checks of a script that run only sometimes where the team's code of
 * them doesn't say so, each a whole clause: what the write check would refuse
 * if that code said they always run. Not refused, so they are counted. */
export function checksMadeSometimes(kept: Pick<KeptTest, 'checks'>, script: string): string[] {
  const always = kept.checks.map(c => ({ ...c, runs: c.runs ?? 'always' as const }))
  return scriptCheckProblems({ checks: always }, script).filter(p => p.endsWith(ONLY_SOMETIMES))
}

/**
 * What an edit changes in what a script checks, each a whole clause for the
 * healer. The script before the edit is what is kept, a person's changes
 * among it: the same steps that assert something, each asserting the same,
 * and the same assertions outside them. Only how an element is found, a wait
 * and an action may change. Where a check has the team's pattern in what it
 * looks at, it stays. Pure.
 */
export function healCheckProblems(kept: Pick<KeptTest, 'checks'>, before: string, after: string, opts: ScriptReading = {}): string[] {
  type Told = PointedCheck & { title: string; said: string; assertion: Assertion; says: string }
  const otherwise = otherwiseTitles(kept)
  const runs = sometimesTitles(kept)
  const told = (script: string): Told[] => {
    const { steps, loose } = scriptChecksIn(script, opts)
    const key = nthKey()
    return [
      ...steps.flatMap(s => counted([...s.assertions, ...(otherwise.has(s.title) ? s.otherwise : [])], runs(s.title)).map((assertion, i): Told => ({
        key: key(`${s.title}\n${i}`), title: s.title, said: s.said, assertion, says: `the step ${quoted(s.said)} asserts ${shortened(assertion.code)}`,
      }))),
      ...loose.map((assertion): Told => ({ key: key('outside'), title: '', said: '', assertion, says: `${shortened(assertion.code)} is in no step` })),
    ]
  }
  const teamOf = new Map(checkStepsOf(kept).flatMap(c => {
    const team = c.code === undefined ? undefined : assertionIn(c.code)
    return team ? [[titleOf(c.words), team] as const] : []
  }))
  const skippedBefore = scriptChecksIn(before, opts).skips
  const { missing, added, changed } = compareChecks(told(before), told(after), (k, m) => {
    const team = teamOf.get(k.title)
    // A pattern of the team's the script had already lost isn't this edit's.
    const patterns = { patterns: (team?.patterns ?? []).filter(p => lostPatterns({ patterns: [p] }, k.assertion).length === 0) }
    return assertionDiffers(k.assertion, m.assertion, { exact: true, patterns })
  })
  return [
    ...new Set(missing.map(m => `${m.says}, and the edit takes that away`)),
    ...new Set(added.map(a => `${a.says}, which the edit adds`)),
    ...changed.map(c => (c.kept.said ? `in the step ${quoted(c.kept.said)}, ${c.how}` : c.how)),
    ...new Set(scriptChecksIn(after, opts).skips.filter(s => !skippedBefore.includes(s)).map(s => `${s} keeps the test from failing`)),
  ]
}

/**
 * What a heal takes away from a generated test's checks, each a whole
 * clause for the healer. Not for a test made from a team's own, which keeps
 * the stricter `healCheckProblems`.
 *
 * The script before the heal is compared with the script after it, once
 * for the whole heal. Checks are paired one to one within each step
 * occurrence: a step's title, and which time that title appears, with the
 * checks outside any step as one more. Each check before the heal pairs with
 * at most one after it: first an identical one, then one with the same
 * written matcher and found-by text, then the same found-by text, then the
 * same strings in what it looks at, then the same written matcher. One left unpaired is gone. One added is the healer's, anywhere.
 * The pairs go through `compareChecks`, the comparer every heal rule uses.
 *
 * A paired check may change its expected value, the text its element is
 * found by, and how long it waits, which the healer is told it may do. It
 * may not turn its `not` around, change its matcher (unless the old one
 * isn't Playwright's), become soft, run only sometimes, have its failure
 * caught, change a setting that changes what it compares or the finding
 * call's own options, or stop finding its element by any text. Pure.
 */
export function healChecksLost(before: string, after: string, opts: ScriptReading = {}): string[] {
  type Read = { said: string; assertion: Assertion }
  type Told = PointedCheck & Read & { says: string }
  const groupsOf = (script: string): Map<string, Read[]> => {
    const { steps, loose } = scriptChecksIn(script, opts)
    const seen = new Map<string, number>()
    const out = new Map<string, Read[]>()
    for (const s of steps) {
      const nth = seen.get(s.title) ?? 0
      seen.set(s.title, nth + 1)
      out.set(`${s.title}\n${nth}`, s.assertions.map(assertion => ({ said: s.said, assertion })))
    }
    out.set('', loose.map(assertion => ({ said: '', assertion })))
    return out
  }
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y)
  const tiers: Array<(a: Assertion, b: Assertion) => boolean> = [
    (a, b) => a.code === b.code,
    (a, b) => a.written.matcher === b.written.matcher && same(a.foundBy, b.foundBy),
    (a, b) => a.foundBy.length > 0 && same(a.foundBy, b.foundBy),
    // Then what it looks at, by the strings in it: a matcher made real on
    // the same locator.
    (a, b) => a.texts.length > 0 && same(a.texts, b.texts),
    // Last, the same matcher: the text it is found by may change.
    (a, b) => a.written.matcher === b.written.matcher,
  ]
  const was: Told[] = []
  const is: Told[] = []
  const after_ = groupsOf(after)
  for (const [group, olds] of groupsOf(before)) {
    const news = [...(after_.get(group) ?? [])]
    const keys = olds.map((_, i) => `${group}\n#${i}`)
    const paired = new Map<number, Read>()
    for (const tier of tiers) {
      olds.forEach((o, i) => {
        if (paired.has(i)) return
        const at = news.findIndex(n => tier(o.assertion, n.assertion))
        if (at >= 0) paired.set(i, news.splice(at, 1)[0]!)
      })
    }
    olds.forEach((o, i) => {
      // Code in backticks, the way a refusal quotes a line, so `doNotLog`
      // keeps it out of the logs when the model repeats only the line.
      const says = o.said ? `the step ${quoted(o.said)} asserts \`${shortened(o.assertion.code)}\`` : `\`${shortened(o.assertion.code)}\`, in no step,`
      was.push({ key: keys[i]!, ...o, says })
      const m = paired.get(i)
      if (m) is.push({ key: keys[i]!, ...m, says })
    })
  }
  const withoutWait = (settings: Record<string, Value>) => Object.fromEntries(Object.entries(settings).filter(([k]) => k !== 'timeout'))
  const { missing, changed } = compareChecks(was, is, (k, m) => {
    const [a, b] = [k.assertion, m.assertion]
    const code = `\`${shortened(b.code)}\``
    if (a.not !== b.not) return `${code} turns its check around`
    if (a.matcher !== b.matcher && isPlaywrightMatcher(a.written.matcher)) return `it has ${code} for \`${shortened(a.code)}\``
    if (b.soft && !a.soft) return `the test goes on after ${code} fails`
    if (b.sometimes && !a.sometimes) return `${code} only runs sometimes now`
    if (b.caught && !a.caught) return `a failure of ${code} is caught now`
    if (!same(withoutWait(a.settings), withoutWait(b.settings))) return `${code} compares differently now`
    if (!same(a.locatorOptions, b.locatorOptions)) return `${code} finds its element differently now`
    if (a.foundBy.length > 0 && b.foundBy.length === 0) return `${code} no longer finds its element by its text`
    return undefined
  })
  return [
    ...new Set(missing.map(m => `${m.says} and the fix takes that away`)),
    ...changed.map(c => (c.kept.said ? `in the step ${quoted(c.kept.said)}, ${c.how}` : c.how)),
  ]
}

/** The planned checks a script has a step for, and which of those are gone
 * from another version of it: a heal's, for its score. */
export function checkStepsGone(planned: readonly TypedAssertion[], before: string, after: string): { had: TypedAssertion[]; gone: string[] } {
  // How much each step of some words checks: 2 for an assertion, 1 for a
  // wait or a throw, which a check of the team's may be.
  const checksBy = (script: string) => {
    const by = new Map<string, number>()
    for (const s of scriptChecksIn(script).steps) by.set(s.title, Math.max(by.get(s.title) ?? 0, counted(s.assertions).length > 0 ? 2 : counted(s.otherwise).length > 0 ? 1 : 0))
    return (words: string) => by.get(titleOf(words)) ?? 0
  }
  const [was, is] = [checksBy(before), checksBy(after)]
  const had = planned.filter(a => was(wordsOf(a)) > 0)
  return { had, gone: [...new Set(had.map(a => oneLine(wordsOf(a))).filter(words => is(words) < was(words)))] }
}
