/**
 * Code in a script that nothing waits for, as `expect(x).toBeVisible()` with
 * no `await`: Playwright starts it and goes on, so a check like that fails at
 * some other step, or never, and an action runs over the next one.
 *
 * A fault in any script, so it is decided once, here, for every script: the
 * write check refuses one that holds it (`evaluateSpecContract`), and a heal
 * may not add it. `withAwait` says the same of one piece of code, for a check
 * shown as the team wrote it.
 *
 * What makes a promise is told by its name and by what it is called on, not
 * by types: the type check runs the compiler on the whole run folder, and a
 * heal's edit and a piece of the team's code have none to check. So only what
 * Playwright, OttoTester's helpers and the script's own functions are known to
 * return is told. A method whose name only Playwright has (`OWN_METHODS`) is
 * told on anything the file doesn't show to be something else. Pure.
 */
import ts from 'typescript'
import { parseCode } from '@server/infrastructure/playwright/importGraph.js'
import { ASYNC_HELPERS } from './ensureHelperImports.js'
import { canLeave, expectNames, isCaught, isConditional, isExpect, isUsed, matcherOf, namesIn, RUNS_LATER, unwrap, WAITING_MATCHERS, WAITS, type OwnFunction } from './parsedCode.js'
import { PAGE_RUN_METHODS } from './sanitizeGotoUrls.js'

/** Matchers that wait, beside the ones that compare one value
 * (`WAITING_MATCHERS`). */
const OTHER_WAITING_MATCHERS: ReadonlySet<string> = new Set(['toBeOK', 'toHaveScreenshot', 'toMatchAriaSnapshot', 'toPass'])

/** Playwright's methods that return a promise and whose name nothing else
 * has. */
const OWN_METHODS: ReadonlySet<string> = new Set([
  ...WAITS, 'waitForTimeout', 'waitForNavigation',
  'click', 'dblclick', 'hover', 'tap', 'goto', 'goBack', 'goForward', 'bringToFront', 'setContent', 'setViewportSize',
  'pressSequentially', 'uncheck', 'setChecked', 'selectOption', 'selectText', 'setInputFiles', 'dragTo', 'dragAndDrop', 'scrollIntoViewIfNeeded', 'dispatchEvent',
  'allTextContents', 'allInnerTexts', 'inputValue', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isChecked', 'isEditable', 'boundingBox', 'ariaSnapshot',
  'evaluate', 'evaluateAll', 'evaluateHandle', 'addInitScript', 'exposeFunction', 'addStyleTag', 'addScriptTag',
  'storageState', 'addCookies', 'clearCookies', 'grantPermissions', 'newPage', 'newContext', 'saveAs', 'setFiles',
])

/** The rest of them, whose name something else may have: a list is filled and
 * a map cleared. Only on the page, a locator or the like. */
const SHARED_METHODS: ReadonlySet<string> = new Set([
  'fill', 'type', 'press', 'check', 'focus', 'blur', 'clear', 'close', 'reload', 'screenshot', 'pdf', 'route', 'unroute', 'insertText', 'down', 'up', 'move', 'wheel',
  'count', 'all', 'title', 'content', 'textContent', 'innerText', 'innerHTML', 'getAttribute', 'cookies',
  'get', 'post', 'put', 'patch', 'delete', 'head', 'fetch',
])

/** What gives a locator, whatever it is called on. */
const GIVES_LOCATOR = /^(?:locator|frameLocator|contentFrame|getBy[A-Z]\w*|nth)$/
/** What gives a page, or what one gives off. */
const GIVES_PAGE: ReadonlySet<string> = new Set(['newPage', 'newContext', 'waitForEvent'])
/** What gives one only from another, as a list has these too. */
const NARROWS_LOCATOR: ReadonlySet<string> = new Set(['first', 'last', 'filter', 'and', 'or', 'describe'])
const PLAYWRIGHT_TYPE = /\b(?:Page|Frame|Locator|FrameLocator|ElementHandle|BrowserContext|Browser|APIRequestContext|Keyboard|Mouse)\b/
/** What Playwright gives a test by name. */
const FIXTURES: ReadonlySet<string> = new Set(['page', 'context', 'browser', 'request'])
/** Parts of the page that act on it. */
const PAGE_PARTS: ReadonlySet<string> = new Set(['keyboard', 'mouse', 'touchscreen', 'request', 'clock'])

/** The calls that run a function for each of a list and wait for none of
 * what it returns. */
const WAITS_FOR_NONE: ReadonlySet<string> = new Set(['forEach', 'some', 'every', 'find', 'findIndex', 'filter', 'sort'])
/** The ones that give what each returns. */
const GIVES_EACH: ReadonlySet<string> = new Set(['map', 'flatMap'])

/** The calls that add to a list. */
const ADDS_TO_LIST = /^(?:push|unshift)$/

const isAsync = (fn: ts.SignatureDeclaration): boolean =>
  ts.canHaveModifiers(fn) && (ts.getModifiers(fn) ?? []).some(m => m.kind === ts.SyntaxKind.AsyncKeyword)

/** The method a call calls, or ''. */
const methodOf = (call: ts.CallExpression): string => (ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : '')

/** What is asked of a promise: whether it is a check's, how many lists it is
 * in, and where it was already followed from, so functions that hand it to
 * each other are read once. */
interface Kept {
  check: boolean
  lists: number
  from?: ReadonlySet<ts.Node>
}

/** The argument of a call that runs in the page, or undefined. */
function pageRunArgument(call: ts.CallExpression): ts.Expression | undefined {
  const method = methodOf(call)
  const runs = PAGE_RUN_METHODS.find(m => m.name === method)
  return runs && call.arguments[runs.fnArg]
}

/** What makes a promise in one file. */
function promisesIn(sf: ts.SourceFile) {
  const names = namesIn(sf)
  const called = expectNames(sf)
  // The file's own methods, as a page object's are: the ones that are async,
  // and the rest.
  const ownAsync = new Set<string>()
  const ownOther = new Set<string>()
  const collect = (n: ts.Node): void => {
    const fn = ts.isMethodDeclaration(n) ? n : (ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) && n.initializer ? unwrap(n.initializer) : undefined
    if (fn && (ts.isMethodDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) (isAsync(fn) ? ownAsync : ownOther).add((n as ts.PropertyDeclaration).name.getText(sf))
    ts.forEachChild(n, collect)
  }
  collect(sf)

  /** Whether code is Playwright's page, a locator or the like. Undefined
   * where the code doesn't say. */
  const isPlaywrights = (e: ts.Expression, depth = 0): boolean | undefined => {
    const at = unwrap(e)
    if (depth > 8) return undefined
    if (ts.isAwaitExpression(at)) return isPlaywrights(at.expression, depth + 1)
    if (ts.isCallExpression(at)) {
      const method = methodOf(at)
      if (GIVES_LOCATOR.test(method) || GIVES_PAGE.has(method)) return true
      if (NARROWS_LOCATOR.has(method) || method === 'context' || method === 'page') return isPlaywrights((at.expression as ts.PropertyAccessExpression).expression, depth + 1)
      return undefined
    }
    if (ts.isPropertyAccessExpression(at)) {
      const field = names.fieldOf(at)
      if (field) return isPlaywrights(field.value, depth + 1)
      return PAGE_PARTS.has(at.name.text) ? isPlaywrights(at.expression, depth + 1) : undefined
    }
    if (ts.isIdentifier(at)) {
      const given = names.initialOf(at)
      if (given) return isPlaywrights(given, depth + 1)
      const type = names.parameterOf(at)?.type
      if (type) return PLAYWRIGHT_TYPE.test(type.getText(sf))
      return FIXTURES.has(at.text) ? true : undefined
    }
    return ts.isNewExpression(at) || ts.isArrayLiteralExpression(at) || ts.isObjectLiteralExpression(at) || ts.isLiteralExpression(at) ? false : undefined
  }

  const returnsPromise = (fn: OwnFunction, seen: ReadonlySet<ts.Node>): boolean => {
    if (isAsync(fn) || /^Promise\b/.test(fn.type?.getText(sf) ?? '')) return true
    if (seen.has(fn) || !fn.body) return false
    const inside = new Set([...seen, fn])
    if (!ts.isBlock(fn.body)) return isPromise(fn.body, inside)
    const returns = (n: ts.Node): boolean =>
      (ts.isReturnStatement(n) && !!n.expression && isPromise(n.expression, inside))
      || (!ts.isFunctionLike(n) && (ts.forEachChild(n, returns) ?? false))
    return returns(fn.body)
  }

  /** The function some code is or names, when the file says. */
  const functionOf = (e: ts.Expression): OwnFunction | undefined => {
    const at = unwrap(e)
    return ts.isIdentifier(at) ? names.functionOf(at) : ts.isArrowFunction(at) || ts.isFunctionExpression(at) ? at : undefined
  }

  /** The whole of an `expect(...)` that waits, from its `expect` call. One of
   * an async function waits whatever it is checked with, so one whose code
   * was cut short is told too. */
  const waitingExpect = (call: ts.CallExpression): ts.CallExpression | undefined => {
    if (!isExpect(call, called)) return undefined
    const m = matcherOf(call)
    const whole = m && ts.isCallExpression(m.whole) ? m.whole : call
    return (m && (WAITING_MATCHERS.has(m.matcher) || OTHER_WAITING_MATCHERS.has(m.matcher))) || methodOf(call) === 'poll' || comparesWhatItBecomes(call)
      || call.arguments.some(a => ts.isArrowFunction(a) && isAsync(a)) ? whole : undefined
  }

  /** Whether an `expect` waits for the promise it is given: its `resolves`
   * or `rejects`. */
  const comparesWhatItBecomes = (call: ts.CallExpression): boolean => {
    for (let at: ts.Node = call.parent; ts.isPropertyAccessExpression(at); at = at.parent) if (at.name.text === 'resolves' || at.name.text === 'rejects') return true
    return false
  }

  /** Whether a call returns a promise, as far as the code says. An `expect`'s
   * is told from its `expect` call (`waitingExpect`). */
  const makesPromise = (call: ts.CallExpression, seen: ReadonlySet<ts.Node> = new Set()): boolean => {
    const callee = call.expression.getText(sf)
    if (callee === 'test.step' || /^Promise\.(?:all|allSettled|any|race)$/.test(callee)) return true
    // One that is done already is only worth a wait for what follows it.
    if (callee === 'Promise.resolve') return ts.isPropertyAccessExpression(call.parent)
    if (ts.isIdentifier(call.expression) && ASYNC_HELPERS.has(callee)) return true
    const fn = functionOf(call.expression)
    if (fn) return returnsPromise(fn, seen)
    if (!ts.isPropertyAccessExpression(call.expression)) return false
    const method = call.expression.name.text
    if (ownAsync.has(method)) return true
    const onPage = isPlaywrights(call.expression.expression)
    return onPage === true ? OWN_METHODS.has(method) || SHARED_METHODS.has(method) : onPage === undefined && OWN_METHODS.has(method) && !ownOther.has(method)
  }

  const isPromise = (e: ts.Expression, seen: ReadonlySet<ts.Node> = new Set()): boolean => {
    const at = unwrap(e)
    if (ts.isConditionalExpression(at)) return isPromise(at.whenTrue, seen) || isPromise(at.whenFalse, seen)
    if (!ts.isCallExpression(at)) return false
    for (let inner: ts.Expression = at; ;) {
      if (ts.isCallExpression(inner) && waitingExpect(inner) === at) return true
      if (ts.isCallExpression(inner) || ts.isPropertyAccessExpression(inner)) inner = inner.expression
      else break
    }
    return makesPromise(at, seen)
  }

  return { names, called, functionOf, isPromise, makesPromise, returnsPromise, waitingExpect, comparesWhatItBecomes }
}

/**
 * Every place in a script whose promise nothing waits for, in the order they
 * are written: what a statement only starts, what is compared or tested in
 * place of what it becomes, what is handed to a call that isn't known to wait
 * for it, and what is kept and not waited for on every path after. Awaited,
 * returned, handed to `Promise.all` or to a function of the script's own that
 * waits for it, or kept and awaited later, it is waited for. A function handed
 * to code the script doesn't hold is taken to be waited for by it.
 */
export function findUnawaitedCode(script: string): string[] {
  const sf = parseCode('script.ts', script)
  const { names, called, functionOf, isPromise, makesPromise, returnsPromise, waitingExpect, comparesWhatItBecomes } = promisesIn(sf)
  const found = new Set<ts.Node>()
  const uses: ts.Identifier[] = []
  const collect = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && isUsed(n)) uses.push(n)
    ts.forEachChild(n, collect)
  }
  collect(sf)

  /** Whether code after some other runs whenever that does. */
  const runsAfter = (use: ts.Node, start: ts.Node): boolean => {
    for (let at = use; at.parent; at = at.parent) {
      const p = at.parent
      const holdsBoth = p.pos <= start.pos && p.end >= start.end
      if ((ts.isBlock(p) || ts.isSourceFile(p)) && p.statements.some(s => s.end <= at.pos && (!holdsBoth || s.pos > start.pos) && canLeave(s))) return false
      if (holdsBoth) return true
      if (isConditional(at, p) || (ts.isIterationStatement(p, false) && p.statement === at)) return false
      if (ts.isFunctionLike(at) && !(ts.isCallExpression(p) && p.expression !== at && !RUNS_LATER.test(p.expression.getText(sf)))) return false
    }
    return true
  }

  /** Whether what a name keeps from some code on is waited for where it is
   * used after that, whenever that code runs, before it keeps another. A
   * check's failure isn't caught there. */
  const isUsedLater = (name: ts.Identifier, start: ts.Node, kept: Kept): boolean => {
    if (kept.from?.has(start)) return false
    const later = uses.filter(u => u.pos >= start.end && names.isSame(u, name))
    const given = later.find(isGiven)
    const now = { ...kept, from: new Set([...(kept.from ?? []), start]) }
    return later.some(u => (!given || u.pos < given.pos) && runsAfter(u, start) && !(kept.check && isCaught(u)) && isWaitedFor(u, now))
  }
  /** Whether a name is given another value where it stands. */
  const isGiven = (use: ts.Identifier): boolean =>
    ts.isBinaryExpression(use.parent) && use.parent.left === use && use.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken

  /** Whether what a function returns is waited for by what it is handed to. */
  const isRunWaitedFor = (fn: ts.Node, kept: Kept): boolean => {
    let at = fn
    while (ts.isParenthesizedExpression(at.parent)) at = at.parent
    const p = at.parent
    if (ts.isCallExpression(p) && GIVES_EACH.has(methodOf(p))) return isWaitedFor(p, { ...kept, lists: kept.lists + (methodOf(p) === 'map' ? 1 : 0) })
    if (kept.lists > 0) return false
    return !ts.isCallExpression(p) || (!WAITS_FOR_NONE.has(methodOf(p)) && !(kept.check && RUNS_LATER.test(p.expression.getText(sf))))
  }

  /** The code around a promise that is still that promise, or one of it, and
   * how many lists more it is in there: in a list, in a `Promise.all`, with a
   * `then` after it. */
  const around = (at: ts.Node): { node: ts.Node; lists: number } | undefined => {
    const p = at.parent
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p)) return { node: p, lists: 0 }
    if (ts.isArrayLiteralExpression(p)) return { node: p, lists: 1 }
    if (ts.isSpreadElement(p)) return { node: p, lists: -1 }
    if (ts.isConditionalExpression(p)) return p.condition === at ? undefined : { node: p, lists: 0 }
    // `a && b` is the second, and `a || b` is the first when that is a promise.
    if (ts.isBinaryExpression(p)) {
      const either = [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)
      const second = p.right === at && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.CommaToken].includes(p.operatorToken.kind)
      return either || second ? { node: p, lists: 0 } : undefined
    }
    if (ts.isPropertyAccessExpression(p)) return /^(?:then|catch|finally)$/.test(p.name.text) && ts.isCallExpression(p.parent) && p.parent.expression === p ? { node: p.parent, lists: 0 } : undefined
    if (!ts.isCallExpression(p) || p.expression === at) return undefined
    const callee = p.expression.getText(sf)
    if (/^Promise\.(?:all|allSettled|any|race)$/.test(callee)) return { node: p, lists: -1 }
    if (callee === 'Promise.resolve') return { node: p, lists: 0 }
    const whole = isExpect(p, called) && comparesWhatItBecomes(p) ? matcherOf(p)?.whole : undefined
    return whole && { node: whole, lists: 0 }
  }
  const outOf = (node: ts.Node, lists = 0): { at: ts.Node; whole: ts.Node; lists: number } => {
    let out = { at: node, whole: node, lists }
    for (let up = around(node); up; up = around(up.node)) out = { at: up.node, whole: ts.isCallExpression(up.node) ? up.node : out.whole, lists: out.lists + up.lists }
    return out
  }

  /** Whether a promise is waited for where it stands. */
  const isWaitedFor = (node: ts.Node, kept: Kept): boolean => {
    const { at, lists } = outOf(node, kept.lists)
    const now = { ...kept, lists }
    const p = at.parent
    if (ts.isArrowFunction(p)) return isRunWaitedFor(p, now)
    if (ts.isVariableDeclaration(p)) return ts.isIdentifier(p.name) && isUsedLater(p.name, p, now)
    if (ts.isBinaryExpression(p)) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(p.left) && isUsedLater(p.left, p, now)
    if (ts.isCallExpression(p) && p.expression !== at) {
      const list = ADDS_TO_LIST.test(methodOf(p)) ? unwrap((p.expression as ts.PropertyAccessExpression).expression) : undefined
      if (list) return ts.isIdentifier(list) && isUsedLater(list, p, { ...now, lists: lists + 1 })
      const taken = functionOf(p.expression)?.parameters[p.arguments.findIndex(a => a === at)]
      return !!taken && !taken.dotDotDotToken && ts.isIdentifier(taken.name) && isUsedLater(taken.name, taken, now)
    }
    if (ts.isForOfStatement(p) && lists > 0) {
      const [each] = ts.isVariableDeclarationList(p.initializer) ? p.initializer.declarations : []
      return !!p.awaitModifier || (!!each && ts.isIdentifier(each.name) && isUsedLater(each.name, each, { ...now, lists: lists - 1 }))
    }
    return lists <= 0 && (ts.isAwaitExpression(p) || ts.isReturnStatement(p))
  }

  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const check = waitingExpect(n)
      const whole = check ?? (makesPromise(n) ? n : undefined)
      if (whole) {
        if (!isWaitedFor(whole, { check: check !== undefined, lists: 0 })) found.add(outOf(whole).whole)
      } else if (WAITS_FOR_NONE.has(methodOf(n)) || GIVES_EACH.has(methodOf(n))) {
        const fn = n.arguments[0] && functionOf(n.arguments[0])
        // A short function that is all one promise is told by that.
        const told = fn && n.arguments[0] === fn && !ts.isBlock(fn.body!) && isPromise(fn.body!)
        if (fn && !told && returnsPromise(fn, new Set()) && (WAITS_FOR_NONE.has(methodOf(n)) || !isWaitedFor(n, { check: false, lists: 1 }))) found.add(outOf(n).whole)
      }
      const inPage = pageRunArgument(n)
      if (inPage) {
        visit(n.expression)
        for (const a of n.arguments) if (a !== inPage) visit(a)
        return
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return [...found].map(node => {
    const code = node.getText(sf).replace(/\s+/g, ' ')
    return code.length > 120 ? `${code.slice(0, 120)}...` : code
  })
}

/** One of those, as the writer is told of it. */
export function describeUnawaitedCode(code: string): string {
  return `starts ${code} and doesn't wait for it, so it can fail later or not at all: write await before it`
}

/** A piece of code with the `await` it needs: one kept without it, or one
 * its file returns. */
export function withAwait(code: string): string {
  const sf = parseCode('check.ts', code)
  const [statement] = sf.statements
  return statement && ts.isExpressionStatement(statement) && promisesIn(sf).isPromise(statement.expression) ? `await ${code}` : code
}
