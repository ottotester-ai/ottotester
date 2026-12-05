/**
 * Archive / restore primitives on the test-suite repository.
 *
 * Mocks the TestSuite model at the module boundary and asserts on the
 * filter + update shapes — the load-bearing properties are:
 *   - idempotent archive (filter requires `archivedAt: { $exists: false }`)
 *   - restore via `$unset` (not `$set: null`) so field-presence semantics hold
 *   - sweep helper uses defensive `$type: 'date'` + `$lte`
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const findOneAndUpdate = vi.fn<(...a: unknown[]) => unknown>()
const findLean = vi.fn<(...a: unknown[]) => unknown>()
const deleteMany = vi.fn<(...a: unknown[]) => unknown>()

vi.mock('@server/db/models/TestSuite.js', () => ({
  TestSuite: {
    findOneAndUpdate: (filter: unknown, update: unknown, opts: unknown) =>
      findOneAndUpdate(filter, update, opts),
    find: (filter: unknown, projection: unknown) => ({
      lean: () => findLean(filter, projection),
    }),
    deleteMany: (filter: unknown) => deleteMany(filter),
  },
}))

const {
  archiveOneByIdInWorkspace,
  restoreOneByIdInWorkspace,
  listSuiteIdsPastArchiveWindow,
  hardDeleteByIds,
} = await import('@server/domain/testSuites/suiteRepository.js')

beforeEach(() => {
  findOneAndUpdate.mockReset()
  findLean.mockReset()
  deleteMany.mockReset()
})

describe('suiteRepo.archiveOneByIdInWorkspace', () => {
  it('issues findOneAndUpdate with idempotent filter requiring archivedAt absent', async () => {
    findOneAndUpdate.mockResolvedValueOnce({ _id: 's1', archivedAt: new Date() })
    await archiveOneByIdInWorkspace('s1', 'ws-1')
    const [filter, update, opts] = findOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
    ]
    expect(filter).toMatchObject({
      _id: 's1',
      workspaceId: 'ws-1',
      archivedAt: { $exists: false },
    })
    expect(update).toHaveProperty('$set')
    expect((update.$set as Record<string, unknown>).archivedAt).toBeInstanceOf(Date)
    expect((update.$set as Record<string, unknown>).updatedAt).toBeInstanceOf(Date)
    expect(opts).toMatchObject({ returnDocument: 'after' })
  })

  it('returns null when the suite is already archived (filter excludes it)', async () => {
    findOneAndUpdate.mockResolvedValueOnce(null)
    const result = await archiveOneByIdInWorkspace('s1', 'ws-1')
    expect(result).toBeNull()
  })
})

describe('suiteRepo.restoreOneByIdInWorkspace', () => {
  it('uses $unset (not $set: null) so field-presence semantics hold', async () => {
    findOneAndUpdate.mockResolvedValueOnce({ _id: 's1' })
    await restoreOneByIdInWorkspace('s1', 'ws-1')
    const [filter, update] = findOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>, Record<string, unknown>,
    ]
    expect(filter).toEqual({ _id: 's1', workspaceId: 'ws-1' })
    expect(update.$unset).toEqual({ archivedAt: '' })
    expect((update.$set as Record<string, unknown>).updatedAt).toBeInstanceOf(Date)
    // Crucially: no `archivedAt: null` in the $set — that would create a
    // null field that breaks the field-presence convention.
    expect(update.$set).not.toHaveProperty('archivedAt')
  })
})

describe('suiteRepo.listSuiteIdsPastArchiveWindow', () => {
  it('queries with defensive $type: "date" + $lte cutoff (not $exists alone)', async () => {
    const cutoff = new Date('2026-04-18T00:00:00Z')
    findLean.mockResolvedValueOnce([{ _id: 's1' }, { _id: 's2' }])
    const ids = await listSuiteIdsPastArchiveWindow(cutoff)
    expect(ids).toEqual(['s1', 's2'])
    const [filter, projection] = findLean.mock.calls[0] as [
      Record<string, unknown>, Record<string, unknown>,
    ]
    expect(filter).toEqual({ archivedAt: { $type: 'date', $lte: cutoff } })
    expect(projection).toEqual({ _id: 1 })
  })
})

describe('suiteRepo.hardDeleteByIds', () => {
  it('is a no-op for an empty array', async () => {
    const count = await hardDeleteByIds([])
    expect(count).toBe(0)
    expect(deleteMany).not.toHaveBeenCalled()
  })

  it('issues a single deleteMany with $in for non-empty input', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 2 })
    const count = await hardDeleteByIds(['s1', 's2'])
    expect(count).toBe(2)
    expect(deleteMany).toHaveBeenCalledTimes(1)
    const [filter] = deleteMany.mock.calls[0] as [Record<string, unknown>]
    expect(filter).toEqual({ _id: { $in: ['s1', 's2'] } })
  })
})
