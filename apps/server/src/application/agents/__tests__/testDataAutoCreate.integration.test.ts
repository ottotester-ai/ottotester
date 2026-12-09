/**
 * Provisioning against real Mongo: the rules about what is stored, which a
 * mocked repository can't show.
 *
 *   - OttoTester adds input-variation rows only to a Test Data Set it made
 *     itself. Each case links a test to a Set with one baseline row, then
 *     regenerates the test with two input variations and one new field. The
 *     new field is there so the person's-Set case can also show that
 *     skipping the rows leaves the field-change report alone.
 *   - A test that plans no field of its own gets no Set and no link, and a
 *     link it has stays as it is.
 *
 * Skip-when-unreachable, like the sibling integration tests: CI brings
 * Mongo up on 27018, host-side runs without it skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'

const TEST_DB = 'ottotester-test-data-auto-create-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

if (!mongoReachable) {
  describe.skip('autoCreateOrDiffTestData: real-Mongo integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  const { DataBinding } = await import('@server/db/models/DataBinding.js')
  const { createTestDataSet, appendRowsBulk, findById } = await import('@server/domain/testDataSets/index.js')
  const { createBinding, findByTestCaseId, setPendingDiff } = await import('@server/domain/dataBindings/index.js')
  const { applySourceRewrites, addedFieldsReadBy } = await import('@server/application/scriptProcessing/index.js')
  const { withMappedNames } = await import('@server/application/runs/runtimeDataResolver.js')
  const { autoCreateOrDiffTestData, SYSTEM_SET_CREATOR } = await import('../testDataAutoCreate.js')

  const WS = 'ws-input-variations'
  const TEST_CASE_ID = 'tc-place-an-order'

  const plannedDataFields: IPlannedDataField[] = [
    {
      key: 'shippingMethod',
      value: 'standard',
      source: 'fill',
      classes: [
        { key: 'option:express', label: 'Shipping: express', value: 'express', origin: 'dom-constraint', confidence: 'high' },
        { key: 'option:overnight', label: 'Shipping: overnight', value: 'overnight', origin: 'dom-constraint', confidence: 'high' },
      ],
    },
    { key: 'giftNote', value: 'Happy birthday', source: 'fill' },
  ]

  /** A Set with one baseline row, linked to the test the way a first
   * generation (or a person picking their own Set) leaves it. */
  async function linkedSet(createdBy: string): Promise<string> {
    const set = await createTestDataSet({
      workspaceId: WS,
      name: 'Order form values',
      createdBy,
      columns: [{ name: 'shippingMethod', type: 'string', sensitive: false }],
    })
    const rows = await appendRowsBulk(WS, set._id, [{ values: { shippingMethod: 'standard' } }], createdBy)
    expect(rows.ok).toBe(true)
    const binding = await createBinding({
      workspaceId: WS,
      scriptId: 'script-v1',
      testCaseId: TEST_CASE_ID,
      setId: set._id,
      fieldMappings: { shippingMethod: 'shippingMethod' },
      consumption: 'reusable',
    })
    expect(binding.ok).toBe(true)
    return set._id
  }

  async function regenerate(logLines: string[]) {
    return autoCreateOrDiffTestData({
      workspaceId: WS,
      scriptId: 'script-v2',
      testCaseId: TEST_CASE_ID,
      testCaseName: 'Place an order',
      plannedDataFields,
      createdBy: SYSTEM_SET_CREATOR,
      log: (_level, msg) => { logLines.push(msg) },
    })
  }

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })
  beforeEach(async () => {
    await TestDataSet.deleteMany({})
    await DataBinding.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('input variations on regeneration', () => {
    it('adds no rows to a Set a person made, says so in the log, and still reports the new field', async () => {
      const setId = await linkedSet('user-anna')
      const before = await findById(WS, setId)
      const logLines: string[] = []

      const outcome = await regenerate(logLines)

      const after = await findById(WS, setId)
      expect(after!.rows).toEqual(before!.rows)
      expect(after!.rows).toHaveLength(1)
      expect(logLines).toContain(
        'write · skipped · test: Place an order · no input variation rows were added: it reads the Test Data Set "Order form values", which a person made'
          + ' · OttoTester adds variation rows only to Sets it made itself',
      )
      // The rest of regeneration still ran: the link follows the new
      // script, and the new field is reported.
      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding!.scriptId).toBe('script-v2')
      expect(binding!.pendingDiff?.entries.map((e) => [e.field, e.kind])).toEqual([['giftNote', 'add']])
      expect(outcome).toMatchObject({ kind: 'diff-stamped', entryCount: 1 })
    })

    it('adds the variation rows to a Set OttoTester made', async () => {
      const setId = await linkedSet(SYSTEM_SET_CREATOR)
      const logLines: string[] = []

      await regenerate(logLines)

      const after = await findById(WS, setId)
      expect(after!.rows.map((r) => r.variationKey ?? null)).toEqual([
        null,
        'shippingMethod::option:express',
        'shippingMethod::option:overnight',
      ])
      expect(logLines.some((l) => l.startsWith('Input variations skipped'))).toBe(false)
      // The new field gets its column on a Set OttoTester made, so nothing
      // waits as a pending change.
      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding!.fieldMappings.giftNote).toBe('giftNote')
      expect(binding!.pendingDiff ?? null).toBeNull()
    })
  })

  describe('columns for new planned fields', () => {
    const fields: IPlannedDataField[] = [
      { key: 'shippingMethod', value: 'standard', source: 'fill' },
      { key: 'giftNote', value: 'Happy birthday', source: 'fill' },
    ]
    const regenerateWith = (planned: IPlannedDataField[]) => autoCreateOrDiffTestData({
      workspaceId: WS,
      scriptId: 'script-v2',
      testCaseId: TEST_CASE_ID,
      testCaseName: 'Place an order',
      plannedDataFields: planned,
      createdBy: SYSTEM_SET_CREATOR,
    })

    it('adds a column holding the value to a Set OttoTester made, maps it, and keeps every edited cell', async () => {
      const setId = await linkedSet(SYSTEM_SET_CREATOR)
      await TestDataSet.updateOne({ _id: setId }, { $set: { 'rows.0.values.shippingMethod': 'priority' } })
      const before = await findById(WS, setId)

      const outcome = await regenerateWith(fields)

      const after = await findById(WS, setId)
      const column = after!.columns.find((c) => c.name === 'giftNote')
      expect(column).toMatchObject({ type: 'string', default: 'Happy birthday', system: false })
      // OttoTester made the Set, so nothing asks the tester to confirm it.
      expect(column!.needsReview).not.toBe(true)
      expect(after!.rows).toEqual(before!.rows)
      expect(after!.rows[0]!.values.shippingMethod).toBe('priority')
      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding!.fieldMappings).toEqual({ shippingMethod: 'shippingMethod', giftNote: 'giftNote' })
      expect(outcome).toEqual({ kind: 'no-changes' })
    })

    it('maps a field to a column of its name that is already there, without adding one', async () => {
      const setId = await linkedSet(SYSTEM_SET_CREATOR)
      await TestDataSet.updateOne(
        { _id: setId },
        { $push: { columns: { id: 'col-gift', name: 'giftNote', type: 'string', sensitive: false, system: false, default: 'Thanks' } } },
      )

      await regenerateWith(fields)

      const after = await findById(WS, setId)
      expect(after!.columns.filter((c) => c.name === 'giftNote')).toHaveLength(1)
      expect(after!.columns.find((c) => c.name === 'giftNote')!.default).toBe('Thanks')
      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding!.fieldMappings.giftNote).toBe('giftNote')
    })

    it('gives a field that needs a new value each run a column that does the same', async () => {
      const setId = await linkedSet(SYSTEM_SET_CREATOR)

      await regenerateWith([fields[0]!, { key: 'orderRef', value: 'ORD-1001', source: 'fill', freshPerRun: true }])

      const after = await findById(WS, setId)
      expect(after!.columns.find((c) => c.name === 'orderRef')).toMatchObject({ default: 'ORD-1001', freshPerRun: true })
    })

    it('gives a key that starts with expected_ a column by its whole name, and a link from when the prefix was dropped gains one the run reads', async () => {
      // As provisioning left it when the prefix was dropped from a planned
      // key: the column and the mapping say `total`, the script reads
      // `data.expected_total`, so nothing reached it.
      const set = await createTestDataSet({ workspaceId: WS, name: 'Totals', createdBy: SYSTEM_SET_CREATOR, columns: [{ name: 'total', type: 'string', sensitive: false }] })
      await appendRowsBulk(WS, set._id, [{ values: { total: '42' } }], SYSTEM_SET_CREATOR)
      await createBinding({ workspaceId: WS, scriptId: 'script-v1', testCaseId: TEST_CASE_ID, setId: set._id, fieldMappings: { total: 'total' }, consumption: 'reusable' })
      const planned: IPlannedDataField[] = [{ key: 'expected_total', value: '40', source: 'assertion' }]
      const rowsBefore = (await findById(WS, set._id))!.rows

      await regenerateWith(planned)

      const after = await findById(WS, set._id)
      expect(after!.columns.filter((c) => !c.system).map((c) => [c.name, c.default])).toEqual([['total', undefined], ['expected_total', '40']])
      expect(after!.rows).toEqual(rowsBefore)
      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding!.fieldMappings).toEqual({ total: 'total', expected_total: 'expected_total' })
      expect(binding!.pendingDiff?.entries.map((e) => [e.field, e.kind])).toEqual([['total', 'remove']])
      // What a run gives the script, by the same rule it reads a row with.
      expect(withMappedNames(Object.fromEntries(after!.columns.map((c) => [c.name, after!.rows[0]!.values[c.name] ?? c.default])), binding!.fieldMappings)).toMatchObject({ expected_total: '40', total: '42' })

      await regenerateWith(planned)
      expect((await findById(WS, set._id))!.columns).toEqual(after!.columns)
      expect((await findByTestCaseId(WS, TEST_CASE_ID))!.fieldMappings).toEqual(binding!.fieldMappings)

      // A first Set for such a key.
      const first = await autoCreateOrDiffTestData({
        workspaceId: WS, scriptId: 's-new', testCaseId: 'tc-new', testCaseName: 'New', plannedDataFields: planned, createdBy: SYSTEM_SET_CREATOR,
      })
      expect(first).toMatchObject({ kind: 'created', columns: ['expected_total'] })
      expect((await findByTestCaseId(WS, 'tc-new'))!.fieldMappings).toEqual({ expected_total: 'expected_total' })
    })

    it('adds no column to a Set a person made, and reports the field as pending instead', async () => {
      const setId = await linkedSet('user-anna')

      await regenerateWith(fields)

      const after = await findById(WS, setId)
      expect(after!.columns.some((c) => c.name === 'giftNote')).toBe(false)
      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding!.fieldMappings.giftNote).toBeUndefined()
      expect(binding!.pendingDiff?.entries.map((e) => [e.field, e.kind])).toEqual([['giftNote', 'add']])
    })
  })
  describe('a test that plans no field of its own', () => {
    /** A script as the writer leaves it, through the same source rewrites
     * the generator runs before provisioning: the code to save and the
     * fields found in it. */
    const written = (code: string) => {
      const out = applySourceRewrites(code, { file: 'tests/search.spec.ts', testCaseId: TEST_CASE_ID, baseUrl: 'https://site.example' })
      return { code: out.code, found: addedFieldsReadBy(out.code, out.addedDataFields, undefined) }
    }
    const provision = (planned: IPlannedDataField[] | undefined, over: Partial<Parameters<typeof autoCreateOrDiffTestData>[0]> = {}) =>
      autoCreateOrDiffTestData({
        workspaceId: WS, scriptId: 'script-v2', testCaseId: TEST_CASE_ID, testCaseName: 'Search page', createdBy: SYSTEM_SET_CREATOR,
        ...(planned ? { plannedDataFields: planned } : {}), ...over,
      })
    const stored = async () => ({ sets: await TestDataSet.countDocuments({}), links: await DataBinding.countDocuments({}) })

    /** What the script checks is written in it, so no column can reach it. */
    const CHECKS_ONLY = [
      "import { test, expect } from '@playwright/test'",
      "test('search page', async ({ page }) => {",
      "  await page.goto('/search')",
      "  await expect(page.locator('main h1')).toContainText('Search opportunities')",
      "  await expect(page.getByLabel('Status')).toHaveValue('Open')",
      '})',
    ].join('\n')

    it.each([['no field list', undefined], ['an empty one', [] as IPlannedDataField[]]])('gets no Set and no link, though its script checks quoted text: %s', async (_what, planned) => {
      const { found } = written(CHECKS_ONLY)
      expect(found).toEqual([])
      expect(await provision(planned ? [...planned, ...found] : undefined)).toEqual({ kind: 'skipped', reason: 'no-fields' })
      expect(await stored()).toEqual({ sets: 0, links: 0 })
    })

    it('gets a Set for a value its script types, named after where it is typed', async () => {
      const { code, found } = written(CHECKS_ONLY.replace("  await expect(page.locator('main h1'))", "  await page.getByLabel('Employee Name').fill('Casey Rivera')\n  await expect(page.locator('main h1'))"))
      expect(code).toContain('.fill(data.employeeName)')
      expect(found).toEqual([{ key: 'employeeName', value: 'Casey Rivera', source: 'fill' }])

      expect(await provision(found)).toMatchObject({ kind: 'created', columns: ['employeeName'] })

      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding!.fieldMappings).toEqual({ employeeName: 'employeeName' })
      const set = await findById(WS, binding!.setId!)
      expect(set!.rows.map((r) => r.values)).toEqual([{ employeeName: 'Casey Rivera' }])
    })

    it('makes no Set, and changes no picked one, in a run that picked a Set for it', async () => {
      const picked = await createTestDataSet({ workspaceId: WS, name: 'Organizations', createdBy: 'user-anna', columns: [{ name: 'organization', type: 'string', sensitive: false }] })
      await appendRowsBulk(WS, picked._id, [{ values: { organization: 'Acme' } }], 'user-anna')
      const before = await TestDataSet.findById(picked._id).lean()

      expect(await provision([], { chosenSet: (await findById(WS, picked._id))! })).toEqual({ kind: 'skipped', reason: 'no-fields' })

      expect(await stored()).toEqual({ sets: 1, links: 0 })
      expect(await TestDataSet.findById(picked._id).lean()).toEqual(before)
    })

    it.each([
      ['OttoTester made from the script\'s text', SYSTEM_SET_CREATOR, { field_1: 'Search opportunities' }],
      ['a person made', 'user-anna', { organization: 'Acme' }],
    ])('keeps a link it has when it is written again: a Set %s', async (_what, createdBy, values) => {
      const [column] = Object.keys(values) as [string]
      const set = await createTestDataSet({ workspaceId: WS, name: 'Search page', createdBy, columns: [{ name: column, type: 'string', sensitive: false }] })
      await appendRowsBulk(WS, set._id, [{ values: values as Record<string, string> }], createdBy)
      const made = await createBinding({ workspaceId: WS, scriptId: 'script-v1', testCaseId: TEST_CASE_ID, setId: set._id, fieldMappings: { [column]: column }, consumption: 'single-use' })
      if (!made.ok) throw new Error('no link')
      await setPendingDiff(WS, made.binding._id, { scriptId: 'script-v1', computedAt: new Date(), previousFieldNames: [column], nextFieldNames: ['field_2'], entries: [{ field: 'field_2', kind: 'add', severity: 'warning', message: 'Field "field_2" is new' }] })
      const setBefore = await TestDataSet.findById(set._id).lean()

      expect(await provision([])).toEqual({ kind: 'no-changes' })

      expect(await TestDataSet.findById(set._id).lean()).toEqual(setBefore)
      expect(await stored()).toEqual({ sets: 1, links: 1 })
      expect(await findByTestCaseId(WS, TEST_CASE_ID)).toMatchObject({
        _id: made.binding._id, setId: set._id, scriptId: 'script-v2', fieldMappings: { [column]: column }, consumption: 'single-use', pendingDiff: null, archived: false, wasOrphaned: false,
      })
    })

    it('counts a test whose only fields come from or go to other tests the same way', async () => {
      const handed: IPlannedDataField[] = [{ key: 'employeeId', source: 'handOn' }, { key: 'name', source: 'fill', from: { stateId: 'employee:exists', key: 'name' } }]
      expect(await provision(handed)).toEqual({ kind: 'skipped', reason: 'no-fields' })
      const setId = await linkedSet(SYSTEM_SET_CREATOR)
      expect(await provision(handed)).toEqual({ kind: 'no-changes' })
      expect(await findByTestCaseId(WS, TEST_CASE_ID)).toMatchObject({ setId, scriptId: 'script-v2', fieldMappings: { shippingMethod: 'shippingMethod' } })
    })
  })
}
