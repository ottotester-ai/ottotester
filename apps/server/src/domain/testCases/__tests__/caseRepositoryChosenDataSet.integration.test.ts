/**
 * Real-Mongoose test that a test's chosen Test Data Set (`chosenDataSetId`)
 * and each planned field's `column` are saved on create and survive a
 * re-plan. The update builder lists fields one by one, and the stored
 * planned-field schema drops fields it doesn't declare, so only a real
 * save shows either is kept.
 *
 * Skip-when-unreachable, like the sibling integration tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-case-chosen-set-integration-test'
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
  describe.skip('chosenDataSetId: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { testCaseRepo } = await import('../caseRepository.js')

  const base = {
    workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1',
    name: 'Create an SF-424 application',
    plannedDataFields: [{ key: 'applicantName', column: 'applicant_name', value: 'Casey', source: 'fill' as const }],
  }

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })
  beforeEach(async () => {
    await TestCase.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('chosenDataSetId and planned columns', () => {
    it('saves both on create', async () => {
      const created = await testCaseRepo.upsertByName({ ...base, chosenDataSetId: 'set-sf424' } as never)
      const row = await testCaseRepo.findById(created._id)
      expect(row).toMatchObject({ chosenDataSetId: 'set-sf424' })
      expect(row!.plannedDataFields?.[0]).toMatchObject({ key: 'applicantName', column: 'applicant_name' })
    })

    it("saves a field's id on the page and the answer that opens it, on create and on a re-plan", async () => {
      const fields = (state: string) => [
        { key: 'country', value: 'USA: UNITED STATES', source: 'fill' as const, pageId: 'applicant--country' },
        { key: 'state', value: state, source: 'fill' as const, pageId: 'applicant--state', opensWhen: 'when Country is USA: UNITED STATES' },
      ]
      const created = await testCaseRepo.upsertByName({ ...base, plannedDataFields: fields('WA: Washington') } as never)
      expect((await testCaseRepo.findById(created._id))!.plannedDataFields).toMatchObject(fields('WA: Washington'))
      // The overwrite branch writes them too, not only the insert.
      await testCaseRepo.upsertByName({ ...base, plannedDataFields: fields('OR: Oregon') } as never)
      expect((await testCaseRepo.findById(created._id))!.plannedDataFields).toMatchObject(fields('OR: Oregon'))
      // Left out, they stay. An empty list says there are none.
      await testCaseRepo.upsertByName({ ...base, plannedDataFields: undefined } as never)
      expect((await testCaseRepo.findById(created._id))!.plannedDataFields).toMatchObject(fields('OR: Oregon'))
      await testCaseRepo.upsertByName({ ...base, plannedDataFields: [] } as never)
      expect((await testCaseRepo.findById(created._id))!.plannedDataFields).toEqual([])
    })

    it('clears the chosen Set on a re-plan that sends an empty one, as a test planned for one answer of a form does', async () => {
      const created = await testCaseRepo.upsertByName({ ...base, chosenDataSetId: 'set-sf424' } as never)
      await testCaseRepo.upsertByName({ ...base, chosenDataSetId: '' } as never)
      const raw = await TestCase.findById(created._id).lean()
      expect(raw).not.toHaveProperty('chosenDataSetId')
    })

    it('keeps the chosen Set on a re-plan that leaves it out, and writes a new one when given', async () => {
      const created = await testCaseRepo.upsertByName({ ...base, chosenDataSetId: 'set-sf424' } as never)
      await testCaseRepo.upsertByName({ ...base } as never)
      expect((await testCaseRepo.findById(created._id))!.chosenDataSetId).toBe('set-sf424')
      await testCaseRepo.upsertByName({ ...base, chosenDataSetId: 'set-cd511' } as never)
      expect((await testCaseRepo.findById(created._id))!.chosenDataSetId).toBe('set-cd511')
    })

    it('saves no chosen Set for a test from a run with none picked', async () => {
      const created = await testCaseRepo.upsertByName({ ...base } as never)
      expect((await testCaseRepo.findById(created._id))!.chosenDataSetId).toBeUndefined()
    })
  })
}
