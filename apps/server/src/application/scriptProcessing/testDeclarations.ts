/**
 * testDeclarations: where a spec declares its tests, and where it skips one.
 *
 * Structural reading only, with the TypeScript parser. Each caller asks
 * its own question of it:
 *   - the heal audit, whether a test with a name is still declared to run
 *     (`hasLiveTest`);
 *   - the kept-checks reader, whether the script skips a test or a step
 *     (`isSkipCall`);
 *   - the script content checks, which test each finding is in, so an edit
 *     is judged test by test (`testAt`).
 *
 * New beside `specScanner.ts` because that file reads text: its
 * `testBodyRanges` finds `test(` calls without a parse tree, and these
 * callers already work on one, so a skip and a declaration are told apart
 * by the shape of the call. Nothing here knows what a check is.
 */
import ts from 'typescript'

/** One test the spec declares. */
export interface TestDeclaration {
  /** Its title as written, when it is a plain string. */
  title: string
  /** The titles of the `test.describe` blocks it is in, outside first, then
   * its own: how a test is told from another with the same title. */
  identity: string
  /** Set for `test.skip(...)`, `test.fixme(...)`, `test.fail(...)` or
   * `test.only(...)`; absent for a bare `test(...)`. */
  modifier?: 'skip' | 'fixme' | 'fail' | 'only'
  /** Where the declaration starts and ends in the source. */
  start: number
  end: number
}

/** What separates the titles in `identity`. */
const IDENTITY_JOIN = ' › '

/** The ways a test is declared other than a bare `test(...)`. */
const MODIFIERS = new Set(['skip', 'fixme', 'fail', 'only'])

/** The calls that skip a test or a step, or say it is to fail: `test.skip`,
 * `test.fixme`, `test.fail`, rooted at `test` or `testInfo`, however they
 * are reached. Read from the callee's text, as the kept-checks reader always
 * has. */
const SKIPS = /^(?:test|testInfo)\b.*\.(?:skip|fixme|fail)$/s

export function parseSpec(source: string): ts.SourceFile {
  return ts.createSourceFile('spec.ts', source, ts.ScriptTarget.Latest, /* setParentNodes */ true, ts.ScriptKind.TS)
}

/** Whether a call skips a test or a step, or says it is to fail. */
export function isSkipCall(call: ts.CallExpression, sf: ts.SourceFile): boolean {
  return SKIPS.test(call.expression.getText(sf))
}

/** A plain string's text: a literal or a template with no `${...}`. */
function titleOf(arg: ts.Expression | undefined): string | undefined {
  return arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) ? arg.text : undefined
}

const holdsFunction = (call: ts.CallExpression) => call.arguments.some(a => ts.isArrowFunction(a) || ts.isFunctionExpression(a))

/** Each `test(...)` call that declares a test, with its suites, its kind
 * and its title, which is undefined when it isn't a plain string. The one
 * walk both readers below share, so they agree on what a test is. */
function forEachTestCall(
  sf: ts.SourceFile,
  each: (call: ts.CallExpression, suites: readonly string[], modifier: TestDeclaration['modifier'] | undefined, title: string | undefined) => void,
): void {
  const visit = (node: ts.Node, suites: readonly string[]): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const describe = ts.isPropertyAccessExpression(callee) && callee.getText(sf).startsWith('test.describe')
      if (describe) {
        const inner = [...suites, titleOf(node.arguments[0]) ?? '?']
        ts.forEachChild(node, child => visit(child, inner))
        return
      }
      const bare = ts.isIdentifier(callee) && callee.text === 'test'
      const modifier = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'test' && MODIFIERS.has(callee.name.text)
        ? callee.name.text as TestDeclaration['modifier']
        : undefined
      if (bare || (modifier && holdsFunction(node))) each(node, suites, modifier, titleOf(node.arguments[0]))
    }
    ts.forEachChild(node, child => visit(child, suites))
  }
  visit(sf, [])
}

/**
 * Every test a spec declares, in source order. A bare `test('title', …)`
 * counts as written; `test.skip('title', fn)` and its kind count only with
 * a function, so `test.skip(cond, 'why')` inside a test is a skip, not a
 * declaration. A title that isn't a plain string has none and is left out.
 * Never throws: the parser recovers from broken code.
 */
export function testDeclarations(source: string | ts.SourceFile): TestDeclaration[] {
  const sf = typeof source === 'string' ? parseSpec(source) : source
  const out: TestDeclaration[] = []
  forEachTestCall(sf, (node, suites, modifier, title) => {
    if (title === undefined) return
    out.push({ title, identity: [...suites, title].join(IDENTITY_JOIN), ...(modifier ? { modifier } : {}), start: node.getStart(sf), end: node.getEnd() })
  })
  return out
}

/**
 * Every test's body, by its place in the source: the function each
 * `test(...)` call is given. A test whose title isn't a plain string is
 * here too, where `testDeclarations` leaves it out, so a rule that must
 * hold for every test can't miss one. `title` is undefined for those.
 */
export function testBodies(source: string | ts.SourceFile): Array<{ title?: string; at: number; body: ts.FunctionLikeDeclaration }> {
  const sf = typeof source === 'string' ? parseSpec(source) : source
  const out: Array<{ title?: string; at: number; body: ts.FunctionLikeDeclaration }> = []
  forEachTestCall(sf, (node, _suites, _modifier, title) => {
    const body = node.arguments.find((a): a is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(a) || ts.isFunctionExpression(a))
    if (body) out.push({ ...(title !== undefined ? { title } : {}), at: node.getStart(sf), body })
  })
  return out
}

/**
 * The test `at` (a place in the source) is in, by identity, or undefined
 * when it is in none (a helper, a hook) or in a test whose identity another
 * test shares, so the two can't be told apart.
 */
export function testAt(declarations: readonly TestDeclaration[], at: number): string | undefined {
  // The innermost: a test is never inside another, but broken code can be.
  const test = declarations.filter(d => at >= d.start && at < d.end).at(-1)
  if (!test) return undefined
  return declarations.filter(d => d.identity === test.identity).length === 1 ? test.identity : undefined
}

/** Whether `title` is declared as a bare `test(...)`, anywhere in the spec.
 * A skip inside it doesn't change that. */
export function hasLiveTest(source: string, title: string): boolean {
  return testDeclarations(source).some(d => d.title === title && d.modifier === undefined)
}
