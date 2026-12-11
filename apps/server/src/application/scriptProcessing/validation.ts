/**
 * Script validation utilities — coverage preservation guards used by
 * both the generator (post-write validation) and healer (edit guards).
 */
import * as fs from 'fs'
import type { TestCleanupTiming } from '@server/db/models/testCleanup.js'
import {
  arrayLiteralItems,
  callArguments,
  callRanges,
  cleanupHookRange,
  literalRanges,
  methodCallRanges,
  objectLiteralProperties,
  plainStringAt,
  statementAt,
  testBodyRanges,
  withoutComments,
} from './specScanner.js'
import ts from 'typescript'
import { dataValuesOf, scriptCheckFaults, teamScriptChecks, type KeptTest } from './keptChecks.js'
import { expectNames, isExpect } from './parsedCode.js'
import { CHECK_HELPERS } from './ensureHelperImports.js'
import { isSkipCall, parseSpec, testBodies } from './testDeclarations.js'
import { checkScript, scriptCheckContextOf, scriptFindingSays, scriptFindingsSaid, scriptOutcomeFindings, type ScriptCheckContext } from './outputChecks.js'
import { describeUnawaitedCode, findUnawaitedCode } from './unawaitedCode.js'
import { describeUrlValueHardcode, findUrlValueHardcodes, type UrlValueField } from './parameterizeUrlValues.js'
import { describeAppAddressCheck, findAppAddressChecks } from './sanitizeGotoUrls.js'

const PLAYWRIGHT_ACTION_VERBS = [
  'click', 'dblclick', 'fill', 'type', 'press', 'check', 'uncheck', 'setChecked',
  'selectOption', 'setInputFiles', 'hover', 'dragTo', 'focus', 'tap',
  // goto counts as an action — a test that navigates to a page and asserts
  // on what renders (common for role-tagged tests using testAs, where
  // login is handled by the fixture and the body only needs to verify
  // the authenticated landing) has meaningful coverage even without
  // clicks or fills.
  'goto',
] as const

/**
 * Sentinel phrases the healer has historically used to comment out steps.
 */
export const COVERAGE_REMOVAL_SENTINELS = [
  /\/\/\s*(NOTE|TODO|FIXME|SKIP|XXX|HACK):/,
  /not\s+executed(\s+here)?/i,
  /not\s+implemented(\s+here)?/i,
  /skipping\s+this\s+step/i,
  /commented\s+out/i,
] as const

export function countActionVerbs(code: string): number {
  let total = 0
  for (const verb of PLAYWRIGHT_ACTION_VERBS) {
    const re = new RegExp(`\\.${verb}\\s*\\(`, 'g')
    total += (code.match(re) || []).length
  }
  return total
}

/** A call of `expect` (`.soft` and `.poll` too) or of a checking helper. */
const CHECK_CALL = new RegExp(`\\b(?:expect(?:\\.soft|\\.poll)?|${[...CHECK_HELPERS].join('|')})\\s*\\(`, 'g')

/** How many checks a spec makes: each `expect(...)` call, each call of a
 * helper that is a check in its own right (`CHECK_HELPERS`: `expectNumber`
 * for a plan's number comparison, `expectSorted` for an order), and each thing an
 * `expectUrl(...)` call from `tests/app.ts` compares. Shared by the
 * generator's coverage gate and the healer's "did the fix remove checks"
 * guards, so a test whose only check compares numbers passes the first,
 * and a heal that drops a comparison trips the second.
 *
 * The URL helper counts by what it compares, because one call takes the
 * place of several checks: a heal that keeps the call and takes one of its
 * parameters out has removed a check. */
export function countExpects(code: string): number {
  // `expect.soft` and `expect.poll` too: a soft check still fails the test,
  // at its end, and a polled one when it never holds.
  const calls = (code.match(CHECK_CALL) || []).length
  return calls + callRanges(code, 'expectUrl').reduce((n, call) => n + countUrlComparisons(code, call), 0)
}

/** How many things one `expectUrl(page, { ... })` call compares: the part
 * of the address, the whole of it, and each parameter. A call whose check
 * is written somewhere else counts as one. */
function countUrlComparisons(code: string, call: { start: number; open: number; end: number }): number {
  const check = callArguments(code, call)[1]
  if (!check) return 0
  const items = (range: { start: number; end: number }) =>
    objectLiteralProperties(code, range) && callArguments(code, { start: range.start, open: range.start, end: range.end })
  const parts = items(check)
  if (!parts) return 1
  const params = objectLiteralProperties(code, check)?.find(p => p.key === 'params')
  let n = 0
  for (const part of parts) {
    const text = code.slice(part.start, part.end)
    if (/:\s*undefined$/.test(text)) continue
    n += params && part.start <= params.value.start && params.value.end <= part.end
      ? items(params.value)?.length ?? 1
      : 1
  }
  return n
}

export interface TestFileValidationResult {
  valid: boolean
  error?: string
}

/**
 * Defense-in-depth guard for the unified runtime data contract. The
 * generator's prompt instructs the LLM to read data via a
 * single `readData('<testCaseId>')` call; this validator FAILS a spec
 * that still carries the legacy two-set emission, so a prompt
 * regression can't silently ship specs that read from the retired
 * store. Pure — operates on the emitted source string (no I/O).
 *
 * Rejects:
 *   - `readInputs(...)` / `readExpectedValues(...)` — the legacy
 *     inputs-set / expected-values-set helpers.
 *   - `claimRow(...)` — the legacy pool-claim helper.
 *   - a `readData(...)` argument that is NOT the test's own id. When
 *     `expectedTestCaseId` is supplied (the generator passes it), every
 *     `readData('X')` must have `X === expectedTestCaseId` — this
 *     catches a data-SET id (a random-UUID `TestDataSet._id`, the
 *     legacy `inputs-`/`expected-values-` prefixes, or a wrong test id)
 *     that a UUID-shaped regression would otherwise slip past. Without
 *     `expectedTestCaseId` (e.g. a standalone lint), it falls back to
 *     flagging the legacy prefixed set-id shapes only.
 *   - `inputsSetIdFor` / `expectedValuesSetIdFor` — legacy set-id
 *     helpers must never appear in a spec.
 *
 * When `plannedFields` is supplied (the test's semantic data plan), two
 * more contract checks fire:
 *
 *   - **Missing `readData`.** A test that has planned data fields MUST
 *     read them — a spec with planned fields but no `readData(...)` call
 *     hardcoded everything and ignored the data contract.
 *   - **A planned value hardcoded inline.** If a planned field's seed
 *     value appears as a quoted string literal in the spec, the
 *     generator hardcoded the value where it should have referenced
 *     `data.<key>`. Matching on the exact planned value keeps this
 *     precise: an unrelated literal, or a genuinely never-vary literal
 *     with a justifying comment, is not a planned value and is not
 *     flagged.
 *   - **A value hardcoded in a URL check**, which is never whole-quoted:
 *     a parameter's value, or a segment of the path
 *     (`findUrlValueHardcodes`). Also for `foundFields`, the fields found
 *     while writing the test. They are for this check alone: the quoted
 *     check looks for a value wherever it is quoted, so it would refuse
 *     text that has nothing to do with a found field.
 *
 * Returns one human-readable message per violation; an empty array
 * means the spec honors the contract.
 */
export function findLegacyTestDataViolations(
  scriptCode: string,
  expectedTestCaseId?: string,
  plannedFields?: ReadonlyArray<{ key: string; value?: string; source?: string; from?: unknown }>,
  foundFields?: ReadonlyArray<UrlValueField>,
): string[] {
  const violations: string[] = []
  if (/\breadInputs\s*\(/.test(scriptCode)) {
    violations.push(
      "uses readInputs(...) — the retired inputs-set helper; read data via readData('<testCaseId>') instead",
    )
  }
  if (/\breadExpectedValues\s*\(/.test(scriptCode)) {
    violations.push(
      "uses readExpectedValues(...) — the retired expected-values-set helper; read data via readData('<testCaseId>') instead",
    )
  }
  if (/\bclaimRow\s*\(/.test(scriptCode)) {
    violations.push(
      "uses claimRow(...) — the retired pool-claim helper; read data via readData('<testCaseId>') instead",
    )
  }
  if (expectedTestCaseId) {
    // Every readData call must pass the test's OWN id. Anything else —
    // a UUID set-id, a legacy `inputs-`/`expected-values-` prefix, or a
    // different test's id — is a violation. This is the effective guard
    // (TestDataSet._id is a UUID, so a prefix-only check would miss it).
    const re = /\breadData\s*\(\s*['"]([^'"]*)['"]/g
    const wrong = new Set<string>()
    let m: RegExpExecArray | null
    while ((m = re.exec(scriptCode)) !== null) {
      if (m[1] !== expectedTestCaseId) wrong.add(m[1]!)
    }
    if (wrong.size > 0) {
      violations.push(
        `readData(...) must be passed this test's own id ("${expectedTestCaseId}"); ` +
          `found a different argument: ${[...wrong].map((w) => `"${w}"`).join(', ')} — never a data-set id`,
      )
    }
  } else if (/\breadData\s*\(\s*['"](?:inputs-|expected-values-)/.test(scriptCode)) {
    violations.push(
      'passes a data-set id to readData(...) — the spec must pass its own testCaseId, not a set id',
    )
  }
  if (/\b(?:inputsSetIdFor|expectedValuesSetIdFor)\b/.test(scriptCode)) {
    violations.push(
      'references inputsSetIdFor/expectedValuesSetIdFor — legacy set-id helpers must not appear in a spec',
    )
  }

  // A test with no data fields of its own to read (none, or only values
  // it hands on) has no Test Data set up, so a `readData` call fails the
  // run on its first line. One whose result the script never uses is the
  // only kind refused: a field the writer added while writing is read as
  // `data.<key>`, so its read is used. The reason names no script text.
  if (!(plannedFields ?? []).some(f => f.source !== 'handOn') && hasUnusedDataRead(scriptCode)) {
    violations.push(UNUSED_DATA_READ_REASON)
  }

  // Positive checks against the test's data plan. Only
  // when the planner named at least one data field for this test.
  const quotedValues = new Set<string>()
  if (plannedFields && plannedFields.length > 0) {
    // A test whose only fields are values it hands on (ADR 0041) reads
    // nothing from `data`, so it needs no `readData` call.
    if (plannedFields.some(f => f.source !== 'handOn') && !/\breadData\s*\(/.test(scriptCode)) {
      violations.push(
        "this test has planned data fields but never calls readData('<testCaseId>') — read its data via readData and reference each value as data.<key>",
      )
    }
    // Each planned value that appears whole-quoted in the spec is a
    // hardcode the generator should have referenced as `data.<key>`. The
    // detection lives in `findPlannedValueHardcodes` so the generator's
    // deterministic parameterizing swap rewrites EXACTLY what this
    // gate flags — one rule, two callers, no drift.
    for (const { value, key, fromPrerequisite } of findPlannedValueHardcodes(scriptCode, plannedFields)) {
      quotedValues.add(value)
      // A value a prerequisite test made (ADR 0041) can be an id the app
      // issued or a person's data, and this message reaches the run log,
      // so it names the field, never the value.
      violations.push(fromPrerequisite
        ? `hardcodes the value of planned data field "${key}" inline, which a prerequisite test provides; reference data.${key} instead`
        : `hardcodes the value "${value}" inline — this is planned data field "${key}"; reference data.${key} instead`)
    }
  }
  // What the URL rewrite left. A quoted value in a helper call that the
  // check above already named isn't named twice.
  const urlHits = findUrlValueHardcodes(scriptCode, [...(plannedFields ?? []), ...(foundFields ?? [])])
    .filter(hit => !(hit.quoted && quotedValues.has(hit.value)))
  violations.push(...new Set(urlHits.map(describeUrlValueHardcode)))
  return violations
}

/** Why a spec with an unused data read is refused. Fixed text: it names
 * neither the spec's code nor a value, so it is safe in the run log. */
export const UNUSED_DATA_READ_REASON =
  "calls readData('<testCaseId>') but never uses what it returns, and this test has no data fields, " +
  'so it has no Test Data and the call fails the run. Remove the readData call and its import'

/**
 * How many `readData(...)` calls in a spec read its Test Data and never
 * use it: each whose result is thrown away, or kept in a name
 * (`const data = await readData(...)`) that nothing else in the code
 * mentions.
 *
 * The rule both the generator's write check (`findLegacyTestDataViolations`)
 * and the healer's edit guard read, so a heal can't save the read the
 * writer is refused. A count rather than a yes or no, so the edit guard can
 * tell an edit that adds a second unused read to a script that already
 * has one.
 *
 * Errs toward "used". The calls are found with the spec scanner, so one in
 * a comment or a string doesn't count. A use, though, is any mention of the
 * name outside a comment, strings included: the scanner skips a template
 * literal whole, `${data.name}` inside it too, so reading only code would
 * call a real use unused and refuse a working script. A destructured result
 * (`const { name } = ...`), or any shape other than a plain name or a bare
 * `await`, counts as used. Where a statement ends is read with comments
 * blanked, so a comment after the call doesn't hide it.
 */
export function countUnusedDataReads(code: string): number {
  const reads = callRanges(code, 'readData')
  if (reads.length === 0) return 0
  const searchable = withoutComments(code)
  let unused = 0
  for (const read of reads) {
    // The call must end its statement: in `expect(await readData(...))` or
    // `(await readData(...)).name` its result goes on into more code, and
    // the statement the scanner finds starts inside the bracket.
    if (!/^[ \t]*(?:;|\r?\n|\}|$)/.test(searchable.slice(read.end))) continue
    const { start } = statementAt(code, read.start)
    const before = searchable.slice(start, read.start)
    if (/^\s*(?:await\s*)?$/.test(before)) {
      unused++
      continue
    }
    const named = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s*)?$/.exec(before)
    if (!named) continue
    const name = named[1]!
    const mention = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g')
    let used = false
    let m: RegExpExecArray | null
    while ((m = mention.exec(searchable)) !== null) {
      if (m.index < start || m.index >= read.end) { used = true; break }
    }
    if (!used) unused++
  }
  return unused
}

/** Whether a spec has any `readData` call it never uses
 * (`countUnusedDataReads`). */
export function hasUnusedDataRead(code: string): boolean {
  return countUnusedDataReads(code) > 0
}

/** Every string literal in a spec that is `value` and nothing else. The
 * whole-literal requirement is what makes a scoped rewrite safe: `ESS`
 * embedded in `ADDRESS`, in a longer title like `'search ESS users'`, or
 * quoted inside one (`'Pick "ESS" from the list'`) is not it, so only a
 * standalone `'ESS'` is ever touched. Read with the spec scanner, so a
 * comment holds none. Shared by this gate's hardcode detection and the
 * generator's parameterizing swap so the two can never disagree on what
 * counts as a hardcode. */
export function wholeValueLiterals(code: string, value: string): Array<{ start: number; end: number }> {
  return literalRanges(code, 0, code.length).filter(l => l.kind !== 'regex' && code.slice(l.start + 1, l.end - 1) === value)
}

/** Detect planned-data values that appear hardcoded (whole-quoted) in a
 * spec. Returns one `{ value, key }` per planned field whose seed value
 * is present as a string literal — the exact set the contract gate flags
 * and the generator's deterministic swap rewrites to
 * `data.<key>`. Skips absent / short (<2 char) values and `file` fields
 * (which never carry a string value). Pure — no I/O. */
export function findPlannedValueHardcodes(
  scriptCode: string,
  plannedFields?: ReadonlyArray<{ key: string; value?: string; kind?: string; source?: string; from?: unknown }>,
): Array<{ value: string; key: string; fromPrerequisite: boolean }> {
  const hits: Array<{ value: string; key: string; fromPrerequisite: boolean }> = []
  for (const f of plannedFields ?? []) {
    const value = f.value
    // Skip absent / trivial values — too short to attribute a hardcode to
    // a specific planned field without false positives — and file fields,
    // which carry no string literal to hardcode. A value this test hands
    // on (ADR 0041) is read off the page, not from `data`, so a sample of
    // it in the spec isn't a hardcode either.
    if (typeof value !== 'string' || value.trim().length < 2) continue
    if (f.kind === 'file' || f.source === 'handOn') continue
    if (wholeValueLiterals(scriptCode, value).length > 0) hits.push({ value, key: f.key, fromPrerequisite: Boolean(f.from) })
  }
  return hits
}

/** The calls that type a value into the page. */
export const TYPED_VALUE_METHODS = ['fill', 'type', 'pressSequentially', 'selectOption'] as const
export type TypedValueMethod = (typeof TYPED_VALUE_METHODS)[number]

/** One value a spec types as fixed text, found by where it sits rather
 * than by what it says. */
export interface TypedLiteral {
  method: TypedValueMethod
  /** The `.` that starts the call, where the locator it is made on ends. */
  callStart: number
  /** The literal, quotes included. */
  start: number
  end: number
  /** Its text. */
  value: string
  /** `whole`: the call's value argument is this literal. `option`: the
   * `label` or `value` of a `selectOption({ ... })`. `listItem`: an item of
   * a `selectOption([...])` list, which the rewrite leaves alone. */
  form: 'whole' | 'option' | 'listItem'
  /** In the page-level form `page.fill(selector, value)`, the selector
   * when it is plain text: it names the field, as a locator does. */
  selector?: string
}

/**
 * Every value a spec types as fixed text: the value argument of `fill`,
 * `type`, `pressSequentially` and `selectOption` when it is one plain
 * quoted string (`plainStringAt`), wherever it sits in the file. A value
 * built from the run's id, a date, an environment variable or `data` is not
 * fixed text and is never returned. Read with the spec scanner, so a call
 * inside a comment or a string doesn't count.
 *
 * The value argument is the first, except in the page-level form
 * `page.fill(selector, value)`, told apart by a second argument that isn't
 * an options object. A `selectOption` object's `label` and `value` are
 * values too; an `index` picks by position and isn't.
 *
 * The one detection behind both the rewrite that turns these into
 * `data.<key>` (`parameterizeTypedValues`) and the writer's check for what
 * that rewrite left (`findValuesOutsideTestData`), so the two can't
 * disagree, as the planned-value swap and its gate share
 * `findPlannedValueHardcodes`.
 */
export function findTypedLiterals(code: string): TypedLiteral[] {
  const out: TypedLiteral[] = []
  for (const method of TYPED_VALUE_METHODS) {
    for (const call of methodCallRanges(code, method)) {
      const args = callArguments(code, call)
      const index = valueArgumentIndex(code, args)
      const arg = args[index]
      if (!arg) continue
      const selector = index === 1 ? plainStringAt(code, args[0]!) : undefined
      const add = (range: { start: number; end: number }, form: TypedLiteral['form']) => {
        const value = plainStringAt(code, range)
        if (value === undefined) return
        out.push({ method, callStart: call.start, start: range.start, end: range.end, value, form, ...(selector !== undefined ? { selector } : {}) })
      }
      if (plainStringAt(code, arg) !== undefined) {
        add(arg, 'whole')
      } else if (method === 'selectOption') {
        for (const option of selectOptionValues(code, arg)) add(option, 'option')
        for (const item of arrayLiteralItems(code, arg) ?? []) {
          if (plainStringAt(code, item) !== undefined) add(item, 'listItem')
          else for (const option of selectOptionValues(code, item)) add(option, 'listItem')
        }
      }
    }
  }
  return out.sort((a, b) => a.start - b.start)
}

/** `findTypedLiterals` inside the spec's `test(...)` bodies only. A hook
 * such as the cleanup after a test has no `data` of its own to read from,
 * so its values are no one's to swap or to retry. */
export function typedLiteralsInTestBodies(code: string): TypedLiteral[] {
  const bodies = testBodyRanges(code)
  return findTypedLiterals(code).filter(l => bodies.some(b => l.start > b.start && l.end <= b.end))
}

/** Which argument of a typing call is its value: the second in the
 * page-level form `page.fill(selector, value)`, else the first. A second
 * argument that is an options object (`{ timeout: 5000 }`) means the
 * locator form; one naming a `label`, `value` or `index` is
 * `page.selectOption(selector, { label })`. */
function valueArgumentIndex(code: string, args: ReadonlyArray<{ start: number; end: number }>): number {
  const second = args[1]
  if (!second) return 0
  const props = objectLiteralProperties(code, second)
  if (props && !props.some(p => p.key === 'label' || p.key === 'value' || p.key === 'index')) return 0
  return 1
}

/** The `label` and `value` strings of a `selectOption({ ... })` object. */
function selectOptionValues(code: string, range: { start: number; end: number }): Array<{ start: number; end: number }> {
  return (objectLiteralProperties(code, range) ?? [])
    .filter(p => (p.key === 'label' || p.key === 'value') && plainStringAt(code, p.value) !== undefined)
    .map(p => p.value)
}

/** The roles a test picks a record by: a list item, a table row or cell,
 * an option in a list. */
const PICK_ROLES: ReadonlySet<string> = new Set(['option', 'row', 'cell', 'gridcell', 'listitem'])

/** One record a spec picks by its name. */
export interface NamePick {
  value: string
  /** How the spec picks it, for the writer's retry: `getByRole('row')` or
   * `filter({ hasText })`. */
  how: string
  /** The Test Data value this name is only a part of, such as the day of a
   * date, when it is one. */
  partOf?: string
}

/** Text compared without regard to case or spacing. */
function normalizeText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Whether `phrase` appears in `text` as whole words. */
function containsPhrase(text: string, phrase: string): boolean {
  let at = text.indexOf(phrase)
  while (at >= 0) {
    const before = text[at - 1] ?? ''
    const after = text[at + phrase.length] ?? ''
    if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true
    at = text.indexOf(phrase, at + 1)
  }
  return false
}

/**
 * The records a spec picks by a name that is neither in its plan nor in its
 * Test Data: `getByRole` with a list item, row, cell or option role and a
 * quoted `name`, or `filter({ hasText })` with a quoted text. A record's
 * name is the app's data on one environment, so a test that picks by it
 * fails on another.
 *
 * A name a plan step's text contains (as whole words, ignoring case and
 * spacing) was put there by the planner, which makes it intended: the
 * exception the auditor makes for a step that names the exact option.
 * A name equal to a planned or Test Data value is the test's own data
 * written out, which the planned-value swap and the typed-value rewrite
 * deal with. Names under 2 characters are too short to attribute.
 *
 * A name that is only a part of a Test Data value, such as the day `'20'`
 * of the date `11/20/2026`, is found even when the plan names it. The plan
 * naming the whole date does not make the day intended as fixed text: it
 * has to be built from the value, or changing the value (or the month the
 * calendar opens on) breaks the test.
 *
 * `within`, when given, limits the search to those ranges of `code`, such
 * as its test bodies: a hook has no `data` to read a value from.
 */
export function findUnplannedNamePicks(
  code: string,
  planText: string,
  knownValues: Iterable<string>,
  within?: ReadonlyArray<{ start: number; end: number }>,
): NamePick[] {
  const plan = normalizeText(planText)
  const known = new Map([...knownValues].map(v => [normalizeText(v), v] as const))
  const seen = new Set<string>()
  const out: NamePick[] = []
  const consider = (range: { start: number; end: number }, how: string) => {
    if (within && !within.some(r => range.start > r.start && range.end <= r.end)) return
    const value = plainStringAt(code, range)
    if (value === undefined || value.trim().length < 2) return
    const text = normalizeText(value)
    if (seen.has(text) || known.has(text)) return
    const partOf = [...known].find(([k]) => containsPhrase(k, text))?.[1]
    if (partOf === undefined && containsPhrase(plan, text)) return
    seen.add(text)
    out.push(partOf === undefined ? { value, how } : { value, how, partOf })
  }
  for (const call of methodCallRanges(code, 'getByRole')) {
    const [roleArg, optionsArg] = callArguments(code, call)
    const role = roleArg ? plainStringAt(code, roleArg) : undefined
    if (!role || !PICK_ROLES.has(role) || !optionsArg) continue
    const name = objectLiteralProperties(code, optionsArg)?.find(p => p.key === 'name')
    if (name) consider(name.value, `getByRole('${role}')`)
  }
  for (const call of methodCallRanges(code, 'filter')) {
    const [optionsArg] = callArguments(code, call)
    const hasText = optionsArg ? objectLiteralProperties(code, optionsArg)?.find(p => p.key === 'hasText') : undefined
    if (hasText) consider(hasText.value, 'filter({ hasText })')
  }
  return out
}

/** A value a spec still uses as fixed text that isn't in its Test Data. */
export interface ValueOutsideTestData {
  value: string
  /** `typed` for a value it types in, else how it picks a record by name. */
  how: string
  /** For a name pick: the Test Data value the name is only a part of. */
  partOf?: string
}

/**
 * What the writer's one retry names: each value a spec's test bodies still
 * type as fixed text, after the typed-value rewrite had its turn, and each
 * record they pick by a name outside the plan and Test Data. A hook's code
 * counts for neither, since a hook has no `data` to read from. A sign-in
 * value is left out: it has its own rules and never becomes Test Data, and
 * an empty value only clears a field. Pure.
 */
export function findValuesOutsideTestData(
  code: string,
  opts: { planText: string; knownValues: Iterable<string>; secretValues?: Iterable<string> },
): ValueOutsideTestData[] {
  const secrets = new Set(opts.secretValues ?? [])
  const out: ValueOutsideTestData[] = []
  const typed = new Set<string>()
  for (const l of typedLiteralsInTestBodies(code)) {
    if (l.value.trim() === '' || secrets.has(l.value) || typed.has(l.value)) continue
    typed.add(l.value)
    out.push({ value: l.value, how: 'typed' })
  }
  for (const pick of findUnplannedNamePicks(code, opts.planText, opts.knownValues, testBodyRanges(code))) {
    if (!typed.has(pick.value) && !secrets.has(pick.value)) out.push(pick)
  }
  return out
}

/**
 * Validate a test file on disk against coverage-preservation rules.
 * Rejects files with sentinel comments, zero actions, or zero assertions,
 * unless what it asserts is checked another way (`expects: false`). Says
 * everything that is wrong, so one retry can fix it all.
 */
export function validateTestFileCoverage(filePath: string, opts: { expects?: boolean } = {}): TestFileValidationResult {
  if (!fs.existsSync(filePath)) {
    return { valid: false, error: `file does not exist: ${filePath}` }
  }
  const code = fs.readFileSync(filePath, 'utf-8')
  const errors: string[] = []
  const sentinel = COVERAGE_REMOVAL_SENTINELS.find(s => s.test(code))
  if (sentinel) {
    errors.push(
      `contains a coverage-removal sentinel matching ${sentinel}. ` +
      `A test file with commented-out or skipped steps cannot be accepted as passing.`,
    )
  }
  if (countActionVerbs(code) === 0) errors.push(`contains no Playwright action calls. A test with no actions exercises nothing.`)
  if (opts.expects !== false && countExpects(code) === 0) errors.push(`contains no expect(...) assertions. A test with no assertions validates nothing.`)
  else if (opts.expects !== false) {
    for (const name of testsWithoutChecks(code)) {
      errors.push(`has a test that makes no check of its own: ${name}. A check in a hook, in another test, or in a comment or a string doesn't count for it`)
    }
  }
  return errors.length > 0 ? { valid: false, error: errors.join(' It ') } : { valid: true }
}

/**
 * The tests in a spec that make no check of their own, each named for the
 * message: a check call inside the test's own body, an awaited
 * `test.step` in it included. Read from the code, not its text, so a check
 * in a title, a comment or a string doesn't count, nor one in a hook or in
 * another test. Every test is read, by its place in the source, a test
 * whose title isn't a plain string among them (`testBodies`). The check
 * calls are the ones `countExpects` counts: `expect` by any of its names,
 * `.soft` and `.poll` included, the `CHECK_HELPERS` and `expectUrl`. Pure.
 */
export function testsWithoutChecks(code: string): string[] {
  const sf = parseSpec(code)
  const names = expectNames(sf)
  // An `expectUrl` counts only when it compares something, by the same
  // counter `countExpects` uses, so `expectUrl(page, {})` checks nothing.
  const urlCalls = new Map(callRanges(code, 'expectUrl').map(c => [c.start, c]))
  const comparesUrl = (n: ts.CallExpression): boolean => {
    const call = urlCalls.get(n.getStart(sf))
    return call !== undefined && countUrlComparisons(code, call) > 0
  }
  const isCheck = (n: ts.Node): boolean => ts.isCallExpression(n)
    && (isExpect(n, names)
      || (ts.isIdentifier(n.expression) && CHECK_HELPERS.has(n.expression.text))
      || (ts.isIdentifier(n.expression) && n.expression.text === 'expectUrl' && comparesUrl(n)))
  const holdsCheck = (n: ts.Node): boolean => isCheck(n) || (ts.forEachChild(n, holdsCheck) ?? false)
  return testBodies(sf).filter(t => !holdsCheck(t.body)).map(t => (t.title !== undefined
    ? `"${t.title}"`
    : `the test at line ${sf.getLineAndCharacterOfPosition(t.at).line + 1}`))
}

/** Each call in a spec that skips a test or a step, or says it is to fail,
 * by the shared reader (`isSkipCall`): read from the code, so the words in
 * a string or a comment aren't one. */
function skipCallsIn(code: string): string[] {
  const sf = parseSpec(code)
  const out: string[] = []
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && isSkipCall(n, sf)) out.push(n.expression.getText(sf))
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** A discriminated union so `error` is guaranteed present exactly when the
 * spec failed — callers can read `result.error` without a non-null
 * assertion once they've narrowed on `ok`. */
export type SpecContractResult =
  | {
    ok: true
    /** Script steps whose title matched no plan step, so the
     * opposite-outcome check left them unjudged. Counted, not refused. */
    unjudgedSteps?: number
    /** For a test made from a team's own: its checks that expect the
     * opposite of their plan step. The team's, so counted, not refused. */
    keptOutcomes?: number
  }
  | {
    ok: false
    /** Prefixed, human-readable failure message, for the model only: it
     * quotes the script. */
    error: string
    /** The same failure in fixed words and counts (`CONTRACT_GATE_REASONS`,
     * `SCRIPT_CHECKS`), never the script's text. What logs, saved failures,
     * checkpoints and hints get. */
    summary: string
    /** Set for a test made from a team's own: what it was refused for, on
     * the plan's side (`ScriptCheckFault.about`), and each other gate by its
     * name, sorted. Two tries refused for the same faults give the same list,
     * whatever code each wrote, which the words in `error` don't. */
    refusedFor?: readonly string[]
    /** Set when the `checks` gate refused it: the script of a test made
     * from one of the team's own tests doesn't keep that test's checks. The generator repairs such a
     * script instead of writing it again (`refusedFor` also names the other
     * gates, so its being set says nothing of this one). */
    refusedTeamChecks?: true
    /** Set with `refusedTeamChecks`: the plan steps, from 1, of the test's
     * own checks the script dropped, and of those it checks another way.
     * Each the check's own step, as the saved plan has it. For the run log. */
    teamChecks?: { dropped: number[]; changed: number[] }
  }

/** Each contract gate's reason, in fixed words, for `summary`. The script
 * content checks give their own (`SCRIPT_CHECKS`). */
export const CONTRACT_GATE_REASONS = {
  validation: 'no real actions or checks, or a step taken out',
  'legacy-test-data': 'a value that should come from its Test Data, or a retired helper',
  'app-address': "the app's own address in a URL check",
  await: 'code nothing waits for',
  cleanup: 'its cleanup calls are missing',
  checks: "it doesn't keep the team's checks",
  outcome: 'a check expects the opposite of its plan step',
  skip: 'it skips a test or a step',
} as const

/** How a contract failure reads in logs and saved failures. */
function contractSummary(parts: readonly string[]): string {
  return `The script failed its checks: ${parts.join('; ')}`
}

/**
 * The full post-write contract verdict for a generated spec, in one
 * place. Composes the gates the generator runs after a spec
 * is on disk and typechecks — coverage (`validateTestFileCoverage`: real
 * actions + assertions, no removal sentinels) then the unified
 * data-contract (`findLegacyTestDataViolations`: no retired helpers, no
 * planned value hardcoded inline) — and returns every failure, one line for
 * each gate, so the writer is told all of it and not one kind per attempt.
 * Each line is prefixed:
 *   - `validation: …`     — a coverage violation
 *   - `legacy-test-data: …` — a data-contract violation
 *   - `app-address: …`    — a check on the page's address that holds the
 *                           app's own address (`findAppAddressChecks`)
 *   - `await: …`          — code nothing waits for (`findUnawaitedCode`)
 *   - `cleanup: …`        — a test that plans a cleanup but doesn't write it
 *   - `checks: …`         — a test made from a team's own that doesn't check
 *     exactly what that test checks, or signs in when it doesn't
 *   - `skip: …`           — a generated script that skips a test or a step
 *     (`isSkipCall`). Not for a test made from a team's own.
 *   - `outcome: …`        — a check that expects the opposite of its plan
 *     step (`scriptOutcomeFindings`). Not for a test made from a team's own,
 *     whose checks are the team's.
 *   - `script-check: …`   — a script content check that stops the writer
 *     (`checkScript`): an expect with no matcher, a URL check with an
 *     alternative, or a check that passes on any page. In a test made from
 *     a team's own, the team's own such checks are only recorded.
 * or `{ ok: true }` when the spec honors them all. For a test made from a
 * team's own, a refusal also says what it is for (`refusedFor`), which the
 * generator's retry compares from one try to the next.
 *
 * Single source of truth shared by the generator's in-loop corrective
 * retry (decide whether to re-prompt the model) and its post-loop persist
 * decision, so the two can never drift on what "a valid spec" means. The
 * prefixes match the legacy inline messages so downstream run-summary
 * consumers keying on them are unaffected.
 */
export function evaluateSpecContract(
  scriptPath: string,
  opts: {
    /** The test's own id, which its data read must name. */
    testCaseId?: string
    plannedFields?: ReadonlyArray<{ key: string; value?: string; source?: string; from?: unknown; freshPerRun?: boolean }>
    /** What `testPlansCleanup` says: either kind of cleanup is written the
     * same way, so both need the same calls. */
    plansCleanup?: TestCleanupTiming | boolean
    /** Fields found while this test was written, for the URL check and the
     * values a script reads (`findLegacyTestDataViolations`). */
    foundFields?: ReadonlyArray<UrlValueField>
    /** The app's addresses: the variant's and the run's. */
    appAddresses?: ReadonlyArray<string | undefined>
    /** Set for a test made from a team's own: what it keeps, and whether a
     * script runs signed in (`runsSignedIn`, which this module can't
     * import). */
    kept?: { test: KeptTest; runsSignedIn: (code: string) => boolean }
    /** The test's plan steps, for the opposite-outcome check. Omitted: not
     * checked. */
    planSteps?: ReadonlyArray<{ perform?: string; expect?: unknown }>
    /** The test's context for the script checks (`scriptCheckContextOf`).
     * Omitted: read from the file's path alone. */
    context?: ScriptCheckContext
  } = {},
): SpecContractResult {
  const { kept } = opts
  // What a test made from a team's own asserts is checked by name below, and
  // one that only runs its steps asserts nothing.
  const coverage = validateTestFileCoverage(scriptPath, { expects: !kept })
  if (!coverage.valid && !fs.existsSync(scriptPath)) {
    return { ok: false, error: `validation: ${coverage.error}`, summary: contractSummary([CONTRACT_GATE_REASONS.validation]) }
  }

  const code = fs.readFileSync(scriptPath, 'utf-8')
  const errors: string[] = []
  const said: string[] = []
  const refusedFor: string[] = []
  let refusedTeamChecks = false
  let teamChecks: { dropped: number[]; changed: number[] } | undefined
  const refuse = (gate: keyof typeof CONTRACT_GATE_REASONS | 'script-check', problems: readonly string[], saying?: readonly string[]) => {
    if (problems.length === 0) return
    const unique = [...new Set(problems)]
    errors.push(`${gate}: ${unique.join('; ')}`)
    if (gate === 'script-check') said.push(...(saying ?? []))
    else said.push(unique.length === 1 ? CONTRACT_GATE_REASONS[gate] : `${CONTRACT_GATE_REASONS[gate]} (${unique.length})`)
    if (gate !== 'checks') refusedFor.push(`gate ${gate}`)
  }
  refuse('validation', coverage.valid ? [] : [coverage.error ?? ''])
  refuse('legacy-test-data', findLegacyTestDataViolations(code, opts.testCaseId, opts.plannedFields, opts.foundFields))
  refuse('app-address', findAppAddressChecks(code, opts.appAddresses ?? []).map(describeAppAddressCheck))
  refuse('await', findUnawaitedCode(code).map(describeUnawaitedCode))
  refuse('cleanup', opts.plansCleanup ? findCleanupCallProblems(code) : [])
  if (kept) {
    const faults = scriptCheckFaults(kept.test, code, {
      data: dataValuesOf([...(opts.plannedFields ?? []), ...(opts.foundFields ?? [])]),
      cleanup: Boolean(opts.plansCleanup),
      appAddresses: opts.appAddresses,
    })
    const signsIn = kept.runsSignedIn(code)
    if (signsIn !== kept.test.signsIn) {
      faults.push(signsIn
        ? { says: 'it signs in, and this test runs signed out', about: 'signs in' }
        : { says: "it runs signed out, and this test is signed in, so it opens the role's saved session with test.use({ storageState })", about: 'runs signed out' })
    }
    refuse('checks', faults.map(f => f.says))
    refusedFor.push(...faults.map(f => f.about))
    refusedTeamChecks = faults.length > 0
    const stepsOf = (how: 'dropped' | 'changed') =>
      [...new Set(faults.flatMap(f => (f.check?.how === how && f.check.planStep !== undefined ? [f.check.planStep] : [])))].sort((a, b) => a - b)
    if (refusedTeamChecks) teamChecks = { dropped: stepsOf('dropped'), changed: stepsOf('changed') }
  }
  // A generated test must run. A test made from a team's own keeps its own
  // rule about skips, the `checks` gate above.
  if (!kept) refuse('skip', skipCallsIn(code).map(call => `\`${call}(...)\` skips a test or a step, or says it is to fail, so the test can pass without running it. Take it out`))
  const context = opts.context ?? scriptCheckContextOf(undefined, scriptPath)
  const stops = checkScript(code, { ...(kept ? { team: teamScriptChecks(kept.test) } : {}), context }).filter(f => f.decision === 'stop')
  refuse('script-check', stops.map(scriptFindingSays), scriptFindingsSaid(stops))
  const outcome = opts.planSteps ? scriptOutcomeFindings(code, opts.planSteps) : undefined
  // A team's own checks are kept as they are: counted, never refused.
  refuse('outcome', kept ? [] : outcome?.problems ?? [])
  if (errors.length === 0) {
    return {
      ok: true,
      ...(outcome?.unjudgedSteps ? { unjudgedSteps: outcome.unjudgedSteps } : {}),
      ...(kept && outcome?.problems.length ? { keptOutcomes: outcome.problems.length } : {}),
    }
  }
  const failed = { ok: false as const, error: errors.join('\n'), summary: contractSummary(said) }
  return kept
    ? { ...failed, refusedFor: [...new Set(refusedFor)].sort(), ...(refusedTeamChecks ? { refusedTeamChecks: true as const, ...(teamChecks ? { teamChecks } : {}) } : {}) }
    : failed
}

/**
 * What a spec for a test that plans a cleanup gets wrong: it leaves out the
 * note before its save, or the cleanup after the test, or its cleanup hook
 * says the record was removed (`noteRemoved`). Without the note, the run
 * would record "nothing to clean up" for a test that did create
 * something, which is the one thing that outcome must never mean; a
 * `noteRemoved` in the hook makes a lookup that finds nothing read as
 * "already gone", though nothing was removed. So such a spec is refused at
 * write time, as a spec that skips `readData` is.
 *
 * The one rule, for the generator's write gate and the healer's cleanup
 * repair (`cleanupRepairEditRefusal`). The calls are read with the spec
 * scanner, so one left only in a comment or a string doesn't count. The
 * hook's `noteRemoved` is refused wherever its name appears in the hook,
 * comments and strings included: a call written inside a template's
 * `${...}` reads as text to the scanner, and would otherwise slip through.
 */
export function findCleanupCallProblems(code: string): string[] {
  const problems: string[] = []
  if (callRanges(code, 'noteCreateAttempt').length === 0) {
    problems.push('plans a cleanup but never calls noteCreateAttempt(<the name it typed>) before its save')
  }
  const hook = cleanupHookRange(code)
  if (!hook) {
    problems.push('plans a cleanup but never calls cleanUpAfterTest(...) in test.afterEach')
  } else if (code.slice(hook.start, hook.end).includes('noteRemoved')) {
    problems.push('uses noteRemoved in its test.afterEach cleanup, which would mark a record removed without removing it; call noteRemoved(<the name>) only right after the test\'s own steps delete the record')
  }
  return problems
}
