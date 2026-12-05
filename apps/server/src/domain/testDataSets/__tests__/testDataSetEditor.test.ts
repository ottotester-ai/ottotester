/**
 * Editor primitives — unit tests.
 *
 * Covers the new helpers added to the TestDataSet repository for
 * the matrix editor: column rename / retype / setDefault / delete,
 * row updateValues / delete / setRowConsumed / countConsumed, the
 * CSV-import bulk-write helpers (append / replace / merge), and the
 * file-cell write/clear paths. The model is mocked so the tests
 * exercise the repository's invariants without needing a Mongo
 * connection — same pattern as the repository tests.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// A Set write keeps the repositories current; here it only records the call.
vi.mock('@server/infrastructure/git/appRepo.js', () => ({ keepTestDataCurrent: vi.fn() }))

vi.mock('@server/db/models/TestDataSet.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/TestDataSet.js')>()
  return {
    ...actual,
    TestDataSet: {
      create: vi.fn(),
      findOne: vi.fn(),
      find: vi.fn(),
      findOneAndUpdate: vi.fn(),
      updateOne: vi.fn(),
      deleteOne: vi.fn(),
    },
  }
})

import {
  renameColumn,
  retypeColumn,
  setColumnDefault,
  deleteColumn,
  renameSet,
  updateRowValues,
  deleteRow,
  setRowConsumed,
  countConsumed,
  appendRowsBulk,
  replaceAllRows,
  mergeRowsByKey,
  setFileCell,
  clearFileCell,
} from '@server/domain/testDataSets/testDataSetRepository.js'
import { TestDataSet, SYSTEM_CONSUMED_COLUMN } from '@server/db/models/TestDataSet.js'

beforeEach(() => {
  vi.mocked(TestDataSet.create).mockReset()
  vi.mocked(TestDataSet.findOne).mockReset()
  vi.mocked(TestDataSet.find).mockReset()
  vi.mocked(TestDataSet.findOneAndUpdate).mockReset()
  vi.mocked(TestDataSet.updateOne).mockReset()
  vi.mocked(TestDataSet.deleteOne).mockReset()
})

const SYS_COL = { name: SYSTEM_CONSUMED_COLUMN, type: 'boolean', sensitive: false, system: true } as const

function mockFindOne(doc: unknown) {
  vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
    lean: () => Promise.resolve(doc),
  } as never)
}

function mockUpdateOne(result: { matchedCount: number }) {
  vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce(result as never)
}

describe('renameSet', () => {
  it('rejects empty name', async () => {
    const r = await renameSet('w', 's', '   ')
    expect(r).toEqual({ ok: false, reason: 'invalid-name' })
  })

  it('renames a Set when it exists', async () => {
    mockUpdateOne({ matchedCount: 1 })
    const r = await renameSet('w', 's', 'NewName')
    expect(r).toEqual({ ok: true })
  })

  it('returns not-found for missing Set', async () => {
    mockUpdateOne({ matchedCount: 0 })
    const r = await renameSet('w', 's', 'NewName')
    expect(r).toEqual({ ok: false, reason: 'not-found' })
  })
})

describe('renameColumn', () => {
  it('refuses to rename the system column', async () => {
    mockFindOne({
      columns: [SYS_COL, { name: 'Email', type: 'string', sensitive: false, system: false }],
      rows: [],
    })
    const r = await renameColumn('w', 's', SYSTEM_CONSUMED_COLUMN, 'Anything')
    expect(r).toEqual({ ok: false, reason: 'system-locked' })
  })

  it('refuses to rename TO a $-prefixed name', async () => {
    const r = await renameColumn('w', 's', 'Email', '$Hacked')
    expect(r).toEqual({ ok: false, reason: 'invalid-name' })
  })

  it('rejects duplicate target name', async () => {
    mockFindOne({
      columns: [
        SYS_COL,
        { name: 'Email', type: 'string', sensitive: false, system: false },
        { name: 'Other', type: 'string', sensitive: false, system: false },
      ],
      rows: [],
    })
    const r = await renameColumn('w', 's', 'Email', 'Other')
    expect(r).toEqual({ ok: false, reason: 'duplicate' })
  })

  it('rewrites cell values from the old column name to the new one', async () => {
    mockFindOne({
      columns: [
        SYS_COL,
        { name: 'Email', type: 'string', sensitive: false, system: false },
      ],
      rows: [
        { id: 'r1', values: { Email: 'a@x.com' }, consumed: false },
      ],
    })
    mockUpdateOne({ matchedCount: 1 })
    const r = await renameColumn('w', 's', 'Email', 'EmailAddress')
    expect(r).toEqual({ ok: true })
    const call = vi.mocked(TestDataSet.updateOne).mock.calls[0]!
    const update = call[1] as { $set: { rows: Array<{ values: Record<string, string> }> } }
    expect(update.$set.rows[0].values).toEqual({ EmailAddress: 'a@x.com' })
  })
})

describe('retypeColumn', () => {
  it('refuses to retype the system column', async () => {
    mockFindOne({
      columns: [SYS_COL],
    })
    const r = await retypeColumn('w', 's', SYSTEM_CONSUMED_COLUMN, 'string')
    expect(r).toEqual({ ok: false, reason: 'system-locked' })
  })
})

describe('setColumnDefault', () => {
  it('updates the default on a user column', async () => {
    mockFindOne({
      columns: [SYS_COL, { name: 'Tier', type: 'string', sensitive: false, system: false }],
    })
    mockUpdateOne({ matchedCount: 1 })
    const r = await setColumnDefault('w', 's', 'Tier', 'silver')
    expect(r).toEqual({ ok: true })
  })

  it('refuses to set a default on the system column', async () => {
    mockFindOne({ columns: [SYS_COL] })
    const r = await setColumnDefault('w', 's', SYSTEM_CONSUMED_COLUMN, 'true')
    expect(r).toEqual({ ok: false, reason: 'system-locked' })
  })
})

describe('deleteColumn', () => {
  it('drops the column AND every row cell under that name', async () => {
    mockFindOne({
      columns: [
        SYS_COL,
        { name: 'Email', type: 'string', sensitive: false, system: false },
        { name: 'Age', type: 'number', sensitive: false, system: false },
      ],
      rows: [
        { id: 'r1', values: { Email: 'a@x.com', Age: '30' }, consumed: false },
      ],
    })
    mockUpdateOne({ matchedCount: 1 })
    const r = await deleteColumn('w', 's', 'Email')
    expect(r).toEqual({ ok: true })
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as {
      $set: { columns: Array<{ name: string }>; rows: Array<{ values: Record<string, string> }> }
    }
    expect(update.$set.columns.map((c) => c.name)).toEqual([SYSTEM_CONSUMED_COLUMN, 'Age'])
    expect(update.$set.rows[0].values).toEqual({ Age: '30' })
  })

  it('refuses to delete the system column', async () => {
    mockFindOne({ columns: [SYS_COL], rows: [] })
    const r = await deleteColumn('w', 's', SYSTEM_CONSUMED_COLUMN)
    expect(r).toEqual({ ok: false, reason: 'system-locked' })
  })
})

describe('updateRowValues', () => {
  it('merges partial values without clobbering unspecified keys', async () => {
    mockFindOne({
      rows: [{ id: 'r1', values: { Email: 'a', Age: '30' }, consumed: false }],
    })
    mockUpdateOne({ matchedCount: 1 })
    await updateRowValues('w', 's', 'r1', { Age: '31' })
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as {
      $set: { 'rows.$.values': Record<string, string> }
    }
    expect(update.$set['rows.$.values']).toEqual({ Email: 'a', Age: '31' })
  })

  it('rejects $-prefixed keys', async () => {
    const r = await updateRowValues('w', 's', 'r1', { $CONSUMED: 'true' })
    expect(r).toEqual({ ok: false, reason: 'reserved-key' })
  })
})

describe('deleteRow / setRowConsumed', () => {
  it('deletes a row by id', async () => {
    mockUpdateOne({ matchedCount: 1 })
    const r = await deleteRow('w', 's', 'r1')
    expect(r).toEqual({ ok: true })
  })

  it('flips a single row $CONSUMED', async () => {
    mockUpdateOne({ matchedCount: 1 })
    const r = await setRowConsumed('w', 's', 'r1', true)
    expect(r).toEqual({ ok: true })
  })
})

describe('keeping repositories current after a Set write', () => {
  it('reports the Set after a write that changes what an export holds', async () => {
    const { keepTestDataCurrent } = await import('@server/infrastructure/git/appRepo.js')
    vi.mocked(keepTestDataCurrent).mockReset()
    mockFindOne({ rows: [{ id: 'r1', values: { Email: 'a' }, consumed: false }] })
    mockUpdateOne({ matchedCount: 1 })
    await updateRowValues('w', 's', 'r1', { Email: 'b' })
    expect(keepTestDataCurrent).toHaveBeenCalledWith('w', { setIds: ['s'] }, 'row changed')
  })

  it('reports nothing for a refused write or for row use', async () => {
    const { keepTestDataCurrent } = await import('@server/infrastructure/git/appRepo.js')
    vi.mocked(keepTestDataCurrent).mockReset()
    await updateRowValues('w', 's', 'r1', { $CONSUMED: 'true' })
    mockUpdateOne({ matchedCount: 0 })
    await deleteRow('w', 's', 'missing')
    mockUpdateOne({ matchedCount: 1 })
    await setRowConsumed('w', 's', 'r1', true)
    expect(keepTestDataCurrent).not.toHaveBeenCalled()
  })
})

describe('countConsumed', () => {
  it('counts true vs total', async () => {
    mockFindOne({
      rows: [{ consumed: true }, { consumed: false }, { consumed: true }],
    })
    const r = await countConsumed('w', 's')
    expect(r).toEqual({ ok: true, consumed: 2, total: 3 })
  })
})

describe('appendRowsBulk', () => {
  it('appends rows with server-assigned ids', async () => {
    mockUpdateOne({ matchedCount: 1 })
    const r = await appendRowsBulk('w', 's', [
      { values: { Email: 'a' } },
      { values: { Email: 'b' } },
    ])
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.appended).toBe(2)
      expect(r.rowIds).toHaveLength(2)
    }
  })

  it('rejects rows with $-prefixed value keys', async () => {
    const r = await appendRowsBulk('w', 's', [{ values: { $CONSUMED: 'true' } }])
    expect(r).toEqual({ ok: false, reason: 'reserved-key' })
  })
})

describe('replaceAllRows', () => {
  it('overwrites the rows array unconditionally', async () => {
    mockUpdateOne({ matchedCount: 1 })
    const r = await replaceAllRows('w', 's', [{ values: { Email: 'x' } }])
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.total).toBe(1)
  })
})

describe('mergeRowsByKey', () => {
  it('updates matching rows, preserves $CONSUMED, appends new ones', async () => {
    mockFindOne({
      rows: [
        { id: 'r1', values: { Email: 'a@x.com', Age: '30' }, consumed: true },
        { id: 'r2', values: { Email: 'b@x.com', Age: '25' }, consumed: false },
      ],
    })
    mockUpdateOne({ matchedCount: 1 })
    const r = await mergeRowsByKey('w', 's', 'Email', [
      { values: { Email: 'a@x.com', Age: '31' } },   // updates r1
      { values: { Email: 'c@x.com', Age: '40' } },   // appends new
    ])
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.updated).toBe(1)
      expect(r.appended).toBe(1)
      expect(r.total).toBe(3)
    }
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as {
      $set: { rows: Array<{ values: Record<string, string>; consumed: boolean }> }
    }
    const r1 = update.$set.rows.find((row) => row.values.Email === 'a@x.com')!
    expect(r1.consumed).toBe(true) // preserved
    expect(r1.values.Age).toBe('31')
  })

  it('refuses to merge by the system column', async () => {
    const r = await mergeRowsByKey('w', 's', SYSTEM_CONSUMED_COLUMN, [])
    expect(r).toEqual({ ok: false, reason: 'key-system-locked' })
  })

  it('overwrites $CONSUMED only when the incoming row explicitly carries it', async () => {
    mockFindOne({
      rows: [{ id: 'r1', values: { Email: 'a@x.com' }, consumed: true }],
    })
    mockUpdateOne({ matchedCount: 1 })
    await mergeRowsByKey('w', 's', 'Email', [
      { values: { Email: 'a@x.com' }, consumed: false },
    ])
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as {
      $set: { rows: Array<{ consumed: boolean }> }
    }
    expect(update.$set.rows[0].consumed).toBe(false)
  })
})

describe('setFileCell / clearFileCell', () => {
  it('rejects a $-prefixed column name', async () => {
    const r = await setFileCell('w', 's', 'r', '$bad', {
      sha256: 'x',
      size: 1,
      originalName: 'a',
      detectedMime: 'm',
      uploadedMime: 'm',
      scanResult: 'clean',
      scanProvider: 'p',
      uploadedAt: new Date(),
    }, undefined, { fileGeneration: 0 })
    expect(r).toEqual({ ok: false, reason: 'reserved-key' })
  })

  it('rejects writing to a non-file column', async () => {
    // resolveColumnId → findOne(columns)
    mockFindOne({
      columns: [SYS_COL, { id: 'col-email-id', name: 'Email', type: 'string', sensitive: false, system: false }],
    })
    const r = await setFileCell('w', 's', 'r', 'Email', {
      sha256: 'x',
      size: 1,
      originalName: 'a',
      detectedMime: 'm',
      uploadedMime: 'm',
      scanResult: 'clean',
      scanProvider: 'p',
      uploadedAt: new Date(),
    }, undefined, { fileGeneration: 0 })
    expect(r).toEqual({ ok: false, reason: 'wrong-type' })
  })

  it('writes the FileRef on a file column, keyed by column id', async () => {
    // resolveColumnId → findOne(columns) → updateOne (positional set)
    mockFindOne({
      columns: [SYS_COL, { id: 'col-icon-id', name: 'Icon', type: 'file', sensitive: false, system: false }],
    })
    mockUpdateOne({ matchedCount: 1 })
    const r = await setFileCell('w', 's', 'r', 'Icon', {
      sha256: 'x',
      size: 1,
      originalName: 'a.png',
      detectedMime: 'image/png',
      uploadedMime: 'image/png',
      scanResult: 'clean',
      scanProvider: 'p',
      uploadedAt: new Date(),
    }, undefined, { fileGeneration: 0 })
    expect(r).toEqual({ ok: true, columnId: 'col-icon-id' })
    // Confirm the set path uses the columnId (not the column name).
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> }
    expect(Object.keys(update.$set)).toContain('rows.$.fileValues.col-icon-id')
  })

  it('clears a file cell using the column id path', async () => {
    mockFindOne({
      columns: [SYS_COL, { id: 'col-icon-id', name: 'Icon', type: 'file', sensitive: false, system: false }],
    })
    mockUpdateOne({ matchedCount: 1 })
    const r = await clearFileCell('w', 's', 'r', 'Icon')
    expect(r).toEqual({ ok: true })
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $unset: Record<string, unknown> }
    expect(Object.keys(update.$unset)).toContain('rows.$.fileValues.col-icon-id')
  })
})

// Each mutation helper stamps `lastModifiedBy` when the caller
// passes an actor id. The catalog resolves that id to a display name
// server-side; without this stamping, the catalog's "Last modified
// by" column falls back to the timestamp only. Tests pin the
// contract at the repository seam.
describe('lastModifiedBy stamping', () => {
  it('renameSet writes lastModifiedBy when actorUserId is provided', async () => {
    mockUpdateOne({ matchedCount: 1 })
    const r = await renameSet('w', 's', 'New Name', 'user-1')
    expect(r).toEqual({ ok: true })
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> }
    expect(update.$set.lastModifiedBy).toBe('user-1')
    expect(update.$set.name).toBe('New Name')
  })

  it('renameSet omits lastModifiedBy when actorUserId is absent (back-compat)', async () => {
    mockUpdateOne({ matchedCount: 1 })
    await renameSet('w', 's', 'New Name')
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> }
    expect(update.$set.lastModifiedBy).toBeUndefined()
  })

  it('updateRowValues stamps lastModifiedBy on the cell write', async () => {
    mockFindOne({
      rows: [{ id: 'r1', values: { Email: 'old' } }],
    })
    mockUpdateOne({ matchedCount: 1 })
    await updateRowValues('w', 's', 'r1', { Email: 'new' }, 'user-1')
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> }
    expect(update.$set.lastModifiedBy).toBe('user-1')
  })

  it('setRowConsumed stamps lastModifiedBy on the flag flip', async () => {
    mockUpdateOne({ matchedCount: 1 })
    await setRowConsumed('w', 's', 'r1', true, 'user-1')
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> }
    expect(update.$set.lastModifiedBy).toBe('user-1')
  })

  it('deleteRow stamps lastModifiedBy on the remove', async () => {
    mockUpdateOne({ matchedCount: 1 })
    await deleteRow('w', 's', 'r1', 'user-1')
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> }
    expect(update.$set.lastModifiedBy).toBe('user-1')
  })

  it('appendRowsBulk stamps lastModifiedBy on the bulk insert', async () => {
    mockUpdateOne({ matchedCount: 1 })
    await appendRowsBulk('w', 's', [{ values: { Email: 'a' } }], 'user-1')
    const update = vi.mocked(TestDataSet.updateOne).mock.calls[0]![1] as { $set: Record<string, unknown> }
    expect(update.$set.lastModifiedBy).toBe('user-1')
  })
})
