/**
 * Real-Mongo test for a test that reads a Test Data Set the tester picked:
 * provisioning links it to that Set instead of making one, maps each field
 * to its column, adds a missing column marked Please confirm with the run's
 * value as its default, and adds no rows. On regeneration the link's
 * mapping wins. Also checks that a run setup can only pick its own
 * variant's Sets.
 *
 * Skip-when-unreachable, like the sibling integration tests: CI brings
 * Mongo up on 27018, host-side runs without it skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'

const TEST_DB = 'ottotester-picked-set-integration-test'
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
  describe.skip('picked Test Data Set: real-Mongo integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  const { DataBinding } = await import('@server/db/models/DataBinding.js')
  const { createTestDataSet, appendRowsBulk, findById } = await import('@server/domain/testDataSets/index.js')
  const { findByTestCaseId, updateBinding } = await import('@server/domain/dataBindings/index.js')
  const { autoCreateOrDiffTestData, SYSTEM_SET_CREATOR } = await import('../testDataAutoCreate.js')
  const { findReferenceProblem, runSetupReferences } = await import('@server/application/access/workspaceReferences.js')

  const WS = 'ws-picked'
  const VARIANT = 'variant-staging'
  const TEST_CASE_ID = 'tc-sf424'
  const SECRET = 'portal-Pa55'

  /** A Set a person made for the SF-424 form, two rows, on this variant. */
  async function sf424Set(): Promise<string> {
    const set = await createTestDataSet({
      workspaceId: WS,
      variantId: VARIANT,
      applicationId: 'app-1',
      name: 'SF-424 application',
      createdBy: 'user-anna',
      columns: [
        { name: 'applicant_name', type: 'string', sensitive: false },
        { name: 'legal_name', type: 'string', sensitive: false },
        { name: 'portal_password', type: 'string', sensitive: true },
      ],
    })
    await appendRowsBulk(WS, set._id, [
      { values: { applicant_name: 'Casey Morgan Labs', legal_name: 'Casey Morgan Labs LLC', portal_password: SECRET } },
      { values: { applicant_name: 'Hill County Schools', legal_name: 'Hill County School District', portal_password: SECRET } },
    ], 'user-anna')
    return set._id
  }

  const firstPlan: IPlannedDataField[] = [
    { key: 'applicantName', column: 'applicant_name', value: 'Casey Morgan Labs', source: 'fill' },
    { key: 'password', column: 'portal_password', source: 'fill' },
    { key: 'congressionalDistrict', column: 'congressional_district', value: 'CA-012', source: 'fill' },
  ]

  async function provision(setId: string, plannedDataFields: IPlannedDataField[], scriptId: string, logLines: string[]) {
    const chosenSet = (await findById(WS, setId))!
    return autoCreateOrDiffTestData({
      workspaceId: WS,
      scriptId,
      testCaseId: TEST_CASE_ID,
      testCaseName: 'Create an SF-424 application',
      plannedDataFields,
      variantId: VARIANT,
      applicationId: 'app-1',
      createdBy: SYSTEM_SET_CREATOR,
      chosenSet,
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

  describe('first link to a picked Set', () => {
    it('links the test to the picked Set, maps each field, adds a missing column marked Please confirm, and adds no rows', async () => {
      const setId = await sf424Set()
      const before = await findById(WS, setId)
      const logLines: string[] = []

      const outcome = await provision(setId, firstPlan, 'script-v1', logLines)

      expect(outcome).toMatchObject({ kind: 'linked-picked', setId, added: ['congressional_district'] })
      expect(await TestDataSet.countDocuments({})).toBe(1)
      const binding = await findByTestCaseId(WS, TEST_CASE_ID)
      expect(binding).toMatchObject({ setId, consumption: 'reusable' })
      expect(binding!.fieldMappings).toEqual({
        applicantName: 'applicant_name',
        password: 'portal_password',
        congressionalDistrict: 'congressional_district',
      })
      const after = await findById(WS, setId)
      expect(after!.rows).toEqual(before!.rows)
      const added = after!.columns.find((c) => c.name === 'congressional_district')
      expect(added).toMatchObject({ default: 'CA-012', needsReview: true, type: 'string' })
      expect(after!.columns.find((c) => c.name === 'applicant_name')?.needsReview).toBeUndefined()
      const log = logLines.join('\n')
      expect(log).toContain('Create an SF-424 application reads Test Data Set "SF-424 application"')
      expect(log).toContain('applicantName → applicant_name')
      expect(log).toContain('congressionalDistrict → congressional_district (added, please confirm)')
      expect(log).not.toContain(SECRET)
    })

    it('reads a column the Set already has rather than adding a second one', async () => {
      const setId = await sf424Set()
      await provision(setId, [{ key: 'orgName', column: 'applicant_name', value: 'Other', source: 'fill' }], 'script-v1', [])
      const after = await findById(WS, setId)
      expect(after!.columns.filter((c) => c.name === 'applicant_name')).toHaveLength(1)
      expect((await findByTestCaseId(WS, TEST_CASE_ID))!.fieldMappings).toEqual({ orgName: 'applicant_name' })
    })
  })

  describe('regeneration of a test reading its picked Set', () => {
    it('keeps a mapping the tester changed, and maps a new field to a new column', async () => {
      const setId = await sf424Set()
      await provision(setId, firstPlan, 'script-v1', [])
      const binding = (await findByTestCaseId(WS, TEST_CASE_ID))!
      // The tester points applicantName at another column on the link page.
      await updateBinding(WS, binding._id, { fieldMappings: { ...binding.fieldMappings, applicantName: 'legal_name' } })

      const logLines: string[] = []
      await provision(setId, [...firstPlan, { key: 'awardNumber', column: 'award_number', value: 'AW-0042', source: 'fill' }], 'script-v2', logLines)

      const after = (await findByTestCaseId(WS, TEST_CASE_ID))!
      expect(after.fieldMappings.applicantName).toBe('legal_name')
      expect(after.fieldMappings.awardNumber).toBe('award_number')
      expect(after.scriptId).toBe('script-v2')
      const set = await findById(WS, setId)
      expect(set!.columns.find((c) => c.name === 'award_number')).toMatchObject({ default: 'AW-0042', needsReview: true })
      expect(set!.rows).toHaveLength(2)
      expect(logLines.join('\n')).toContain('awardNumber → award_number (added, please confirm)')
    })
  })

  describe('what exploration reads', () => {
    it('reads the linked Set through the link, so a remapped field explores with the column the run reads', async () => {
      const { setForExploration, fieldsReadingPickedSet } = await import('../pickedTestDataSets.js')
      const setId = await sf424Set()
      const chosenSet = (await findById(WS, setId))!
      // Before the first link: the planned column.
      let source = await setForExploration(WS, VARIANT, TEST_CASE_ID, chosenSet)
      expect(source.mappings).toEqual({})
      expect(fieldsReadingPickedSet(firstPlan, source.set, source.mappings)[0]).toMatchObject({ column: 'applicant_name', value: 'Casey Morgan Labs' })

      await provision(setId, firstPlan, 'script-v1', [])
      const binding = (await findByTestCaseId(WS, TEST_CASE_ID))!
      await updateBinding(WS, binding._id, { fieldMappings: { ...binding.fieldMappings, applicantName: 'legal_name' } })

      source = await setForExploration(WS, VARIANT, TEST_CASE_ID, chosenSet)
      const [applicant, password] = fieldsReadingPickedSet(firstPlan, source.set, source.mappings)
      expect(applicant).toMatchObject({ column: 'legal_name', value: 'Casey Morgan Labs LLC' })
      expect(password).toMatchObject({ column: 'portal_password', secret: true })
      expect(JSON.stringify(password)).not.toContain(SECRET)
    })
  })

  describe('which Sets a run setup can pick', () => {
    it('lets an edit keep a picked Set deleted since, while still checking a newly picked one', async () => {
      const own = await sf424Set()
      const elsewhere = await createTestDataSet({ workspaceId: WS, variantId: 'variant-prod', applicationId: 'app-1', name: 'Prod', createdBy: 'u' })
      expect(await findReferenceProblem(WS, runSetupReferences({ testDataSetIds: ['set-deleted', own] }, VARIANT, ['set-deleted']))).toBeNull()
      expect(await findReferenceProblem(WS, runSetupReferences({ testDataSetIds: ['set-deleted', elsewhere._id] }, VARIANT, ['set-deleted']))).toMatchObject({ status: 404 })
    })

    it('accepts the variant\'s own Set, and refuses another variant\'s Set and a Set with no variant', async () => {
      const own = await sf424Set()
      const elsewhere = await createTestDataSet({ workspaceId: WS, variantId: 'variant-prod', applicationId: 'app-1', name: 'Prod', createdBy: 'u' })
      const noVariant = await createTestDataSet({ workspaceId: WS, name: 'Loose', createdBy: 'u' })

      expect(await findReferenceProblem(WS, runSetupReferences({ testDataSetIds: [own] }, VARIANT))).toBeNull()
      expect(await findReferenceProblem(WS, runSetupReferences({ testDataSetIds: [] }, VARIANT))).toBeNull()
      for (const bad of [elsewhere._id, noVariant._id, 'no-such-set']) {
        expect(await findReferenceProblem(WS, runSetupReferences({ testDataSetIds: [own, bad] }, VARIANT))).toEqual({
          status: 404,
          error: "A picked Test Data Set isn't one of this variant's Sets.",
        })
      }
      expect(await findReferenceProblem(WS, runSetupReferences({ testDataSetIds: 'set-1' }, VARIANT))).toMatchObject({ status: 400 })
    })
  })
}
