/**
 * Archive / restore primitives on the variant repository. Mirrors
 * the suiteRepositoryArchive test shape — same contract, different entity.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const findOneAndUpdate = vi.fn<(...a: unknown[]) => unknown>()
const findLean = vi.fn<(...a: unknown[]) => unknown>()
const deleteMany = vi.fn<(...a: unknown[]) => unknown>()

vi.mock('@server/db/models/Variant.js', () => ({
  Variant: {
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
  listVariantIdsPastArchiveWindow,
  hardDeleteByIds,
} = await import('@server/domain/variants/variantRepository.js')

beforeEach(() => {
  findOneAndUpdate.mockReset()
  findLean.mockReset()
  deleteMany.mockReset()
})

describe('variantRepo.archiveOneByIdInWorkspace', () => {
  it('issues findOneAndUpdate with idempotent filter requiring archivedAt absent', async () => {
    findOneAndUpdate.mockResolvedValueOnce({ _id: 'v1', archivedAt: new Date() })
    await archiveOneByIdInWorkspace('v1', 'ws-1')
    const [filter, update, opts] = findOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
    ]
    expect(filter).toMatchObject({
      _id: 'v1',
      workspaceId: 'ws-1',
      archivedAt: { $exists: false },
    })
    expect((update.$set as Record<string, unknown>).archivedAt).toBeInstanceOf(Date)
    expect(opts).toMatchObject({ returnDocument: 'after' })
  })

  it('returns null when the variant is already archived (filter excludes it)', async () => {
    findOneAndUpdate.mockResolvedValueOnce(null)
    const result = await archiveOneByIdInWorkspace('v1', 'ws-1')
    expect(result).toBeNull()
  })
})

describe('variantRepo.restoreOneByIdInWorkspace', () => {
  it('uses $unset to preserve field-presence semantics', async () => {
    findOneAndUpdate.mockResolvedValueOnce({ _id: 'v1' })
    await restoreOneByIdInWorkspace('v1', 'ws-1')
    const [filter, update] = findOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>, Record<string, unknown>,
    ]
    expect(filter).toEqual({ _id: 'v1', workspaceId: 'ws-1' })
    expect(update.$unset).toEqual({ archivedAt: '' })
    expect(update.$set).not.toHaveProperty('archivedAt')
  })
})

describe('variantRepo.listVariantIdsPastArchiveWindow', () => {
  it('queries with defensive $type: "date" + $lte cutoff', async () => {
    const cutoff = new Date('2026-04-18T00:00:00Z')
    findLean.mockResolvedValueOnce([{ _id: 'v1' }])
    const ids = await listVariantIdsPastArchiveWindow(cutoff)
    expect(ids).toEqual(['v1'])
    const [filter] = findLean.mock.calls[0] as [Record<string, unknown>]
    expect(filter).toEqual({ archivedAt: { $type: 'date', $lte: cutoff } })
  })
})

describe('variantRepo.hardDeleteByIds', () => {
  it('no-ops for an empty array', async () => {
    expect(await hardDeleteByIds([])).toBe(0)
    expect(deleteMany).not.toHaveBeenCalled()
  })

  it('issues a single deleteMany with $in', async () => {
    deleteMany.mockResolvedValueOnce({ deletedCount: 1 })
    expect(await hardDeleteByIds(['v1'])).toBe(1)
    expect(deleteMany).toHaveBeenCalledTimes(1)
  })
})
