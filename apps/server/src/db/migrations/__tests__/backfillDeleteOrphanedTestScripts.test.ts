/**
 * The orphan-script boot backfill deletes scripts whose TestCase is
 * gone, keeps the ones that still have a live test case, and is a no-op once
 * converged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getDistinctTestCaseIds = vi.fn(async (): Promise<string[]> => [])
const deleteByTestCaseIds = vi.fn(async (_ids: string[]) => ({ deletedCount: 0 }))
const tcFind = vi.fn(async (_filter: unknown): Promise<Array<{ _id: string }>> => [])

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  getDistinctTestCaseIds: () => getDistinctTestCaseIds(),
  deleteByTestCaseIds: (ids: string[]) => deleteByTestCaseIds(ids),
}))
vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    find: (filter: unknown) => ({ lean: async () => tcFind(filter) }),
  },
}))

const { backfillDeleteOrphanedTestScripts } = await import(
  '@server/db/migrations/backfillDeleteOrphanedTestScripts.js'
)

beforeEach(() => {
  getDistinctTestCaseIds.mockReset().mockResolvedValue([])
  deleteByTestCaseIds.mockReset().mockResolvedValue({ deletedCount: 0 })
  tcFind.mockReset().mockResolvedValue([])
})

describe('backfillDeleteOrphanedTestScripts', () => {
  it('deletes scripts whose test case is gone, keeps the ones that still exist', async () => {
    getDistinctTestCaseIds.mockResolvedValue(['tc-live', 'tc-dead'])
    tcFind.mockResolvedValue([{ _id: 'tc-live' }]) // only tc-live still exists
    deleteByTestCaseIds.mockResolvedValue({ deletedCount: 1 })

    const r = await backfillDeleteOrphanedTestScripts()

    expect(deleteByTestCaseIds).toHaveBeenCalledWith(['tc-dead'])
    expect(r.orphanTestCaseIds).toBe(1)
    expect(r.scriptsDeleted).toBe(1)
  })

  it('is a no-op when every script has a live test case', async () => {
    getDistinctTestCaseIds.mockResolvedValue(['tc-a', 'tc-b'])
    tcFind.mockResolvedValue([{ _id: 'tc-a' }, { _id: 'tc-b' }])

    const r = await backfillDeleteOrphanedTestScripts()

    expect(deleteByTestCaseIds).not.toHaveBeenCalled()
    expect(r.scriptsDeleted).toBe(0)
  })

  it('is a no-op when there are no scripts at all', async () => {
    getDistinctTestCaseIds.mockResolvedValue([])

    const r = await backfillDeleteOrphanedTestScripts()

    expect(deleteByTestCaseIds).not.toHaveBeenCalled()
    expect(r).toEqual({ scriptTestCaseIds: 0, orphanTestCaseIds: 0, scriptsDeleted: 0 })
  })
})
