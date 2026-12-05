/**
 * urlChecks: reading the checks a script makes on the page's address, and
 * the addresses and patterns in them.
 *
 * The one reader of both, for everything that acts on a URL check: the
 * rewrite that puts a Test Data field in one (`parameterizeUrlValues`), the
 * detector of a data value left in one, which the write check and the
 * healer's edit guard read, and the planner's own check of a plan's URL
 * checks. Apart from that rewrite, so nothing imports reading from it.
 *
 * It reads an address or a regex in tokens, so a part is compared decoded,
 * and a `.` or `+` a person wrote meaning itself is told from one a regex
 * reads otherwise. Which calls check the address, and where each one's
 * address or pattern is, comes from the spec scanner, so a call in a comment
 * or a string doesn't count.
 *
 * Layer: `application/scriptProcessing/`, pure, beside the rewrites.
 */
import {
  callArguments,
  callRanges,
  closingOf,
  followNames,
  methodCallRanges,
  objectLiteralProperties,
  plainStringAt,
  testBodyRanges,
  type LiteralRange,
} from './specScanner.js'

// ── Reading an address or a pattern ───────────────────────────────────

/** One piece of an address or a pattern. `soft` is a `.` or `+` a person
 * wrote meaning itself, though a regex reads it otherwise. `either` is
 * `[?&]`. `gap` is anything whose text isn't fixed; what opens a group is
 * one, `(`, and what opens a look-around is another, `(?`. */
export interface Token {
  ch: string
  kind: 'text' | 'soft' | 'either' | 'gap'
  /** Where it sits in the source it was read from. */
  at: number
  end: number
}

function textTokens(text: string): Token[] {
  return [...text].map((ch, i) => ({ ch, kind: 'text', at: i, end: i + 1 }))
}

/** A regex's source in pieces. */
export function patternTokens(source: string): Token[] {
  const out: Token[] = []
  const push = (kind: Token['kind'], ch: string, at: number, end: number) => out.push({ ch, kind, at, end })
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1] ?? ''
    if (ch === '\\') {
      push(/[A-Za-z0-9]/.test(next) ? 'gap' : 'text', next, i, i + 2)
      i += 2
      continue
    }
    if (ch === '[') {
      let end = i + 1
      while (end < source.length && source[end] !== ']') end += source[end] === '\\' ? 2 : 1
      const set = source.slice(i + 1, end)
      const inside = set.replace(/\\/g, '')
      // A set of one character is that character.
      if (/^(?:[^\\^]|\\[^A-Za-z0-9])$/.test(set)) push('text', inside, i, end + 1)
      else push(inside === '?&' || inside === '&?' ? 'either' : 'gap', '', i, end + 1)
      i = end + 1
      continue
    }
    if (ch === '(') {
      const opener = /^\((?:\?(?:<[=!]|[=!]|[a-z-]*:|<[^>]*>))?/.exec(source.slice(i))![0]
      push('gap', /^\(\?<?[=!]/.test(opener) ? '(?' : '(', i, i + opener.length)
      i += opener.length
      continue
    }
    const last = out[out.length - 1]
    if (ch === '.') push(/[*+?{]/.test(next) ? 'gap' : 'soft', ch, i, i + 1)
    else if (ch === '+') push(last?.kind === 'text' && /[\p{L}\p{N}]/u.test(last.ch) ? 'soft' : 'gap', ch, i, i + 1)
    else push(/[()|^$*?{}]/.test(ch) ? 'gap' : 'text', ch, i, i + 1)
    i++
  }
  return out
}

const isGap = (t: Token | undefined, ...chars: string[]): boolean => t?.kind === 'gap' && chars.includes(t.ch)

/** How deep in groups each real alternative of a pattern is: each `|` the
 * pattern reads as "or", 0 outside every group. An escaped `\|` and a set
 * `[|]` are text, so they are none. The one reading behind both questions
 * below. */
function alternativeDepths(tokens: ReadonlyArray<Token>): number[] {
  const depths: number[] = []
  let depth = 0
  for (const t of tokens) {
    if (isGap(t, '(', '(?')) depth++
    else if (isGap(t, ')')) depth--
    else if (isGap(t, '|')) depths.push(depth)
  }
  return depths
}

/** Whether an alternative spans a whole pattern: a `|` outside every
 * group. What the rewrites need, which can't put a value in one branch. */
export function spansAlternatives(tokens: ReadonlyArray<Token>): boolean {
  return alternativeDepths(tokens).includes(0)
}

/** Whether a pattern has any real alternative, in a group or not, so it
 * matches more than one address. What the script check on a URL check
 * asks (`SCRIPT_CHECKS.urlRegexOr`). */
export function hasAnyAlternative(tokens: ReadonlyArray<Token>): boolean {
  return alternativeDepths(tokens).length > 0
}

/** The most ways one pattern is read in. */
const MOST_WAYS = 64

/**
 * The ways a pattern can read, each with its groups opened: once for each
 * alternative of a group, and once with and once without a group or a
 * character that may be left out. So text a group splits is read whole:
 * `(?:https:\/\/a\.b)\/c` is `https://a.b/c`. A look-around stays apart
 * from what is beside it, since it isn't in the same place. Past
 * `MOST_WAYS`, what is left is read in the pieces it was given in.
 */
export function waysToRead(tokens: ReadonlyArray<Token>): Token[][] {
  let i = 0
  const level = (inGroup: boolean): Token[][] => {
    const done: Token[][] = []
    let rows: Token[][] = [[]]
    while (i < tokens.length && !(inGroup && isGap(tokens[i], ')'))) {
      const start = i
      const t = tokens[i++]!
      if (isGap(t, '|')) {
        done.push(...rows)
        rows = [[]]
        continue
      }
      let each: Token[][] = [[t]]
      if (isGap(t, '(', '(?')) {
        const inner = level(true)
        const close = tokens.slice(i, ++i)
        each = t.ch === '(' ? inner : inner.map(row => [t, ...row, ...close])
      }
      if ((t.kind !== 'gap' || t.ch === '(') && isGap(tokens[i], '?', '*')) {
        const more = isGap(tokens[i], '*') ? [tokens[i]!] : []
        i++
        each = [...each.map(row => [...row, ...more]), []]
        if (isGap(tokens[i], '?')) i++
      }
      rows = rows.length * each.length > MOST_WAYS
        ? rows.map(row => [...row, ...tokens.slice(start, i)])
        : rows.flatMap(row => each.map(next => [...row, ...next]))
    }
    return [...done, ...rows]
  }
  return level(false)
}

/** A template's body in pieces, each `${...}` a gap. */
function templateTokens(body: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < body.length) {
    if (body.startsWith('${', i)) {
      const close = closingOf(body, i + 1)
      const end = close === undefined ? body.length : close + 1
      out.push({ ch: '', kind: 'gap', at: i, end })
      i = end
      continue
    }
    const escaped = body[i] === '\\'
    out.push({ ch: body[i + (escaped ? 1 : 0)] ?? '', kind: 'text', at: i, end: i + (escaped ? 2 : 1) })
    i += escaped ? 2 : 1
  }
  return out
}

/** One fixed part of an address, decoded: a parameter's value, or a whole
 * segment of its path when `param` is absent. */
export interface UrlPart {
  param?: string
  value: string
}

export function decodePath(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

export const decodeParam = (text: string): string => decodePath(text.replace(/\+/g, ' '))

/** The parameters and whole path segments written out in `tokens`. A host,
 * and a hash before any `?` in it, hold neither. */
export function partsOf(tokens: ReadonlyArray<Token>): UrlPart[] {
  const parts: UrlPart[] = []
  const fixed = (t: Token | undefined): t is Token => t?.kind === 'text' || t?.kind === 'soft'
  const is = (t: Token | undefined, chars: string) => t?.kind === 'text' && t.ch !== '' && chars.includes(t.ch)
  const region: Array<'path' | 'query' | 'hash'> = []
  let now: 'path' | 'query' | 'hash' = 'path'
  for (const t of tokens) {
    if (is(t, '#')) now = 'hash'
    else if (t.kind === 'either' || is(t, '?')) now = 'query'
    region.push(now)
  }
  tokens.forEach((t, i) => {
    if (is(t, '=') && region[i] !== 'hash') {
      let from = i
      while (fixed(tokens[from - 1]) && !is(tokens[from - 1], '?&#/=')) from--
      let to = i + 1
      while (fixed(tokens[to]) && !is(tokens[to], '&#')) to++
      if (from === i || is(tokens[from - 1], '#/=')) return
      const text = (a: number, b: number) => tokens.slice(a, b).map(x => x.ch).join('')
      parts.push({ param: decodeParam(text(from, i)), value: decodeParam(text(i + 1, to)) })
    }
    // A second slash opens the host, never a segment.
    if (is(t, '/') && region[i] === 'path' && !is(tokens[i - 1], '/')) {
      let to = i + 1
      while (fixed(tokens[to]) && region[to] === 'path' && !is(tokens[to], '/')) to++
      if (to > i + 1) parts.push({ value: decodePath(tokens.slice(i + 1, to).map(x => x.ch).join('')) })
    }
  })
  return parts
}

/** The parameters and path segments written out in a URL check of a plan:
 * `address` for a whole address, `pattern` for a part or a pattern, which a
 * person or a model may have written as a regex or as plain text. */
export function urlPartsOf(text: string, form: 'address' | 'pattern'): UrlPart[] {
  return partsOf(form === 'pattern' ? patternTokens(text) : textTokens(text))
}

// ── Reading a script ──────────────────────────────────────────────────

/** Reads a range, and the values of the names in it (`followNames`). */
export type Reader = ReturnType<typeof followNames>

/** A literal in pieces. Text given to `new RegExp` is a pattern. */
export function tokensAt(code: string, literal: LiteralRange): Token[] {
  if (literal.kind === 'regex') return patternTokens(regexAt(code, literal).source)
  const text = plainStringAt(code, literal)
  if (text === undefined) return templateTokens(code.slice(literal.start + 1, literal.end - 1))
  return /\bRegExp\s*\(\s*$/.test(code.slice(Math.max(0, literal.start - 30), literal.start)) ? patternTokens(text) : textTokens(text)
}

export function regexAt(code: string, literal: { start: number; end: number }): { source: string; flags: string } {
  const close = code.lastIndexOf('/', literal.end - 1)
  return { source: code.slice(literal.start + 1, close), flags: code.slice(close + 1, literal.end) }
}

/** The comparisons a check on `page.url()` is made with. */
// A chosen few of Playwright's value matchers (`OTHER_MATCHERS`), the ones
// that make sense on an address. A test checks each is one of them.
export const TEXT_MATCHERS: ReadonlySet<string> = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toMatch', 'toBeTruthy', 'toBeFalsy'])

/** What a check on the page's address is given. */
export interface UrlCheckArgument {
  start: number
  end: number
  /** The check is that the address is NOT this: under `.not`, or a
   * comparison that expects false. */
  negative: boolean
}

/** The arguments of every check on the page's address in a test body: what
 * `toHaveURL` and `waitForURL` are given, what a check on `page.url()`
 * compares, and what `expectUrl` is asked. One of what the address is NOT is
 * marked, since no form of the helper says it: a reader of values leaves it,
 * and a reader of addresses doesn't. */
export function urlCheckArguments(code: string, read: Reader): { plain: UrlCheckArgument[]; helper: Array<{ start: number; end: number }> } {
  const bodies = testBodyRanges(code)
  const inBody = (r: { start: number; end: number }) => bodies.some(b => r.start > b.start && r.end <= b.end)
  const plain: UrlCheckArgument[] = []
  for (const method of ['toHaveURL', 'waitForURL']) {
    for (const call of methodCallRanges(code, method)) {
      if (!inBody(call)) continue
      const arg = callArguments(code, call)[0]
      if (arg) plain.push({ ...arg, negative: /\.\s*not\s*$/.test(code.slice(0, call.start)) })
    }
  }
  for (const callee of ['expect', 'expect.soft', 'expect.poll']) {
    for (const call of callRanges(code, callee)) {
      const subject = callArguments(code, call)[0]
      // A request's or a response's address is not the page's.
      if (!subject || !inBody(call)) continue
      if (!read(subject).some(r => /\b[\w$]*page\s*\.\s*url\s*\(\s*\)/i.test(code.slice(r.start, r.end)))) continue
      const matcher = /^\s*(\.\s*not\s*)?\.\s*([A-Za-z]+)\s*\(/.exec(code.slice(call.end))
      if (!matcher || !TEXT_MATCHERS.has(matcher[2]!)) continue
      const open = call.end + matcher[0].length - 1
      const close = closingOf(code, open)
      if (close === undefined) continue
      const expected = callArguments(code, { start: call.end, open, end: close + 1 })[0]
      const negative = matcher[1] !== undefined || matcher[2] === 'toBeFalsy'
        || (expected !== undefined && code.slice(expected.start, expected.end) === 'false')
      plain.push({ ...subject, negative }, ...(expected ? [{ ...expected, negative }] : []))
    }
  }
  const helper = callRanges(code, 'expectUrl').filter(inBody).flatMap(call => callArguments(code, call)[1] ?? [])
  return { plain, helper }
}

/** The parameters an `expectUrl` call names, each with where its value is
 * written. */
export function helperParams(code: string, arg: { start: number; end: number }): Array<{ key: string; value: { start: number; end: number } }> {
  const params = objectLiteralProperties(code, arg)?.find(p => p.key === 'params')
  return params ? objectLiteralProperties(code, params.value) ?? [] : []
}
