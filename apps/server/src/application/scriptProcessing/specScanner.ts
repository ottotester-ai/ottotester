/**
 * Reading a spec's code structure without a parser: where a call starts
 * and the bracket that closes it, skipping comments, strings, template
 * literals and regex literals, so a bracket or a call name inside one of
 * them never counts.
 *
 * Its owners: the start-page rewrite and the linter's added goto (the test
 * body, so a hook's goto is never the test's), the healer's edit guard for
 * a cleanup repair (the cleanup hook's callback and the
 * `noteCreateAttempt` arguments, the only parts that repair may change),
 * and the cleanup rule both the writer and that guard check
 * (`findCleanupCallProblems`), and the app-address rewrite (the code that
 * runs in the page, which it leaves alone).
 * It lives apart from `sanitizeGotoUrls.ts`, which owns goto URL hygiene,
 * because the edit guard has nothing to do with URLs.
 *
 * A `/` starts a regex at the start of the file, after an operator, an
 * opening bracket or a comma, and after a word that comes before a value
 * (`return`, `typeof`, `case` and the like). After a name, a number, a
 * string or a closing bracket it divides. The one case that reads wrongly
 * is a regex straight after the closing bracket of an `if` or `while`
 * test, which no generated spec writes.
 *
 * Pure: string in, positions out.
 */

/** One call in a spec: `start` at the callee's first character, `open` at
 * its opening bracket, `end` just past its closing bracket. */
export interface CallRange {
  start: number
  open: number
  end: number
}

/**
 * Every call to `callee` in a spec, in order: `test`, `test.afterEach`,
 * `noteCreateAttempt` and so on. A call preceded by a letter, digit, `$` or
 * `.` is a different callee (`test.step(` is not `test(`, `x.test(` is not
 * `test(`). After a match the scan goes on past its closing bracket, so a
 * nested call to the same callee isn't counted twice. Stops at a call
 * whose closing bracket can't be found, and returns the ones before it.
 */
export function callRanges(source: string, callee: string): CallRange[] {
  const ranges: CallRange[] = []
  const call = new RegExp(`${callee.replace(/[.$]/g, m => `\\${m}`)}\\s*\\(`, 'y')
  walkCode(source, 0, source.length, i => {
    call.lastIndex = i
    const m = /[\w$.]/.test(source[i - 1] ?? '') ? null : call.exec(source)
    if (!m) return
    const open = i + m[0].length - 1
    const close = closingOf(source, open)
    if (close === undefined) return 'stop'
    ranges.push({ start: i, open, end: close + 1 })
    return close + 1
  })
  return ranges
}

/**
 * Every call to the method `name` on any object, in order:
 * `page.evaluate(`, `locator.evaluate(` and `this.page.evaluate(` alike.
 * `start` is at the `.`. A longer name is a different method
 * (`.evaluateAll(` is not `.evaluate(`). Like `callRanges`, the scan goes on
 * past a match's closing bracket, and stops at a call whose closing bracket
 * can't be found.
 */
export function methodCallRanges(source: string, name: string): CallRange[] {
  const ranges: CallRange[] = []
  const call = new RegExp(`\\.\\s*${name.replace(/\$/g, '\\$')}\\s*\\(`, 'y')
  walkCode(source, 0, source.length, i => {
    if (source[i] !== '.') return
    call.lastIndex = i
    const m = call.exec(source)
    if (!m) return
    const open = i + m[0].length - 1
    const close = closingOf(source, open)
    if (close === undefined) return 'stop'
    ranges.push({ start: i, open, end: close + 1 })
    return close + 1
  })
  return ranges
}

/**
 * Every `test(...)` call in a spec, in order: a workflow bundle holds
 * several tests in one file. A hook (`test.afterEach(`) or a step
 * (`test.step(`) is not a test call.
 */
export function testBodyRanges(source: string): Array<{ start: number; end: number }> {
  return callRanges(source, 'test').map(({ start, end }) => ({ start, end }))
}

/** The first `test(...)` call in a spec, or undefined when there is none
 * or its closing bracket can't be found. */
export function testBodyRange(source: string): { start: number; end: number } | undefined {
  return testBodyRanges(source)[0]
}

/** The `test.afterEach(...)` call that holds a real `cleanUpAfterTest(`
 * call, not one in a comment or a string. Undefined when there is none. */
export function cleanupHookRange(source: string): CallRange | undefined {
  const cleanups = callRanges(source, 'cleanUpAfterTest')
  return callRanges(source, 'test.afterEach').find(hook => cleanups.some(c => c.start > hook.open && c.end < hook.end))
}

/** The text between the brackets of every call to `callee`. */
export function callArgumentRanges(source: string, callee: string): Array<{ start: number; end: number }> {
  return callRanges(source, callee).map(c => ({ start: c.open + 1, end: c.end - 1 }))
}

/**
 * Each argument of `call`, in order, without the whitespace around it: the
 * text between its brackets split at the commas directly inside them,
 * never at one inside a nested bracket, a string, a template or a comment.
 * A call with no arguments has none.
 */
export function callArguments(source: string, call: CallRange): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = []
  let depth = 0
  let from = call.open + 1
  const push = (end: number) => {
    let s = from
    let e = end
    while (s < e && /\s/.test(source[s]!)) s++
    while (e > s && /\s/.test(source[e - 1]!)) e--
    if (e > s) out.push({ start: s, end: e })
  }
  walkCode(source, call.open, call.end, i => {
    const ch = source[i]!
    if (OPENERS.has(ch)) depth++
    else if (CLOSERS.has(ch) && --depth === 0) {
      push(i)
      return 'stop'
    } else if (ch === ',' && depth === 1) {
      push(i)
      from = i + 1
    }
  })
  return out
}

/** The callback of the cleanup hook (`cleanupHookRange`): its argument
 * that holds the real `cleanUpAfterTest(` call, when that argument is one
 * function and nothing else (`isWholeFunction`). Undefined when there is
 * no hook, or no such argument: code wrapped around the function, such as
 * `(setUp(), async () => { ... })`, is outside the callback. */
export function cleanupHookCallback(source: string): { start: number; end: number } | undefined {
  const hook = cleanupHookRange(source)
  if (!hook) return undefined
  const cleanups = callRanges(source, 'cleanUpAfterTest')
  return callArguments(source, hook).find(arg =>
    cleanups.some(c => c.start >= arg.start && c.end <= arg.end) && isWholeFunction(source, arg))
}

/** Whether `arg` is one function and nothing else: an arrow function, or a
 * function expression whose body's closing brace ends it. */
function isWholeFunction(source: string, arg: { start: number; end: number }): boolean {
  let at = arg.start
  const asyncWord = /^async\s+/.exec(source.slice(at, arg.end))
  if (asyncWord) at += asyncWord[0].length
  const rest = source.slice(at, arg.end)
  if (/^function\b/.test(rest)) {
    const open = source.indexOf('(', at)
    const close = open >= 0 && open < arg.end ? closingOf(source, open) : undefined
    if (close === undefined) return false
    const brace = close + 1 + source.slice(close + 1, arg.end).search(/\S|$/)
    return source[brace] === '{' && closingOf(source, brace) === arg.end - 1
  }
  let afterParams: number
  const name = /^[A-Za-z_$][\w$]*/.exec(rest)
  if (name) {
    afterParams = at + name[0].length
  } else if (rest.startsWith('(')) {
    const close = closingOf(source, at)
    if (close === undefined) return false
    afterParams = close + 1
  } else {
    return false
  }
  const arrow = /^\s*=>\s*/.exec(source.slice(afterParams, arg.end))
  if (!arrow) return false
  const body = afterParams + arrow[0].length
  return source[body] !== '{' || closingOf(source, body) === arg.end - 1
}

/**
 * The text of the plain string literal that spans exactly `range`: single
 * or double quotes, or a backtick template with no `${...}` in it. Undefined
 * for anything else, including a template that builds its text, so a value
 * made from the run's id, a date or `data` is never read as fixed text.
 * Escapes are read the way JavaScript reads them (`decodeStringBody`); a
 * string with an old octal escape, or one that isn't well formed, is
 * undefined too, so a value is never read as text other than what it types.
 */
export function plainStringAt(source: string, range: { start: number; end: number }): string | undefined {
  const quote = source[range.start]
  if (quote !== "'" && quote !== '"' && quote !== '`') return undefined
  if (range.end - range.start < 2 || source[range.end - 1] !== quote) return undefined
  if (skipString(source, range.start) !== range.end) return undefined
  const body = source.slice(range.start + 1, range.end - 1)
  if (quote === '`' && /(?:^|[^\\])\$\{/.test(body)) return undefined
  return decodeStringBody(body, quote === '`')
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v',
}
/** The two other characters JavaScript counts as line breaks, written as
 * codes so no tool turns them into raw characters in this file. */
const LINE_SEPARATOR = String.fromCharCode(0x2028)
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029)

/** The text a string literal's body stands for: `\n` and the other
 * one-letter escapes, `\xHH`, `\uHHHH`, `\u{H...}`, `\0`, a backslash before
 * a line break (which adds nothing), and any other escaped character as
 * itself. In a template a line break is always a plain `\n`, as JavaScript
 * reads it. Undefined for an old octal escape (`\1`, `\01`) or a broken
 * `\x` or `\u`. */
function decodeStringBody(body: string, template: boolean): string | undefined {
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch !== '\\') {
      if (template && ch === '\r') {
        out += '\n'
        if (body[i + 1] === '\n') i++
      } else {
        out += ch
      }
      continue
    }
    const next = body[++i]
    if (next === undefined) return undefined
    if (next in SIMPLE_ESCAPES) out += SIMPLE_ESCAPES[next]
    else if (next === '0' && !/[0-9]/.test(body[i + 1] ?? '')) out += '\0'
    else if (/[0-9]/.test(next)) return undefined
    else if (next === 'x') {
      const hex = body.slice(i + 1, i + 3)
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined
      out += String.fromCharCode(parseInt(hex, 16))
      i += 2
    } else if (next === 'u') {
      const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(body.slice(i + 1))
      if (braced) {
        const code = parseInt(braced[1]!, 16)
        if (code > 0x10ffff) return undefined
        out += String.fromCodePoint(code)
        i += braced[0].length
      } else {
        const hex = body.slice(i + 1, i + 5)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined
        out += String.fromCharCode(parseInt(hex, 16))
        i += 4
      }
    } else if (next === '\r') {
      if (body[i + 1] === '\n') i++
    } else if (next !== '\n' && next !== LINE_SEPARATOR && next !== PARAGRAPH_SEPARATOR) {
      out += next
    }
  }
  return out
}

/**
 * The properties written in the object literal that spans exactly `range`,
 * each as its key and the range of its value, in order. A shorthand
 * property (`{ name }`), a spread, a method or a computed key has no plain
 * key and is left out. Undefined when `range` is not one object literal.
 */
export function objectLiteralProperties(
  source: string,
  range: { start: number; end: number },
): Array<{ key: string; value: { start: number; end: number } }> | undefined {
  if (source[range.start] !== '{' || closingOf(source, range.start) !== range.end - 1) return undefined
  const out: Array<{ key: string; value: { start: number; end: number } }> = []
  for (const item of callArguments(source, { start: range.start, open: range.start, end: range.end })) {
    let depth = 0
    const colon = walkCode(source, item.start, item.end, i => {
      const ch = source[i]!
      if (OPENERS.has(ch)) depth++
      else if (CLOSERS.has(ch)) depth--
      else if (ch === ':' && depth === 0) return 'stop'
    })
    if (colon === undefined) continue
    let keyEnd = colon
    while (keyEnd > item.start && /\s/.test(source[keyEnd - 1]!)) keyEnd--
    const keyRange = { start: item.start, end: keyEnd }
    const keyText = source.slice(keyRange.start, keyRange.end)
    const key = /^[A-Za-z_$][\w$]*$/.test(keyText) ? keyText : plainStringAt(source, keyRange)
    if (key === undefined) continue
    let valueStart = colon + 1
    while (valueStart < item.end && /\s/.test(source[valueStart]!)) valueStart++
    if (valueStart < item.end) out.push({ key, value: { start: valueStart, end: item.end } })
  }
  return out
}

/** The items of the array literal that spans exactly `range`, in order, or
 * undefined when `range` is not one array literal. */
export function arrayLiteralItems(
  source: string,
  range: { start: number; end: number },
): Array<{ start: number; end: number }> | undefined {
  if (source[range.start] !== '[' || closingOf(source, range.start) !== range.end - 1) return undefined
  return callArguments(source, { start: range.start, open: range.start, end: range.end })
}

/** A code character after which a line break does not end a statement. */
const CONTINUES_AFTER = /^[.,([{=+\-*/%&|^!?:<>~]$/

/**
 * The statement that holds `at`: where it starts, and the opening bracket
 * of the block or bracket around it (`open`, -1 at the top of the file). A
 * statement starts after a `;`, after an opening bracket, after a closing
 * brace, or after a line break that ends a line the way generated code
 * ends one: not after an operator, a dot or a comma, and not before a
 * line that starts with a dot. Used to read the locator a call is made on
 * (`page.getByLabel('Days').fill(...)` names its field) and to tell a
 * call at the top of a test's body from one nested in a step.
 */
export function statementAt(source: string, at: number): { start: number; open: number } {
  const frames: Array<{ open: number; start: number }> = [{ open: -1, start: 0 }]
  let lastCode = ''
  let expected = 0
  // A line break at `nl` ends the statement unless the line goes on.
  const lineBreak = (nl: number) => {
    const next = source.slice(nl + 1).match(/^\s*(\S)/)?.[1] ?? ''
    if (lastCode !== '' && !CONTINUES_AFTER.test(lastCode) && !/^[.?)\]}]$/.test(next)) frames[frames.length - 1]!.start = nl + 1
  }
  walkCode(source, 0, at, i => {
    // `walkCode` skipped what lies between: a string or regex is a value,
    // and a line comment ends with the line break it swallowed.
    if (i > expected) {
      if (source.startsWith('//', expected)) lineBreak(i - 1)
      else if (!source.startsWith('/*', expected)) lastCode = '"'
    }
    expected = i + 1
    const ch = source[i]!
    const top = frames[frames.length - 1]!
    if (ch === '\n') {
      lineBreak(i)
      return
    }
    if (/\s/.test(ch)) return
    lastCode = ch
    if (ch === ';') top.start = i + 1
    else if (OPENERS.has(ch)) frames.push({ open: i, start: i + 1 })
    else if (CLOSERS.has(ch)) {
      if (frames.length > 1) frames.pop()
      if (ch === '}') frames[frames.length - 1]!.start = i + 1
    }
  })
  return frames[frames.length - 1]!
}

/** The index of the bracket that closes the `(`, `[` or `{` opening at
 * `open`, counting every kind of bracket, or undefined when the source
 * ends first. */
export function closingOf(source: string, open: number): number | undefined {
  let depth = 0
  return walkCode(source, open, source.length, i => {
    const ch = source[i]!
    if (OPENERS.has(ch)) depth++
    else if (CLOSERS.has(ch) && --depth === 0) return 'stop'
  })
}

const OPENERS: ReadonlySet<string> = new Set(['(', '[', '{'])
const CLOSERS: ReadonlySet<string> = new Set([')', ']', '}'])

/**
 * `source` with each of `ranges` blanked to one marker, so two versions of
 * a spec can be compared everywhere except inside those ranges. Ranges may
 * be given in any order; one inside another counts once.
 */
export function outsideRanges(source: string, ranges: ReadonlyArray<{ start: number; end: number }>): string {
  const sorted = [...ranges].sort((a, b) => a.start - b.start)
  let out = ''
  let at = 0
  for (const r of sorted) {
    if (r.end <= at) continue
    out += source.slice(at, Math.max(at, r.start)) + '\u0000'
    at = Math.max(at, r.end)
  }
  return out + source.slice(at)
}

/**
 * Walk the code of `source` from `start` to `end`, skipping comments,
 * strings, template literals and regex literals, so nothing inside one is
 * ever seen. `visit` gets each code character's index and returns nothing
 * to go on, the index to go on from (past a call it read, which then
 * counts as a value), or `'stop'`. The one scan loop every reader of a
 * spec's structure uses. Returns the index `visit` stopped at, or
 * undefined when the walk reached `end`.
 */
export function walkCode(source: string, start: number, end: number, visit: (i: number) => number | 'stop' | void): number | undefined {
  let i = start
  let prev = ''
  while (i < end) {
    const skipped = skipNonCode(source, i, prev)
    if (skipped) {
      i = skipped.next
      prev = skipped.prev ?? prev
      continue
    }
    const next = visit(i)
    if (next === 'stop') return i
    if (typeof next === 'number') {
      i = next
      prev = ')'
      continue
    }
    if (!/\s/.test(source[i]!)) prev = nextPrev(prev, source, i)
    i++
  }
  return undefined
}

/** `code` with every comment turned into spaces of the same length, so a
 * position in it is the same position in `code`. Strings, templates and
 * regex literals are kept as they are. */
export function withoutComments(code: string): string {
  let out = ''
  let i = 0
  let prev = ''
  while (i < code.length) {
    const skipped = skipNonCode(code, i, prev)
    if (skipped) {
      const isComment = code[i] === '/' && (code[i + 1] === '/' || code[i + 1] === '*')
      out += isComment ? code.slice(i, skipped.next).replace(/[^\n]/g, ' ') : code.slice(i, skipped.next)
      i = skipped.next
      prev = skipped.prev ?? prev
      continue
    }
    if (!/\s/.test(code[i]!)) prev = nextPrev(prev, code, i)
    out += code[i]
    i++
  }
  return out
}

/** `code` with every comment and literal turned into spaces of the same
 * length: what is left is its names and marks, each where it was. */
function codeOnly(code: string): string {
  let out = ''
  let i = 0
  let prev = ''
  while (i < code.length) {
    const skipped = skipNonCode(code, i, prev)
    if (skipped) {
      out += code.slice(i, skipped.next).replace(/[^\n]/g, ' ')
      i = skipped.next
      prev = skipped.prev ?? prev
      continue
    }
    if (!/\s/.test(code[i]!)) prev = nextPrev(prev, code, i)
    out += code[i]
    i++
  }
  return out
}

/** Where the value that starts at `from` ends: at a `;`, a comma or a
 * closing bracket outside its own brackets, or at a line break that ends a
 * statement the way generated code ends one (see `statementAt`). `source`
 * has its comments blanked. */
function valueEnd(source: string, from: number): number {
  let depth = 0
  let last = ''
  let expected = from
  const end = walkCode(source, from, source.length, i => {
    // A literal the walk went past is a value.
    if (i > expected) last = '"'
    expected = i + 1
    const ch = source[i]!
    if (OPENERS.has(ch)) depth++
    else if (CLOSERS.has(ch) && depth-- === 0) return 'stop'
    else if (depth === 0 && (ch === ';' || ch === ',')) return 'stop'
    else if (depth === 0 && ch === '\n' && last !== '' && !CONTINUES_AFTER.test(last)) {
      const next = /\S/.exec(source.slice(i))?.[0] ?? ''
      if (!/[.?:+)\]}]/.test(next)) return 'stop'
    }
    if (!/\s/.test(ch)) last = ch
  })
  return end ?? source.length
}

/**
 * A reader of what a piece of code says, names included: given a range, the
 * range itself and then the value of each name in it that the file declares
 * (`const SEARCH = /.../`), and of each name in those. A test that keeps a
 * pattern in a name still checks that pattern.
 *
 * A name stands for the last declaration before it whose block it is in, or
 * one at the top of the file, wherever that is. `URLS.search` is that one
 * property when `URLS` is an object. A function's parameter and a
 * destructured name are not followed. Each name is followed once, so two
 * that name each other end.
 */
export function followNames(source: string): (range: { start: number; end: number }) => Array<{ start: number; end: number }> {
  const names = codeOnly(source)
  const commentless = withoutComments(source)
  const declared = [...names.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=(?![=>])/g)].map(m => {
    const from = m.index + m[0].length
    const { open } = statementAt(source, m.index)
    return { name: m[1]!, at: m.index, open, until: open < 0 ? source.length : closingOf(source, open) ?? source.length, from }
  })
  return range => {
    const out = [range]
    const seen = new Set<number>()
    const follow = (name: string, property: string | undefined, at: number) => {
      const found = declared.filter(d => d.name === name && at < d.until && (d.open < 0 || d.at < at)).pop()
      if (!found || seen.has(found.at)) return
      seen.add(found.at)
      let start = found.from
      while (/\s/.test(source[start] ?? '')) start++
      let end = valueEnd(commentless, start)
      while (end > start && /\s/.test(source[end - 1]!)) end--
      const value = { start, end }
      const properties = property !== undefined ? objectLiteralProperties(source, value) : undefined
      const part = properties ? properties.find(p => p.key === property)?.value : value
      if (part) out.push(part)
    }
    for (let i = 0; i < out.length; i++) {
      const { start, end } = out[i]!
      for (const m of names.slice(start, end).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g)) {
        const isKey = /[{,]\s*$/.test(names.slice(start, start + m.index)) && /^\s*:/.test(names.slice(start + m.index + m[1]!.length))
        if (!isKey) follow(m[1]!, m[2], start + m.index)
      }
      for (const literal of literalRanges(source, start, end)) {
        if (literal.kind !== 'template') continue
        for (const m of source.slice(literal.start, literal.end).matchAll(/\$\{\s*([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g)) {
          follow(m[1]!, m[2], literal.start + m.index)
        }
      }
    }
    return out
  }
}

/** One string, template or regex literal, its quotes or slashes and a
 * regex's flags included. */
export interface LiteralRange {
  start: number
  end: number
  kind: 'string' | 'template' | 'regex'
}

/** Every literal between `start` and `end`, in order, for a reader of the
 * text that `walkCode` skips. `start` must be where a value may begin. */
export function literalRanges(source: string, start: number, end: number): LiteralRange[] {
  const out: LiteralRange[] = []
  let i = start
  let prev = ''
  while (i < end) {
    const skipped = skipNonCode(source, i, prev)
    if (!skipped) {
      if (!/\s/.test(source[i]!)) prev = nextPrev(prev, source, i)
      i++
      continue
    }
    const ch = source[i]
    // A comment leaves the code token before it as it was.
    if (skipped.prev) out.push({ start: i, end: skipped.next, kind: ch === '`' ? 'template' : ch === '/' ? 'regex' : 'string' })
    prev = skipped.prev ?? prev
    i = skipped.next
  }
  return out
}

/** A character after which `/` opens a regex rather than dividing. */
const REGEX_AFTER_MARK = /^[(,=:[!&|?{};~+\-*%<>^]$/

/** The words after which `/` opens a regex: each comes before a value. */
const REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
])

/** Whether a `/` after the code token `prev` opens a regex. */
function regexMayStart(prev: string): boolean {
  return prev === '' || REGEX_AFTER_MARK.test(prev) || REGEX_AFTER_WORD.has(prev)
}

/** The last code token once the character at `i` is read: a word grows
 * while its letters run on, and any other character stands alone. */
export function nextPrev(prev: string, source: string, i: number): string {
  const ch = source[i]!
  return /[\w$]/.test(ch) && /[\w$]/.test(source[i - 1] ?? '') && /[\w$]$/.test(prev) ? prev + ch : ch
}

/**
 * Where a comment, string, template or regex literal opening at `i` ends,
 * and what to count as the last code character after it: unchanged after a
 * comment, a value after a string or a regex, so a `/` after it divides.
 * Undefined when none opens at `i`. `prev` is the last code token before
 * `i` (`nextPrev`).
 */
export function skipNonCode(source: string, i: number, prev: string): { next: number; prev?: string } | undefined {
  const ch = source[i]
  const next = source[i + 1]
  if (ch === '/' && next === '/') {
    const nl = source.indexOf('\n', i)
    return { next: nl < 0 ? source.length : nl + 1 }
  }
  if (ch === '/' && next === '*') {
    const close = source.indexOf('*/', i + 2)
    return { next: close < 0 ? source.length : close + 2 }
  }
  if (ch === "'" || ch === '"' || ch === '`') return { next: skipString(source, i), prev: '"' }
  if (ch === '/' && regexMayStart(prev)) {
    const end = skipRegex(source, i)
    return end === undefined ? undefined : { next: end, prev: '"' }
  }
  return undefined
}

/** Index just past the regex literal opening at `at`, flags included, or
 * undefined when the line ends first: then the `/` was a division. */
function skipRegex(source: string, at: number): number | undefined {
  let i = at + 1
  let inClass = false
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\n') return undefined
    if (ch === '\\') { i += 2; continue }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      i++
      while (i < source.length && /[a-z]/i.test(source[i]!)) i++
      return i
    }
    i++
  }
  return undefined
}

/** Index just past the string literal opening at `at`. Unterminated
 * strings run to the end of the source. */
export function skipString(source: string, at: number): number {
  const quote = source[at]
  let i = at + 1
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') { i += 2; continue }
    if (ch === quote) return i + 1
    if (ch === '\n' && quote !== '`') return i + 1
    i++
  }
  return source.length
}
