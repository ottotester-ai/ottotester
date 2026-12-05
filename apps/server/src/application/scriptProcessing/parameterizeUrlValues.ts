/**
 * parameterizeUrlValues: a Test Data value written as fixed text in a check
 * on the page's address reads its field instead.
 *
 * A test that types `data.searchKeyword` and then checks
 * `toHaveURL(/\/search\?query=laptops/)` fails on a working page once the
 * keyword changes. Neither of the two rewrites beside this one can fix it.
 * The planned-value swap (`parameterizePlannedValues`) matches a value as a
 * whole quoted string, and the typed-value rewrite (`parameterizeTypedValues`)
 * looks where a test types or picks a value. Both leave an address alone,
 * because swapping text inside one would change its host, its path or half
 * a word. This one reads the address's parts: a parameter whose decoded
 * value is a field's value, and a whole path segment that is.
 *
 * ## What becomes what
 *
 * A check on a parameter becomes one `expectUrl` call (`tests/app.ts`),
 * which compares the parameter decoded, so it doesn't matter whether the
 * app writes `+` or `%20` for a space:
 *
 *   toHaveURL(/\/search\?query=laptops/)
 *     → expectUrl(page, { matches: /\/search\?/, params: { query: data.searchKeyword } })
 *   toHaveURL(appUrl('/search?query=laptops'))
 *     → expectUrl(page, { exactly: appUrl('/search'), params: { query: data.searchKeyword } })
 *   toHaveURL(appUrl('/employees/1042'))
 *     → expectUrl(page, { exactly: appUrl(`/employees/${encodeURIComponent(data.employeeId)}`) })
 *
 * One call, never a check on the page and another on the parameter: those
 * two pass on two different addresses. A regex given to `waitForURL` keeps
 * waiting for the page, and the next line checks both.
 *
 * ## What is left
 *
 * Only a statement that is the check and nothing else is changed, and only
 * when what it checks can be said exactly the same way (a regex must be
 * plain, `plainRegex`). Anything else that still holds a value is left for
 * the writer: `findUrlValueHardcodes` names it, and the write check refuses
 * it with the form to use. That one detector serves the rewrite's gate and
 * the healer's edit guard, so they can't disagree about what a hardcode is.
 *
 * A `.not` check is neither changed nor named, since no form says it. A path
 * segment the test also opens with `goto` is part of the app: with the
 * keyword "search", `/search?query=search` changes only the parameter.
 * Values under 2 characters, files and values a test hands on are skipped,
 * as the planned-value swap skips them.
 *
 * Only where `data` can be read: in the test body that reads it, after the
 * read (`dataScopes`).
 *
 * Layer: `application/scriptProcessing/`, pure, beside the other rewrites.
 */
import { isValidDataFieldKey } from '@server/db/models/plannedDataField.js'
import {
  callArguments,
  callRanges,
  closingOf,
  followNames,
  literalRanges,
  methodCallRanges,
  objectLiteralProperties,
  plainStringAt,
  statementAt,
  testBodyRanges,
  withoutComments,
  type CallRange,
} from './specScanner.js'
import { decodeParam, decodePath, helperParams, partsOf, patternTokens, regexAt, spansAlternatives, tokensAt, urlCheckArguments, type Reader, type UrlPart } from './urlChecks.js'

/** A field as this module reads it: a planned one, or one found while the
 * test was written. */
export interface UrlValueField {
  key: string
  value?: string
  kind?: string
  source?: string
  from?: unknown
}

// ── Fields and scope ──────────────────────────────────────────────────

/** The keys of the fields that hold each value. */
function keysByValueOf(fields: ReadonlyArray<UrlValueField>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const f of fields) {
    if (typeof f.value !== 'string' || f.value.trim().length < 2) continue
    if (f.kind === 'file' || f.source === 'handOn' || !isValidDataFieldKey(f.key)) continue
    const keys = out.get(f.value) ?? new Set<string>()
    keys.add(f.key)
    out.set(f.value, keys)
  }
  return out
}

const DATA_READ = /^[ \t]*const\s+data\s*=\s*await\s+readData\s*\(\s*(?:(['"`])([^'"`]*)\1)?/gm

/** The code where `data` can be read: from the line after its read to the
 * end of the block the read is in. A file can hold several tests, each with
 * its own data, so with the test's id only its own read counts; without
 * one, only a file with a single read is sure. */
function dataScopes(code: string, testCaseId: string | undefined): Array<{ start: number; end: number }> {
  const bodies = testBodyRanges(code)
  const reads = [...code.matchAll(DATA_READ)].filter(m => bodies.some(b => m.index > b.start && m.index < b.end))
  const own = testCaseId !== undefined ? reads.filter(m => m[2] === testCaseId) : reads.length === 1 ? reads : []
  return own.flatMap(m => {
    const lineEnd = code.indexOf('\n', m.index)
    const block = statementAt(code, m.index + m[0].indexOf('const')).open
    const end = block >= 0 ? closingOf(code, block) : undefined
    return lineEnd < 0 || end === undefined ? [] : [{ start: lineEnd, end }]
  })
}

/** The path segments the test opens with `goto`. They are the app's own,
 * whatever its data says. */
function openedSegments(code: string, read: Reader): Set<string> {
  const out = new Set<string>()
  for (const call of methodCallRanges(code, 'goto')) {
    const arg = callArguments(code, call)[0]
    if (!arg) continue
    for (const range of read(arg)) {
      for (const literal of literalRanges(code, range.start, range.end)) {
        for (const part of partsOf(tokensAt(code, literal))) if (part.param === undefined) out.add(part.value)
      }
    }
  }
  return out
}

// ── Detecting ─────────────────────────────────────────────────────────

/** A value of the test's data written as fixed text in a URL check. */
export interface UrlValueHardcode {
  /** The parameter that holds it. Absent for a segment of the path. */
  param?: string
  value: string
  /** The fields with this value. More than one means the test's data alone
   * can't say which it is. */
  keys: string[]
  /** One of them takes its value from a prerequisite test, so the value is
   * never shown. */
  fromPrerequisite: boolean
  /** Written as a whole quoted value in an `expectUrl` call. The planned
   * fields' quoted values are `findPlannedValueHardcodes`' to report. */
  quoted: boolean
}

/**
 * Every place a URL check in a test body still holds a value of the test's
 * data as fixed text: a parameter whose decoded value is a field's, or a
 * whole path segment that is and that the test doesn't open with `goto`.
 * Read by the write check and the healer's edit guard, and by the rewrite's
 * own tests as what it must leave empty.
 *
 * A name is followed to the value the file gives it, so a pattern kept in a
 * constant is seen. The rewrite leaves those: the constant may have other
 * uses, so the writer is asked to change it.
 */
export function findUrlValueHardcodes(code: string, fields: ReadonlyArray<UrlValueField>): UrlValueHardcode[] {
  const keysByValue = keysByValueOf(fields)
  if (keysByValue.size === 0) return []
  const read = followNames(code)
  const { plain, helper } = urlCheckArguments(code, read)
  if (plain.length === 0 && helper.length === 0) return []
  const opened = openedSegments(code, read)
  const fromPrerequisite = new Set(fields.filter(f => f.from).map(f => f.key))
  const out: UrlValueHardcode[] = []
  const add = (part: UrlPart, quoted: boolean) => {
    const keys = keysByValue.get(part.value)
    if (!keys || (part.param === undefined && opened.has(part.value))) return
    out.push({
      ...(part.param !== undefined ? { param: part.param } : {}),
      value: part.value,
      keys: [...keys],
      fromPrerequisite: [...keys].some(k => fromPrerequisite.has(k)),
      quoted,
    })
  }
  const readText = (range: { start: number; end: number }, skip: ReadonlyArray<{ start: number; end: number }> = []) => {
    for (const { start, end } of read(range)) {
      for (const literal of literalRanges(code, start, end)) {
        if (skip.some(s => literal.start >= s.start && literal.end <= s.end)) continue
        for (const part of partsOf(tokensAt(code, literal))) add(part, false)
      }
    }
  }
  for (const arg of plain) if (!arg.negative) readText(arg)
  for (const arg of helper) {
    const params = helperParams(code, arg)
    const values = params.map(p => ({ key: p.key, ranges: read(p.value) }))
    for (const { key, ranges } of values) {
      const text = plainStringAt(code, ranges[ranges.length - 1]!)
      if (text !== undefined) add({ param: key, value: text }, true)
    }
    readText(arg, values.flatMap(v => v.ranges))
  }
  return out
}

/** What a writer, or a healer, is told about one of them: the field, and
 * the form to use. Never the value a prerequisite test made, which can be
 * an id the app issued or a person's data. */
export function describeUrlValueHardcode(hit: UrlValueHardcode): string {
  const what = hit.fromPrerequisite ? 'a fixed value' : `the fixed value "${hit.value}"`
  const field = hit.keys.length > 1
    ? `which data fields ${hit.keys.map(k => `"${k}"`).join(' and ')} both have; check against the one it means`
    : `which is data field "${hit.keys[0]}"${hit.fromPrerequisite ? ', provided by a prerequisite test' : ''}`
  const read = `data.${hit.keys[0]}`
  return hit.param !== undefined
    ? `checks the URL parameter "${hit.param}" against ${what}, ${field}; use expectUrl(page, { params: { ${propertyName(hit.param)}: ${read} } }), `
      + 'with the rest of the address beside it as matches (a part of it) or exactly (all of it)'
    : `checks the path of the URL against ${what}, ${field}; use expectUrl(page, { exactly: appUrl(\`/.../\${encodeURIComponent(${read})}\`) }) for the whole address, `
      + `or expectUrl(page, { matches: new RegExp('/.../' + encodeURIComponent(${read})) }) for a part of it`
}

// ── Rewriting ─────────────────────────────────────────────────────────

const quoted = (text: string): string =>
  `'${text.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`

const propertyName = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quoted(name))

/** What a check says, in the helper's words: source text for each part. */
interface HelperCheck {
  matches?: string
  exactly?: string
  params?: Array<[name: string, source: string]>
}

function helperCall(page: string, check: HelperCheck, timeout: string | undefined): string {
  const parts = [
    ...(check.matches !== undefined ? [`matches: ${check.matches}`] : []),
    ...(check.exactly !== undefined ? [`exactly: ${check.exactly}`] : []),
    ...(check.params ? [`params: { ${check.params.map(([name, source]) => `${propertyName(name)}: ${source}`).join(', ')} }`] : []),
  ]
  return `await expectUrl(${page}, { ${parts.join(', ')} }${timeout !== undefined ? `, { timeout: ${timeout} }` : ''})`
}

/** A value more than one field has: the test's data can't say which. */
const SEVERAL = Symbol('several')

/** The key of the one field with a value, if any. */
type FieldOf = (value: string) => string | typeof SEVERAL | undefined

/** `pairs` as a helper call's params, each field's value read from its
 * field. Undefined when none is a field's, when one is held by several, or
 * when an object can't say them: a name twice, or names an object would
 * reorder. */
function paramsFrom(pairs: ReadonlyArray<[string, string]>, fieldOf: FieldOf): Array<[string, string]> | undefined {
  const out: Array<[string, string]> = []
  let read = false
  for (const [name, value] of pairs) {
    const key = fieldOf(value)
    if (key === SEVERAL || name === '' || out.some(([n]) => n === name)) return undefined
    if (key !== undefined) read = true
    out.push([name, key !== undefined ? `data.${key}` : quoted(value)])
  }
  if (!read || (out.length > 1 && out.some(([name]) => /^\d+$/.test(name)))) return undefined
  return out
}

/**
 * A plain regex over an address in two parts: everything up to the `\?`
 * (absent when the regex is only about parameters), and the parameters
 * after it. Plain means text, with `\?`, `&` or `[?&]` before a name, and
 * nothing, `\b`, `(&|$)` or `(?:&|$)` after the last value. Undefined for
 * any other regex, one with flags included: what it accepts can't be said
 * as exact values.
 */
function plainRegex(source: string, flags: string): { before?: string; pairs: Array<[string, string]> } | undefined {
  if (flags !== '') return undefined
  const body = source.replace(/(?:\\b|\(&\|\$\)|\(\?:&\|\$\))$/, '')
  const tokens = patternTokens(body)
  let from = tokens.findIndex(t => t.kind === 'either' || (t.kind === 'text' && t.ch === '?'))
  let before: string | undefined
  if (from > 0) {
    before = body.slice(0, tokens[from]!.end)
    // An alternative outside brackets would no longer be one once the
    // parameters are checked apart from it.
    if (spansAlternatives(tokens.slice(0, from))) return undefined
  }
  if (from < 0 && tokens[0]?.kind === 'text' && tokens[0].ch === '&') from = 0
  const list = tokens.slice(from + 1)
  if (list.length === 0 || list.some(t => t.kind !== 'text' || t.ch === '#' || t.ch === '?')) return undefined
  const pairs: Array<[string, string]> = []
  for (const pair of list.map(t => t.ch).join('').split('&')) {
    const at = pair.indexOf('=')
    if (at < 1 || pair.slice(0, at).includes('/')) return undefined
    pairs.push([decodeParam(pair.slice(0, at)), decodeParam(pair.slice(at + 1))])
  }
  return { ...(before !== undefined ? { before } : {}), pairs }
}

/** The static text of a template literal, safe between backticks. */
const templateText = (text: string): string => text.replace(/[`\\]|\$(?=\{)/g, '\\$&')

/**
 * A whole address that holds a field's value, as a helper call's `exactly`
 * and `params`. `text` is the address or, under `appUrl`, the path. When a
 * parameter holds a value, every parameter of that list moves to `params`,
 * so their order is kept; otherwise the query stays where it was. Undefined
 * when it holds none, or when it can't be said the same way.
 */
function wholeAddress(
  text: string,
  underAppUrl: boolean,
  fieldOf: FieldOf,
  opened: ReadonlySet<string>,
): HelperCheck | undefined {
  const hashAt = text.indexOf('#')
  const main = hashAt < 0 ? text : text.slice(0, hashAt)
  const hash = hashAt < 0 ? '' : text.slice(hashAt)
  const cut = (s: string): [string, string] => (s.includes('?') ? [s.slice(0, s.indexOf('?')), s.slice(s.indexOf('?'))] : [s, ''])
  const [path, query] = cut(main)
  const [hashPath, hashQuery] = cut(hash)
  const pairsOf = (s: string) => [...new URLSearchParams(s.slice(1))]
  const holds = (s: string) => pairsOf(s).some(([, value]) => fieldOf(value) !== undefined)
  const isRoute = /^#!?\//.test(hashPath)
  if (holds(query) && (holds(hashQuery) || isRoute)) return undefined
  if (holds(hashQuery) && !isRoute) return undefined

  const origin = /^[a-z][a-z\d+.-]*:\/\/[^/]*/i.exec(path)?.[0] ?? ''
  let swapped = false
  const segments: string[] = []
  for (const [i, segment] of path.slice(origin.length).split('/').entries()) {
    const value = decodePath(segment)
    const key = i === 0 || opened.has(value) ? undefined : fieldOf(value)
    if (key === SEVERAL) return undefined
    if (key !== undefined) swapped = true
    segments.push(key === undefined ? templateText(segment) : `\${encodeURIComponent(data.${key})}`)
  }

  const params = holds(query) ? paramsFrom(pairsOf(query), fieldOf) : holds(hashQuery) ? paramsFrom(pairsOf(hashQuery), fieldOf) : undefined
  if (!params && (!swapped || holds(query) || holds(hashQuery))) return undefined

  const keptQuery = holds(query) ? '' : query
  const keptHash = hashPath + (holds(hashQuery) ? '' : hashQuery)
  const literal = swapped
    ? `\`${templateText(origin)}${segments.join('/')}${templateText(keptQuery + keptHash)}\``
    : quoted(path + keptQuery + keptHash)
  return { exactly: underAppUrl ? `appUrl(${literal})` : literal, ...(params ? { params } : {}) }
}

/** The one argument of `appUrl(...)` when `arg` is that call and nothing
 * else. */
function appUrlArgument(code: string, arg: { start: number; end: number }): { start: number; end: number } | undefined {
  const call = /^appUrl\s*\(/.exec(code.slice(arg.start, arg.end))
  if (!call) return undefined
  const open = arg.start + call[0].length - 1
  if (closingOf(code, open) !== arg.end - 1) return undefined
  const args = callArguments(code, { start: arg.start, open, end: arg.end })
  return args.length === 1 ? args[0] : undefined
}

/**
 * Rewrite the URL checks of a test that hold a value of its data as fixed
 * text. `count` is how many values now read a field. Pure; the import of
 * the helper is `ensureHelperImports`', afterwards.
 */
export function parameterizeUrlValues(
  code: string,
  ctx: { fields: ReadonlyArray<UrlValueField>; testCaseId?: string },
): { code: string; count: number } {
  const unchanged = { code, count: 0 }
  if (!/\b(?:toHaveURL|waitForURL|expectUrl)\s*\(/.test(code)) return unchanged
  // A script with a helper of its own by this name means that one.
  if (/\b(?:function|const|let|var)\s+expectUrl\b/.test(code)) return unchanged
  const keysByValue = keysByValueOf(ctx.fields)
  const scopes = keysByValue.size > 0 ? dataScopes(code, ctx.testCaseId) : []
  if (scopes.length === 0) return unchanged
  const inScope = (r: { start: number; end: number }) => scopes.some(s => r.start >= s.start && r.end <= s.end)
  const fieldOf: FieldOf = value => {
    const keys = keysByValue.get(value)
    return keys ? (keys.size === 1 ? [...keys][0]! : SEVERAL) : undefined
  }
  const opened = openedSegments(code, followNames(code))
  const searchable = withoutComments(code)
  const edits: Array<{ start: number; end: number; text: string }> = []
  let count = 0
  const read = (check: HelperCheck) => {
    count += (check.params ?? []).filter(([, source]) => source.startsWith('data.')).length
      + (check.exactly?.split('encodeURIComponent(data.').length ?? 1) - 1
  }

  /** The statement a call ends, when it is nothing else: what `before` says,
   * the call, and the end of the statement. */
  const wholeStatement = (call: CallRange, before: RegExp): { start: number; page: string } | undefined => {
    if (!inScope(call)) return undefined
    const { start } = statementAt(code, call.start)
    const lead = before.exec(searchable.slice(start, call.start))
    if (!lead || !/^[ \t]*(?:;|\r?\n(?!\s*[.?,)\]])|\}|$)/.test(searchable.slice(call.end))) return undefined
    return { start: call.start - lead[0].trimStart().length, page: lead[1]! }
  }
  /** The `timeout` in a check's options, as it is written, or undefined
   * when there is none. `null` when the options can't be read, or, with
   * `alone`, say anything else too. */
  const timeoutOf = (arg: { start: number; end: number } | undefined, alone: boolean): string | undefined | null => {
    if (!arg) return undefined
    const timeout = objectLiteralProperties(code, arg)?.find(p => p.key === 'timeout')
    if (!timeout) return alone || code[arg.start] !== '{' ? null : undefined
    if (alone && callArguments(code, { start: arg.start, open: arg.start, end: arg.end }).length !== 1) return null
    return code.slice(timeout.value.start, timeout.value.end)
  }
  const regexArgument = (whole: { start: number; end: number }) => {
    // `appUrl(/.../)` is the regex under the run's address.
    const inside = appUrlArgument(code, whole)
    const arg = inside ?? whole
    const [literal, more] = literalRanges(code, arg.start, arg.end)
    if (!literal || more || literal.kind !== 'regex' || literal.start !== arg.start || literal.end !== arg.end) return undefined
    const { source, flags } = regexAt(code, literal)
    // A path segment in the part that is kept would stay fixed text.
    const plain = plainRegex(source, flags)
    if (!plain || (plain.before !== undefined && partsOf(patternTokens(plain.before)).some(p => fieldOf(p.value) !== undefined && !(p.param === undefined && opened.has(p.value))))) return undefined
    const params = paramsFrom(plain.pairs, fieldOf)
    if (!params) return undefined
    // With nothing but parameters, the address itself is still checked.
    if (inside) return { before: `appUrl(/${plain.before ?? '^'}/)`, params }
    return { before: plain.before !== undefined ? `/${plain.before}/` : undefined, params }
  }

  for (const call of methodCallRanges(code, 'toHaveURL')) {
    const statement = wholeStatement(call, /^\s*await\s+expect\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*$/)
    const [arg, options, more] = callArguments(code, call)
    if (!statement || !arg || more) continue
    const timeout = timeoutOf(options, true)
    if (timeout === null) continue
    const regex = regexArgument(arg)
    let check: HelperCheck | undefined
    if (regex) {
      check = { ...(regex.before !== undefined ? { matches: regex.before } : {}), params: regex.params }
    } else {
      const inside = appUrlArgument(code, arg)
      const text = plainStringAt(code, inside ?? arg)
      // A bare path opens under the site's root, not the app's address.
      if (text === undefined || (!inside && !/^[a-z][a-z\d+.-]*:\/\//i.test(text))) continue
      check = wholeAddress(text, inside !== undefined, fieldOf, opened)
    }
    if (!check) continue
    edits.push({ start: statement.start, end: call.end, text: helperCall(statement.page, check, timeout) })
    read(check)
  }

  for (const call of methodCallRanges(code, 'waitForURL')) {
    const statement = wholeStatement(call, /^\s*await\s+([A-Za-z_$][\w$]*)\s*$/)
    const [arg, options, more] = callArguments(code, call)
    if (!statement || !arg || more) continue
    const timeout = timeoutOf(options, false)
    if (timeout === null) continue
    const regex = regexArgument(arg)
    // Nothing before the parameter means nothing left to wait for.
    if (!regex?.before) continue
    const check: HelperCheck = { matches: regex.before, params: regex.params }
    edits.push({ start: arg.start, end: arg.end, text: regex.before })
    const semicolon = /^[ \t]*;/.exec(searchable.slice(call.end))
    const end = call.end + (semicolon?.[0].length ?? 0)
    // After a comment on the same line, which belongs to the wait.
    const rest = /^[^\r\n]*/.exec(code.slice(end))![0]
    const at = searchable.slice(end, end + rest.length).trim() === '' ? end + rest.length : end
    const lineStart = code.lastIndexOf('\n', statement.start) + 1
    const indent = /^[ \t]*/.exec(code.slice(lineStart))![0]
    const eol = code.includes('\r\n') ? '\r\n' : '\n'
    edits.push({ start: at, end: at, text: `${eol}${indent}${helperCall(statement.page, check, timeout)}${semicolon ? ';' : ''}` })
    read(check)
  }

  // A value quoted in a helper call that no planned field has: the
  // planned-value swap took the others before this ran.
  for (const call of callRanges(code, 'expectUrl')) {
    const arg = callArguments(code, call)[1]
    if (!arg || !inScope(call)) continue
    for (const { value } of helperParams(code, arg)) {
      const text = plainStringAt(code, value)
      const key = text !== undefined ? fieldOf(text) : undefined
      if (key === undefined || key === SEVERAL) continue
      edits.push({ start: value.start, end: value.end, text: `data.${key}` })
      count++
    }
  }

  if (edits.length === 0) return unchanged
  let out = code
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return { code: out, count }
}
