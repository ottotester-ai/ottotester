/**
 * DataBinding repository — unit tests.
 *
 * Mocks the DataBinding Mongoose model so the tests exercise the
 * repository's invariants (single-source cap, orphan cascade,
 * mapper rewrite) without needing a Mongo connection. What only a
 * real schema or index can refuse is in
 * `routes/__tests__/dataBindings.integration.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/db/models/DataBinding.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/DataBinding.js')>()
  return {
    ...actual,
    DataBinding: {
      create: vi.fn(),
      findOne: vi.fn(),
      find: vi.fn(),
      findOneAndUpdate: vi.fn(),
      updateOne: vi.fn(),
      updateMany: vi.fn(),
      deleteOne: vi.fn(),
      bulkWrite: vi.fn(),
    },
  }
})

// A link write keeps the repositories current; here it only records the
// call, so each test can check which tests a write reported.
vi.mock('@server/infrastructure/git/appRepo.js', () => ({ keepTestDataCurrent: vi.fn() }))

import {
  createBinding,
  deleteBinding,
  findByTestCaseId,
  updateBinding,
  cascadeSetDelete,
  cascadeColumnRename,
} from '@server/domain/dataBindings/dataBindingRepository.js'
import { isReadByRuns } from '@server/domain/dataBindings/readByRuns.js'
import { DataBinding } from '@server/db/models/DataBinding.js'
import { keepTestDataCurrent } from '@server/infrastructure/git/appRepo.js'

/** The tests the last link write reported, for keeping repositories current. */
const reportedTests = () => vi.mocked(keepTestDataCurrent).mock.calls.at(-1)?.[1].testCaseIds

beforeEach(() => {
  vi.mocked(keepTestDataCurrent).mockReset()
  vi.mocked(DataBinding.create).mockReset()
  vi.mocked(DataBinding.findOne).mockReset()
  vi.mocked(DataBinding.find).mockReset()
  vi.mocked(DataBinding.findOneAndUpdate).mockReset()
  vi.mocked(DataBinding.updateOne).mockReset()
  vi.mocked(DataBinding.updateMany).mockReset()
  vi.mocked(DataBinding.deleteOne).mockReset()
  vi.mocked(DataBinding.bulkWrite).mockReset()
  // A read with no links, unless a test says otherwise.
  vi.mocked(DataBinding.find).mockImplementation(() => ({ lean: () => Promise.resolve([]) }) as never)
})

describe('createBinding', () => {
  it('rejects when the test already has a binding (single-source cap), whatever its script', async () => {
    vi.mocked(DataBinding.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({ _id: 'existing' }),
    } as never)
    const result = await createBinding({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      setId: 'set-1',
    })
    expect(result).toEqual({ ok: false, reason: 'duplicate' })
    expect(vi.mocked(DataBinding.findOne).mock.calls[0]?.[0]).toEqual({ testCaseId: 'tc-1', workspaceId: 'w1' })
    expect(DataBinding.create).not.toHaveBeenCalled()
  })

  it('maps E11000 unique-index errors to duplicate (concurrent racer)', async () => {
    vi.mocked(DataBinding.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    } as never)
    vi.mocked(DataBinding.create).mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }))
    const result = await createBinding({
      workspaceId: 'w1',
      scriptId: 'script-1',
      testCaseId: 'tc-1',
      setId: 'set-1',
    })
    expect(result).toEqual({ ok: false, reason: 'duplicate' })
  })

  it('defaults consumption to reusable', async () => {
    vi.mocked(DataBinding.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    } as never)
    vi.mocked(DataBinding.create).mockResolvedValueOnce({
      toObject: () => ({
        _id: 'b1',
        workspaceId: 'w1',
        scriptId: 's1',
        setId: 'set1',
        fieldMappings: {},
        overrides: {},
        consumption: 'reusable',
        wasOrphaned: false,
        archived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never)
    await createBinding({ workspaceId: 'w1', scriptId: 's1', testCaseId: 'tc-1', setId: 'set1' })
    const call = vi.mocked(DataBinding.create).mock.calls[0]?.[0] as { consumption: string; testCaseId: string }
    expect(call.consumption).toBe('reusable')
    expect(call.testCaseId).toBe('tc-1')
  })
})

describe('isReadByRuns', () => {
  it.each([
    ['a link with a Set', { setId: 'set-1' }, true],
    ['one set aside', { setId: 'set-1', archived: true }, false],
    ['one whose Set was deleted', { setId: null, wasOrphaned: true }, false],
    ['one marked detached that still names a Set', { setId: 'set-1', wasOrphaned: true }, false],
    ['one with no Set', { setId: null }, false],
  ])('%s', (_what, link, read) => {
    expect(isReadByRuns(link)).toBe(read)
  })
})

describe('findByTestCaseId', () => {
  it('normalizes Map fieldMappings to plain object', async () => {
    vi.mocked(DataBinding.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({
        _id: 'b1',
        workspaceId: 'w1',
        scriptId: 's1',
        setId: 'set1',
        fieldMappings: new Map([['City', 'city']]),
        overrides: {},
        consumption: 'reusable',
        wasOrphaned: false,
        archived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never)
    const out = await findByTestCaseId('w1', 'tc-1')
    expect(out?.fieldMappings).toEqual({ City: 'city' })
  })
})

describe('updateBinding', () => {
  it('writes only the supplied fields', async () => {
    vi.mocked(DataBinding.findOneAndUpdate).mockReturnValueOnce({
      lean: () => Promise.resolve({
        _id: 'b1',
        workspaceId: 'w1',
        scriptId: 's1',
        setId: 'set1',
        fieldMappings: { City: 'city' },
        overrides: {},
        consumption: 'single-use',
        wasOrphaned: false,
        archived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never)
    await updateBinding('w1', 'b1', {
      consumption: 'single-use',
    })
    const args = vi.mocked(DataBinding.findOneAndUpdate).mock.calls[0]?.[1] as { $set: Record<string, unknown> }
    expect(args.$set.consumption).toBe('single-use')
    // fieldMappings not supplied — must NOT appear in $set
    expect(args.$set.fieldMappings).toBeUndefined()
  })
})

describe('cascadeSetDelete — preserve user edits as orphans', () => {
  it('clears setId and flips wasOrphaned on every referencing binding', async () => {
    vi.mocked(DataBinding.updateMany).mockResolvedValueOnce({ modifiedCount: 3 } as never)
    const result = await cascadeSetDelete('w1', 'set-deleted')
    expect(result).toEqual({ orphaned: 3 })
    const args = vi.mocked(DataBinding.updateMany).mock.calls[0]
    expect(args?.[0]).toEqual({ workspaceId: 'w1', setId: 'set-deleted' })
    const update = args?.[1] as { $set: { setId: string | null; wasOrphaned: boolean } }
    expect(update.$set.setId).toBeNull()
    expect(update.$set.wasOrphaned).toBe(true)
  })

  // The "preserve edits as orphans" guarantee: deleting
  // the Set must NOT touch the operator-edited settings on the binding
  // (the reuse choice, the field mappings). The cascade is surgical — it
  // only nulls setId + flips wasOrphaned + bumps updatedAt — so when the
  // operator later picks a new Set, their settings are still there.
  it('retains the binding\'s operator-edited data (surgical $set)', async () => {
    vi.mocked(DataBinding.updateMany).mockResolvedValueOnce({ modifiedCount: 1 } as never)
    await cascadeSetDelete('w1', 'set-deleted')
    const update = vi.mocked(DataBinding.updateMany).mock.calls[0]?.[1] as {
      $set: Record<string, unknown>
      $unset?: Record<string, unknown>
    }
    // The only fields written are the orphan markers — nothing that would
    // wipe the operator's reuse choice or mappings.
    expect(Object.keys(update.$set).sort()).toEqual(['setId', 'updatedAt', 'wasOrphaned'])
    for (const edited of ['fieldMappings', 'consumption', 'overrides']) {
      expect(update.$set).not.toHaveProperty(edited)
    }
    // And no $unset path strips an edited field either.
    expect(update.$unset).toBeUndefined()
  })
})

describe('cascadeColumnRename', () => {
  it('rewrites mapper entries that pointed at the old column', async () => {
    vi.mocked(DataBinding.find).mockReturnValueOnce({
      lean: () => Promise.resolve([
        {
          _id: 'b1',
          testCaseId: 'tc-1',
          fieldMappings: { City: 'city', Zip: 'zip' },
        },
        {
          _id: 'b2',
          testCaseId: 'tc-2',
          fieldMappings: { Email: 'email' },
        },
      ]),
    } as never)
    vi.mocked(DataBinding.bulkWrite).mockResolvedValue({} as never)
    const result = await cascadeColumnRename('w1', 'set-1', 'city', 'cityName')
    expect(result).toEqual({ updated: 1 })
    expect(DataBinding.bulkWrite).toHaveBeenCalledTimes(1)
    const opsArg = vi.mocked(DataBinding.bulkWrite).mock.calls[0]?.[0] as Array<{
      updateOne: { filter: { _id: string; workspaceId: string }; update: { $set: { fieldMappings: Record<string, string> } } }
    }>
    expect(opsArg).toHaveLength(1)
    expect(opsArg[0]?.updateOne.filter._id).toBe('b1')
    expect(opsArg[0]?.updateOne.update.$set.fieldMappings).toEqual({ City: 'cityName', Zip: 'zip' })
    // Only the link that changed is reported.
    expect(reportedTests()).toEqual(['tc-1'])
  })

  it('is a no-op when oldColumnName equals newColumnName', async () => {
    const result = await cascadeColumnRename('w1', 'set-1', 'city', 'city')
    expect(result).toEqual({ updated: 0 })
    expect(DataBinding.find).not.toHaveBeenCalled()
  })
})

describe('keeping repositories current after a link write', () => {
  it("reports the tests of a deleted Set's links, read before the update clears the Set", async () => {
    vi.mocked(DataBinding.find).mockReturnValueOnce({
      lean: () => Promise.resolve([{ testCaseId: 'tc-1' }, { testCaseId: null }, { testCaseId: 'tc-2' }]),
    } as never)
    vi.mocked(DataBinding.updateMany).mockResolvedValueOnce({ modifiedCount: 3 } as never)
    await cascadeSetDelete('w1', 'set-deleted')
    expect(vi.mocked(DataBinding.find).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(DataBinding.updateMany).mock.invocationCallOrder[0])
    expect(reportedTests()).toEqual(['tc-1', 'tc-2'])
  })

  it("reports a deleted link's test, and nothing for a link that wasn't there", async () => {
    vi.mocked(DataBinding.find).mockReturnValueOnce({ lean: () => Promise.resolve([{ testCaseId: 'tc-9' }]) } as never)
    vi.mocked(DataBinding.deleteOne).mockResolvedValueOnce({ deletedCount: 1 } as never)
    await deleteBinding('w1', 'b-9')
    expect(reportedTests()).toEqual(['tc-9'])

    vi.mocked(keepTestDataCurrent).mockReset()
    vi.mocked(DataBinding.deleteOne).mockResolvedValueOnce({ deletedCount: 0 } as never)
    expect(await deleteBinding('w1', 'gone')).toEqual({ ok: false, reason: 'not-found' })
    expect(keepTestDataCurrent).not.toHaveBeenCalled()
  })

  it("reports a changed link's test", async () => {
    vi.mocked(DataBinding.findOneAndUpdate).mockReturnValueOnce({
      lean: () => Promise.resolve({ _id: 'b1', workspaceId: 'w1', scriptId: 's', testCaseId: 'tc-3', setId: 'set-1', fieldMappings: {}, overrides: {}, consumption: 'single-use', wasOrphaned: false, archived: false, pendingDiff: null }),
    } as never)
    await updateBinding('w1', 'b1', { consumption: 'single-use' })
    expect(reportedTests()).toEqual(['tc-3'])
  })
})
