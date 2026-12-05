/**
 * Reading a script's code with the TypeScript parser: the names in it, what
 * each stands for, its own functions, its `expect`s, and what code stands in.
 * For what the scanner without a parser (`specScanner.ts`) can't tell, which
 * is whose a name is and what a piece of code is part of.
 *
 * Also what a value in the code reads as (`readValue`) and what an element
 * is found by (`foundByOf`).
 *
 * Its readers: the checks a migrated test keeps (`keptChecks.ts`), the
 * script content checks (`antiPatterns.ts`) and code nothing waits for
 * (`unawaitedCode.ts`). Pure.
 */
import ts from 'typescript'

/** Playwright's waits that fail the test when what they wait for doesn't
 * come. */
export const WAITS = new Set(['waitForURL', 'waitForSelector', 'waitForFunction', 'waitForResponse', 'waitForRequest', 'waitForEvent', 'waitForLoadState', 'waitFor'])

/** The matchers Playwright checks an element or the page with, waiting for
 * it, each with how many values it takes before its settings. Any other
 * compares a value the code worked out, which the script may have to read
 * another way. */
export const WAITING_MATCHERS: ReadonlyMap<string, number> = new Map(Object.entries({
  0: ['toBeAttached', 'toBeChecked', 'toBeDisabled', 'toBeEditable', 'toBeEmpty', 'toBeEnabled', 'toBeFocused', 'toBeHidden', 'toBeInViewport', 'toBeVisible'],
  1: ['toContainClass', 'toContainText', 'toHaveAccessibleDescription', 'toHaveAccessibleErrorMessage', 'toHaveAccessibleName', 'toHaveClass',
    'toHaveCount', 'toHaveId', 'toHaveRole', 'toHaveText', 'toHaveTitle', 'toHaveURL', 'toHaveValue', 'toHaveValues'],
  2: ['toHaveAttribute', 'toHaveCSS', 'toHaveJSProperty'],
}).flatMap(([takes, matchers]) => matchers.map((m): [string, number] => [m, Number(takes)])))

/** Playwright's matchers that don't wait: the value matchers of `expect`,
 * and the ones for responses, retries and snapshots. With
 * `WAITING_MATCHERS`, every matcher Playwright has. */
export const OTHER_MATCHERS: ReadonlySet<string> = new Set([
  'toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toContainEqual', 'toMatch', 'toMatchObject', 'toBeTruthy', 'toBeFalsy',
  'toBeDefined', 'toBeUndefined', 'toBeNull', 'toBeNaN', 'toBeInstanceOf', 'toBeCloseTo', 'toBeGreaterThan',
  'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toHaveLength', 'toHaveProperty', 'toThrow', 'toThrowError',
  'toBeOK', 'toPass', 'toHaveScreenshot', 'toMatchSnapshot', 'toMatchAriaSnapshot',
])

/** Whether Playwright's `expect` has this matcher. One a model made up,
 * `toHaveCountGreaterThan`, it hasn't. */
export function isPlaywrightMatcher(name: string): boolean {
  return WAITING_MATCHERS.has(name) || OTHER_MATCHERS.has(name)
}

export const unwrap = (e: ts.Expression): ts.Expression => {
  let at = e
  while (ts.isParenthesizedExpression(at) || ts.isAsExpression(at) || ts.isSatisfiesExpression(at) || ts.isNonNullExpression(at)) at = at.expression
  return at
}

/** Finds what a name stands for where it is used. */
export interface Names {
  /** The expression a `const` gives it, or undefined. */
  valueOf(use: ts.Identifier): ts.Expression | undefined
  /** The expression it is made with, whether or not it can change, or
   * undefined. */
  initialOf(use: ts.Identifier): ts.Expression | undefined
  /** Whether two are the same name, and not one of its name elsewhere. */
  isSame(use: ts.Identifier, other: ts.Identifier): boolean
  /** The parameter it is, or undefined. */
  parameterOf(use: ts.Identifier): ts.ParameterDeclaration | undefined
  /** What a class gives its own field, when nothing else in the file writes
   * it, or undefined. `fixed` when it is `readonly`, so no other file can. */
  fieldOf(use: ts.PropertyAccessExpression): { value: ts.Expression; fixed: boolean } | undefined
  /** Whether the file writes a property of this name. */
  writes(property: string): boolean
  /** The function of the file's own it is the name of, or undefined. */
  functionOf(use: ts.Identifier): OwnFunction | undefined
}

/** A function a file gives a name. */
export type OwnFunction = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction

export const asFunction = (e: ts.Expression | undefined): OwnFunction | undefined => {
  const at = e && unwrap(e)
  return at && (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) ? at : undefined
}

export function namesIn(sf: ts.SourceFile): Names {
  type Declared = { value?: ts.Expression; initial?: ts.Expression; parameter?: ts.ParameterDeclaration; fn?: OwnFunction }
  const declared = new Map<string, Array<Declared & { scope: ts.Node }>>()
  const add = (name: string, scope: ts.Node, what: Declared) =>
    declared.set(name, [...(declared.get(name) ?? []), { scope, ...what }])
  // How often each property is written, as `this.heading = ...` writes one.
  const written = new Map<string, number>()
  const note = (target: ts.Expression) => {
    const at = unwrap(target)
    const name = ts.isPropertyAccessExpression(at) ? at.name.text
      : ts.isElementAccessExpression(at) && ts.isStringLiteralLike(at.argumentExpression) ? at.argumentExpression.text : undefined
    if (name !== undefined) written.set(name, (written.get(name) ?? 0) + 1)
  }
  const scopeOf = (n: ts.Node): ts.Node => {
    let at = n.parent
    while (!ts.isBlock(at) && !ts.isSourceFile(at) && !ts.isModuleBlock(at) && !ts.isFunctionLike(at) && !ts.isCaseBlock(at)
      && !ts.isForOfStatement(at) && !ts.isForInStatement(at) && !ts.isForStatement(at)) at = at.parent
    return at
  }
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const isConst = ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const) !== 0 && !ts.isForOfStatement(n.parent.parent)
      // One that can change, or takes its value from a loop, is known to be
      // there, so an outer one of its name isn't taken for it.
      add(n.name.text, scopeOf(n), n.initializer ? { initial: n.initializer, ...(isConst ? { value: n.initializer } : {}) } : {})
    } else if (ts.isFunctionDeclaration(n) && n.name && n.body) {
      add(n.name.text, scopeOf(n), { fn: n })
    } else if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) {
      add(n.name.text, scopeOf(n), {})
    } else if (ts.isParameter(n) && ts.isIdentifier(n.name)) {
      add(n.name.text, n.parent, { parameter: n })
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      note(n.left)
    } else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
      && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) {
      note(n.operand)
    } else if (ts.isDeleteExpression(n)) {
      note(n.expression)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  const nearest = (use: ts.Identifier) => {
    const found = declared.get(use.text)
    if (!found) return undefined
    for (let at: ts.Node | undefined = use.parent; at; at = at.parent) {
      const here = found.find(d => d.scope === at)
      if (here) return here
    }
    return undefined
  }
  return {
    valueOf: use => nearest(use)?.value,
    initialOf: use => nearest(use)?.initial,
    isSame: (use, other) => use.text === other.text && nearest(use) === nearest(other),
    parameterOf: use => nearest(use)?.parameter,
    writes: property => written.has(property),
    functionOf: use => {
      const found = nearest(use)
      return found?.fn ?? asFunction(found?.value)
    },
    fieldOf(use) {
      if (use.expression.kind !== ts.SyntaxKind.ThisKeyword) return undefined
      const writes = written.get(use.name.text) ?? 0
      let at: ts.Node = use
      while (!ts.isClassLike(at)) {
        if (!at.parent) return undefined
        at = at.parent
      }
      const declared = at.members.find((m): m is ts.PropertyDeclaration => ts.isPropertyDeclaration(m) && m.name.getText(sf) === use.name.text)
      const fixed = (declared?.modifiers ?? []).some(m => m.kind === ts.SyntaxKind.ReadonlyKeyword)
      if (declared?.initializer) return writes === 0 ? { value: declared.initializer, fixed } : undefined
      if (writes !== 1) return undefined
      for (const member of at.members) {
        if (!ts.isConstructorDeclaration(member) || !member.body) continue
        for (const s of member.body.statements) {
          if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression)
            && s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && ts.isPropertyAccessExpression(s.expression.left)
            && s.expression.left.expression.kind === ts.SyntaxKind.ThisKeyword
            && s.expression.left.name.text === use.name.text) return { value: s.expression.right, fixed }
        }
      }
      return undefined
    },
  }
}

/** The names a file calls `expect` by: its own, one it is imported as, and
 * one made from it with `expect.configure(...)` or `expect.extend(...)`. */
export function expectNames(sf: ts.SourceFile): Set<string> {
  const names = new Set(['expect'])
  const visit = (n: ts.Node): void => {
    if (ts.isImportSpecifier(n) && n.propertyName?.text === 'expect') names.add(n.name.text)
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const call = unwrap(n.initializer)
      if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ts.isIdentifier(call.expression.expression)
        && names.has(call.expression.expression.text) && ['configure', 'extend'].includes(call.expression.name.text)) names.add(n.name.text)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return names
}

/** Whether a call is an `expect`: by one of its names, `.soft` and `.poll`
 * included, or a test function's own (`test.expect`). */
export function isExpect(call: ts.CallExpression, names: ReadonlySet<string>): boolean {
  const c = call.expression
  if (ts.isIdentifier(c)) return names.has(c.text)
  if (!ts.isPropertyAccessExpression(c) || !ts.isIdentifier(c.expression)) return false
  return (names.has(c.expression.text) && (c.name.text === 'soft' || c.name.text === 'poll'))
    || (c.expression.text === 'test' && c.name.text === 'expect')
}

/** What an `expect` is checked with: the first of its properties that is
 * called, or the last of them, as another library's `expect(x).to.be.true`
 * is. `whole` is all of it. */
export function matcherOf(call: ts.CallExpression): { matcher: string; not: boolean; args: readonly ts.Expression[]; whole: ts.Node } | undefined {
  let not = false
  let matcher: string | undefined
  let at: ts.Node = call
  while (ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at) {
    at = at.parent
    matcher = (at as ts.PropertyAccessExpression).name.text
    if (matcher === 'not') not = !not
    const p = at.parent
    if (ts.isCallExpression(p) && p.expression === at) return { matcher, not, args: p.arguments, whole: p }
  }
  return matcher === undefined ? undefined : { matcher, not, args: [], whole: at }
}

/** The expression a name stands for, following it as far as the code says:
 * a `const`, a `readonly` field, or a property of an object nothing writes,
 * the object written out where it is used or held in a `const` first.
 * Anything else stands for itself. */
export function standsFor(e: ts.Expression, names: Names, depth = 0): ts.Expression {
  const at = unwrap(e)
  if (depth >= 4) return at
  if (ts.isIdentifier(at)) {
    const value = names.valueOf(at)
    return value ? standsFor(value, names, depth + 1) : at
  }
  if (ts.isPropertyAccessExpression(at)) {
    const field = names.fieldOf(at)
    if (field) return field.fixed ? standsFor(field.value, names, depth + 1) : at
    const owner = unwrap(at.expression)
    const object = ts.isIdentifier(owner) && !names.writes(at.name.text) ? names.valueOf(owner) : undefined
    const literal = object && standsFor(object, names, depth + 1)
    if (literal && ts.isObjectLiteralExpression(literal)) {
      const property = literal.properties.find(p => p.name && !ts.isComputedPropertyName(p.name) && p.name.text === at.name.text)
      if (property && ts.isPropertyAssignment(property)) return standsFor(property.initializer, names, depth + 1)
    }
  }
  return at
}

/** Whether a name is used where it stands, and not given there. */
export const isUsed = (n: ts.Identifier): boolean => {
  const p = n.parent
  return !(ts.isPropertyAccessExpression(p) && p.name === n) && !(ts.isPropertyAssignment(p) && p.name === n)
    && !ts.isParameter(p) && !((ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name === n) && !ts.isBindingElement(p)
}

/** Whether a function is the body of a test, or of a hook. */
export const isTestBody = (at: ts.Node, p: ts.Node): boolean =>
  ts.isCallExpression(p) && ts.isFunctionLike(at) && /(?:^|\.)(?:test|it|setup)(?:\.\w+)*$/.test(p.expression.getText()) && !/\.step$/.test(p.expression.getText())

/** What is around a node, from the nearest out to the test it is in: a test
 * written under an `if` still runs whole. Each with the node inside it. */
export function* around(node: ts.Node): Generator<{ at: ts.Node; p: ts.Node }> {
  for (let at = node; at.parent; at = at.parent) {
    const p = at.parent
    yield { at, p }
    if (isTestBody(at, p)) return
  }
}

/** Whether a failure of code is caught where it stands. */
export function isCaught(node: ts.Node): boolean {
  for (const { at, p } of around(node)) {
    if (ts.isTryStatement(p) && p.tryBlock === at && (p.catchClause || (p.finallyBlock && canLeave(p.finallyBlock)))) return true
    if (ts.isPropertyAccessExpression(p) && p.expression === at) {
      if (p.name.text === 'catch') return true
      // `.then(ok, failed)`
      if (p.name.text === 'then' && ts.isCallExpression(p.parent) && p.parent.arguments.length > 1) return true
    }
    if (ts.isCallExpression(p) && p.expression !== at && /^Promise\.(?:allSettled|any|race)$/.test(p.expression.getText())) return true
  }
  return false
}

/**
 * Whether a check's failure is swallowed where it stands, so the test goes
 * on as if it passed. Narrower than `isCaught`, which also counts a failure
 * that is caught and then thrown again, and which the kept-check reader and
 * the unawaited-code check rely on as it is.
 *
 * - A `catch` that doesn't throw is swallowing, and so is one that throws
 *   only under a condition. One that always throws again isn't, and the
 *   failure goes on to what is around it.
 * - A `.catch(...)` whose callback doesn't always throw is swallowing. One
 *   with no callback passes the failure on.
 * - A `finally` that can leave (`return`) swallows a failure in its `try`.
 *
 * A `.catch` handed a name, not a function, can't be read, so it isn't
 * judged: a check is refused only when this is sure.
 */
export function isSwallowed(node: ts.Node): boolean {
  for (const { at, p } of around(node)) {
    if (ts.isTryStatement(p) && p.tryBlock === at) {
      if (p.catchClause && !alwaysThrows(p.catchClause.block)) return true
      if (!p.catchClause && p.finallyBlock && canLeave(p.finallyBlock)) return true
    }
    if (ts.isPropertyAccessExpression(p) && p.expression === at && p.name.text === 'catch'
      && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      // `.catch()` with no handler passes the failure on, so it isn't
      // swallowing.
      const handler = p.parent.arguments[0]
      const fn = handler && asFunction(handler)
      if (fn && !(fn.body && ts.isBlock(fn.body) && alwaysThrows(fn.body))) return true
    }
  }
  return false
}

/** Whether a block always throws: a `throw` among its own statements, with
 * nothing before it that can leave the block. A `throw` under an `if` only
 * throws sometimes. */
function alwaysThrows(block: ts.Block): boolean {
  for (const s of block.statements) {
    if (ts.isThrowStatement(s)) return true
    if (canLeave(s)) return false
  }
  return false
}

/** Whether some code can leave what it stands in: a `return` in it outside
 * any function of its own, or a `continue` or `break` outside any loop of its
 * own. */
export const canLeave = (node: ts.Node, inLoop = false, inSwitch = false): boolean =>
  ts.isReturnStatement(node)
  || (!inLoop && (ts.isContinueStatement(node) || (!inSwitch && ts.isBreakStatement(node))))
  || (!ts.isFunctionLike(node) && (ts.forEachChild(node, child =>
    canLeave(child, inLoop || ts.isIterationStatement(node, false), inSwitch || ts.isSwitchStatement(node))) ?? false))

/** Whether what is around code, with the node the code is in, is a condition
 * it only runs under. */
export const isConditional = (at: ts.Node, p: ts.Node): boolean =>
  (ts.isIfStatement(p) && p.expression !== at)
  || (ts.isConditionalExpression(p) && p.condition !== at)
  || ts.isCaseOrDefaultClause(p) || ts.isCatchClause(p)
  || (ts.isBinaryExpression(p) && p.right === at
    && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind))

/** Whether code only runs sometimes where it stands, or its failure is
 * caught. */
export function runsSometimes(node: ts.Node): boolean {
  for (const { at, p } of around(node)) {
    if (isConditional(at, p)) return true
    // `if (done) return` before it.
    if (ts.isBlock(p) && p.statements.some(s => s.end <= at.pos && canLeave(s))) return true
  }
  return isCaught(node)
}

/** The calls that run a function later, when the test may be over, or only
 * when something happens. */
export const RUNS_LATER = /^(?:setTimeout|setInterval|setImmediate|queueMicrotask)$|\.(?:on|once|addListener|prependListener)$/

// ── Values and what an element is found by ────────────────────────────

export const patternOf = (at: ts.RegularExpressionLiteral): { pattern: string; flags: string } => {
  const end = at.text.lastIndexOf('/')
  return { pattern: at.text.slice(1, end), flags: at.text.slice(end + 1) }
}

/** A value in an assertion. `own` is set for a pattern that must be right
 * after the app's own address (`appUrl(/.../)`). `unknown` is the code of one that can't be read,
 * and `any` is set when it comes from what OttoTester gives the script, such
 * as data made new each run, whatever that holds. */
export type Value =
  | { text: string }
  | { number: number }
  | { pattern: string; flags: string; own?: boolean }
  | { list: Value[] }
  | { settings: Record<string, Value> }
  | { unknown: string; any?: boolean }

/** A test's data fields, as a script reads them: each `data.<key>` and its
 * planned value, or undefined for one that differs each run. */
export type DataValues = ReadonlyMap<string, string | undefined>

export const shortCode = (node: ts.Node, sf: ts.SourceFile): string => node.getText(sf).replace(/\s+/g, ' ')

/** The `data.<key>` a script reads, or undefined for any other code. */
export function dataKeyOf(node: ts.Node): string | undefined {
  if (!ts.isPropertyAccessExpression(node)) return undefined
  const owner = unwrap(node.expression)
  return ts.isIdentifier(owner) && owner.text === 'data' ? node.name.text : undefined
}

/** Whether a value is worked out from what OttoTester gives the script: the
 * test's data, the run's id or its login. */
function isGiven(node: ts.Node, names: Names, depth = 0): boolean {
  if (dataKeyOf(node) !== undefined) return true
  if (ts.isPropertyAccessExpression(node) && /^process\.env\.(?:OTTOTESTER|AUTH)_/.test(node.getText())) return true
  if (ts.isPropertyAccessExpression(node)) return isGiven(node.expression, names, depth)
  const value = ts.isIdentifier(node) && depth < 4 ? standsFor(node, names) : node
  if (value !== node) return isGiven(value, names, depth + 1)
  return ts.forEachChild(node, child => isGiven(child, names, depth)) ?? false
}

export function readValue(e: ts.Expression, sf: ts.SourceFile, names: Names, data: DataValues): Value {
  const at = standsFor(e, names)
  const read = (x: ts.Expression) => readValue(x, sf, names, data)
  const unknown: Value = { unknown: shortCode(at, sf), ...(isGiven(at, names) ? { any: true } : {}) }
  if (ts.isStringLiteralLike(at)) return { text: at.text }
  if (ts.isNumericLiteral(at)) return { number: Number(at.text) }
  if (ts.isPrefixUnaryExpression(at) && at.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(at.operand)) return { number: -Number(at.operand.text) }
  if (at.kind === ts.SyntaxKind.TrueKeyword || at.kind === ts.SyntaxKind.FalseKeyword) return { text: at.getText(sf) }
  if (ts.isRegularExpressionLiteral(at)) return patternOf(at)
  if (ts.isArrayLiteralExpression(at)) return { list: at.elements.map(read) }
  if (ts.isObjectLiteralExpression(at)) {
    const settings: Record<string, Value> = {}
    for (const p of at.properties) {
      if (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)) settings[p.name.text] = read(p.initializer)
      else if (ts.isShorthandPropertyAssignment(p)) settings[p.name.text] = read(p.name)
      else return unknown
    }
    return { settings }
  }
  if (ts.isTemplateExpression(at)) return joined([{ text: at.head.text }, ...at.templateSpans.flatMap(span => [read(span.expression), { text: span.literal.text }])]) ?? unknown
  if (ts.isBinaryExpression(at)) {
    if (at.operatorToken.kind === ts.SyntaxKind.PlusToken) return joined([read(at.left), read(at.right)]) ?? unknown
    // `data.role ?? 'Admin'` is the data's when it has one.
    if (at.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || at.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const left = read(at.left)
      return 'unknown' in left ? unknown : left
    }
  }
  const key = dataKeyOf(at)
  if (key !== undefined) {
    const value = data.get(key)
    return value === undefined ? unknown : { text: value }
  }
  if (ts.isCallExpression(at) || ts.isNewExpression(at)) {
    const name = ts.isIdentifier(at.expression) ? at.expression.text : ''
    const [first, second] = at.arguments ?? []
    if (first && ['Number', 'String', 'parseInt', 'parseFloat', 'encodeURIComponent', 'appUrl'].includes(name)) {
      const given = read(first)
      return name === 'appUrl' && 'pattern' in given ? { ...given, own: true } : given
    }
    if (first && name === 'RegExp') {
      const [source, flags] = [read(first), second ? read(second) : { text: '' }]
      if ('pattern' in source) return source
      if ('text' in source && 'text' in flags) return { pattern: source.text, flags: flags.text }
    }
  }
  return unknown
}

/** Several values as one text, when each can be read. */
function joined(parts: Value[]): Value | undefined {
  const texts = parts.map(p => ('text' in p ? p.text : 'number' in p ? String(p.number) : undefined))
  return texts.includes(undefined) ? undefined : { text: texts.join('') }
}

/** The calls that find an element by its text, and which argument holds it. */
const TEXT_FINDERS: Readonly<Record<string, number>> = { getByText: 0, getByLabel: 0, getByPlaceholder: 0, getByAltText: 0, getByTitle: 0 }

/** A selector's own text-finding parts: `text=...` and `:has-text("...")`. */
const SELECTOR_TEXT = /(?:^|\s|>>\s*)text=(?:"([^"]*)"|'([^']*)'|(\S[^>]*?))\s*(?:>>|$)|:has-text\((?:"([^"]*)"|'([^']*)')\)/g

/**
 * What a locator is found by: the text in each finding call along its
 * chain, and the options each is given. Follows a name the reader already
 * follows (`standsFor`). Structure alone, `locator('span')`, finds by no
 * text.
 */
export function foundByOf(subject: ts.Expression, sf: ts.SourceFile, names: Names, data: DataValues): { foundBy: Value[]; locatorOptions: Record<string, Value> } {
  const foundBy: Value[] = []
  const locatorOptions: Record<string, Value> = {}
  const optionsOf = (call: string, e: ts.Expression | undefined, skip: readonly string[] = []) => {
    const v = e ? readValue(e, sf, names, data) : undefined
    if (v && 'settings' in v) for (const [k, x] of Object.entries(v.settings)) if (!skip.includes(k)) locatorOptions[`${call}.${k}`] = x
    return v
  }
  let at: ts.Expression | undefined = standsFor(subject, names)
  for (let depth = 0; at && depth < 12; depth++) {
    if (!ts.isCallExpression(at)) {
      at = ts.isPropertyAccessExpression(at) ? standsFor(at.expression, names) : undefined
      continue
    }
    const callee = at.expression
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
    const args = at.arguments
    const textArg = TEXT_FINDERS[method]
    if (textArg !== undefined && args[textArg]) {
      foundBy.push(readValue(args[textArg]!, sf, names, data))
      optionsOf(method, args[textArg + 1])
    } else if (method === 'getByRole') {
      const options = optionsOf(method, args[1], ['name'])
      const name = options && 'settings' in options ? options.settings.name : undefined
      if (name) foundBy.push(name)
    } else if (method === 'filter' || method === 'locator') {
      // `has` and `hasNot` stay among the options: they pick which
      // elements, so changing one is a different check.
      const options = optionsOf(method, args[method === 'filter' ? 0 : 1], ['hasText'])
      const hasText = options && 'settings' in options ? options.settings.hasText : undefined
      if (hasText) foundBy.push(hasText)
      const selector = method === 'locator' && args[0] ? readValue(args[0], sf, names, data) : undefined
      if (selector && 'text' in selector) {
        for (const m of selector.text.matchAll(SELECTOR_TEXT)) {
          const text = m.slice(1).find(g => g !== undefined)
          if (text !== undefined) foundBy.push({ text: text.trim() })
        }
      }
    }
    at = ts.isPropertyAccessExpression(callee) ? standsFor(callee.expression, names) : undefined
  }
  return { foundBy, locatorOptions }
}
