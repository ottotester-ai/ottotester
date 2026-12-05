/**
 * URL hygiene for generated Playwright test scripts.
 *
 * Strips transient query parameters from `page.goto('LITERAL')` and
 * `expect(page).toHaveURL('LITERAL')` calls. The planner's exploration
 * browser sometimes records URLs that carry analytics linker params
 * (`_gl`, `_ga`, `utm_*`, `gclid`, ...) or timestamp-shaped cache
 * busters. These params are session-bound or volatile; baking them
 * into a generated spec ships stale state into every replay.
 *
 * Scope (v1): single- and double-quoted string literals only. Template
 * literals (`` page.goto(`...`) ``) and regex matchers
 * (`page.waitForURL(/.../)`) are out of scope — interpolation is too
 * risky to rewrite blindly, and regex is intentional.
 *
 * Also home to {@link alignFirstGoto}, the other rewrite of a goto's
 * URL literal: it makes the first goto open the page the plan starts on.
 * It lives here because it reuses this file's URL cleanup, and the two
 * must agree on what a clean URL is.
 *
 * And to {@link relativizeAppAddresses}, which saves a test's addresses
 * under the app's address as `appUrl('<path>')`, so the run supplies the
 * address. Unlike the cleanup above, it does read template strings, but
 * only the text before the first `${`, which nothing filled in later can
 * change, and regexes, whose address it takes out the same way. The
 * exclusions above still hold for the cleanup. {@link findAppAddressChecks}
 * finds what it must leave in a check on the page's address.
 */
import type { IMcpStep } from '@server/db/models/mcpStep.js'
import { appAddressPrefixLength, holdsAppAddress, joinAppAddress, pathsToAddresses, PROSE_URL } from '@server/domain/testCases/appAddress.js'
import { callArguments, followNames, literalRanges, methodCallRanges, nextPrev, skipNonCode, skipString, testBodyRange, walkCode } from './specScanner.js'
import { patternTokens, regexAt, spansAlternatives, tokensAt, urlCheckArguments, waysToRead, type Token } from './urlChecks.js'

/** Analytics / marketing param names that are always transient. */
const ANALYTICS_PARAMS = new Set<string>([
  '_gl', '_ga', '_gid',
  'gclid', 'fbclid', 'msclkid', 'yclid',
  'mc_cid', 'mc_eid',
])

/** Param-name prefixes that are always transient. */
const ANALYTICS_PREFIXES: readonly string[] = ['utm_']

/**
 * Cache-buster param names. Stripped only when the value looks like a
 * timestamp or a short random token — bare numeric pagination
 * (`?page=2`) is not in this list and is left alone.
 */
const CACHE_BUSTER_PARAMS = new Set<string>([
  '_', 'cb', 't', 'ts', 'nocache',
])

/** Synthetic base for parsing relative URLs. Anything unique works. */
const RELATIVE_URL_BASE = 'https://ottotester-relative.invalid'

/**
 * Decide whether a `(name, value)` query parameter is transient and
 * should be stripped. Conservative — bias to keeping the param.
 */
function isTransientParam(name: string, value: string): boolean {
  if (ANALYTICS_PARAMS.has(name)) return true
  if (ANALYTICS_PREFIXES.some(prefix => name.startsWith(prefix))) return true
  if (CACHE_BUSTER_PARAMS.has(name)) {
    // Numeric timestamp: 10+ digits (10 ≈ 2001+, 13 = millisecond Unix).
    if (/^\d{10,}$/.test(value)) return true
    // Short random token: mixed-case alphanumeric, 4–12 chars. Mixed
    // case is the heuristic for "this looks random, not meaningful".
    if (/^[A-Za-z0-9]{4,12}$/.test(value) && /[A-Z]/.test(value) && /[a-z]/.test(value)) return true
  }
  return false
}

export interface SanitizeUrlResult {
  /** URL with transient params removed. Equals the input when no change. */
  cleaned: string
  /** Names of stripped params, in original order. Empty when no change. */
  stripped: string[]
}

/**
 * Sanitize a single URL string. Pure — no side effects, no logging.
 *
 * If parsing fails the input is returned unchanged with an empty
 * `stripped` list — better to leave an unusual URL alone than corrupt
 * it. Relative URLs (e.g. `/login?utm_source=x`) are supported via a
 * synthetic base; the relative shape is preserved in the output.
 */
export function sanitizeUrl(url: string): SanitizeUrlResult {
  let parsed: URL | null = null
  let isRelative = false
  try {
    parsed = new URL(url)
  } catch {
    try {
      parsed = new URL(url, RELATIVE_URL_BASE)
      isRelative = true
    } catch {
      return { cleaned: url, stripped: [] }
    }
  }

  const stripped: string[] = []
  const keepers: Array<[string, string]> = []
  for (const [name, value] of parsed.searchParams.entries()) {
    if (isTransientParam(name, value)) stripped.push(name)
    else keepers.push([name, value])
  }
  if (stripped.length === 0) return { cleaned: url, stripped: [] }

  const remaining = new URLSearchParams(keepers).toString()
  let out = isRelative ? parsed.pathname : `${parsed.origin}${parsed.pathname}`
  if (remaining) out += '?' + remaining
  if (parsed.hash) out += parsed.hash
  return { cleaned: out, stripped }
}

export interface SanitizeSourceEvent {
  /** The matched call expression text (e.g. `page.goto`). */
  call: string
  /** Original URL literal (without surrounding quotes). */
  original: string
  /** Cleaned URL literal (without surrounding quotes). */
  cleaned: string
  /** Names of stripped params. */
  stripped: string[]
}

export interface SanitizeSourceResult {
  source: string
  events: SanitizeSourceEvent[]
}

/**
 * Match `page.goto('...')` or `expect(page).toHaveURL('...')`. Captures:
 *   1. callExpr — `page.goto` or `expect(page).toHaveURL`
 *   2. openParen — opening `(` plus surrounding whitespace
 *   3. quote — `'` or `"`
 *   4. url — characters inside the quotes (no nested quotes / templates)
 * Closing quote is enforced via backreference. Closing `)` of the call
 * is intentionally NOT consumed — preserved verbatim.
 */
const GOTO_OR_TOHAVE_URL = /(page\.goto|expect\s*\(\s*page\s*\)\s*\.toHaveURL)(\s*\(\s*)(['"])([^'"]+)\3/g

/**
 * Sanitize `page.goto('LITERAL')` and `expect(page).toHaveURL('LITERAL')`
 * occurrences in a Playwright spec source. Single- and double-quoted
 * literals only; template literals (backticks) are skipped — see file
 * header.
 *
 * Returns the rewritten source and a list of strip events. When no
 * transient params are present, `source` equals the input and `events`
 * is empty.
 */
export function sanitizeGotoLiterals(source: string): SanitizeSourceResult {
  const events: SanitizeSourceEvent[] = []
  const next = source.replace(
    GOTO_OR_TOHAVE_URL,
    (full, callExpr: string, openParen: string, quote: string, urlLiteral: string) => {
      const result = sanitizeUrl(urlLiteral)
      if (result.stripped.length === 0) return full
      events.push({
        call: callExpr.replace(/\s+/g, ''),
        original: urlLiteral,
        cleaned: result.cleaned,
        stripped: result.stripped,
      })
      return `${callExpr}${openParen}${quote}${result.cleaned}${quote}`
    }
  )
  return { source: next, events }
}

/** Pull any absolute http(s) URLs out of a plan's steps, in step order.
 * Plan steps name pages in prose ("Navigate to https://app/login."), so
 * trailing sentence punctuation is trimmed off each match. A step saves a
 * page of the app by its path ("Navigate to /login."), so given the run's
 * address, each path is joined to it first. Shared by the generator's
 * sign-in pre-check and {@link planStartUrl}. */
export function extractUrlsFromSteps(steps: ReadonlyArray<IMcpStep> | undefined, runAddress?: string): string[] {
  if (!steps) return []
  const urls: string[] = []
  for (const s of steps) {
    const text = typeof s.perform === 'string' ? pathsToAddresses(s.perform, runAddress) : ''
    const found = text.match(PROSE_URL)
    if (found) urls.push(...found.map(u => u.replace(/[.,;:!?]+$/, '')))
  }
  return urls
}

/** The URL a plan's FIRST step names, if any, with a saved path joined to
 * the run's address. Only the first step counts: it is where the plan says
 * the test starts. A URL in a later step is a page the test moves to, not
 * its starting point. */
export function planStartUrl(steps: ReadonlyArray<IMcpStep> | undefined, runAddress?: string): string | undefined {
  if (!steps || steps.length === 0) return undefined
  return extractUrlsFromSteps([steps[0]], runAddress)[0]
}

export interface FirstGotoContext {
  /** The URL the plan's first step names. Absent when it names none. */
  planStartUrl?: string
  /** The run's address, which a relative goto and `appUrl` resolve
   * against. Trimmed here: a stored value with a stray leading space
   * exists, and Playwright trims it the same way. */
  baseUrl?: string
}

export interface FirstGotoResult {
  code: string
  changed: boolean
}

/**
 * Make the spec's first `page.goto` open the page the test is meant to
 * start on.
 *
 * Why this exists: the generator explores from the right page (its seed
 * spec opens the base URL) and can still write `page.goto('/')`. Playwright
 * resolves a goto the way a browser resolves a link, so `'/'` against
 * `https://site/basic/` opens `https://site/`, and every step after it runs
 * on a page the plan never named. Whether that happens used to depend on
 * which model wrote the script.
 *
 * The expected page is the plan's first-step URL. When the plan names
 * none, the only goto rewritten is one landing on the site root while the
 * base URL has a path; any other target may be a deliberate deep link,
 * and there is nothing to compare it with.
 *
 * Rules, each a decision rather than a convenience:
 *   - Only the first `page.goto(` inside the test's own body counts
 *     (`testBodyRange`). A hook's goto is never the test's opening page: a
 *     test that cleans up has its `test.afterEach` at the top of the file,
 *     and that hook's lookup opens the list the record is on. With no test
 *     body found, nothing changes. Comments and string contents are
 *     skipped. If the goto's argument is not a single quoted string or
 *     `appUrl` of one (a template literal, a variable, a concatenation),
 *     the check stops with no change, so a later navigation is never
 *     touched instead.
 *   - Both sides go through `sanitizeUrl` before comparing, so a tracking
 *     parameter never makes a match look like a mismatch. The linter's
 *     cleanup strips it afterwards.
 *   - A rewrite writes the full, cleaned URL over the whole argument, and
 *     `relativizeAppAddresses` then saves it as `appUrl` when it is under
 *     the app's address. A goto that already lands on the expected page is
 *     left exactly as written: full, relative or `appUrl`.
 *
 * Pure: string in, string out.
 */
export function alignFirstGoto(source: string, ctx: FirstGotoContext): FirstGotoResult {
  const unchanged: FirstGotoResult = { code: source, changed: false }
  const baseText = ctx.baseUrl?.trim()
  if (!baseText) return unchanged
  const base = tryParseUrl(baseText)
  if (!base) return unchanged

  const body = testBodyRange(source)
  if (!body) return unchanged
  const goto = findFirstGotoLiteral(source, body.start, body.end)
  if (!goto) return unchanged
  const written = goto.viaAppUrl ? joinAppAddress(goto.literal, base.href) : goto.literal
  const landed = written === undefined ? undefined : tryParseUrl(written, base.href)
  if (!landed) return unchanged

  let target: string | undefined
  if (ctx.planStartUrl) {
    const expected = sanitizeUrl(ctx.planStartUrl.trim()).cleaned
    const expectedParsed = tryParseUrl(expected)
    if (!expectedParsed) return unchanged
    if (normalized(landed.href) === expectedParsed.href) return unchanged
    target = expected
  } else {
    // Judge the cleaned address: `/?utm_source=x` is the root once the
    // linter strips the parameter, and must not slip past as a deep link.
    // A meaningful query (`/?page=2`) survives cleanup and is left alone.
    const cleanLanded = tryParseUrl(sanitizeUrl(landed.href).cleaned) ?? landed
    const landedOnRoot = cleanLanded.origin === base.origin && cleanLanded.pathname === '/' && !cleanLanded.search
    if (!landedOnRoot || base.pathname === '/') return unchanged
    target = sanitizeUrl(baseText).cleaned
  }

  // A URL holding the quote character or a backslash would need escaping;
  // decline rather than emit something that might not parse.
  if (target.includes(goto.quote) || target.includes('\\')) return unchanged
  const code = source.slice(0, goto.start) + goto.quote + target + goto.quote + source.slice(goto.end)
  return { code, changed: code !== source }
}

/** A URL's cleaned, canonical form, so two spellings of one page compare
 * equal. */
function normalized(url: string): string | undefined {
  return tryParseUrl(sanitizeUrl(url).cleaned)?.href
}

function tryParseUrl(url: string, base?: string): URL | undefined {
  try {
    return new URL(url, base)
  } catch {
    return undefined
  }
}

/**
 * Locate the first `page.goto(` call between `from` and `to` and return
 * its argument when that argument is one quoted string, or `appUrl` of
 * one (`viaAppUrl`). `literal` is the text between the quotes; `start` and
 * `end` bound the whole argument. Returns undefined when there is no call
 * or its argument is anything else.
 *
 * A small scanner rather than a regex, because a regex cannot tell a call
 * from the same text inside a comment or a string. Template literals are
 * skipped whole; a `${}` holding a backtick would confuse it, which no
 * generated spec does.
 */
function findFirstGotoLiteral(source: string, from = 0, to = source.length): { literal: string; quote: string; start: number; end: number; viaAppUrl: boolean } | undefined {
  const call = /page\.goto\s*\(\s*/y
  const appUrlCall = /appUrl\s*\(\s*/y
  let found: { literal: string; quote: string; start: number; end: number; viaAppUrl: boolean } | undefined
  // The first real goto call decides: one whose argument isn't a plain
  // literal gives no URL.
  walkCode(source, from, to, i => {
    call.lastIndex = i
    const m = /[\w$]/.test(source[i - 1] ?? '') ? null : call.exec(source)
    if (!m) return
    const argAt = i + m[0].length
    appUrlCall.lastIndex = argAt
    const wrapped = appUrlCall.exec(source)
    const quoteAt = wrapped ? argAt + wrapped[0].length : argAt
    const quote = source[quoteAt]
    if (quote !== "'" && quote !== '"') return 'stop'
    const close = skipString(source, quoteAt)
    const literal = source.slice(quoteAt + 1, close - 1)
    // An escape inside the literal means its source text is not the URL.
    if (literal.includes('\\') || source[close - 1] !== quote) return 'stop'
    let end = close
    if (wrapped) {
      const shut = /^\s*\)/.exec(source.slice(close))
      if (!shut) return 'stop'
      end = close + shut[0].length
    }
    if (!source.slice(end).match(/^\s*([),])/)) return 'stop'
    found = { literal, quote, start: argAt, end, viaAppUrl: Boolean(wrapped) }
    return 'stop'
  })
  return found
}

export interface RelativizeResult {
  code: string
  /** How many strings were rewritten. */
  count: number
}

/** Words after which a template string is a value, not a tagged template. */
const VALUE_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
])

/** The callees whose first argument is a title: a test, a group or a step.
 * A title is a name, not a page, and it must not change between runs. */
const TITLE_CALLEE = /(?:^|[^\w$.])(?:test|describe|it)(?:\.\w+)*\s*$/

/** `appUrl(`, so a full address a model wrote inside it is only trimmed. */
const APP_URL_CALLEE = /(?:^|[^\w$.])appUrl\s*$/

/**
 * Playwright methods whose function argument runs in the page, not in the
 * test, and which argument that is. Code there can't reach the test's
 * imports, so `appUrl` would fail with "appUrl is not defined". The other
 * arguments, which Playwright hands to that function, are evaluated in the
 * test and are rewritten as usual.
 */
export const PAGE_RUN_METHODS: ReadonlyArray<{ name: string; fnArg: number }> = [
  { name: 'evaluate', fnArg: 0 },
  { name: 'evaluateHandle', fnArg: 0 },
  { name: 'evaluateAll', fnArg: 0 },
  { name: '$eval', fnArg: 1 },
  { name: '$$eval', fnArg: 1 },
  { name: 'waitForFunction', fnArg: 0 },
  { name: 'addInitScript', fnArg: 0 },
]

/** Code written in place: a function (`() =>`, `x =>`, `async`,
 * `function`), a string or template string, or an object (`addInitScript`'s
 * `{ content }`). Anything else, a name or a call, points at code written
 * somewhere else. */
const WRITTEN_IN_PLACE = /^(?:async\b|function\b|\((?:[^()]|\([^()]*\))*\)\s*(?::[^=]*)?=>|[A-Za-z_$][\w$]*\s*=>|['"`{])/

/**
 * The text of every argument in `source` that runs in the page, or
 * undefined when one of them is not written in place: a function handed
 * over by name (`page.evaluate(probe)`) runs in the page too, but its body
 * is elsewhere, and following a name to where it is defined (another file, a
 * helper that builds it) can't be done safely here.
 */
function pageRunRanges(source: string): Array<{ start: number; end: number }> | undefined {
  const ranges: Array<{ start: number; end: number }> = []
  for (const { name, fnArg } of PAGE_RUN_METHODS) {
    for (const call of methodCallRanges(source, name)) {
      const arg = callArguments(source, call)[fnArg]
      if (!arg) continue
      if (!WRITTEN_IN_PLACE.test(source.slice(arg.start, arg.end))) return undefined
      ranges.push(arg)
    }
  }
  return ranges
}

/**
 * Save a test's addresses under the app's address as `appUrl('<path>')`:
 * `page.goto('https://site/basic/login')` becomes
 * `page.goto(appUrl('/login'))`. The run then supplies the address, so the
 * test opens the same page wherever it runs. `addresses` are the variant's
 * saved address and the run's: both give the same path, so a CI run on a
 * deployment saves nothing with the deployment's address in it, and an
 * older test still matches.
 *
 * It reads code, not text, with the same scanner the other rewrites use:
 * comments are never touched. Each rule:
 *   - A quoted string whose text starts with the address becomes
 *     `appUrl(<same quote><path><same quote>)`. The path is everything
 *     after the address, query and fragment included, exactly as written.
 *   - A template string is rewritten the same way when the address and the
 *     character after it sit before its first `${`. That part is plain text
 *     nothing filled in later can change. One whose address runs straight
 *     into a `${` is left alone, since what follows may not start a path.
 *   - A regex whose fixed text starts with the address, after a `^` if it
 *     has one, becomes `appUrl(/<the rest>/)`, its `^` and its flags kept:
 *     the same regex under the run's address (`tests/app.ts`). See
 *     `rewriteAddressPattern` for the ones left as written.
 *   - Left as written: object keys (`{ 'https://…': x }`), import paths, a
 *     tagged template, the title of a test, group or step, and code that
 *     runs in the page (`page.evaluate` and the like, `PAGE_RUN_METHODS`),
 *     which can't reach `appUrl`; a test passes the address in as an
 *     argument instead. Anything already inside `appUrl(` is only trimmed
 *     to its path.
 *   - A test that hands the page a function by name (`page.evaluate(probe)`)
 *     is left as written, whole: that function's body runs in the page, and
 *     where it is written can't be told safely. The test keeps working on
 *     the address it was written for.
 *
 * The import of `appUrl` is added by `ensureHelperImports`, afterwards.
 * Pure: string in, string out.
 */
export function relativizeAppAddresses(source: string, addresses: ReadonlyArray<string | undefined>): RelativizeResult {
  if (!addresses.some(a => a?.trim())) return { code: source, count: 0 }
  const inPage = pageRunRanges(source)
  if (!inPage) return { code: source, count: 0 }
  const edits: Array<{ start: number; end: number; text: string }> = []
  let prev = ''
  let prevAt = -1
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    const skipped = skipNonCode(source, i, prev)
    if (skipped) {
      // A comment leaves no token; a `/` that does is a regex.
      if (skipped.prev && !inPage.some(r => i >= r.start && i < r.end)) {
        const edit = ch === '/'
          ? rewriteAddressPattern(source, i, skipped.next, prev, prevAt, addresses)
          : rewriteAddressLiteral(source, i, skipped.next, prev, prevAt, addresses)
        if (edit) edits.push(edit)
      }
      if (skipped.prev) {
        prev = skipped.prev
        prevAt = skipped.next - 1
      }
      i = skipped.next
      continue
    }
    if (!/\s/.test(ch)) {
      prev = nextPrev(prev, source, i)
      prevAt = i
    }
    i++
  }
  let code = source
  for (const e of edits.reverse()) code = code.slice(0, e.start) + e.text + code.slice(e.end)
  return { code, count: edits.length }
}

/** The rewrite of the string or template string at `[start, end)`, or
 * undefined when it is left alone. `prev` is the code token before it and
 * `prevAt` that token's last character. */
function rewriteAddressLiteral(
  source: string,
  start: number,
  end: number,
  prev: string,
  prevAt: number,
  addresses: ReadonlyArray<string | undefined>,
): { start: number; end: number; text: string } | undefined {
  const quote = source[start]!
  if (end - start < 2 || source[end - 1] !== quote) return undefined
  const content = source.slice(start + 1, end - 1)

  let head = content
  if (quote === '`') {
    const hole = content.search(/(?<!\\)\$\{/)
    if (hole >= 0) head = content.slice(0, hole)
  }
  const length = appAddressPrefixLength(head, addresses)
  if (length === undefined) return undefined
  // The address must end inside the plain text, with its boundary there.
  if (head !== content && length === head.length) return undefined

  if (prev === 'from' || prev === 'import') return undefined
  if (quote === '`' && (prev === ')' || prev === ']' || (/^[\w$]+$/.test(prev) && !VALUE_WORDS.has(prev)))) return undefined
  if ((prev === '{' || prev === ',') && /^\s*:/.test(source.slice(end))) return undefined
  const path = quote + content.slice(length) + quote
  if (prev === '(') {
    const before = source.slice(0, prevAt)
    if (TITLE_CALLEE.test(before) || /(?:^|[^\w$.])import\s*$/.test(before)) return undefined
    if (APP_URL_CALLEE.test(before)) return { start, end, text: path }
  }
  return { start, end, text: `appUrl(${path})` }
}

/**
 * The rewrite of the regex at `[start, end)`, or undefined when it is left
 * as written. Its source is read in tokens (`patternTokens`), so an escaped
 * `\\/` or `\\.`, and a `.` a person wrote meaning itself, are the characters
 * they stand for, and the fixed text it starts with is compared as text.
 *
 * Only what can be said exactly is rewritten: the same regex, with the run's
 * address where the app's was. So it is left when the address isn't what the
 * regex starts with (no scheme, `https?:`, an address further in), when an
 * alternative spans the whole regex (`|` outside a group, where the address
 * is in one of them), and when what follows the address could go on with it
 * (`opensAtBoundary`).
 */
function rewriteAddressPattern(
  source: string,
  start: number,
  end: number,
  prev: string,
  prevAt: number,
  addresses: ReadonlyArray<string | undefined>,
): { start: number; end: number; text: string } | undefined {
  const { source: pattern, flags } = regexAt(source, { start, end })
  const tokens = patternTokens(pattern)
  const from = tokens[0]?.kind === 'gap' && tokens[0].ch === '^' ? 1 : 0
  if (spansAlternatives(tokens)) return undefined
  const text = fixedText(tokens.slice(from))[0]?.text ?? ''
  const length = tokens[from] && isFixed(tokens[from]) ? appAddressPrefixLength(text, addresses) : undefined
  if (length === undefined) return undefined
  const rest = tokens.slice(from + length)
  if (!opensAtBoundary(rest, pattern)) return undefined
  const kept = (from === 1 ? '^' : '') + (rest[0] ? pattern.slice(rest[0].at) : '')
  try {
    void new RegExp(kept, flags)
  } catch {
    return undefined
  }
  const literal = `/${kept || '(?:)'}/${flags}`
  return { start, end, text: prev === '(' && APP_URL_CALLEE.test(source.slice(0, prevAt)) ? literal : `appUrl(${literal})` }
}

const isFixed = (t: Token): boolean => t.kind === 'text' || t.kind === 'soft'

/** The runs of fixed text in `tokens`. */
function fixedText(tokens: ReadonlyArray<Token>): Array<{ text: string }> {
  const out: Array<{ text: string }> = []
  let run: { text: string } | undefined
  for (const t of tokens) {
    if (!isFixed(t)) {
      run = undefined
      continue
    }
    if (!run) out.push((run = { text: '' }))
    run.text += t.ch
  }
  return out
}

/** Whether the rest of a regex, right after the app's address, goes on where
 * an address has a boundary, in every way it can read: nothing more, the end
 * (`$`), a `/`, `?` or `#`, or a set of those. */
function opensAtBoundary(rest: ReadonlyArray<Token>, pattern: string): boolean {
  return waysToRead(rest).every(([next]) => !next
    || (next.kind === 'text' ? '/?#'.includes(next.ch) : /^(?:\$|\[(?:\\?[/?#])+\])$/.test(pattern.slice(next.at, next.end))))
}

/** A check on the page's address that holds the app's own address. */
export interface AppAddressCheck {
  /** The text or pattern that holds it, as written. */
  literal: string
  /** The check is that the address is NOT this. */
  negative: boolean
}

/**
 * Every check on the page's address, in a test body, that still holds the
 * app's own address (`holdsAppAddress`): what `relativizeAppAddresses` had
 * to leave. The test would pass at one address only, or, for a check of what
 * the address is NOT, pass at any other whatever the app does.
 *
 * Read by the write check and the healer's edit guard. Only checks on the
 * page's address: elsewhere, such as a link's `href`, an address may be what
 * the test is about. A name is followed to the value the file gives it, and
 * a pattern is read each way it can read (`waysToRead`), so an address split
 * over its groups is found too.
 */
export function findAppAddressChecks(code: string, addresses: ReadonlyArray<string | undefined>): AppAddressCheck[] {
  if (!addresses.some(a => a?.trim())) return []
  const read = followNames(code)
  const { plain, helper } = urlCheckArguments(code, read)
  const out: AppAddressCheck[] = []
  for (const arg of [...plain, ...helper.map(h => ({ ...h, negative: false }))]) {
    for (const range of read(arg)) {
      for (const literal of literalRanges(code, range.start, range.end)) {
        const holds = waysToRead(tokensAt(code, literal)).flatMap(fixedText).some(({ text }) => holdsAppAddress(text, addresses) || holdsAppAddress(decoded(text), addresses))
        if (holds) out.push({ literal: code.slice(literal.start, literal.end), negative: arg.negative })
      }
    }
  }
  return out
}

/** An address written inside another one's parameter is encoded. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** What a writer, or a healer, is told about one of them. */
export function describeAppAddressCheck(hit: AppAddressCheck): string {
  const shown = hit.literal.length > 120 ? `${hit.literal.slice(0, 120)}...` : hit.literal
  return `checks the page's address ${hit.negative ? 'is not' : 'against'} ${shown}, which holds this app's own address, so ${hit.negative ? 'it passes at any other address whatever the app does' : 'the test fails at any other address'}; `
    + `use a part of the path (/\\/search/), appUrl('/search') for a whole address, or appUrl(/\\/search/) for a part of one that must be this app's`
}
