/**
 * Rows a form should refuse, made from a Set's form columns.
 *
 * Domain layer and pure. A Set made from a form schema holds each field's
 * rules on its column (`formField`): whether it is required, its allowed
 * values, its length limit and its format. This turns those rules into a
 * second Set's rows, one per broken rule, so a Create Tests run can check
 * that the form refuses each one.
 *
 * It sits beside `formSchemaImport.ts` rather than in it: that module reads
 * schema files, while this one reads a Set's columns and first row, which
 * is also what an update has to hand. Both are saved through the repository.
 *
 * The rules, in order of trust:
 *   - The baseline is the main Set's first row, and it must meet every rule
 *     this module checks. If it doesn't, no rows are made: each row must
 *     differ from a valid row by its one broken rule, or a refusal could
 *     come from somewhere else. Nothing is repaired, since a repair is a
 *     guess.
 *   - Each row changes one cell so that it breaks exactly one rule. A break
 *     that would also break another rule of the same field (a too-long value
 *     for a field with allowed values) gets no row and is counted.
 *   - A field required only after an answer first gets that answer, from
 *     the condition the importer recorded as data, with valid values in the
 *     other fields the answer opens. A field whose answer isn't recorded
 *     gets no rows, and is counted.
 *   - File fields and ids the app assigns (format `uuid`) are left out: a
 *     test supplies those itself.
 */

import type {
  ITestDataSetColumn,
  ITestDataSetFormField,
  ITestDataSetRow,
  ITestDataSetRowRefusal,
} from '@server/db/models/TestDataSet.js'
import { realisticValueByName } from './realisticValues.js'

/** What a refused row breaks: the field, by its path in the form, and the
 * rule, saved on the row apart from its label (`ITestDataSetRowRefusal`). */
export type RowRefusal = ITestDataSetRowRefusal

/** The rules a refused row can break. */
export type RefusalRule = RowRefusal['rule']

/** Most rows a Set of rows to refuse gets, when `MAX_REFUSED_ROWS` isn't
 * set. */
export const DEFAULT_MAX_REFUSED_ROWS = 200

/** `MAX_REFUSED_ROWS`: the most rows a Set of rows to refuse gets. A whole
 * number of at least 1; anything else falls back to the default. */
export function maxRefusedRows(): number {
  const raw = process.env.MAX_REFUSED_ROWS?.trim()
  const n = raw ? Number(raw) : NaN
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_REFUSED_ROWS
}

/** A row to refuse, ready for the repository: its values, its hidden
 * identity, its label, and what it breaks. */
export interface RefusedRowPlan {
  values: Record<string, string>
  variationKey: string
  label: string
  refusal: RowRefusal
  /** The column it breaks, and those it sets for its answer: these follow
   * the rules, never an old edit, when an update makes the row again. */
  brokenColumn: string
  setupColumns: string[]
}

export interface RefusedRowsPlan {
  rows: RefusedRowPlan[]
  /** Rows by rule, for the dialog's line. */
  byRule: Record<RefusalRule, number>
  /** Rules that got no row, each with its field's column and why. */
  skipped: Array<{ column: string; why: 'answerNotRecorded' | 'breaksTwoRules' }>
  /** Rows past `MAX_REFUSED_ROWS`, left out. */
  leftOut: number
  /** The baseline breaks a rule: no rows are made. */
  problem?: { column: string; label?: string; rule: RefusalRule; value: string }
}

/** The identity an update matches a refused row by. */
export function refusalKey(path: string, rule: RefusalRule): string {
  return `refuse::${path}::${rule}`
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Whether a value meets a field's format, for the formats rows break. A
 * date must be a real day: "2026-02-30" is refused, though a plain date
 * parse would roll it over to March 2. */
function fitsFormat(format: string | undefined, value: string): boolean {
  if (format === 'email') return EMAIL.test(value)
  if (format === 'date') {
    const m = DATE.exec(value)
    if (!m) return false
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
    return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3])
  }
  return true
}

/** A form column this module reads: its field's rules, unless the field is
 * gone from the form, is a file, or is an id the app assigns. */
function ruleColumn(c: ITestDataSetColumn): ITestDataSetFormField | undefined {
  const f = c.formField
  if (!f || f.notInForm || c.system || c.type === 'file' || f.format === 'uuid') return undefined
  return f
}

/** Whether a row's values give an answer: each field holds its value. */
function gives(answer: Array<{ path: string; value: string }>, valueAt: (path: string) => string): boolean {
  return answer.every((a) => valueAt(a.path) === a.value)
}

/** The answers that make a field required for some answers, as data. */
function answersOf(f: ITestDataSetFormField): Array<{ when?: string; answer: Array<{ path: string; value: string }> }> {
  return (f.requiredWhenAnswers ?? []).flatMap((c) => (c.answer?.length ? [{ ...(c.when ? { when: c.when } : {}), answer: c.answer }] : []))
}

/** Whether a field is required in a row: always, or after an answer the
 * row gives. */
function requiredIn(f: ITestDataSetFormField, valueAt: (path: string) => string): boolean {
  return f.required === 'always' || answersOf(f).some((a) => gives(a.answer, valueAt))
}

/** A value that meets a field's rules, for a field an answer opens. */
function validValue(c: ITestDataSetColumn, f: ITestDataSetFormField, current: string): string {
  if (current && rulesBroken(f, current).length === 0) return current
  if (f.allowedValues?.length) return f.allowedValues[0]
  if (f.format === 'email') return 'casey@example.com'
  if (f.format === 'date') return '2026-06-01'
  if (c.type === 'number') return '1'
  if (c.type === 'boolean') return 'true'
  const name = f.path.split('--').pop()!.replace(/\[0\]$/, '')
  let v = realisticValueByName(name) ?? f.label ?? name
  if (f.minLength && v.length < f.minLength) v = v.padEnd(f.minLength, 'x')
  if (f.maxLength !== undefined && v.length > f.maxLength) v = v.slice(0, f.maxLength)
  return v
}

/** Every rule a non-empty value breaks. Required is checked by the caller,
 * since it depends on the row's answers. */
function rulesBroken(f: ITestDataSetFormField, value: string): RefusalRule[] {
  if (value === '') return []
  const broken: RefusalRule[] = []
  if (f.allowedValues?.length && !f.allowedValues.includes(value)) broken.push('notAllowed')
  if (f.maxLength !== undefined && value.length > f.maxLength) broken.push('tooLong')
  if (!fitsFormat(f.format, value)) broken.push('wrongFormat')
  return broken
}

/** The words a row's label ends with, for its rule. */
function ruleWords(f: ITestDataSetFormField, rule: RefusalRule): string {
  switch (rule) {
    case 'required': return 'left empty'
    case 'notAllowed': return 'not on its list'
    case 'tooLong': return `over ${f.maxLength} characters`
    case 'wrongFormat': return f.format === 'email' ? 'not an email address' : 'not a date'
  }
}

/** Values tried, in order, for one off a field's list: each must keep the
 * field's format and length, so the list is the only rule it breaks. */
function notOnListCandidates(f: ITestDataSetFormField): string[] {
  if (f.format === 'email') return ['someone.else@example.com', 'another.person@example.com', 'x@example.com']
  if (f.format === 'date') return ['1999-12-31', '2000-01-01', '2001-02-03']
  return ['Not on the list', 'Other', 'X', 'Z', 'Q', '0']
}

/** A value breaking `rule` on a field, from the row's valid value, or
 * undefined when none can break it without breaking another of the field's
 * rules. The planner checks the whole row afterwards too. */
function breakingValue(f: ITestDataSetFormField, rule: RefusalRule, valid: string): string | undefined {
  switch (rule) {
    case 'required':
      return ''
    case 'notAllowed': {
      const allowed = new Set(f.allowedValues)
      for (const candidate of notOnListCandidates(f)) {
        const v = f.maxLength !== undefined ? candidate.slice(0, f.maxLength) : candidate
        const fits = v !== '' && !allowed.has(v) && (f.minLength === undefined || v.length >= f.minLength)
        if (fits && rulesBroken(f, v).join() === 'notAllowed') return v
      }
      return undefined
    }
    case 'tooLong': {
      if (f.allowedValues?.length || f.format === 'date') return undefined
      const target = f.maxLength! + 1
      if (f.format === 'email') {
        const at = (valid || 'casey@example.com').lastIndexOf('@')
        const local = valid.slice(0, at), domain = valid.slice(at)
        return local.padEnd(Math.max(local.length, target - domain.length), 'x') + domain
      }
      return (valid || 'x').padEnd(target, 'x').slice(0, target)
    }
    case 'wrongFormat': {
      if (f.allowedValues?.length) return undefined
      const v = f.format === 'email' ? (valid || 'casey@example.com').replace('@', '.') : 'not a date'
      return f.maxLength !== undefined && v.length > f.maxLength ? undefined : v
    }
  }
}

/**
 * Plan the rows a form should refuse, from a Set's columns and its first
 * row. Always-required fields' rows come first, then the rest in column
 * order, at most `max` rows.
 *
 * Each row is checked whole before it is kept: it must break its one rule
 * and nothing else. A field behind an answer gets that answer first, and
 * every field the row's answers then make required, a field opened only by
 * two answers together included, gets a valid value. A row that still
 * breaks a second rule is skipped and counted, never kept.
 */
export function planRefusedRows(
  columns: readonly ITestDataSetColumn[],
  baseline: Pick<ITestDataSetRow, 'values'> | undefined,
  max: number,
): RefusedRowsPlan {
  const byPath = new Map(columns.filter((c) => c.formField).map((c) => [c.formField!.path, c]))
  const base: Record<string, string> = { ...(baseline?.values ?? {}) }
  /** A row's value at a form path: its cell, else the column's default. */
  const valueIn = (values: Readonly<Record<string, string>>) => (path: string) => {
    const c = byPath.get(path)
    return c ? (values[c.name] ?? c.default ?? '') : ''
  }
  /** Every rule a row breaks, by column, in column order. */
  const brokenIn = (values: Readonly<Record<string, string>>): Array<{ column: string; f: ITestDataSetFormField; rule: RefusalRule; value: string }> => {
    const at = valueIn(values)
    const broken: Array<{ column: string; f: ITestDataSetFormField; rule: RefusalRule; value: string }> = []
    for (const c of columns) {
      const f = ruleColumn(c)
      if (!f) continue
      const value = at(f.path)
      if (value === '' && requiredIn(f, at)) broken.push({ column: c.name, f, rule: 'required', value })
      for (const rule of rulesBroken(f, value)) broken.push({ column: c.name, f, rule, value })
    }
    return broken
  }
  const cell = valueIn(base)
  const plan: RefusedRowsPlan = { rows: [], byRule: { required: 0, notAllowed: 0, tooLong: 0, wrongFormat: 0 }, skipped: [], leftOut: 0 }

  // The baseline must meet every rule: required fields filled, those an
  // answer it gives opens included, and every value fitting its rules.
  const first = brokenIn(base)[0]
  if (first) {
    plan.problem = { column: first.column, ...(first.f.label ? { label: first.f.label } : {}), rule: first.rule, value: first.value }
    return plan
  }

  const always: RefusedRowPlan[] = []
  const rest: RefusedRowPlan[] = []
  for (const c of columns) {
    const f = ruleColumn(c)
    if (!f) continue
    // A field behind an answer the baseline doesn't give: set the answer
    // first. With no recorded answer, the field gets no rows.
    let answer: { when?: string; answer: Array<{ path: string; value: string }> } | undefined
    if (f.required === 'someAnswers') {
      const recorded = answersOf(f)
      if (recorded.length === 0) {
        plan.skipped.push({ column: c.name, why: 'answerNotRecorded' })
        continue
      }
      answer = recorded.find((a) => gives(a.answer, cell)) ?? recorded[0]
    }
    const needsSetup = answer !== undefined && !gives(answer.answer, cell)
    const setUp: Record<string, string> = { ...base }
    if (answer && needsSetup) {
      for (const a of answer.answer) {
        const ac = byPath.get(a.path)
        if (ac) setUp[ac.name] = a.value
      }
    }
    const valid = answer ? validValue(c, f, base[c.name] ?? '') : (base[c.name] ?? c.default ?? '')
    setUp[c.name] = valid
    // Fill every other field the row's answers make required, until none is
    // left empty: a value given here can be an answer that opens more.
    for (let pass = 0; pass <= columns.length; pass++) {
      const at = valueIn(setUp)
      let filled = false
      for (const other of columns) {
        const of = ruleColumn(other)
        if (!of || other.name === c.name || at(of.path) !== '' || !requiredIn(of, at)) continue
        setUp[other.name] = validValue(other, of, '')
        filled = true
      }
      if (!filled) break
    }
    const setupColumns = Object.keys(setUp).filter((k) => k !== c.name && setUp[k] !== (base[k] ?? ''))

    const rules: RefusalRule[] = []
    if (f.required === 'always' || answer) rules.push('required')
    if (f.allowedValues?.length) rules.push('notAllowed')
    if (f.maxLength !== undefined) rules.push('tooLong')
    if (f.format === 'email' || f.format === 'date') rules.push('wrongFormat')
    for (const rule of rules) {
      const value = breakingValue(f, rule, valid)
      // A "left empty" cell stays as an empty value, never a missing one: a
      // missing cell would fall back to the column's default when a run
      // reads it.
      const values = value === undefined ? undefined : { ...setUp, [c.name]: value }
      const broken = values ? brokenIn(values) : []
      if (!values || broken.length !== 1 || broken[0].column !== c.name || broken[0].rule !== rule) {
        plan.skipped.push({ column: c.name, why: 'breaksTwoRules' })
        continue
      }
      const when = answer && needsSetup ? `, ${answer.when ?? 'after its answer'}` : ''
      const row: RefusedRowPlan = {
        values,
        variationKey: refusalKey(f.path, rule),
        label: `${f.label ?? c.name} (${c.name}) ${ruleWords(f, rule)}${when}`,
        refusal: { path: f.path, rule, ...(answer && needsSetup ? { answer: answer.answer } : {}) },
        brokenColumn: c.name,
        setupColumns,
      }
      ;(f.required === 'always' && rule === 'required' ? always : rest).push(row)
    }
  }
  const all = [...always, ...rest]
  plan.rows = all.slice(0, max)
  plan.leftOut = all.length - plan.rows.length
  for (const r of plan.rows) plan.byRule[r.refusal.rule]++
  return plan
}

/**
 * The refused Set's rows after its main Set changed (a newer form version,
 * or edits to the first row). Generated rows are made again and matched to
 * the old ones by field and rule: a match keeps the tester's edits to its
 * other cells (cells that differ from the old baseline), a rule that's gone
 * loses its row, and rows the tester added are kept as they are.
 */
export function reconcileRefusedRows(
  existing: readonly ITestDataSetRow[],
  oldBaseline: Readonly<Record<string, string>>,
  plan: RefusedRowsPlan,
  newId: () => string,
  oldPlan?: RefusedRowsPlan,
): ITestDataSetRow[] {
  const byKey = new Map(existing.filter((r) => r.variationKey?.startsWith('refuse::')).map((r) => [r.variationKey!, r]))
  const oldLabels = new Map((oldPlan?.rows ?? []).map((r) => [r.variationKey, r.label]))
  const generated = plan.rows.map((p): ITestDataSetRow => {
    const old = byKey.get(p.variationKey)
    // A label the tester renamed stays; one still as it was made follows
    // the rule, so "over 60 characters" becomes "over 80" when the limit
    // moves.
    const renamed = old?.label !== undefined && old.label !== oldLabels.get(p.variationKey)
    const values = { ...p.values }
    if (old) {
      const fixed = new Set([p.brokenColumn, ...p.setupColumns])
      for (const [name, v] of Object.entries(old.values ?? {})) {
        // An edit the tester made: a cell that differs from the old first
        // row, in a column this row neither breaks nor sets for its answer.
        if (!fixed.has(name) && v !== (oldBaseline[name] ?? '')) values[name] = v
      }
    }
    return {
      id: old?.id ?? newId(),
      values,
      consumed: false,
      variationKey: p.variationKey,
      label: renamed ? old!.label : p.label,
      refusal: p.refusal,
    }
  })
  const added = existing.filter((r) => !r.variationKey?.startsWith('refuse::'))
  return [...generated, ...added]
}

/** How making a Set's rows to refuse again changes it: rows whose rule is
 * new, rows whose rule is gone, and rows kept. Rows the tester added are
 * none of these. */
export function refusedRowChanges(
  existing: readonly Pick<ITestDataSetRow, 'variationKey'>[],
  plan: RefusedRowsPlan,
): { added: number; removed: number; kept: number } {
  const before = new Set(existing.map((r) => r.variationKey).filter((k): k is string => !!k?.startsWith('refuse::')))
  const after = new Set(plan.rows.map((r) => r.variationKey))
  const kept = [...after].filter((k) => before.has(k)).length
  return { added: after.size - kept, removed: before.size - kept, kept }
}
