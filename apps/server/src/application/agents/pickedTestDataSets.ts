/**
 * The Test Data Sets a tester picked on the Create Tests template, as a
 * run's agents use them.
 *
 * The planner loads them once, through the variant-scoped repository read,
 * so a Set that was deleted or isn't this variant's simply doesn't come back,
 * and the run log says how many were left out. That is the run-time half of
 * the check: the template route refuses another variant's Set on save, but a
 * run started from the dialog sends unsaved settings.
 *
 * The planner's prompt shows each Set's columns and first row, never other
 * rows, with secret values hidden and at most a capped number of columns,
 * since a long form's Set can have hundreds and every column costs prompt
 * space on every call.
 *
 * Lives in `application/agents/` beside `testDataAutoCreate.ts`, which links a
 * test to its picked Set: both are the agents' side of Test Data Sets. Not in
 * the Set repository, which would then know about prompts and run logs.
 */
import { findBoundLink } from '@server/application/runs/runtimeDataResolver.js'
import {
  findById as findTestDataSetById,
  findPickedSetsForRun,
  secretValuesOf,
  type ITestDataSet,
  type ITestDataSetColumn,
  type PickedTestDataSet,
  type RefusalRule,
} from '@server/domain/testDataSets/index.js'
import { logRunLine, type RunLog } from '@server/application/pipeline/runLogLines.js'

/** The most columns per picked Set the planner sees, when
 * `MAX_PLANNER_TEST_DATA_COLUMNS` isn't set. */
export const DEFAULT_MAX_PLANNER_TEST_DATA_COLUMNS = 150

/** `MAX_PLANNER_TEST_DATA_COLUMNS`: the most columns of one picked Set the
 * planner's prompt shows. A whole number of at least 1; anything else
 * falls back to the default. Not admin-tunable: a prompt-size safety cap,
 * like `MAX_TEST_DATA_ROWS_PER_SET`. */
export function maxPlannerTestDataColumns(): number {
  const raw = process.env.MAX_PLANNER_TEST_DATA_COLUMNS?.trim()
  const n = raw ? Number(raw) : NaN
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_PLANNER_TEST_DATA_COLUMNS
}

type Log = RunLog

/** The picked Sets a run can use, in the order the tester picked them.
 * Duplicates collapse. Any left out (deleted, another variant's, or with no
 * variant) are counted in the run log; the run carries on without them. */
export async function loadPickedSetsForRun(
  workspaceId: string,
  variantId: string,
  ids: string[] | undefined,
  log: Log,
): Promise<PickedTestDataSet[]> {
  const unique = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id.length > 0))]
  if (unique.length === 0) return []
  const sets = await findPickedSetsForRun(workspaceId, variantId, unique)
  const missing = unique.length - sets.length
  if (missing > 0) {
    logRunLine(log, 'warn', { stage: 'plan', result: 'skipped', said: [missing === 1
      ? "one Test Data Set picked for this run was deleted or isn't one of this app's Sets, so the run carries on without it"
      : `${missing} Test Data Sets picked for this run were deleted or aren't this app's Sets, so the run carries on without them`] })
  }
  if (sets.length > 0) {
    logRunLine(log, 'info', { stage: 'plan', result: 'done', said: [`uses the Test Data ${sets.length === 1 ? 'Set' : 'Sets'} picked for this run: ${sets.map((s) => `"${s.name}"`).join(', ')}`] })
  }
  return sets
}

/** The most extra tests one picked form Set adds to a plan, one per
 * answer that opens more required fields, when `MAX_FORM_PATH_TESTS` isn't
 * set. */
export const DEFAULT_MAX_FORM_PATH_TESTS = 5

/** `MAX_FORM_PATH_TESTS`: the most extra tests one picked Set made from a
 * form schema adds to a plan, one per answer that opens more required
 * fields. A whole number of at least 0 (0 plans none); anything else falls
 * back to the default. A cost cap, like `MAX_PLANNER_TEST_DATA_COLUMNS`. */
export function maxFormPathTests(): number {
  const raw = process.env.MAX_FORM_PATH_TESTS?.trim()
  const n = raw ? Number(raw) : NaN
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_FORM_PATH_TESTS
}

/** How one column's first-row value is shown to the planner. A secret
 * value is never shown: the planner is told to have OttoTester type it. */
export interface PickedColumnForPrompt {
  column: string
  shown: string
  /** The field's id on the page, on a Set made from a form schema whose
   * naming choice gives one. */
  pageId?: string
  /** On a column from a form schema, its field's details: the form's
   * outline. */
  form?: {
    label?: string
    required?: 'always' | 'someAnswers'
    requiredWhen?: string
    allowedValues?: string[]
    maxLength?: number
    minLength?: number
    minimum?: number
    maximum?: number
    format?: string
  }
}

/** An answer of a form that opens more required fields, which the planner
 * plans one extra test for. Fields go by their column names in the Set. */
export interface FormPathForPrompt {
  /** The answer in words: "when Country is USA: UNITED STATES". */
  when: string
  /** Each field to give the answer, and its value. */
  answer: Array<{ column: string; value: string }>
  /** The fields the answer opens. */
  opens: string[]
}

/** An answer the plan leaves out, and why: the importer couldn't record
 * it as data, more answers than `MAX_FORM_PATH_TESTS`, its fields don't fit
 * in the column cap, or a field it needs is no longer in the Set. */
export interface FormPathLeftOut {
  when?: string
  fields: string[]
  reason: 'notRecorded' | 'overLimit' | 'doesNotFit' | 'fieldMissing'
}

/** A column's field id on the page: set on a Set made from a form schema
 * with a naming choice, unless the field is gone from the form. */
export function pageIdOfColumn(column: Pick<ITestDataSetColumn, 'formField'>): string | undefined {
  return column.formField && !column.formField.notInForm ? column.formField.pageId : undefined
}

/** One picked Set as the planner's prompt shows it. */
export interface PickedSetForPrompt {
  id: string
  name: string
  rowCount: number
  columnCount: number
  firstRow: PickedColumnForPrompt[]
  /** Columns past the cap, named in the run log rather than the prompt. */
  hiddenColumns: string[]
  /** On a Set made from a form schema: the answers to plan one extra test
   * for, the answers the first row already gives (its main path fills the
   * fields they open), and the answers left out. Absent on any other Set,
   * so its prompt is unchanged. */
  form?: {
    paths: FormPathForPrompt[]
    firstRowGives: FormPathForPrompt[]
    leftOut: FormPathLeftOut[]
  }
  /** On a Set of rows a form should refuse: every row's label, and the
   * field and rule it breaks. A row the tester added has neither, and the
   * form should refuse it too. Such a Set gets no extra answer tests: its
   * rows are not valid paths through the form. */
  refusals?: RefusalForPrompt[]
}

/** One row of a Set of rows a form should refuse, as the planner sees it. */
export interface RefusalForPrompt {
  /** The row's place in the Set, from 1. */
  row: number
  label?: string
  /** The column the row breaks, and its field id on the page. */
  column?: string
  pageId?: string
  rule?: RefusalRule
}

/** The text that stands for a secret column's value wherever an agent
 * would otherwise see it. */
export const SECRET_VALUE_PLACEHOLDER = '[secret: call fill_from_test_data to type it]'

/** A first-row cell as text for the planner: the value in quotes, a file's
 * name, the secret placeholder, or "(empty)". */
function shownValue(set: PickedTestDataSet, column: PickedTestDataSet['columns'][number]): string {
  if (column.sensitive) return SECRET_VALUE_PLACEHOLDER
  const row = set.firstRow
  if (column.type === 'file') {
    const cell = column.id ? (row?.fileValues?.[column.id] as { originalName?: unknown } | undefined) : undefined
    return typeof cell?.originalName === 'string' ? `[file: ${cell.originalName}]` : '[no file]'
  }
  const value = row?.values?.[column.name] ?? column.default
  return value === undefined || value === '' ? '(empty)' : JSON.stringify(value)
}

/** A column as the planner sees it: its first-row value, and on a form
 * column, its field id on the page and its details. */
function columnForPrompt(set: PickedTestDataSet, c: PickedTestDataSet['columns'][number]): PickedColumnForPrompt {
  const pageId = pageIdOfColumn(c)
  const f = c.formField && !c.formField.notInForm ? c.formField : undefined
  const form = f
    ? {
        ...(f.label ? { label: f.label } : {}),
        ...(f.required ? { required: f.required } : {}),
        ...(f.requiredWhen ? { requiredWhen: f.requiredWhen } : {}),
        ...(f.allowedValues?.length ? { allowedValues: f.allowedValues } : {}),
        ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}),
        ...(f.minLength !== undefined ? { minLength: f.minLength } : {}),
        ...(f.minimum !== undefined ? { minimum: f.minimum } : {}),
        ...(f.maximum !== undefined ? { maximum: f.maximum } : {}),
        ...(f.format ? { format: f.format } : {}),
      }
    : undefined
  return { column: c.name, shown: shownValue(set, c), ...(pageId ? { pageId } : {}), ...(form ? { form } : {}) }
}

/** The first row's value in a column, as a run reads it. */
function firstRowValue(set: PickedTestDataSet, c: PickedTestDataSet['columns'][number]): string | undefined {
  return set.firstRow?.values?.[c.name] ?? c.default
}

/**
 * Which columns of a form Set the planner sees, and the answers it plans
 * one extra test for. Pure.
 *
 * Answers come only from `requiredWhenAnswer`, the condition the importer
 * recorded as data. A field required after an answer it couldn't record
 * (`requiredWhen` with no answer) is named as left out. Fields opened by
 * one answer share it. An answer the first row already gives isn't an
 * extra test: the main path fills what it opens.
 *
 * The rest are ranked by how many fields they open, ties going to the
 * answer whose field comes first, and at most `maxPaths` are planned. Each
 * planned answer's fields, its own and those it opens, are kept within
 * the column cap first; one that doesn't fit is left out, never planned
 * with fields missing. Then always-required fields fill the cap, then the
 * rest, shown in the Set's column order.
 */
export function formPlanOf(
  set: PickedTestDataSet,
  cap: number,
  maxPaths: number,
): { shown: PickedTestDataSet['columns']; hidden: string[]; form: NonNullable<PickedSetForPrompt['form']> } | null {
  const columns = set.columns
  const formColumns = columns.filter((c) => c.formField && !c.formField.notInForm)
  if (formColumns.length === 0) return null
  const byPath = new Map(formColumns.map((c) => [c.formField!.path, c]))
  const order = new Map(columns.map((c, i) => [c.name, i]))

  const leftOut: FormPathLeftOut[] = []
  const notRecorded = new Map<string, string[]>()
  const groups = new Map<string, FormPathForPrompt & { first: number }>()
  for (const c of formColumns) {
    const f = c.formField!
    if (f.required !== 'someAnswers') continue
    // Each answer that makes the field required is its own alternative: a
    // field two branches require opens in both answers' tests.
    const alternatives = f.requiredWhenAnswers?.length ? f.requiredWhenAnswers : [{ ...(f.requiredWhen ? { when: f.requiredWhen } : {}) }]
    for (const alt of alternatives) {
      if (!alt.answer?.length) {
        // No answer to give: a condition the importer could put in words
        // (an `else`), one it couldn't (a range, say), or a group the
        // form leaves optional. Each is named, so its fields never vanish.
        const key = alt.when ?? ''
        notRecorded.set(key, [...(notRecorded.get(key) ?? []), c.name])
        continue
      }
      const fields = alt.answer.map((a) => byPath.get(a.path))
      if (fields.some((x) => !x)) {
        leftOut.push({ ...(alt.when ? { when: alt.when } : {}), fields: [c.name], reason: 'fieldMissing' })
        continue
      }
      const key = JSON.stringify(alt.answer.map((a) => [a.path, a.value]).sort())
      const group = groups.get(key) ?? {
        when: alt.when ?? `when ${alt.answer.map((a, i) => `${fields[i]!.name} is ${a.value}`).join(' and ')}`,
        answer: alt.answer.map((a, i) => ({ column: fields[i]!.name, value: a.value })),
        opens: [],
        first: Math.min(...fields.map((x) => order.get(x!.name) ?? 0)),
      }
      if (!group.opens.includes(c.name)) group.opens.push(c.name)
      groups.set(key, group)
    }
  }
  for (const [when, fields] of notRecorded) leftOut.push({ ...(when ? { when } : {}), fields, reason: 'notRecorded' })

  const byName = new Map(columns.map((c) => [c.name, c]))
  const firstRowGives: FormPathForPrompt[] = []
  const candidates: Array<FormPathForPrompt & { first: number }> = []
  for (const g of groups.values()) {
    const given = g.answer.every((a) => firstRowValue(set, byName.get(a.column)!) === a.value)
    if (given) firstRowGives.push({ when: g.when, answer: g.answer, opens: g.opens })
    else candidates.push(g)
  }
  candidates.sort((a, b) => b.opens.length - a.opens.length || a.first - b.first)

  const keep = new Set<string>()
  const paths: FormPathForPrompt[] = []
  for (const g of candidates) {
    const strip = { when: g.when, answer: g.answer, opens: g.opens }
    if (paths.length >= maxPaths) {
      leftOut.push({ when: g.when, fields: g.opens, reason: 'overLimit' })
      continue
    }
    const needs = [...g.answer.map((a) => a.column), ...g.opens]
    const after = new Set([...keep, ...needs])
    if (after.size > cap) {
      leftOut.push({ when: g.when, fields: g.opens, reason: 'doesNotFit' })
      continue
    }
    for (const n of needs) keep.add(n)
    paths.push(strip)
  }
  // The main path's own required fields next, those the first row's
  // answers open included, then everything else, until the cap.
  const mainOpens = new Set(firstRowGives.flatMap((g) => g.opens))
  const tiers = [
    columns.filter((c) => c.formField?.required === 'always' || mainOpens.has(c.name)),
    columns,
  ]
  for (const tier of tiers) {
    for (const c of tier) {
      if (keep.size >= cap) break
      keep.add(c.name)
    }
  }
  return {
    shown: columns.filter((c) => keep.has(c.name)),
    hidden: columns.filter((c) => !keep.has(c.name)).map((c) => c.name),
    form: { paths, firstRowGives, leftOut },
  }
}

/** The run-log lines for a form Set's answers: those planned as extra
 * tests, and each one left out with why, so the log never implies
 * coverage the plan doesn't have. None for a Set not made from a form. */
export function formPathLogLines(set: PickedSetForPrompt, maxPaths: number): string[] {
  if (!set.form) return []
  const lines: string[] = []
  const { paths, firstRowGives, leftOut } = set.form
  if (paths.length > 0) {
    lines.push(`Test Data Set "${set.name}": the planner plans one extra test for each of these answers: ${paths.map((p) => p.when).join('; ')}.`)
  }
  if (firstRowGives.length > 0) {
    lines.push(`Test Data Set "${set.name}": the first row already gives ${firstRowGives.map((p) => p.when).join('; ')}, so the main path fills the fields it opens.`)
  }
  const why: Record<FormPathLeftOut['reason'], string> = {
    notRecorded: "the form's condition for it isn't one answer that OttoTester can give",
    overLimit: `more answers than the limit of ${maxPaths} extra ${maxPaths === 1 ? 'test' : 'tests'} per Set`,
    doesNotFit: "its fields don't fit in the columns shown to the planner",
    fieldMissing: 'a field its answer needs is no longer in the Set',
  }
  for (const l of leftOut) {
    // A condition with no words at all: the form doesn't say which answer.
    const reason = l.reason === 'notRecorded' && !l.when
      ? "the form doesn't say plainly which answer makes them required"
      : why[l.reason]
    lines.push(`Test Data Set "${set.name}": no extra test ${l.when ? `${l.when} ` : ''}(${l.fields.join(', ')}): ${reason}.`)
  }
  return lines
}

/** The picked Sets shaped for the planner's prompt: each Set's first row,
 * at most `cap` columns. A Set made from a form schema also carries the
 * answers to plan, at most `maxPaths` of them, with their fields kept
 * within the cap (`formPlanOf`). Any other Set shows its first `cap`
 * columns, as before. */
export function pickedSetsForPrompt(sets: PickedTestDataSet[], cap: number, maxPaths = maxFormPathTests()): PickedSetForPrompt[] {
  return sets.map((set) => {
    if (set.refusedRowsOf) return refusedSetForPrompt(set, cap)
    const plan = formPlanOf(set, cap, maxPaths)
    const shown = plan ? plan.shown : set.columns.slice(0, cap)
    return {
      id: set._id,
      name: set.name,
      rowCount: set.rowCount,
      columnCount: set.columns.length,
      firstRow: shown.map((c) => columnForPrompt(set, c)),
      hiddenColumns: plan ? plan.hidden : set.columns.slice(cap).map((c) => c.name),
      ...(plan ? { form: plan.form } : {}),
    }
  })
}

/** A Set of rows a form should refuse, for the planner: every row's field
 * and rule, and its columns within the cap, those the rows break first,
 * then always-required fields, then the rest, in the Set's order. Pure. */
function refusedSetForPrompt(set: PickedTestDataSet, cap: number): PickedSetForPrompt {
  const byPath = new Map(set.columns.filter((c) => c.formField).map((c) => [c.formField!.path, c]))
  const refusals: RefusalForPrompt[] = (set.refusals ?? []).map((r, i) => {
    const column = r.refusal ? byPath.get(r.refusal.path) : undefined
    const pageId = column ? pageIdOfColumn(column) : undefined
    return {
      row: i + 1,
      ...(r.label ? { label: r.label } : {}),
      ...(r.refusal ? { column: column?.name ?? r.refusal.path, rule: r.refusal.rule } : {}),
      ...(pageId ? { pageId } : {}),
    }
  })
  const broken = new Set(refusals.map((r) => r.column).filter(Boolean))
  const keep = new Set<string>()
  for (const tier of [
    set.columns.filter((c) => broken.has(c.name)),
    set.columns.filter((c) => c.formField?.required === 'always'),
    set.columns,
  ]) {
    for (const c of tier) {
      if (keep.size >= cap) break
      keep.add(c.name)
    }
  }
  return {
    id: set._id,
    name: set.name,
    rowCount: set.rowCount,
    columnCount: set.columns.length,
    firstRow: set.columns.filter((c) => keep.has(c.name)).map((c) => columnForPrompt(set, c)),
    hiddenColumns: set.columns.filter((c) => !keep.has(c.name)).map((c) => c.name),
    refusals,
  }
}

/** The picked Set a test chose (`chosenDataSetId`), or null. A Set that
 * was deleted since the plan, or isn't this variant's, is left out and the
 * log says so: the test then gets a Set OttoTester makes, as before. */
export async function loadChosenSetForTest(
  workspaceId: string,
  variantId: string,
  test: { name: string; chosenDataSetId?: string },
  log: Log,
  stage: 'write' | 'repair' = 'write',
): Promise<ITestDataSet | null> {
  if (!test.chosenDataSetId) return null
  const set = await findTestDataSetById(workspaceId, test.chosenDataSetId)
  if (!set || set.variantId !== variantId) {
    logRunLine(log, 'warn', { stage, result: 'skipped', test: test.name, said: ["the Test Data Set chosen for it was deleted or isn't one of this app's Sets, so OttoTester makes a Set for it instead"] })
    return null
  }
  logRunLine(log, 'info', { stage, result: 'started', test: test.name, said: [`explores with the first row of the Test Data Set "${set.name}"`] })
  return set
}

/** The Set and mapping a test reading a picked Set explores with. Once
 * the test has a link, its linked Set through the link's mapping: that is
 * what the run reads, so a column the tester remapped or renamed is used
 * by exploration too. Before then, the chosen Set with no mapping, so each
 * field reads its planned column. A link to a Set of another variant is
 * ignored, as the run would refuse it. */
export async function setForExploration(
  workspaceId: string,
  variantId: string,
  testCaseId: string,
  chosenSet: ITestDataSet,
): Promise<{ set: ITestDataSet; mappings: Record<string, string> }> {
  const linked = await findBoundLink(workspaceId, testCaseId)
  if (linked && linked.set.variantId === variantId) {
    return { set: linked.set, mappings: linked.binding.fieldMappings }
  }
  return { set: chosenSet, mappings: {} }
}

/** A test's planned field as the generator sees it when the test reads a
 * picked Set: `column` is the column it reads (the link's mapping, else its
 * planned column, else its key) and `value` is the first row's value
 * there, so exploration types the tester's real value; `freshPerRun`
 * follows the column. A secret column's value is never copied: the field
 * is marked `secret` and keeps no value. A field the Set has no column
 * for, or a value from a prerequisite test, keeps its value. */
export type FieldReadingPickedSet<F> = F & { fromPickedSet?: true; secret?: true; pageId?: string }

export function fieldsReadingPickedSet<
  F extends { key: string; value?: string; source: string; kind?: string; from?: unknown; column?: string; freshPerRun?: boolean },
>(
  fields: readonly F[],
  set: Pick<ITestDataSet, 'columns' | 'rows'>,
  mappings: Readonly<Record<string, string>> = {},
): Array<FieldReadingPickedSet<F>> {
  const byName = new Map(set.columns.filter((c) => !c.system).map((c) => [c.name, c]))
  const firstRow = set.rows[0]
  return fields.map((f) => {
    if (f.from) return f
    const columnName = mappings[f.key] ?? f.column ?? f.key
    const column = byName.get(columnName)
    if (!column) return columnName === f.column || columnName === f.key ? f : { ...f, column: columnName }
    // On a Set made from a form schema, the field's id on the page, so the
    // agent fills it by id instead of matching labels.
    const pageId = pageIdOfColumn(column)
    f = { ...f, column: column.name, ...(pageId ? { pageId } : {}) }
    if (column.sensitive) {
      const { value: _hidden, ...rest } = f
      return { ...rest, secret: true as const, fromPickedSet: true as const } as FieldReadingPickedSet<F>
    }
    if (column.type === 'file' || f.kind === 'file') return { ...f, fromPickedSet: true as const }
    const value = firstRow?.values?.[column.name] ?? column.default
    return {
      ...f,
      ...(value !== undefined ? { value } : {}),
      freshPerRun: column.freshPerRun === true,
      fromPickedSet: true as const,
    }
  })
}

/** The secret values of the Sets picked for a run, read once at run start
 * so the run's log, traces and agents hide them from the first line on. A
 * Set that was deleted or isn't this variant's is skipped, as the run
 * leaves it out (`loadPickedSetsForRun`). */
export async function secretValuesOfPickedSets(
  workspaceId: string,
  variantId: string,
  ids: string[] | undefined,
): Promise<string[]> {
  const unique = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id.length > 0))]
  const sets = await Promise.all(unique.map((id) => findTestDataSetById(workspaceId, id)))
  return sets.flatMap((set) => (set && set.variantId === variantId ? secretValuesOf(set) : []))
}
