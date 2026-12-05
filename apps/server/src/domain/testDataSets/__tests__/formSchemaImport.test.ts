/**
 * The form-schema importer, over real simpler.grants.gov forms and small
 * made-up schemas for the cases the real forms don't have.
 *
 * Pure: no database. The real forms are in `fixtures/form-schemas/`,
 * copied as published (public domain), so a change that breaks reading a
 * real file fails here.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildFormSet,
  pageIdFor,
  planFormSchemaUpdate,
  readFormSchemas,
  valueFitsType,
  madeUpValue,
  type FormFieldPlan,
  type FormSchemaUpload,
  type ReadForm,
} from '../formSchemaImport.js'
import type { ITestDataSetColumn, ITestDataSetRow } from '@server/db/models/TestDataSet.js'

const FIXTURES = join(__dirname, 'fixtures', 'form-schemas')
const real = (path: string): FormSchemaUpload => ({
  name: path.split('/').pop()!,
  text: readFileSync(join(FIXTURES, path), 'utf8'),
})
const json = (name: string, doc: unknown): FormSchemaUpload => ({ name, text: JSON.stringify(doc) })
const one = (doc: unknown, name = 'form.json'): ReadForm => {
  const r = readFormSchemas([json(name, doc)])
  expect(r.refused).toEqual([])
  return r.forms[0]
}
const refusal = (...files: FormSchemaUpload[]): string => {
  const r = readFormSchemas(files)
  expect(r.forms).toHaveLength(0)
  return r.refused[0].reason
}
const field = (form: ReadForm, column: string): FormFieldPlan => {
  const f = form.fields.find((x) => x.column === column)
  if (!f) throw new Error(`no field ${column}`)
  return f
}

describe('real simpler.grants.gov forms', () => {
  const read = readFormSchemas([
    real('key_contacts/json_schema.json'),
    real('project_narrative_attachment/json_schema.json'),
    real('sf424-api.json'),
  ])
  const [keyContacts, narrative, sf424] = read.forms

  it('reads all three in full, refusing none', () => {
    expect(read.refused).toEqual([])
    expect(read.forms.map((f) => f.fileIndex)).toEqual([0, 1, 2])
  })

  it('Key Contacts: follows allOf-wrapped $defs, a list, if/then, and its example', () => {
    expect(keyContacts.fields).toHaveLength(20)
    expect(keyContacts.lists).toEqual([{ column: 'key_contacts', maxItems: 4 }])
    expect(keyContacts.examples).toHaveLength(1)
    // No title, id or version in a generated file: named by its file.
    expect(keyContacts.formId).toBeUndefined()
    expect(keyContacts.version).toBeUndefined()
    expect(keyContacts.suggestedSetName).toBe('json_schema')
    expect(field(keyContacts, 'applicant_organization_name')).toMatchObject({ type: 'string', required: 'always', maxLength: 60, label: 'Applicant Organization Name' })
    expect(field(keyContacts, 'key_contacts[0]--name--first_name')).toMatchObject({ required: 'always', maxLength: 35, label: 'First Name' })
    expect(field(keyContacts, 'key_contacts[0]--email')).toMatchObject({ format: 'email' })
    expect(field(keyContacts, 'key_contacts[0]--address--state')).toMatchObject({
      required: 'someAnswers',
      requiredWhen: 'when Country is USA: UNITED STATES',
    })
    const built = buildFormSet(keyContacts, 'doubleDash')
    expect(built.rows).toHaveLength(1)
    expect(built.rows[0].values['key_contacts[0]--name--first_name']).toBe('Sue')
    // Every always-required field has an example value: nothing made up.
    expect(built.madeUpCount).toBe(0)
  })

  it('Project Narrative Attachment: an attachment id stays blank, one row per example', () => {
    expect(narrative.fields.map((f) => f.column)).toEqual(['attachments[0]'])
    expect(field(narrative, 'attachments[0]').blank).toBe('appAssignedId')
    const built = buildFormSet(narrative, 'none')
    expect(built.rows).toEqual([{ values: {} }, { values: {} }])
  })

  it('SF-424 inside an API response: found beside ui_schema and rule_schema, with its id, name and version', () => {
    expect(sf424.foundInside).toBe(true)
    expect(sf424.formId).toBe('1623b310-85be-496a-b84b-34bdee22a68a')
    expect(sf424.version).toBe('4.0')
    expect(sf424.suggestedSetName).toBe('Application for Federal Assistance (SF-424)')
    expect(sf424.fields).toHaveLength(71)
    // readOnly fields get no column.
    expect(sf424.fields.some((f) => f.column === 'state_receive_date')).toBe(false)
    expect(field(sf424, 'date_received').type).toBe('date')
    expect(field(sf424, 'applicant_type_code[0]')).toMatchObject({ required: 'always', label: 'Type of Applicant' })
    expect(field(sf424, 'areas_affected').blank).toBe('appAssignedId')
    // A field with no type gets a text column and is listed.
    expect(field(sf424, 'applicant--street1')).toMatchObject({ type: 'string', untyped: true })
  })

  it('SF-424 has no examples, so always-required fields get made-up values marked Please confirm', () => {
    const built = buildFormSet(sf424, 'doubleDash')
    expect(built.rows).toHaveLength(1)
    expect(built.madeUpCount).toBe(36)
    // An allowed value from its list.
    expect(built.rows[0].values.submission_type).toBe('Preapplication')
    const first = built.columns.find((c) => c.name === 'contact_person--first_name')!
    expect(first.needsReview).toBe(true)
    expect(first.formField).toEqual({
      path: 'contact_person--first_name',
      pageId: 'contact_person--first_name',
      label: 'First Name',
      required: 'always',
      maxLength: 35,
      minLength: 1,
      madeUpCount: 1,
    })
    // An optional field stays blank and isn't marked.
    expect(built.rows[0].values.revision_type).toBeUndefined()
    expect(built.columns.find((c) => c.name === 'revision_type')!.needsReview).toBeUndefined()
    // An id the app assigns stays blank even when required.
    expect(built.rows[0].values.areas_affected).toBeUndefined()
  })
})

describe('answers that open more required fields', () => {
  const [sf424, sflll] = readFormSchemas([real('sf424-api.json'), real('sflll-api.json')]).forms

  it('records a plain if/then answer as data, and a list that must contain a value as its first item', () => {
    expect(field(sf424, 'applicant--state')).toMatchObject({
      required: 'someAnswers',
      requiredWhen: 'when Country is USA: UNITED STATES',
      requiredWhenAnswers: [{ when: 'when Country is USA: UNITED STATES', answer: [{ path: 'applicant--country', value: 'USA: UNITED STATES' }] }],
    })
    expect(field(sf424, 'applicant_type_other_specify')).toMatchObject({
      requiredWhen: 'when Type of Applicant includes X: Other (specify)',
      requiredWhenAnswers: [{ when: 'when Type of Applicant includes X: Other (specify)', answer: [{ path: 'applicant_type_code[0]', value: 'X: Other (specify)' }] }],
    })
    expect(field(sflll, 'reporting_entity--prime_reporting_entity').requiredWhenAnswers)
      .toEqual([{ when: 'when Entity Type is SubAwardee', answer: [{ path: 'reporting_entity--entity_type', value: 'SubAwardee' }] }])
    // The column keeps it, for a Create Tests run to read.
    expect(buildFormSet(sf424, 'doubleDash').columns.find((c) => c.name === 'applicant--state')!.formField!.requiredWhenAnswers)
      .toEqual([{ when: 'when Country is USA: UNITED STATES', answer: [{ path: 'applicant--country', value: 'USA: UNITED STATES' }] }])
  })

  it('carries an answer down to the fields required inside a group it opens, and joins it with an inner one', () => {
    const form = one({
      type: 'object',
      properties: {
        plan: { type: 'string', enum: ['Free', 'Paid'], title: 'Plan' },
        address: {
          type: 'object',
          required: ['city'],
          properties: {
            city: { type: 'string' },
            country: { type: 'string', title: 'Country' },
            state: { type: 'string' },
            note: { type: 'string' },
          },
          if: { properties: { country: { const: 'USA' } } },
          then: { required: ['state'] },
        },
      },
      if: { properties: { plan: { const: 'Paid' } } },
      then: { required: ['address'] },
    })
    expect(field(form, 'address--city')).toMatchObject({
      required: 'someAnswers',
      requiredWhen: 'when Plan is Paid',
      requiredWhenAnswers: [{ when: 'when Plan is Paid', answer: [{ path: 'plan', value: 'Paid' }] }],
    })
    // A field the group requires only after its own answer keeps that
    // answer: anyone may fill the group, so the plan's answer isn't needed.
    expect(field(form, 'address--state')).toMatchObject({
      requiredWhen: 'when Country is USA',
      requiredWhenAnswers: [{ when: 'when Country is USA', answer: [{ path: 'address--country', value: 'USA' }] }],
    })
    // A field the group doesn't require stays optional.
    expect(field(form, 'address--note').required).toBeUndefined()
    // A row that gives the answer fills the group's required field.
    const paid = { ...form, examples: [{ plan: 'Paid' }] }
    expect(buildFormSet(paid, 'none').rows[0].values['address--city']).toBeTruthy()
    expect(buildFormSet({ ...form, examples: [{ plan: 'Free' }] }, 'none').rows[0].values['address--city']).toBeUndefined()
  })

  it('records words but no answer for an else branch, since no one answer opens it', () => {
    const form = one({
      type: 'object',
      properties: { plan: { type: 'string', enum: ['Free', 'Paid'], title: 'Plan' }, card: { type: 'string' } },
      if: { properties: { plan: { const: 'Free' } } },
      else: { required: ['card'] },
    })
    expect(field(form, 'card')).toMatchObject({ required: 'someAnswers', requiredWhen: "when Plan isn't Free" })
    expect(field(form, 'card').requiredWhenAnswers).toEqual([{ when: "when Plan isn't Free" }])
  })

  it('keeps every answer that requires a field: two branches give two alternatives', () => {
    const form = one({
      type: 'object',
      properties: {
        a: { type: 'string', title: 'A' },
        b: { type: 'string', title: 'B' },
        shared: { type: 'string' },
      },
      allOf: [
        { if: { properties: { a: { const: 'x' } } }, then: { required: ['shared'] } },
        { if: { properties: { b: { const: 'y' } } }, then: { required: ['shared'] } },
      ],
    })
    expect(field(form, 'shared')).toMatchObject({
      required: 'someAnswers',
      requiredWhen: 'when A is x or when B is y',
      requiredWhenAnswers: [
        { when: 'when A is x', answer: [{ path: 'a', value: 'x' }] },
        { when: 'when B is y', answer: [{ path: 'b', value: 'y' }] },
      ],
    })
    // Either answer in a row fills it.
    expect(buildFormSet({ ...form, examples: [{ b: 'y' }] }, 'none').rows[0].values.shared).toBeTruthy()
  })

  it('fills the fields a row\'s own answer opens, so the row stays fillable', () => {
    // SF-LLL has no examples, so its report type is made up as the first
    // allowed value, MaterialChange, which opens three required fields.
    const built = buildFormSet(sflll, 'none')
    expect(built.rows[0].values.report_type).toBe('MaterialChange')
    for (const opened of ['material_change_year', 'material_change_quarter', 'last_report_date']) {
      expect(built.rows[0].values[opened]).toBeTruthy()
      expect(built.columns.find((c) => c.name === opened)).toMatchObject({ needsReview: true, formField: { madeUpCount: 1 } })
    }
    // An answer the row doesn't give leaves its fields blank.
    expect(built.rows[0].values['reporting_entity--prime_reporting_entity']).toBeUndefined()
  })
})

describe('finding the schema in a file', () => {
  it('reads a file with no $schema as a schema', () => {
    const form = one({ type: 'object', properties: { name: { type: 'string' } } })
    expect(form.fields.map((f) => f.column)).toEqual(['name'])
    expect(form.foundInside).toBe(false)
  })

  it('takes the shallowest object that looks like a schema, not one nested inside it', () => {
    const form = one({ data: { form_id: 'f-1', form_version: '2.1', form_name: 'Grant form', form_json_schema: { type: 'object', properties: { amount: { type: 'number' } } } } })
    expect(form).toMatchObject({ formId: 'f-1', version: '2.1', formName: 'Grant form', foundInside: true })
  })

  it('refuses a file with two schemas at the same depth', () => {
    expect(refusal(json('two.json', { a: { type: 'object', properties: { x: {} } }, b: { type: 'object', properties: { y: {} } } })))
      .toBe("It holds more than one form schema at the same level, so OttoTester can't tell which one is the form. This file will be left out.")
  })

  it('refuses a file that is not JSON, or holds no schema with fields', () => {
    expect(refusal({ name: 'x.json', text: '{ nope' })).toBe("It isn't a JSON file. This file will be left out.")
    expect(refusal(json('empty.json', { hello: 'world' }))).toBe('It holds no form schema with fields. This file will be left out.')
  })

  it('refuses a file over 2 MB', () => {
    expect(refusal({ name: 'big.json', text: ' '.repeat(2 * 1024 * 1024 + 1) })).toBe('It is over 2 MB. This file will be left out.')
  })

  it('refuses a form whose files come to over 4 MB together, since its Set keeps them all', () => {
    // Three supporting files just under 2 MB each, padded with spaces.
    const pad = ' '.repeat(2 * 1024 * 1024 - 200)
    const defs = (i: number) => ({ name: `defs${i}.json`, text: `{"$defs":{"d":{"type":"string"}}}${pad}` })
    const r = readFormSchemas([
      json('form.json', { type: 'object', properties: { a: { $ref: 'defs1.json#/$defs/d' }, b: { $ref: 'defs2.json#/$defs/d' }, c: { $ref: 'defs3.json#/$defs/d' } } }),
      defs(1), defs(2), defs(3),
    ])
    expect(r.forms).toHaveLength(0)
    expect(r.refused.find((x) => x.fileName === 'form.json')!.reason)
      .toBe('It and the files it uses come to over 4 MB together. This file will be left out.')
  })

  it('takes the $id as the identity, before an id beside the schema', () => {
    expect(one({ $id: 'https://forms.test/sf1', type: 'object', properties: { a: { type: 'string' } } }).formId).toBe('https://forms.test/sf1')
  })
})

describe('references and merging', () => {
  it('follows a reference to another file in the batch, which is kept as a supporting file', () => {
    const r = readFormSchemas([
      json('form.json', { type: 'object', properties: { contact: { $ref: 'common.json#/$defs/person' } } }),
      json('common.json', { $defs: { person: { type: 'object', required: ['first'], properties: { first: { type: 'string', maxLength: 20 } } } } }),
    ])
    expect(r.refused).toEqual([])
    expect(r.forms).toHaveLength(1)
    expect(r.forms[0].fields.map((f) => f.column)).toEqual(['contact--first'])
    expect(r.forms[0].sourceFiles.map((f) => f.name)).toEqual(['form.json', 'common.json'])
    expect(r.supporting).toEqual([{ fileIndex: 1, fileName: 'common.json', usedBy: ['form'] }])
  })

  it('refuses a reference that points nowhere, and one that loops', () => {
    expect(refusal(json('f.json', { type: 'object', properties: { a: { $ref: '#/$defs/missing' } } })))
      .toBe('The reference #/$defs/missing points to nothing in this file or the other files added. This file will be left out.')
    expect(refusal(json('f.json', { type: 'object', properties: { node: { $ref: '#/$defs/node' } }, $defs: { node: { type: 'object', properties: { child: { $ref: '#/$defs/node' } } } } })))
      .toBe('The reference #/$defs/node leads back to itself. This file will be left out.')
  })

  it('merges allOf into one field, the field\'s own title winning', () => {
    const form = one({ type: 'object', properties: { org: { allOf: [{ $ref: '#/$defs/name' }], title: 'Organization' } }, $defs: { name: { type: 'string', maxLength: 60, title: 'Name' } } })
    expect(field(form, 'org')).toMatchObject({ type: 'string', maxLength: 60, label: 'Organization' })
  })

  it('keeps every allOf rule: the tighter limits and the values both lists allow', () => {
    const form = one({
      type: 'object',
      required: ['name', 'size'],
      properties: {
        name: { allOf: [{ type: 'string', maxLength: 3 }, { type: 'string', maxLength: 10, minLength: 2 }] },
        size: { allOf: [{ enum: ['S', 'M', 'L'] }, { enum: ['M', 'L', 'XL'] }] },
      },
    })
    expect(field(form, 'name')).toMatchObject({ maxLength: 3, minLength: 2 })
    expect(field(form, 'size').allowedValues).toEqual(['M', 'L'])
    const built = buildFormSet(form, 'none')
    expect(built.rows[0].values.name.length).toBeLessThanOrEqual(3)
    expect(built.rows[0].values.size).toBe('M')
  })

  it('refuses a field whose rules no value can meet together', () => {
    expect(refusal(json('f.json', { type: 'object', properties: { size: { allOf: [{ enum: ['S'] }, { enum: ['L'] }] } } })))
      .toBe('The field size has rules that no value can meet together. This file will be left out.')
    expect(refusal(json('f.json', { type: 'object', properties: { when: { allOf: [{ type: 'string', format: 'date' }, { format: 'email' }] } } })))
      .toBe('The field when has rules that no value can meet together. This file will be left out.')
  })

  it('reads fields a branch adds inside a group the form already has, required for some answers', () => {
    const form = one({
      type: 'object',
      required: ['address'],
      properties: {
        country: { type: 'string', title: 'Country' },
        address: { type: 'object', required: ['city'], properties: { city: { type: 'string', maxLength: 20 } } },
      },
      if: { properties: { country: { const: 'USA' } } },
      then: { properties: { address: { required: ['zip'], properties: { zip: { type: 'string' }, city: { maxLength: 5 } } } } },
    })
    expect(form.fields.map((f) => f.column)).toEqual(['country', 'address--city', 'address--zip'])
    expect(field(form, 'address--zip')).toMatchObject({ type: 'string', required: 'someAnswers', requiredWhen: 'when Country is USA' })
    // The branch's rule holds only for some answers, so it doesn't replace
    // the field's own.
    expect(field(form, 'address--city')).toMatchObject({ required: 'always', maxLength: 20 })
  })

  it('reads a oneOf of titled constants as allowed values', () => {
    const form = one({ type: 'object', properties: { size: { oneOf: [{ const: 'S', title: 'Small' }, { const: 'L', title: 'Large' }] } } })
    expect(field(form, 'size')).toMatchObject({ type: 'string', allowedValues: ['S', 'L'] })
  })

  it('refuses a field whose type is a choice of kinds', () => {
    expect(refusal(json('budget.json', { type: 'object', properties: { amount: { anyOf: [{ type: 'number' }, { type: 'string' }] } } })))
      .toBe("The field amount can be a number or text. OttoTester can't tell which column type to give it, so this file will be left out.")
  })
})

describe('columns', () => {
  it('refuses two fields that would get one column name, naming both', () => {
    expect(refusal(json('contacts.json', { type: 'object', properties: { 'contact--email': { type: 'string' }, contact: { type: 'object', properties: { email: { type: 'string' } } } } })))
      .toBe('Two fields would get the same column name, contact--email: a field named that, and email inside contact. This file will be left out.')
  })

  it('refuses a field name with a dot or a leading $', () => {
    expect(refusal(json('f.json', { type: 'object', properties: { 'a.b': { type: 'string' }, $c: { type: 'string' } } })))
      .toBe("These fields have names a column can't hold, because of a dot or a leading $: a.b, $c. This file will be left out.")
  })

  it('refuses more than 10 levels, and more than 500 fields', () => {
    let deep: Record<string, unknown> = { type: 'string' }
    for (let i = 0; i < 11; i++) deep = { type: 'object', properties: { [`l${i}`]: deep } }
    expect(refusal(json('deep.json', deep))).toBe('It nests more than 10 levels deep. This file will be left out.')
    const wide = { type: 'object', properties: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`f${i}`, { type: 'string' }])) }
    expect(refusal(json('wide.json', wide))).toBe('It has more than 500 fields. This file will be left out.')
  })

  it('types columns: number, yes/no, date, and a react-jsonschema-form file field', () => {
    const form = one({ type: 'object', properties: { n: { type: 'integer' }, ok: { type: 'boolean' }, d: { type: 'string', format: 'date' }, cv: { type: 'string', format: 'data-url' } } })
    expect(form.fields.map((f) => [f.column, f.type, f.blank])).toEqual([
      ['n', 'number', undefined], ['ok', 'boolean', undefined], ['d', 'date', undefined], ['cv', 'file', 'file'],
    ])
  })

  it('builds each page id pattern from the path', () => {
    const segments = [{ name: 'contacts', listItem: true }, { name: 'name' }, { name: 'first_name' }]
    expect(pageIdFor(segments, 'doubleDash')).toBe('contacts[0]--name--first_name')
    expect(pageIdFor(segments, 'rootUnderscore')).toBe('root_contacts_0_name_first_name')
    expect(pageIdFor(segments, 'dot')).toBe('contacts.0.name.first_name')
    expect(pageIdFor(segments, 'lastPart')).toBe('first_name')
    expect(pageIdFor(segments, 'none')).toBeUndefined()
  })

  it('makes up a value within the length limit, and only for an always-required field', () => {
    const form = one({ type: 'object', required: ['city', 'code'], properties: { city: { type: 'string', maxLength: 3 }, code: { type: 'string', minLength: 5 }, note: { type: 'string' } } })
    const built = buildFormSet(form, 'none')
    expect(built.rows[0].values).toEqual({ city: 'Sea', code: 'codex' })
    expect(madeUpValue(field(form, 'city'))).toBe('Sea')
  })

  it('a field required only after an optional section is filled is required for some answers', () => {
    const form = one({ type: 'object', properties: { spouse: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } })
    expect(field(form, 'spouse--name').required).toBe('someAnswers')
  })
})

describe('planning an update', () => {
  const v1 = one({
    type: 'object',
    required: ['name', 'zip'],
    properties: { name: { type: 'string', maxLength: 30 }, zip: { type: 'string' }, other: { type: 'string' }, count: { type: 'string' } },
  })
  const pattern = 'doubleDash' as const
  const asSet = (form: ReadForm): { columns: ITestDataSetColumn[]; rows: ITestDataSetRow[] } => {
    const built = buildFormSet(form, pattern)
    return {
      columns: built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false })),
      rows: built.rows.map((r, i) => ({ id: `r${i}`, values: r.values, consumed: false })),
    }
  }
  let n = 0
  const newId = () => `new-${++n}`

  it('adds new fields, marks gone ones, refreshes rules, and keeps every stored value', () => {
    const set = asSet(v1)
    set.rows[0].values.name = 'Edited by the tester'
    set.columns[0] = { ...set.columns[0], name: 'Full name' } // renamed by the tester
    set.rows[0].values = { ...set.rows[0].values, 'Full name': 'Edited by the tester' }
    delete set.rows[0].values.name
    const v2 = one({
      type: 'object',
      required: ['name', 'zip', 'zip_plus4'],
      properties: { name: { type: 'string', maxLength: 40 }, zip: { type: 'string' }, zip_plus4: { type: 'string' }, duration: { type: 'number' }, count: { type: 'string' } },
    })
    const plan = planFormSchemaUpdate(set, v2, pattern, newId)
    if (!plan.ok) throw new Error(plan.problem)
    expect(plan.changes.newFields).toEqual([
      { column: 'zip_plus4', required: 'always', filled: 'madeUp' },
      { column: 'duration', filled: 'blank' },
    ])
    expect(plan.changes.goneFields).toEqual(['other'])
    // The renamed column still matched its field.
    expect(plan.changes.changedRules).toEqual([{ column: 'Full name', changes: ['Now up to 40 characters, was 30.'] }])
    const renamed = plan.columns.find((c) => c.formField?.path === 'name')!
    expect(renamed.name).toBe('Full name')
    expect(renamed.formField!.maxLength).toBe(40)
    expect(plan.columns.find((c) => c.name === 'other')!.formField!.notInForm).toBe(true)
    expect(plan.rows[0].values['Full name']).toBe('Edited by the tester')
    expect(plan.rows[0].values.zip_plus4).toBeTruthy()
    expect(plan.columns.find((c) => c.name === 'zip_plus4')).toMatchObject({ needsReview: true, formField: { madeUpCount: 1 } })
  })

  it('stops when a field\'s type changed and a stored value no longer fits', () => {
    const set = asSet(v1)
    set.rows[0].values.count = 'several'
    const v2 = one({ type: 'object', required: ['name', 'zip'], properties: { name: { type: 'string' }, zip: { type: 'string' }, other: { type: 'string' }, count: { type: 'number' } } })
    expect(planFormSchemaUpdate(set, v2, pattern, newId)).toEqual({ ok: false, problem: 'typeChanged', column: 'count', newType: 'number' })
  })

  it('retypes a column whose values all fit the new type', () => {
    const set = asSet(v1)
    set.rows[0].values.count = '12'
    const v2 = one({ type: 'object', required: ['name', 'zip'], properties: { name: { type: 'string', maxLength: 30 }, zip: { type: 'string' }, other: { type: 'string' }, count: { type: 'number' } } })
    const plan = planFormSchemaUpdate(set, v2, pattern, newId)
    if (!plan.ok) throw new Error(plan.problem)
    expect(plan.columns.find((c) => c.name === 'count')!.type).toBe('number')
    expect(plan.changes.changedRules).toEqual([{ column: 'count', changes: ['Now a number, was text.'] }])
  })

  it('stops when a new field needs a column name the Set already uses', () => {
    const set = asSet(v1)
    set.columns.push({ id: 'mine', name: 'notes', type: 'string', sensitive: false, system: false })
    const v2 = one({ type: 'object', properties: { name: { type: 'string' }, zip: { type: 'string' }, notes: { type: 'string' } } })
    expect(planFormSchemaUpdate(set, v2, pattern, newId)).toMatchObject({ ok: false, problem: 'nameTaken', column: 'notes' })
  })

  it('checks a stored value against a column type', () => {
    expect(valueFitsType('number', '1.5')).toBe(true)
    expect(valueFitsType('number', 'abc')).toBe(false)
    expect(valueFitsType('date', '2026-06-01')).toBe(true)
    expect(valueFitsType('date', 'soon')).toBe(false)
    expect(valueFitsType('boolean', 'TRUE')).toBe(true)
    expect(valueFitsType('number', '')).toBe(true)
  })
})
