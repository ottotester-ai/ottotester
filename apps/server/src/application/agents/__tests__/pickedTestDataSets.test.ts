/**
 * The pure parts of how a run's agents see a Test Data Set the tester
 * picked: what the planner's prompt shows (first row only, secrets never,
 * columns capped) and the values the generator explores with.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/domain/testDataSets/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/testDataSets/index.js')>()),
  findById: vi.fn(),
  findPickedSetsForRun: vi.fn(),
}))

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildFormSet, findById, planRefusedRows, readFormSchemas, secretValuesOf } from '@server/domain/testDataSets/index.js'
import {
  fieldsReadingPickedSet,
  formPathLogLines,
  maxFormPathTests,
  DEFAULT_MAX_FORM_PATH_TESTS,
  secretValuesOfPickedSets,
  maxPlannerTestDataColumns,
  pickedSetsForPrompt,
  SECRET_VALUE_PLACEHOLDER,
  DEFAULT_MAX_PLANNER_TEST_DATA_COLUMNS,
} from '../pickedTestDataSets.js'
import { renderPickedTestDataSets } from '../prompts/planner.js'
import type { PickedTestDataSet } from '@server/domain/testDataSets/index.js'

const column = (name: string, extra: Record<string, unknown> = {}) => ({
  id: `id-${name}`, name, type: 'string' as const, sensitive: false, system: false, ...extra,
})

const SECRET = 's3cret-Pa55'

const sf424: PickedTestDataSet = {
  _id: 'set-sf424',
  name: 'SF-424 application',
  createdBy: 'user-anna',
  rowCount: 2,
  columns: [
    column('applicant_name'),
    column('contact_person--email'),
    column('portal_password', { sensitive: true }),
    column('budget_file', { type: 'file' }),
    column('award_number', { default: 'AW-0001' }),
  ],
  firstRow: {
    id: 'row-1',
    consumed: false,
    values: { applicant_name: 'Casey Morgan Labs', 'contact_person--email': 'casey@example.com', portal_password: SECRET },
    fileValues: { 'id-budget_file': { originalName: 'budget.pdf' } },
  },
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('pickedSetsForPrompt', () => {
  it('shows the first row by column, a file by name, a default, and never a secret value', () => {
    const [shown] = pickedSetsForPrompt([sf424], 150)
    expect(shown!.firstRow).toEqual([
      { column: 'applicant_name', shown: '"Casey Morgan Labs"' },
      { column: 'contact_person--email', shown: '"casey@example.com"' },
      { column: 'portal_password', shown: SECRET_VALUE_PLACEHOLDER },
      { column: 'budget_file', shown: '[file: budget.pdf]' },
      { column: 'award_number', shown: '"AW-0001"' },
    ])
    expect(JSON.stringify(shown)).not.toContain(SECRET)
  })

  it('shows at most the cap and names the rest', () => {
    const [shown] = pickedSetsForPrompt([sf424], 2)
    expect(shown!.firstRow.map((c) => c.column)).toEqual(['applicant_name', 'contact_person--email'])
    expect(shown!.hiddenColumns).toEqual(['portal_password', 'budget_file', 'award_number'])
    expect(shown!.columnCount).toBe(5)
  })
})

describe('renderPickedTestDataSets', () => {
  it('lists each Set with its id and first row, and never a secret value', () => {
    const text = renderPickedTestDataSets(pickedSetsForPrompt([sf424], 150))
    expect(text).toContain('## Test Data Sets the tester picked')
    expect(text).toContain('"SF-424 application" (testDataSetId: set-sf424) — 2 rows, 5 columns')
    expect(text).toContain('- contact_person--email: "casey@example.com"')
    expect(text).toContain('fill_from_test_data')
    expect(text).not.toContain(SECRET)
  })

  it('says how many columns were left out', () => {
    expect(renderPickedTestDataSets(pickedSetsForPrompt([sf424], 3))).toContain('(2 more columns not shown.)')
  })

  it('is empty when nothing was picked', () => {
    expect(renderPickedTestDataSets(undefined)).toBe('')
    expect(renderPickedTestDataSets([])).toBe('')
  })

  it('shows each column\'s field id on the page for a Set made from a form schema, none for a field gone from the form', () => {
    const fromForm: PickedTestDataSet = {
      ...sf424,
      columns: [
        column('applicant_name', { formField: { path: 'applicant_name', pageId: 'applicant_name' } }),
        column('contact_person--email', { formField: { path: 'contact_person--email', pageId: 'contact_person--email' } }),
        column('award_number', { default: 'AW-0001', formField: { path: 'award_number', pageId: 'award_number', notInForm: true } }),
      ],
    }
    const shown = pickedSetsForPrompt([fromForm], 150)
    expect(shown[0]!.firstRow.map((c) => c.pageId)).toEqual(['applicant_name', 'contact_person--email', undefined])
    const text = renderPickedTestDataSets(shown)
    expect(text).toContain('- contact_person--email: "casey@example.com" (field id on the page: "contact_person--email")')
    expect(text).toContain('Find that field by its id, name or test id attribute')
    expect(text).toMatch(/^- award_number: "AW-0001"$/m)
  })

  it('says nothing about field ids when no column has one ("Let OttoTester find each field")', () => {
    expect(renderPickedTestDataSets(pickedSetsForPrompt([sf424], 150))).not.toContain('field id on the page')
  })
})

describe('maxPlannerTestDataColumns', () => {
  it('reads the setting, and falls back to the default for anything but a whole number of at least 1', () => {
    vi.stubEnv('MAX_PLANNER_TEST_DATA_COLUMNS', '40')
    expect(maxPlannerTestDataColumns()).toBe(40)
    for (const bad of ['0', '-3', '2.5', 'many', '']) {
      vi.stubEnv('MAX_PLANNER_TEST_DATA_COLUMNS', bad)
      expect(maxPlannerTestDataColumns()).toBe(DEFAULT_MAX_PLANNER_TEST_DATA_COLUMNS)
    }
  })
})

describe('fieldsReadingPickedSet', () => {
  const set = {
    columns: [
      column('applicant_name'),
      column('portal_password', { sensitive: true }),
      column('org_username', { freshPerRun: true }),
      column('budget_file', { type: 'file' }),
      { id: 'c', name: '$CONSUMED', type: 'boolean' as const, sensitive: false, system: true },
    ],
    rows: [{ id: 'r1', consumed: false, values: { applicant_name: 'Casey Morgan Labs', portal_password: SECRET, org_username: 'casey' } }],
  }

  it('takes each field\'s value from the first row of its column, by `column` or by key', () => {
    const out = fieldsReadingPickedSet(
      [
        { key: 'applicantName', column: 'applicant_name', value: 'Invented Corp', source: 'fill' },
        { key: 'org_username', value: 'made-up', source: 'fill' },
      ],
      set,
    )
    expect(out[0]).toMatchObject({ key: 'applicantName', value: 'Casey Morgan Labs', fromPickedSet: true, freshPerRun: false })
    expect(out[1]).toMatchObject({ key: 'org_username', value: 'casey', fromPickedSet: true, freshPerRun: true })
  })

  it('passes a form column\'s field id on the page to its field, secret or not', () => {
    const fromForm = {
      ...set,
      columns: set.columns.map((c) => (c.system ? c : { ...c, formField: { path: c.name, pageId: `root_${c.name}` } })),
    }
    const out = fieldsReadingPickedSet(
      [
        { key: 'applicantName', column: 'applicant_name', source: 'fill' },
        { key: 'portal_password', source: 'fill' },
      ],
      fromForm,
    )
    expect(out[0]).toMatchObject({ value: 'Casey Morgan Labs', pageId: 'root_applicant_name' })
    expect(out[1]).toMatchObject({ secret: true, pageId: 'root_portal_password' })
    // A Set with no form gives no id.
    expect(fieldsReadingPickedSet([{ key: 'applicantName', column: 'applicant_name', source: 'fill' }], set)[0]).not.toHaveProperty('pageId')
  })

  it('reads the column the link maps a field to, over its planned column', () => {
    const [f] = fieldsReadingPickedSet(
      [{ key: 'orgUser', column: 'applicant_name', value: 'x', source: 'fill' }],
      set,
      { orgUser: 'org_username' },
    )
    expect(f).toMatchObject({ key: 'orgUser', column: 'org_username', value: 'casey', freshPerRun: true, fromPickedSet: true })
  })

  it('marks a secret field and drops its value', () => {
    const [secret] = fieldsReadingPickedSet([{ key: 'password', column: 'portal_password', value: 'guess', source: 'fill' }], set)
    expect(secret).toMatchObject({ key: 'password', secret: true, fromPickedSet: true })
    expect(secret).not.toHaveProperty('value')
    expect(JSON.stringify(secret)).not.toContain(SECRET)
  })

  it('leaves a field the Set has no column for, and a value from a prerequisite test, unchanged', () => {
    const missing = { key: 'congressionalDistrict', column: 'congressional_district', value: 'CA-012', source: 'fill' }
    const fromPrereq = { key: 'applicant_name', from: { stateId: 'org:created', key: 'name' }, source: 'fill' }
    expect(fieldsReadingPickedSet([missing, fromPrereq], set)).toEqual([missing, fromPrereq])
  })

  it('marks a file field without copying any value', () => {
    const [file] = fieldsReadingPickedSet([{ key: 'budget', column: 'budget_file', kind: 'file', source: 'fill' }], set)
    expect(file).toEqual({ key: 'budget', column: 'budget_file', kind: 'file', source: 'fill', fromPickedSet: true })
  })
})

describe('secretValuesOf', () => {
  const secrets = {
    columns: [
      { name: 'note', type: 'string', sensitive: true, system: false, default: 'Default note' },
      { name: 'pin', type: 'string', sensitive: true, system: false },
      { name: 'email', type: 'string', sensitive: false, system: false },
      { name: 'id_scan', type: 'file', sensitive: true, system: false },
    ],
    rows: [
      { id: 'r1', values: { note: 'Private note from Casey', pin: '4821', email: 'casey@acme.test' }, consumed: false },
      { id: 'r2', values: { note: 'Second note', pin: '4821', email: 'sam@acme.test' }, consumed: true },
      { id: 'r3', values: { note: '' }, consumed: false },
    ],
  } as unknown as Parameters<typeof secretValuesOf>[0]

  it("lists every secret column's default and every row's value once, and nothing else", () => {
    expect(secretValuesOf(secrets).sort()).toEqual(['4821', 'Default note', 'Private note from Casey', 'Second note'])
  })

  it("reads the picked Sets once each and skips one that isn't this variant's", async () => {
    vi.mocked(findById).mockImplementation(async (_ws: string, id: string) => (
      id === 'set-1' ? { ...secrets, variantId: 'variant-1' } : id === 'set-2' ? { ...secrets, variantId: 'variant-2' } : null
    ) as never)
    const values = await secretValuesOfPickedSets('ws-1', 'variant-1', ['set-1', 'set-1', 'set-2', 'gone'])
    expect(values.sort()).toEqual(['4821', 'Default note', 'Private note from Casey', 'Second note'])
    expect(vi.mocked(findById)).toHaveBeenCalledTimes(3)
    expect(await secretValuesOfPickedSets('ws-1', 'variant-1', undefined)).toEqual([])
  })
})

describe('a Set made from a form schema: its outline and the answers to plan', () => {
  const FIXTURES = join(__dirname, '..', '..', '..', 'domain', 'testDataSets', '__tests__', 'fixtures', 'form-schemas')
  /** A picked Set as a run reads it, built from a real form's file. */
  function formSet(file: string, id: string, name: string): PickedTestDataSet {
    const [form] = readFormSchemas([{ name: file, text: readFileSync(join(FIXTURES, file), 'utf8') }]).forms
    const built = buildFormSet(form, 'doubleDash')
    return {
      _id: id,
      name,
      createdBy: 'user-anna',
      rowCount: built.rows.length,
      columns: built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false })),
      firstRow: { id: 'r1', consumed: false, values: built.rows[0].values },
    }
  }
  const sf424 = formSet('sf424-api.json', 'set-sf424', 'SF-424')
  const sflll = formSet('sflll-api.json', 'set-sflll', 'SF-LLL')

  it('SF-424: plans the country answer, which opens more fields, before the type-of-applicant answer', () => {
    const [shown] = pickedSetsForPrompt([sf424], 150, 5)
    expect(shown!.form!.paths).toEqual([
      {
        when: 'when Country is USA: UNITED STATES',
        answer: [{ column: 'applicant--country', value: 'USA: UNITED STATES' }],
        opens: ['applicant--state', 'applicant--zip_code'],
      },
      {
        when: 'when Type of Applicant includes X: Other (specify)',
        answer: [{ column: 'applicant_type_code[0]', value: 'X: Other (specify)' }],
        opens: ['applicant_type_other_specify'],
      },
    ])
    expect(shown!.form!.leftOut).toEqual([])
    // Every column fits, in the Set's own order.
    expect(shown!.firstRow.map((c) => c.column)).toEqual(sf424.columns.map((c) => c.name))
    const state = shown!.firstRow.find((c) => c.column === 'applicant--state')!
    expect(state).toMatchObject({ pageId: 'applicant--state', form: { required: 'someAnswers', requiredWhen: 'when Country is USA: UNITED STATES' } })
  })

  it('SF-LLL: an answer the first row already gives is the main path\'s, not an extra test', () => {
    const [shown] = pickedSetsForPrompt([sflll], 150, 5)
    expect(shown!.form!.firstRowGives).toEqual([{
      when: 'when Report Type is MaterialChange',
      answer: [{ column: 'report_type', value: 'MaterialChange' }],
      opens: ['material_change_year', 'material_change_quarter', 'last_report_date'],
    }])
    expect(shown!.form!.paths.map((p) => p.when)).toEqual(['when Entity Type is SubAwardee'])
  })

  it('plans at most MAX_FORM_PATH_TESTS answers per Set, and names the rest', () => {
    const [shown] = pickedSetsForPrompt([sf424], 150, 1)
    expect(shown!.form!.paths.map((p) => p.when)).toEqual(['when Country is USA: UNITED STATES'])
    expect(shown!.form!.leftOut).toEqual([
      { when: 'when Type of Applicant includes X: Other (specify)', fields: ['applicant_type_other_specify'], reason: 'overLimit' },
    ])
    expect(formPathLogLines(shown!, 1)).toContain(
      'Test Data Set "SF-424": no extra test when Type of Applicant includes X: Other (specify) (applicant_type_other_specify): more answers than the limit of 1 extra test per Set.',
    )
  })

  it('keeps a planned answer\'s fields whole within the column cap, and leaves out one that doesn\'t fit', () => {
    // Three columns: the country answer needs country, state and zip.
    const [shown] = pickedSetsForPrompt([sf424], 3, 5)
    expect(shown!.firstRow.map((c) => c.column)).toEqual(['applicant--state', 'applicant--country', 'applicant--zip_code'])
    expect(shown!.form!.paths.map((p) => p.when)).toEqual(['when Country is USA: UNITED STATES'])
    expect(shown!.form!.leftOut).toEqual([
      { when: 'when Type of Applicant includes X: Other (specify)', fields: ['applicant_type_other_specify'], reason: 'doesNotFit' },
    ])
    expect(shown!.hiddenColumns).toHaveLength(sf424.columns.length - 3)
  })

  it('fills the cap with always-required fields after the planned answers', () => {
    const [shown] = pickedSetsForPrompt([sf424], 10, 0)
    expect(shown!.form!.paths).toEqual([])
    for (const c of shown!.firstRow) expect(c.form?.required).toBe('always')
  })

  it('names a condition the importer couldn\'t record as one answer, and plans nothing for it', () => {
    const [form] = readFormSchemas([{ name: 'f.json', text: JSON.stringify({
      type: 'object',
      properties: { plan: { type: 'string', enum: ['Free', 'Paid'], title: 'Plan' }, card: { type: 'string' } },
      if: { properties: { plan: { const: 'Free' } } },
      else: { required: ['card'] },
    }) }]).forms
    const built = buildFormSet(form, 'none')
    const set: PickedTestDataSet = {
      _id: 's', name: 'Sign-up', createdBy: 'u', rowCount: 1,
      columns: built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false })),
      firstRow: { id: 'r1', consumed: false, values: built.rows[0].values },
    }
    const [shown] = pickedSetsForPrompt([set], 150, 5)
    expect(shown!.form).toEqual({ paths: [], firstRowGives: [], leftOut: [{ when: "when Plan isn't Free", fields: ['card'], reason: 'notRecorded' }] })
  })

  it('names fields required by a condition the importer can\'t put in words, so they never vanish', () => {
    const [form] = readFormSchemas([{ name: 'f.json', text: JSON.stringify({
      type: 'object',
      properties: { age: { type: 'integer', title: 'Age' }, guardian: { type: 'string' } },
      if: { properties: { age: { maximum: 17 } } },
      then: { required: ['guardian'] },
    }) }]).forms
    const built = buildFormSet(form, 'none')
    const set: PickedTestDataSet = {
      _id: 's', name: 'Sign-up', createdBy: 'u', rowCount: 1,
      columns: built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false })),
      firstRow: { id: 'r1', consumed: false, values: built.rows[0].values },
    }
    const [shown] = pickedSetsForPrompt([set], 150, 5)
    expect(shown!.form!.leftOut).toEqual([{ fields: ['guardian'], reason: 'notRecorded' }])
    expect(formPathLogLines(shown!, 5)).toEqual([
      'Test Data Set "Sign-up": no extra test (guardian): the form doesn\'t say plainly which answer makes them required.',
    ])
  })

  it('shows a number field\'s range in the outline', () => {
    const [form] = readFormSchemas([{ name: 'f.json', text: JSON.stringify({
      type: 'object', required: ['age'], properties: { age: { type: 'integer', title: 'Age', minimum: 18, maximum: 120 } },
    }) }]).forms
    const built = buildFormSet(form, 'none')
    const set: PickedTestDataSet = {
      _id: 's', name: 'Sign-up', createdBy: 'u', rowCount: 1,
      columns: built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false })),
      firstRow: { id: 'r1', consumed: false, values: built.rows[0].values },
    }
    expect(renderPickedTestDataSets(pickedSetsForPrompt([set], 150, 5))).toContain('- age: "18" ("Age"; always required; from 18 to 120)')
  })

  it('renders the outline, the answers and how to plan each, for the planner', () => {
    const text = renderPickedTestDataSets(pickedSetsForPrompt([sf424], 150, 5))
    expect(text).toContain("This Set was made from a form's schema")
    // SF-424's state has no title in the schema; type of applicant has one.
    expect(text).toContain('- applicant--state: (empty) (field id on the page: "applicant--state"; required when Country is USA: UNITED STATES)')
    expect(text).toContain('- applicant_type_other_specify: (empty) ("Type of Applicant Other Explanation"; field id on the page: "applicant_type_other_specify"; required when Type of Applicant includes X: Other (specify); up to 30 characters)')
    // A field with both limits shows both.
    expect(text).toContain('- contact_person--first_name: "Jane" ("First Name"; field id on the page: "contact_person--first_name"; always required; 1 to 35 characters)')
    expect(text).toMatch(/^- applicant_type_code\[0\]: "A: State Government" \("Type of Applicant"; .*one of "A: State Government", .*, and 16 more\)$/m)
    expect(text).toContain('- when Country is USA: UNITED STATES: set applicant--country to "USA: UNITED STATES". It opens applicant--state, applicant--zip_code.')
    expect(text).toContain('Leave its `testDataSetId` out.')
    expect(text).toContain('set `opensWhen` to the answer\'s words')
  })

  it('reads MAX_FORM_PATH_TESTS, 0 included, and falls back to 5 for anything else', () => {
    vi.stubEnv('MAX_FORM_PATH_TESTS', '0')
    expect(maxFormPathTests()).toBe(0)
    vi.stubEnv('MAX_FORM_PATH_TESTS', '3')
    expect(maxFormPathTests()).toBe(3)
    for (const bad of ['-1', '2.5', 'lots', '']) {
      vi.stubEnv('MAX_FORM_PATH_TESTS', bad)
      expect(maxFormPathTests()).toBe(DEFAULT_MAX_FORM_PATH_TESTS)
    }
  })
})

describe('a Set of rows a form should refuse', () => {
  const FIXTURES = join(__dirname, '..', '..', '..', 'domain', 'testDataSets', '__tests__', 'fixtures', 'form-schemas')
  const [form] = readFormSchemas([{ name: 'sf424-api.json', text: readFileSync(join(FIXTURES, 'sf424-api.json'), 'utf8') }]).forms
  const built = buildFormSet(form, 'doubleDash')
  const columns = built.columns.map((c, i) => ({ ...c, id: `c${i}`, system: false }))
  const plan = planRefusedRows(columns, built.rows[0], 200)
  /** As a run reads it: every row's label and refusal, plus a row the
   * tester added, which has neither. */
  const refused: PickedTestDataSet = {
    _id: 'set-refused',
    name: 'SF-424: should be refused',
    createdBy: 'user-anna',
    rowCount: plan.rows.length + 1,
    columns,
    firstRow: { id: 'r1', consumed: false, values: plan.rows[0].values },
    refusedRowsOf: 'set-sf424',
    refusals: [...plan.rows.map((r) => ({ label: r.label, refusal: r.refusal })), {}],
  }

  it("shows the planner every row's field and rule, and plans no extra answer tests", () => {
    const [shown] = pickedSetsForPrompt([refused], 150)
    expect(shown.form).toBeUndefined()
    expect(shown.refusals).toHaveLength(99)
    const first = plan.rows[0]
    expect(shown.refusals![0]).toEqual({
      row: 1,
      label: first.label,
      column: first.brokenColumn,
      pageId: first.brokenColumn,
      rule: 'required',
    })
    expect(shown.refusals![98]).toEqual({ row: 99 })
  })

  it('keeps the columns the rows break within the cap, before the rest', () => {
    const [shown] = pickedSetsForPrompt([refused], 5)
    expect(shown.firstRow).toHaveLength(5)
    const broken = new Set(plan.rows.map((r) => r.brokenColumn))
    expect(shown.firstRow.every((c) => broken.has(c.column))).toBe(true)
  })

  it("tells the planner to plan one refusal test, checked at each row's own field", () => {
    const text = renderPickedTestDataSets(pickedSetsForPrompt([refused], 150))
    expect(text).toContain('Plan one test for it, as described below, instead of a test that submits the form successfully.')
    expect(text).toContain(`- row 1: ${JSON.stringify(plan.rows[0].label)}: breaks ${plan.rows[0].brokenColumn}, field id on the page ${JSON.stringify(plan.rows[0].brokenColumn)} (left empty though required)`)
    expect(text).toContain('- row 99: added by the tester; the form should refuse it')
    expect(text).toContain("Don't plan one test per row.")
    expect(text).not.toContain('Plan one extra test for each')
  })
})
