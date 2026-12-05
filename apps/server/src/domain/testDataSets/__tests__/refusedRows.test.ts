/**
 * Rows a form should refuse, over the real SF-424 and SF-LLL forms and
 * small made-up columns for the cases the real forms don't have.
 *
 * Pure: no database. The real forms are the importer's own fixtures, read
 * through the importer, so these rows come from the same columns a tester's
 * import makes.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildFormSet, readFormSchemas } from '../formSchemaImport.js'
import {
  planRefusedRows,
  reconcileRefusedRows,
  refusedRowChanges,
  refusalKey,
  type RefusedRowsPlan,
} from '../refusedRows.js'
import type { ITestDataSetColumn, ITestDataSetFormField, ITestDataSetRow } from '@server/db/models/TestDataSet.js'

const FIXTURES = join(__dirname, 'fixtures', 'form-schemas')
const realForm = (file: string) => {
  const read = readFormSchemas([{ name: file, text: readFileSync(join(FIXTURES, file), 'utf8') }])
  expect(read.refused).toEqual([])
  const built = buildFormSet(read.forms[0], 'doubleDash')
  const columns: ITestDataSetColumn[] = built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false }))
  return { columns, baseline: built.rows[0] }
}

/** A column with a form field, made up for one case. */
const col = (name: string, field: Partial<ITestDataSetFormField> = {}, rest: Partial<ITestDataSetColumn> = {}): ITestDataSetColumn => ({
  id: `id-${name}`,
  name,
  type: 'string',
  sensitive: false,
  system: false,
  ...rest,
  formField: { path: name, ...field },
})

/** The cells a row changes from the baseline. */
const changedCells = (row: { values: Record<string, string> }, baseline: Record<string, string>) =>
  Object.keys({ ...row.values, ...baseline }).filter((k) => (row.values[k] ?? '') !== (baseline[k] ?? '')).sort()

describe('the real SF-424 form', () => {
  const { columns, baseline } = realForm('sf424-api.json')
  const plan = planRefusedRows(columns, baseline, 200)

  it('makes one row per rule, with the counts the import dialog shows', () => {
    expect(plan.problem).toBeUndefined()
    expect(plan.byRule).toEqual({ required: 39, notAllowed: 5, tooLong: 47, wrongFormat: 7 })
    expect(plan.rows).toHaveLength(98)
    expect(plan.leftOut).toBe(0)
  })

  it('changes only the broken cell and the cells its answer sets, and names the field and rule', () => {
    for (const row of plan.rows) {
      const changed = changedCells(row, baseline.values)
      // The broken cell changes, except a branch field left empty: it is
      // empty in the baseline too, and the row gives the answer instead.
      if (row.refusal.answer && row.refusal.rule === 'required') expect(changed.length).toBeGreaterThan(0)
      else expect(changed).toContain(row.brokenColumn)
      expect(changed.filter((c) => c !== row.brokenColumn && !row.setupColumns.includes(c))).toEqual([])
      expect(row.variationKey).toBe(refusalKey(row.refusal.path, row.refusal.rule))
      expect(row.label).toContain(`(${row.brokenColumn})`)
    }
    const empty = plan.rows.find((r) => r.refusal.rule === 'required')!
    // An empty value, never a missing one, so a column default can't fill it.
    expect(empty.values[empty.brokenColumn]).toBe('')
    expect(empty.label).toMatch(/ left empty/)
  })

  const alwaysEmpty = (r: RefusedRowsPlan['rows'][number]) =>
    r.refusal.rule === 'required' && columns.find((c) => c.name === r.brokenColumn)!.formField!.required === 'always'
  const always = plan.rows.filter(alwaysEmpty).length

  it('puts always-required fields first', () => {
    expect(always).toBeGreaterThan(0)
    expect(plan.rows.slice(0, always).every(alwaysEmpty)).toBe(true)
    expect(plan.rows.slice(always).some(alwaysEmpty)).toBe(false)
  })

  it('caps the rows, always-required fields first, and counts the rest', () => {
    const capped = planRefusedRows(columns, baseline, 50)
    expect(capped.rows).toHaveLength(50)
    expect(capped.leftOut).toBe(48)
    expect(capped.rows.slice(0, always).every(alwaysEmpty)).toBe(true)
    expect(Object.values(capped.byRule).reduce((a, b) => a + b, 0)).toBe(50)
  })
})

describe('the real SF-LLL form', () => {
  const { columns, baseline } = realForm('sflll-api.json')
  const plan = planRefusedRows(columns, baseline, 200)

  it('makes its rows and skips the fields whose answer the form does not record', () => {
    expect(plan.problem).toBeUndefined()
    expect(plan.rows).toHaveLength(45)
    const notRecorded = plan.skipped.filter((s) => s.why === 'answerNotRecorded').map((s) => s.column)
    expect(notRecorded).toHaveLength(4)
    expect(notRecorded).toEqual(expect.arrayContaining([
      'lobbying_registrant--address--street1',
      'lobbying_registrant--address--city',
    ]))
  })

  it('gives a branch field its answer first, and fills the other fields that answer opens', () => {
    const behind = plan.rows.filter((r) => r.refusal.answer)
    expect(behind.length).toBeGreaterThan(0)
    for (const row of behind) {
      const byPath = new Map(columns.map((c) => [c.formField?.path, c.name]))
      for (const a of row.refusal.answer!) expect(row.values[byPath.get(a.path)!]).toBe(a.value)
      expect(row.setupColumns.length).toBeGreaterThan(0)
    }
  })
})

describe('the first row', () => {
  it('is refused when a value is off its list, naming the field and the value', () => {
    const columns = [col('submission_type', { label: 'Submission Type', allowedValues: ['Application', 'Changed'] })]
    const plan = planRefusedRows(columns, { values: { submission_type: 'Draft' } }, 200)
    expect(plan.rows).toEqual([])
    expect(plan.problem).toEqual({ column: 'submission_type', label: 'Submission Type', rule: 'notAllowed', value: 'Draft' })
  })

  it('is refused when a date is not a real day', () => {
    const plan = planRefusedRows([col('start', { format: 'date' })], { values: { start: '2026-02-30' } }, 200)
    expect(plan.problem).toMatchObject({ column: 'start', rule: 'wrongFormat', value: '2026-02-30' })
    expect(planRefusedRows([col('start', { format: 'date' })], { values: { start: '2028-02-29' } }, 200).problem).toBeUndefined()
  })

  it('is refused when an always-required field is empty', () => {
    const plan = planRefusedRows([col('name', { required: 'always' })], { values: {} }, 200)
    expect(plan.problem).toMatchObject({ column: 'name', rule: 'required' })
  })

  it('is refused when a field an answer it gives opens is empty', () => {
    const columns = [
      col('country', { allowedValues: ['USA', 'CAN'] }),
      col('state', { required: 'someAnswers', requiredWhenAnswers: [{ when: 'when Country is USA', answer: [{ path: 'country', value: 'USA' }] }] }),
    ]
    expect(planRefusedRows(columns, { values: { country: 'USA' } }, 200).problem).toMatchObject({ column: 'state', rule: 'required' })
    expect(planRefusedRows(columns, { values: { country: 'CAN' } }, 200).problem).toBeUndefined()
  })

  it('leaves files, ids the app assigns and fields gone from the form out of the check', () => {
    const columns = [
      col('upload', { required: 'always' }, { type: 'file' }),
      col('record_id', { required: 'always', format: 'uuid' }),
      col('old', { required: 'always', notInForm: true }),
      col('name', { required: 'always' }),
    ]
    const plan = planRefusedRows(columns, { values: { name: 'Casey' } }, 200)
    expect(plan.problem).toBeUndefined()
    expect(plan.rows.map((r) => r.brokenColumn)).toEqual(['name'])
  })
})

describe('one broken rule per row', () => {
  it('skips a rule whose only break would also break another rule', () => {
    // A value one character too long can't also be on the list.
    const columns = [col('code', { allowedValues: ['A', 'B'], maxLength: 1 })]
    const plan = planRefusedRows(columns, { values: { code: 'A' } }, 200)
    expect(plan.rows.map((r) => r.refusal.rule)).toEqual(['notAllowed'])
    expect(plan.rows[0].values.code).toBe('N')
    expect(plan.skipped).toEqual([{ column: 'code', why: 'breaksTwoRules' }])
  })

  it('finds a value off the list that keeps the field\'s format and length', () => {
    const columns = [
      col('contact', { format: 'email', allowedValues: ['casey@example.com'] }),
      col('flag', { allowedValues: ['N'], maxLength: 1 }),
    ]
    const plan = planRefusedRows(columns, { values: { contact: 'casey@example.com', flag: 'N' } }, 200)
    const off = (column: string) => plan.rows.find((r) => r.brokenColumn === column && r.refusal.rule === 'notAllowed')!.values[column]
    expect(off('contact')).toBe('someone.else@example.com')
    expect(off('flag')).toHaveLength(1)
    expect(off('flag')).not.toBe('N')
  })

  it('breaks a length limit by one character and an email by its shape', () => {
    const columns = [
      col('legal_name', { label: 'Legal Name', maxLength: 5 }),
      col('email', { label: 'Email', format: 'email', maxLength: 30 }),
    ]
    const plan = planRefusedRows(columns, { values: { legal_name: 'Acme', email: 'casey@example.com' } }, 200)
    const by = (rule: string, column: string) => plan.rows.find((r) => r.refusal.rule === rule && r.brokenColumn === column)!
    expect(by('tooLong', 'legal_name').values.legal_name).toHaveLength(6)
    expect(by('tooLong', 'legal_name').label).toBe('Legal Name (legal_name) over 5 characters')
    expect(by('tooLong', 'email').values.email).toHaveLength(31)
    expect(by('tooLong', 'email').values.email).toMatch(/@example\.com$/)
    expect(by('wrongFormat', 'email').values.email).not.toContain('@')
    expect(by('wrongFormat', 'email').label).toBe('Email (email) not an email address')
  })
})

describe('a field behind an answer', () => {
  const opens = { when: 'when Country is USA', answer: [{ path: 'country', value: 'USA' }] }
  const columns = [
    col('country', { allowedValues: ['USA', 'CAN'] }),
    col('state', { label: 'State', required: 'someAnswers', requiredWhenAnswers: [opens], maxLength: 2 }),
    col('zip', { label: 'Zip', required: 'someAnswers', requiredWhenAnswers: [opens] }),
    col('notes', { required: 'someAnswers', requiredWhen: 'when the form is late' }),
  ]
  const plan = planRefusedRows(columns, { values: { country: 'CAN' } }, 200)

  it('gives the answer and fills the other fields it opens, then breaks one rule', () => {
    const row = plan.rows.find((r) => r.brokenColumn === 'state' && r.refusal.rule === 'required')!
    expect(row.values).toMatchObject({ country: 'USA', state: '' })
    expect(row.values.zip).toBeTruthy()
    expect(row.setupColumns.sort()).toEqual(['country', 'zip'])
    expect(row.refusal).toEqual({ path: 'state', rule: 'required', answer: opens.answer })
    expect(row.label).toBe('State (state) left empty, when Country is USA')
  })

  it('fills a field two answers open together, so a row breaks only its own rule', () => {
    // USA opens State; USA together with a company opens the EIN. Giving
    // both answers for the EIN row opens State too, which must be filled.
    const usa = { path: 'country', value: 'USA' }
    const nested = [
      col('country', { allowedValues: ['USA', 'CAN'] }),
      col('type', { allowedValues: ['Person', 'Company'] }),
      col('state', { label: 'State', required: 'someAnswers', requiredWhenAnswers: [{ when: 'when Country is USA', answer: [usa] }] }),
      col('ein', { label: 'EIN', required: 'someAnswers', requiredWhenAnswers: [{ when: 'when Country is USA and Type is Company', answer: [usa, { path: 'type', value: 'Company' }] }] }),
    ]
    const p = planRefusedRows(nested, { values: { country: 'CAN', type: 'Person' } }, 200)
    const ein = p.rows.find((r) => r.brokenColumn === 'ein')!
    expect(ein.values).toMatchObject({ country: 'USA', type: 'Company', ein: '' })
    expect(ein.values.state).toBeTruthy()
    expect(ein.setupColumns.sort()).toEqual(['country', 'state', 'type'])
  })

  it('skips a field whose answer is not recorded', () => {
    expect(plan.skipped).toContainEqual({ column: 'notes', why: 'answerNotRecorded' })
    expect(plan.rows.some((r) => r.brokenColumn === 'notes')).toBe(false)
  })
})

describe('making the rows again after the main Set changed', () => {
  const name = col('name', { label: 'Name', required: 'always', maxLength: 10 })
  const city = col('city', { label: 'City', required: 'always' })
  const baseline = { name: 'Casey', city: 'Austin' }
  const oldPlan = planRefusedRows([name, city], { values: baseline }, 200)
  const row = (p: RefusedRowsPlan['rows'][number], id: string, edits: Record<string, string> = {}, label = p.label): ITestDataSetRow => ({
    id, values: { ...p.values, ...edits }, consumed: false, variationKey: p.variationKey, label, refusal: p.refusal,
  })
  const [nameEmpty, cityEmpty, nameLong] = [
    oldPlan.rows.find((r) => r.variationKey === refusalKey('name', 'required'))!,
    oldPlan.rows.find((r) => r.variationKey === refusalKey('city', 'required'))!,
    oldPlan.rows.find((r) => r.variationKey === refusalKey('name', 'tooLong'))!,
  ]
  const added: ITestDataSetRow = { id: 'mine', values: { name: '!!', city: 'Austin' }, consumed: false }
  const existing = [
    // The tester edited the city in the "name left empty" row.
    row(nameEmpty, 'r1', { city: 'Dallas' }),
    // ... and renamed the "city left empty" row, and typed into its broken cell.
    row(cityEmpty, 'r2', { city: 'typed' }, 'My own name'),
    row(nameLong, 'r3'),
    added,
  ]
  // The new version drops City and allows 12 characters for Name.
  const newName = col('name', { label: 'Name', required: 'always', maxLength: 12 })
  const plan = planRefusedRows([newName], { values: { name: 'Casey' } }, 200)
  const rows = reconcileRefusedRows(existing, baseline, plan, () => 'new-id', oldPlan)

  it('keeps a row whose rule still exists, with its id and the edits to its other cells', () => {
    const r = rows.find((x) => x.variationKey === refusalKey('name', 'required'))!
    expect(r.id).toBe('r1')
    expect(r.values).toMatchObject({ name: '', city: 'Dallas' })
  })

  it('removes a row whose rule is gone, keeps rows the tester added, and follows the new rule', () => {
    expect(rows.some((x) => x.variationKey === refusalKey('city', 'required'))).toBe(false)
    expect(rows.find((x) => x.id === 'mine')).toEqual(added)
    const long = rows.find((x) => x.variationKey === refusalKey('name', 'tooLong'))!
    expect(long.id).toBe('r3')
    expect(long.values.name).toHaveLength(13)
    // A label still as it was made follows the new limit.
    expect(long.label).toBe('Name (name) over 12 characters')
  })

  it('keeps a label the tester renamed', () => {
    const renamed = row(nameLong, 'r3', {}, 'Too long, checked by hand')
    const again = reconcileRefusedRows([renamed], baseline, plan, () => 'new-id', oldPlan)
    expect(again.find((x) => x.id === 'r3')!.label).toBe('Too long, checked by hand')
  })

  it('counts rows added, removed and kept, leaving the tester\'s own rows out', () => {
    const withZip = planRefusedRows([newName, col('zip', { required: 'always' })], { values: { name: 'Casey', zip: '78701' } }, 200)
    expect(refusedRowChanges(existing, withZip)).toEqual({ added: 1, removed: 1, kept: 2 })
  })
})
