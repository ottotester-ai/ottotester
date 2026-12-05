/**
 * Tests for the TestDataSet variant/app stamp migration.
 *
 * Mocks the TestDataSet + DataBinding + TestCase models and
 * `mongoose.connection.db` so the test exercises the batched backfill
 * (Set → binding.testCaseId → test → variant/app) without a Mongo
 * connection — the convention used by the other migration tests here.
 *
 * Pins the contracts:
 *   1. Stamps variantId + applicationId via one bulkWrite from the
 *      Set's binding's owning test.
 *   2. Leaves a Set unstamped (counted unresolved) when it has no
 *      resolvable owning test — never invents an owner.
 *   3. Idempotent: a converged collection writes nothing (but still
 *      reconciles indexes).
 *   4. Multi-variant Set: stamps the first variant, doesn't crash.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  setFind: vi.fn<(...a: unknown[]) => unknown>(),
  setBulkWrite: vi.fn<(...a: unknown[]) => unknown>(),
  setCreateIndexes: vi.fn<(...a: unknown[]) => unknown>(),
  bindingFind: vi.fn<(...a: unknown[]) => unknown>(),
  testCaseFind: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('mongoose', () => ({
  default: { connection: { db: {} } },
}))
vi.mock('@server/db/models/TestDataSet.js', () => ({
  TestDataSet: {
    find: mocks.setFind,
    bulkWrite: mocks.setBulkWrite,
    createIndexes: mocks.setCreateIndexes,
  },
}))
vi.mock('@server/db/models/DataBinding.js', () => ({
  DataBinding: { find: mocks.bindingFind },
}))
vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: { find: mocks.testCaseFind },
}))

import { backfillTestDataSetVariantId } from '../backfillTestDataSetVariantId.js'

function setsNeeding(rows: unknown[]) {
  mocks.setFind.mockReturnValueOnce({ lean: () => Promise.resolve(rows) })
}
function bindings(rows: unknown[]) {
  mocks.bindingFind.mockReturnValueOnce({ lean: () => Promise.resolve(rows) })
}
function testCases(rows: unknown[]) {
  mocks.testCaseFind.mockReturnValueOnce({ lean: () => Promise.resolve(rows) })
}

beforeEach(() => {
  Object.values(mocks).forEach((fn) => fn.mockReset())
  mocks.setBulkWrite.mockResolvedValue({ modifiedCount: 1 })
  mocks.setCreateIndexes.mockResolvedValue(undefined)
})

describe('backfillTestDataSetVariantId', () => {
  it('stamps variantId + applicationId from the Set’s binding’s owning test', async () => {
    setsNeeding([{ _id: 'set1', workspaceId: 'w1' }])
    bindings([{ setId: 'set1', testCaseId: 'tc1' }])
    testCases([{ _id: 'tc1', variantId: 'var1', applicationId: 'app1' }])

    const out = await backfillTestDataSetVariantId()

    expect(out.setsBackfilled).toBe(1)
    expect(out.setsUnresolved).toBe(0)
    expect(mocks.setBulkWrite).toHaveBeenCalledTimes(1)
    expect(mocks.setBulkWrite.mock.calls[0]![0]).toEqual([
      { updateOne: { filter: { _id: 'set1' }, update: { $set: { variantId: 'var1', applicationId: 'app1' } } } },
    ])
    expect(mocks.setCreateIndexes).toHaveBeenCalledTimes(1)
  })

  it('leaves a Set unstamped (no bulkWrite op) when it has no binding', async () => {
    setsNeeding([{ _id: 'set-orphan', workspaceId: 'w1' }])
    bindings([]) // no bindings reference this set
    testCases([])

    const out = await backfillTestDataSetVariantId()

    expect(out.setsBackfilled).toBe(0)
    expect(out.setsUnresolved).toBe(1)
    expect(mocks.setBulkWrite).not.toHaveBeenCalled()
  })

  it('is idempotent: a converged collection writes nothing but reconciles indexes', async () => {
    setsNeeding([])
    const out = await backfillTestDataSetVariantId()
    expect(out.setsChecked).toBe(0)
    expect(out.setsBackfilled).toBe(0)
    expect(mocks.setBulkWrite).not.toHaveBeenCalled()
    expect(mocks.bindingFind).not.toHaveBeenCalled()
    expect(mocks.setCreateIndexes).toHaveBeenCalledTimes(1)
  })

  it('multi-variant Set: stamps the first variant + warns, never crashes', async () => {
    const warn = vi.fn()
    setsNeeding([{ _id: 'set1', workspaceId: 'w1' }])
    bindings([{ setId: 'set1', testCaseId: 'tcA' }, { setId: 'set1', testCaseId: 'tcB' }])
    testCases([
      { _id: 'tcA', variantId: 'varA', applicationId: 'appA' },
      { _id: 'tcB', variantId: 'varB', applicationId: 'appB' },
    ])

    const out = await backfillTestDataSetVariantId((lvl, msg) => { if (lvl === 'warn') warn(msg) })

    expect(out.setsBackfilled).toBe(1)
    expect(mocks.setBulkWrite.mock.calls[0]![0]).toEqual([
      { updateOne: { filter: { _id: 'set1' }, update: { $set: { variantId: 'varA', applicationId: 'appA' } } } },
    ])
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
