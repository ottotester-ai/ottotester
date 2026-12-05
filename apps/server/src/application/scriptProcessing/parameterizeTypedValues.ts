/**
 * parameterizeTypedValues — a value a spec types as fixed text becomes a
 * Test Data field, so the test runs on any environment once its Test Data
 * is filled in for it.
 *
 * The planned-value swap (`parameterizePlannedValues`) only catches values
 * the plan already names, matched as text anywhere in the spec. A writer
 * that picks a value up from the page on its own, such as the admin's name
 * on one install or a date range, types it as quoted text, and nothing
 * catches it. This rewrite finds those values by where they sit (the value
 * argument of `fill`, `type`, `pressSequentially`, `selectOption`; see
 * `findTypedLiterals`), not by what they say:
 *
 * - A value equal to exactly one planned or Test Data value reads that
 *   field. Equal to two, it is left: there is no telling which one it
 *   meant, and the writer's retry names it.
 * - Any other value gets one new field, named after the field it is first
 *   typed into (`getByLabel('Employee Name')` gives `employeeName`), even
 *   when it is typed into two fields. Every pick or check of it then has
 *   exactly one field to read.
 * - The same value is swapped where the test picks or checks it: the
 *   `name` in `getByRole`, the text of `getByText`, a `hasText`, and the
 *   expected value of `toHaveText`, `toContainText`, `toHaveValue` and
 *   `toBe`. Never a URL, a title, a comment or any other string. A value
 *   under 2 characters is swapped only where it is typed: too short to
 *   tell it apart from an unrelated `'1'`.
 * - An empty or blank value is left: typing it clears a field. A sign-in
 *   value is never made a field. A `selectOption` list is left.
 *
 * Only inside the test body that reads the data, after the read, where
 * `data` exists. A spec without a read gets
 * `const data = await readData('<test id>')` after the first `goto` at the
 * top of its body, when the file holds one test; otherwise nothing changes.
 * What is left, the writer's check names in its one retry
 * (`findValuesOutsideTestData`).
 *
 * Returns the new fields so the caller saves them on the plan and adds
 * their columns; this module does no I/O.
 *
 * Layer: `application/scriptProcessing/`, beside the planned-value swap.
 * Kept apart from it because the two find values differently (by text
 * against the plan, by position in a call) and follow different rules
 * about what to leave.
 */
import { isValidDataFieldKey, type IPlannedDataField } from '@server/db/models/plannedDataField.js'
import {
  callArguments,
  methodCallRanges,
  objectLiteralProperties,
  plainStringAt,
  skipString,
  statementAt,
  testBodyRanges,
  walkCode,
} from './specScanner.js'
import { findTypedLiterals } from './validation.js'

export interface TypedValueContext {
  /** The test's own id, for a `readData` call the spec lacks. */
  testCaseId: string
  /** The test's planned fields, with any exploration values. */
  plannedDataFields?: ReadonlyArray<Pick<IPlannedDataField, 'key' | 'value' | 'source' | 'kind'>>
  /** The test's Test Data as it stands, by column name: its Set's first
   * row with column defaults filled in. */
  testDataValues?: Readonly<Record<string, string>>
  /** Saved sign-in values, which never become Test Data. */
  secretValues?: ReadonlyArray<string>
}

export interface TypedValueResult {
  code: string
  /** New fields, one per value that had none, each a typed-in `fill`
   * field holding the value the spec typed. */
  added: IPlannedDataField[]
  /** Literals turned into `data.<key>`, typed and elsewhere. */
  swapped: number
}

/** The `data` read a generated spec makes, at the start of a line, so a
 * commented-out one doesn't count (same rule as the planned-value swap). */
const DATA_READ = /^[ \t]*const\s+data\s*=\s*await\s+readData\s*\(/m

/** Words that name a kind of control rather than a field. */
const CONTROL_WORDS = new Set(['input', 'field', 'box', 'textbox', 'textarea', 'locator', 'el', 'element', 'select', 'dropdown', 'combobox', 'searchbox'])

/** Names a locator variable can have that say nothing about the field. */
const GENERIC_ROOTS = new Set(['page', 'frame', 'keyboard', 'locator', 'this', 'await', 'context', 'popup', 'dialog'])

/** Checks that compare the page against a value. */
const CHECK_METHODS = ['toHaveText', 'toContainText', 'toHaveValue', 'toBe'] as const

export function parameterizeTypedValues(code: string, ctx: TypedValueContext): TypedValueResult {
  const unchanged: TypedValueResult = { code, added: [], swapped: 0 }
  const secrets = new Set(ctx.secretValues ?? [])

  // Where `data` can be read: after its read, inside the test body that
  // makes it. Or, for a spec with one test and no read, after the read
  // this adds.
  const bodies = testBodyRanges(code)
  let scope: { from: number; to: number } | undefined
  let insertion: { at: number; text: string } | undefined
  const read = DATA_READ.exec(code)
  if (read) {
    const body = bodies.find(b => read.index > b.start && read.index < b.end)
    if (!body) return unchanged
    const lineEnd = code.indexOf('\n', read.index)
    scope = { from: lineEnd < 0 ? code.length : lineEnd, to: body.end }
  } else {
    if (bodies.length !== 1 || /\b(?:const|let|var)\s+data\b/.test(code)) return unchanged
    insertion = readInsertion(code, bodies[0]!, ctx.testCaseId)
    if (!insertion) return unchanged
    scope = { from: insertion.at, to: bodies[0]!.end }
  }
  const inScope = (r: { start: number; end: number }) => r.start >= scope!.from && r.end <= scope!.to

  const typed = findTypedLiterals(code).filter(l =>
    l.form !== 'listItem' && inScope(l) && l.value.trim() !== '' && !secrets.has(l.value))
  if (typed.length === 0) return unchanged

  // Which fields already hold each value. Values handed on are read off
  // the page and files are paths, so neither is a value anyone types.
  const keysByValue = new Map<string, Set<string>>()
  const usedKeys = new Set<string>()
  const know = (value: string | undefined, key: string) => {
    usedKeys.add(key)
    if (value === undefined || value.trim() === '' || !isValidDataFieldKey(key)) return
    const keys = keysByValue.get(value) ?? new Set<string>()
    keys.add(key)
    keysByValue.set(value, keys)
  }
  for (const f of ctx.plannedDataFields ?? []) {
    if (f.source === 'handOn' || f.kind === 'file') usedKeys.add(f.key)
    else know(f.value, f.key)
  }
  for (const [column, value] of Object.entries(ctx.testDataValues ?? {})) know(value, column)

  const keyOf = new Map<string, string>()
  const added: IPlannedDataField[] = []
  for (const l of typed) {
    if (keyOf.has(l.value)) continue
    const known = keysByValue.get(l.value)
    if (known && known.size > 1) continue
    if (known) {
      keyOf.set(l.value, [...known][0]!)
      continue
    }
    const key = freeKey(l.selector ?? fieldNameFor(code, l.callStart), usedKeys)
    usedKeys.add(key)
    keyOf.set(l.value, key)
    added.push({ key, value: l.value, source: 'fill' })
  }
  if (keyOf.size === 0) return unchanged

  const edits: Array<{ start: number; end: number; text: string }> = []
  for (const l of typed) {
    const key = keyOf.get(l.value)
    if (key) edits.push({ start: l.start, end: l.end, text: `data.${key}` })
  }
  for (const r of pickAndCheckLiterals(code)) {
    if (!inScope(r) || r.value.trim().length < 2) continue
    const key = keyOf.get(r.value)
    if (key && !edits.some(e => e.start === r.start)) edits.push({ start: r.start, end: r.end, text: `data.${key}` })
  }
  const swapped = edits.length
  if (insertion) edits.push({ start: insertion.at, end: insertion.at, text: insertion.text })

  let out = code
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return { code: out, added, swapped }
}

/**
 * The fields found while writing or healing a test that are worth saving:
 * those its final script reads as `data.<key>`, and whose key the plan
 * doesn't already have. A field an earlier attempt made but the final
 * script dropped is left out, so the plan never gains a field nothing
 * reads. In the order found, each key once.
 */
export function addedFieldsReadBy(
  code: string,
  added: ReadonlyArray<IPlannedDataField>,
  planned: ReadonlyArray<Pick<IPlannedDataField, 'key'>> | undefined,
): IPlannedDataField[] {
  const keys = new Set((planned ?? []).map(f => f.key))
  const out: IPlannedDataField[] = []
  for (const f of added) {
    if (keys.has(f.key) || !new RegExp(`\\bdata\\.${f.key}\\b`).test(code)) continue
    keys.add(f.key)
    out.push(f)
  }
  return out
}

/**
 * Where the `data` read goes in a spec that lacks one, and its text: after
 * the first `goto` at the top of the test's body (the generator's own
 * place for it), else first in the body. Undefined when the test's
 * function has no block body to put it in.
 */
function readInsertion(code: string, body: { start: number; end: number }, testCaseId: string): { at: number; text: string } | undefined {
  const call = { start: body.start, open: code.indexOf('(', body.start), end: body.end }
  const callback = callArguments(code, call).at(-1)
  if (!callback) return undefined
  let arrow: number | undefined
  walkCode(code, callback.start, callback.end, i => {
    if (code.startsWith('=>', i)) {
      arrow = i
      return 'stop'
    }
  })
  if (arrow === undefined) return undefined
  const open = code.slice(arrow + 2).search(/\S/) + arrow + 2
  if (code[open] !== '{') return undefined
  const id = testCaseId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const goto = methodCallRanges(code, 'goto').find(g => g.start > open && g.end < callback.end && statementAt(code, g.start).open === open)
  if (goto) {
    const lineStart = code.lastIndexOf('\n', goto.start) + 1
    const indent = /^[ \t]*/.exec(code.slice(lineStart))![0]
    const at = code[goto.end] === ';' ? goto.end + 1 : goto.end
    return { at, text: `\n${indent}const data = await readData('${id}')` }
  }
  const next = /\n([ \t]*)\S/.exec(code.slice(open))
  return { at: open + 1, text: `\n${next?.[1] ?? '    '}const data = await readData('${id}')` }
}

/** Every literal where a test picks or checks a value, with its text: the
 * `name` in `getByRole`, the text of `getByText`, a `hasText`, the expected
 * value of a check, and each typed value. */
function pickAndCheckLiterals(code: string): Array<{ start: number; end: number; value: string }> {
  const out: Array<{ start: number; end: number; value: string }> = []
  const add = (range: { start: number; end: number } | undefined) => {
    const value = range ? plainStringAt(code, range) : undefined
    if (range && value !== undefined) out.push({ start: range.start, end: range.end, value })
  }
  const optionNamed = (call: { start: number; open: number; end: number }, name: string) => {
    for (const arg of callArguments(code, call)) add(objectLiteralProperties(code, arg)?.find(p => p.key === name)?.value)
  }
  for (const call of methodCallRanges(code, 'getByRole')) optionNamed(call, 'name')
  for (const method of ['filter', 'locator', 'getByRole']) {
    for (const call of methodCallRanges(code, method)) optionNamed(call, 'hasText')
  }
  for (const call of methodCallRanges(code, 'getByText')) add(callArguments(code, call)[0])
  for (const method of CHECK_METHODS) {
    for (const call of methodCallRanges(code, method)) add(callArguments(code, call)[0])
  }
  for (const l of findTypedLiterals(code)) if (l.form !== 'listItem') out.push(l)
  return out
}

/**
 * The name of the field a typing call types into, read from the locator it
 * is made on: the last quoted text in it (`getByLabel('Employee Name')`,
 * the `name` of a `getByRole`, a CSS id), or else the variable holding the
 * locator (`daysInput`). Undefined when the locator says nothing about the
 * field, as `page.keyboard` doesn't.
 */
function fieldNameFor(code: string, callStart: number): string | undefined {
  const { start } = statementAt(code, callStart)
  const receiver = code.slice(start, callStart)
  let label: string | undefined
  // The receiver with its strings and comments blanked, for reading names.
  let codeOnly = ''
  for (let i = 0; i < receiver.length; i++) {
    if (receiver.startsWith('//', i) || receiver.startsWith('/*', i)) {
      const close = receiver.startsWith('//', i) ? receiver.indexOf('\n', i) : receiver.indexOf('*/', i)
      const next = close < 0 ? receiver.length : close
      codeOnly += ' '.repeat(next - i)
      i = next - 1
      continue
    }
    const ch = receiver[i]!
    if (ch !== "'" && ch !== '"' && ch !== '`') {
      codeOnly += ch
      continue
    }
    const end = skipString(receiver, i)
    const text = plainStringAt(receiver, { start: i, end })
    // A role is the kind of control, never the field's name.
    if (text !== undefined && !/getByRole\s*\(\s*$/.test(codeOnly)) label = text
    codeOnly += ' '.repeat(end - i)
    i = end - 1
  }
  if (label !== undefined && keyFromLabel(label)) return label
  const roots = [...codeOnly.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)/g)].map(m => m[1]!).filter(r => !GENERIC_ROOTS.has(r))
  return roots.at(-1)
}

/** A field key made from a label: its first words in camelCase, without a
 * trailing word that only names the kind of control. Undefined when
 * nothing usable is left. */
function keyFromLabel(label: string): string | undefined {
  const words = label.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean)
  while (words.length > 1 && CONTROL_WORDS.has(words[words.length - 1]!.toLowerCase())) words.pop()
  const kept = words.slice(0, 5)
  if (kept.length === 0) return undefined
  let key = kept.map((w, i) => (i === 0 ? w.toLowerCase() : w[0]!.toUpperCase() + w.slice(1).toLowerCase())).join('')
  if (!/^[a-z]/.test(key)) key = `value${key[0]!.toUpperCase()}${key.slice(1)}`
  key = key.slice(0, 60)
  return isValidDataFieldKey(key) ? key : undefined
}

/** A key no field of the test has yet: the label's key, or `typedValue`
 * when the label gives none, with a number added when it is taken. */
function freeKey(label: string | undefined, used: ReadonlySet<string>): string {
  const base = (label !== undefined ? keyFromLabel(label) : undefined) ?? 'typedValue'
  if (!used.has(base)) return base
  for (let n = 2; ; n++) if (!used.has(`${base}${n}`)) return `${base}${n}`
}
