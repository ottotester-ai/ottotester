/**
 * Real-Mongoose integration test for `addPlannedDataFields`: fields found
 * while a test's script was written or healed join its plan, never
 * replacing a field it has and never repeating a key. A mocked model can't
 * show it: the key guard is part of the update the database runs.
 *
 * Skip-when-unreachable, like the sibling integration tests: CI brings Mongo
 * up on 27018, host-side runs without it skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The test's app, for the repository write that follows an added field.
vi.mock('@server/db/models/index.js', () => ({
  Application: {
    findById: () => ({ select: () => ({ lean: async () => ({ _id: 'app-1', name: 'App', workspaceId: 'ws-1' }) }) }),
  },
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-add-planned-data-fields-integration-test'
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
  describe.skip('addPlannedDataFields: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { testCaseRepo } = await import('../caseRepository.js')

  const base = {
    workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1', name: 'Reject a leave request',
    plannedDataFields: [{ key: 'leaveType', value: 'Annual Leave', source: 'fill' }],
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

  describe('addPlannedDataFields', () => {
    it('appends new fields after the planned ones', async () => {
      const created = await testCaseRepo.upsertByName(base as never)

      const added = await testCaseRepo.addPlannedDataFields(created._id, [
        { key: 'employeeName', value: 'Pat Kim', source: 'fill' },
        { key: 'fromDate', value: '2020-01-01', source: 'fill' },
      ])

      expect(added).toEqual(['employeeName', 'fromDate'])
      const row = await testCaseRepo.findById(created._id)
      expect(row!.plannedDataFields!.map(f => [f.key, f.value, f.source])).toEqual([
        ['leaveType', 'Annual Leave', 'fill'],
        ['employeeName', 'Pat Kim', 'fill'],
        ['fromDate', '2020-01-01', 'fill'],
      ])
    })

    it("never replaces a field the plan has, and never adds a key twice", async () => {
      const created = await testCaseRepo.upsertByName(base as never)

      expect(await testCaseRepo.addPlannedDataFields(created._id, [
        { key: 'leaveType', value: 'Sick Leave', source: 'fill' },
        { key: 'days', value: '10', source: 'fill' },
        { key: 'days', value: '11', source: 'fill' },
      ])).toEqual(['days'])
      expect(await testCaseRepo.addPlannedDataFields(created._id, [{ key: 'days', value: '12', source: 'fill' }])).toEqual([])

      const row = await testCaseRepo.findById(created._id)
      expect(row!.plannedDataFields!.map(f => [f.key, f.value])).toEqual([['leaveType', 'Annual Leave'], ['days', '10']])
    })

    it("rewrites the test's file when it adds a field, and not when it adds none", async () => {
      const { upsertCanonicalOnMain } = await import('@server/infrastructure/git/appRepo.js')
      const created = await testCaseRepo.upsertByName(base as never)
      vi.mocked(upsertCanonicalOnMain).mockClear()

      await testCaseRepo.addPlannedDataFields(created._id, [{ key: 'employeeName', value: 'Pat Kim', source: 'fill' }])
      expect(upsertCanonicalOnMain).toHaveBeenCalledTimes(1)
      const written = vi.mocked(upsertCanonicalOnMain).mock.calls[0][0].testCase
      expect(written.plannedDataFields!.map(f => f.key)).toEqual(['leaveType', 'employeeName'])

      vi.mocked(upsertCanonicalOnMain).mockClear()
      await testCaseRepo.addPlannedDataFields(created._id, [{ key: 'employeeName', value: 'Someone else', source: 'fill' }])
      expect(upsertCanonicalOnMain).not.toHaveBeenCalled()
    })

    it("takes fields off by their key and source, and rewrites the test's file once", async () => {
      const { upsertCanonicalOnMain } = await import('@server/infrastructure/git/appRepo.js')
      const created = await testCaseRepo.upsertByName({
        ...base,
        plannedDataFields: [
          { key: 'leaveType', value: 'Annual Leave', source: 'fill' },
          { key: 'status', value: 'closed', source: 'assertion' },
          { key: 'days', value: '3', source: 'assertion' },
          // Planned again for another use since.
          { key: 'owner', value: 'Pat', source: 'fill' },
        ],
      } as never)
      vi.mocked(upsertCanonicalOnMain).mockClear()

      expect(await testCaseRepo.removePlannedDataFields(created._id, [
        { key: 'status', source: 'assertion' }, { key: 'days', source: 'assertion' }, { key: 'owner', source: 'assertion' }, { key: 'gone', source: 'assertion' },
      ])).toEqual(['status', 'days'])
      const row = await testCaseRepo.findById(created._id)
      expect(row!.plannedDataFields!.map(f => [f.key, f.value])).toEqual([['leaveType', 'Annual Leave'], ['owner', 'Pat']])
      expect(upsertCanonicalOnMain).toHaveBeenCalledTimes(1)

      vi.mocked(upsertCanonicalOnMain).mockClear()
      expect(await testCaseRepo.removePlannedDataFields(created._id, [{ key: 'status', source: 'assertion' }])).toEqual([])
      expect(upsertCanonicalOnMain).not.toHaveBeenCalled()
    })

    it('adds nothing for a key that is not a usable field name, or a test that is gone', async () => {
      const created = await testCaseRepo.upsertByName(base as never)
      expect(await testCaseRepo.addPlannedDataFields(created._id, [{ key: 'field_1', value: 'x', source: 'fill' }])).toEqual([])
      await TestCase.deleteOne({ _id: created._id })
      expect(await testCaseRepo.addPlannedDataFields(created._id, [{ key: 'days', value: '10', source: 'fill' }])).toEqual([])
    })
  })
}
