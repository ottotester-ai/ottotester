/**
 * TestDataSet repository — unit tests.
 *
 * Mocks the TestDataSet Mongoose model so the tests exercise the
 * repository's invariants (system-column seed, reserved-name
 * rejection, atomic row pick) without needing a Mongo connection.
 *
 * The atomic-pick concurrency test simulates two concurrent
 * `pickRow` calls against a 2-row set: the mocked
 * `findOneAndUpdate` enforces Mongo's atomic match-and-update
 * behavior (only one matcher can land per row at a time), and
 * the test asserts that both calls return DIFFERENT rows. The
 * test would fail if the repository performed a separate
 * find-then-update under the hood.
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
  createTestDataSet,
  findById,
  addColumn,
  addRow,
  resetConsumed,
  pickRow,
  setColumnFreshPerRun,
  SYSTEM_CONSUMED_COLUMN,
  SYSTEM_CONSUMED_COLUMN_DEF,
} from '@server/domain/testDataSets/testDataSetRepository.js'
import { TestDataSet } from '@server/db/models/TestDataSet.js'

beforeEach(() => {
  vi.mocked(TestDataSet.create).mockReset()
  vi.mocked(TestDataSet.findOne).mockReset()
  vi.mocked(TestDataSet.find).mockReset()
  vi.mocked(TestDataSet.findOneAndUpdate).mockReset()
  vi.mocked(TestDataSet.updateOne).mockReset()
  vi.mocked(TestDataSet.deleteOne).mockReset()
})

describe('createTestDataSet', () => {
  it('seeds the $CONSUMED system column', async () => {
    vi.mocked(TestDataSet.create).mockResolvedValueOnce({
      toObject: () => ({
        _id: 's1',
        workspaceId: 'w1',
        name: 'Customers',
        columns: [SYSTEM_CONSUMED_COLUMN_DEF],
        rows: [],
        createdBy: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    } as never)

    await createTestDataSet({
      workspaceId: 'w1',
      name: 'Customers',
      createdBy: 'u1',
    })

    const call = vi.mocked(TestDataSet.create).mock.calls[0]?.[0] as { columns: Array<{ name: string }> }
    expect(call.columns.some((c) => c.name === SYSTEM_CONSUMED_COLUMN)).toBe(true)
  })

  it('stamps the owning variantId + applicationId when supplied', async () => {
    vi.mocked(TestDataSet.create).mockResolvedValueOnce({
      toObject: () => ({ _id: 's1', workspaceId: 'w1', name: 'X', columns: [SYSTEM_CONSUMED_COLUMN_DEF], rows: [], createdBy: 'u1', createdAt: new Date(), updatedAt: new Date() }),
    } as never)

    await createTestDataSet({
      workspaceId: 'w1', name: 'X', createdBy: 'u1',
      variantId: 'var1', applicationId: 'app1',
    })

    const call = vi.mocked(TestDataSet.create).mock.calls[0]?.[0] as { variantId: string; applicationId: string }
    expect(call.variantId).toBe('var1')
    expect(call.applicationId).toBe('app1')
  })

  it('rejects $-prefixed user columns', async () => {
    await expect(
      createTestDataSet({
        workspaceId: 'w1',
        name: 'X',
        createdBy: 'u1',
        columns: [{ name: '$Custom', type: 'string', sensitive: false }],
      }),
    ).rejects.toThrow(/reserved/)
    expect(vi.mocked(TestDataSet.create)).not.toHaveBeenCalled()
  })

  it('rejects duplicate user column names', async () => {
    await expect(
      createTestDataSet({
        workspaceId: 'w1',
        name: 'X',
        createdBy: 'u1',
        columns: [
          { name: 'email', type: 'string', sensitive: false },
          { name: 'email', type: 'string', sensitive: false },
        ],
      }),
    ).rejects.toThrow(/Duplicate/)
  })

  it('rejects a user column named exactly $CONSUMED', async () => {
    await expect(
      createTestDataSet({
        workspaceId: 'w1',
        name: 'X',
        createdBy: 'u1',
        columns: [{ name: SYSTEM_CONSUMED_COLUMN, type: 'string', sensitive: false }],
      }),
    ).rejects.toThrow(/reserved/)
  })

  it('seeds the column with system: true, sensitive: false, type: boolean', () => {
    expect(SYSTEM_CONSUMED_COLUMN_DEF.system).toBe(true)
    expect(SYSTEM_CONSUMED_COLUMN_DEF.sensitive).toBe(false)
    expect(SYSTEM_CONSUMED_COLUMN_DEF.type).toBe('boolean')
  })
})

describe('findById', () => {
  it('returns null when not found', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    } as never)
    const out = await findById('w1', 'missing')
    expect(out).toBeNull()
  })

  it('filters by workspaceId', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({ _id: 's1', workspaceId: 'w1' }),
    } as never)
    await findById('w1', 's1')
    expect(TestDataSet.findOne).toHaveBeenCalledWith({ _id: 's1', workspaceId: 'w1' })
  })
})

describe('addColumn', () => {
  it('rejects $-prefixed names', async () => {
    const result = await addColumn('w1', 's1', { name: '$X', type: 'string' })
    expect(result).toEqual({ ok: false, reason: 'invalid-name' })
  })

  it('rejects duplicate names', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({
        columns: [SYSTEM_CONSUMED_COLUMN_DEF, { name: 'email', type: 'string', sensitive: false, system: false }],
      }),
    } as never)
    const result = await addColumn('w1', 's1', { name: 'email', type: 'string' })
    expect(result).toEqual({ ok: false, reason: 'duplicate' })
  })

  it('writes a new column with sensitive defaulting to false', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({ columns: [SYSTEM_CONSUMED_COLUMN_DEF] }),
    } as never)
    vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce({ matchedCount: 1 } as never)
    const result = await addColumn('w1', 's1', { name: 'city', type: 'string' })
    expect(result).toEqual({ ok: true })
    const updateArgs = vi.mocked(TestDataSet.updateOne).mock.calls[0]?.[1] as { $push: { columns: { sensitive: boolean; system: boolean } } }
    expect(updateArgs.$push.columns.sensitive).toBe(false)
    expect(updateArgs.$push.columns.system).toBe(false)
  })

  it('threads freshPerRun through to the new column (defaults false)', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({ columns: [SYSTEM_CONSUMED_COLUMN_DEF] }),
    } as never)
    vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce({ matchedCount: 1 } as never)
    await addColumn('w1', 's1', { name: 'username', type: 'string', freshPerRun: true })
    const args = vi.mocked(TestDataSet.updateOne).mock.calls[0]?.[1] as { $push: { columns: { freshPerRun: boolean } } }
    expect(args.$push.columns.freshPerRun).toBe(true)

    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({ columns: [SYSTEM_CONSUMED_COLUMN_DEF] }),
    } as never)
    vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce({ matchedCount: 1 } as never)
    await addColumn('w1', 's1', { name: 'city', type: 'string' })
    const args2 = vi.mocked(TestDataSet.updateOne).mock.calls[1]?.[1] as { $push: { columns: { freshPerRun: boolean } } }
    expect(args2.$push.columns.freshPerRun).toBe(false)
  })
})

describe('setColumnFreshPerRun', () => {
  it('writes the flag onto the target user column, leaving others untouched', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({
        columns: [
          SYSTEM_CONSUMED_COLUMN_DEF,
          { name: 'username', type: 'string', sensitive: false, system: false, freshPerRun: false },
          { name: 'plan', type: 'string', sensitive: false, system: false },
        ],
      }),
    } as never)
    vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce({ matchedCount: 1 } as never)

    const result = await setColumnFreshPerRun('w1', 's1', 'username', true)
    expect(result).toEqual({ ok: true })
    const args = vi.mocked(TestDataSet.updateOne).mock.calls[0]?.[1] as { $set: { columns: Array<{ name: string; freshPerRun?: boolean }> } }
    const cols = args.$set.columns
    expect(cols.find((c) => c.name === 'username')?.freshPerRun).toBe(true)
    expect(cols.find((c) => c.name === 'plan')?.freshPerRun).toBeUndefined()
  })

  it('refuses to flag a system column', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({ columns: [SYSTEM_CONSUMED_COLUMN_DEF] }),
    } as never)
    const result = await setColumnFreshPerRun('w1', 's1', SYSTEM_CONSUMED_COLUMN, true)
    expect(result).toEqual({ ok: false, reason: 'system-locked' })
    expect(vi.mocked(TestDataSet.updateOne)).not.toHaveBeenCalled()
  })

  it('returns not-found for a missing set', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({ lean: () => Promise.resolve(null) } as never)
    const result = await setColumnFreshPerRun('w1', 'missing', 'username', true)
    expect(result).toEqual({ ok: false, reason: 'not-found' })
  })
})

describe('addRow', () => {
  it('rejects reserved-key values', async () => {
    const result = await addRow('w1', 's1', { values: { '$Custom': 'x' } })
    expect(result).toEqual({ ok: false, reason: 'reserved-key' })
  })

  it('seeds consumed=false on the row', async () => {
    vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce({ matchedCount: 1 } as never)
    await addRow('w1', 's1', { id: 'r1', values: { email: 'x@y.z' } })
    const args = vi.mocked(TestDataSet.updateOne).mock.calls[0]?.[1] as { $push: { rows: { consumed: boolean } } }
    expect(args.$push.rows.consumed).toBe(false)
  })

  it('returns not-found when the set does not exist', async () => {
    vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce({ matchedCount: 0 } as never)
    const result = await addRow('w1', 's1', {})
    expect(result).toEqual({ ok: false, reason: 'not-found' })
  })
})

describe('resetConsumed', () => {
  it('flips every row to false via positional-all', async () => {
    vi.mocked(TestDataSet.findOne).mockReturnValueOnce({
      lean: () => Promise.resolve({ rows: [{ consumed: true }, { consumed: false }] }),
    } as never)
    vi.mocked(TestDataSet.updateOne).mockResolvedValueOnce({ modifiedCount: 1 } as never)
    const result = await resetConsumed('w1', 's1')
    expect(result).toEqual({ ok: true, reset: 1 })
    const args = vi.mocked(TestDataSet.updateOne).mock.calls[0]?.[1] as { $set: Record<string, unknown> }
    expect(args.$set['rows.$[].consumed']).toBe(false)
  })
})

describe('pickRow — atomic concurrency', () => {
  /**
   * Simulator factory. Builds a shared row-state array + a pair
   * of stateful mock implementations:
   *   - findOne with `{ 'rows.$': 1 }` positional projection returns
   *     ONLY the first eligible row (matching real Mongo behavior:
   *     the `$` operator projects the first array element that
   *     matched the query). Returns null when no row is eligible.
   *   - findOneAndUpdate atomically tries to flip the row identified
   *     by `el.id` in arrayFilters from `consumed: false` to true.
   *     If the row is already consumed (a concurrent picker won),
   *     returns null — caller retries against the next eligible row.
   */
  function setupSimulator(initialRows: Array<{ id: string; values: Record<string, string>; consumed: boolean }>): void {
    const rows = initialRows
    vi.mocked(TestDataSet.findOne).mockImplementation((filter: unknown) => {
      const f = filter as { 'rows.consumed'?: boolean }
      if (f['rows.consumed'] === false) {
        const eligible = rows.find((r) => !r.consumed)
        if (!eligible) return { lean: () => Promise.resolve(null) } as never
        // Positional projection: return ONLY the matched row, mirroring
        // what `{ 'rows.$': 1 }` does in real Mongo.
        return {
          lean: () => Promise.resolve({ rows: [{ ...eligible }] }),
        } as never
      }
      return {
        lean: () => Promise.resolve({ rows: rows.map((r) => ({ ...r })) }),
      } as never
    })
    vi.mocked(TestDataSet.findOneAndUpdate).mockImplementation((_filter: unknown, _update: unknown, opts: unknown) => {
      const o = opts as { arrayFilters: Array<{ 'el.id': string; 'el.consumed': boolean }> }
      const targetId = o.arrayFilters[0]?.['el.id']
      const target = rows.find((r) => r.id === targetId)
      if (!target || target.consumed) {
        return { lean: () => Promise.resolve(null) } as never
      }
      target.consumed = true
      return {
        lean: () => Promise.resolve({ rows: [{ ...target }] }),
      } as never
    })
  }

  it('returns the picked row when one is available', async () => {
    setupSimulator([
      { id: 'r1', values: { email: 'a@x' }, consumed: false },
      { id: 'r2', values: { email: 'b@x' }, consumed: false },
    ])
    const out = await pickRow('w1', 's1')
    expect(out).toEqual({ id: 'r1', values: { email: 'a@x' }, consumed: true })
  })

  it('returns null when no row is eligible', async () => {
    setupSimulator([
      { id: 'r1', values: {}, consumed: true },
      { id: 'r2', values: {}, consumed: true },
    ])
    const out = await pickRow('w1', 's1')
    expect(out).toBeNull()
  })

  it('uses arrayFilters identifying the row by id (atomic by-id flip)', async () => {
    setupSimulator([{ id: 'r1', values: {}, consumed: false }])
    await pickRow('w1', 's1')
    const opts = vi.mocked(TestDataSet.findOneAndUpdate).mock.calls[0]?.[2] as { arrayFilters: Array<{ 'el.id': string; 'el.consumed': boolean }> }
    expect(opts.arrayFilters).toEqual([{ 'el.id': 'r1', 'el.consumed': false }])
  })

  it('flips the single `consumed` marker the Status column reads (one-marker invariant)', async () => {
    // The editor's "Status: Ready/Used" column reads `row.consumed`.
    // pickRow MUST flip exactly that field — not a parallel marker
    // (e.g. a `$CONSUMED` cell value) that could drift out of sync and
    // make the Status pill lie about whether a single-use run can still
    // take the row. If a future change introduces a second marker, the
    // single-path assertion below fails. The returned row also carries
    // `consumed: true` — the same property the row DTO surfaces to the UI.
    setupSimulator([{ id: 'r1', values: {}, consumed: false }])
    const picked = await pickRow('w1', 's1')
    expect(picked).toMatchObject({ id: 'r1', consumed: true })
    const update = vi.mocked(TestDataSet.findOneAndUpdate).mock.calls[0]?.[1] as { $set: Record<string, unknown> }
    const markerPaths = Object.keys(update.$set).filter((k) => k.includes('consumed'))
    expect(markerPaths).toEqual(['rows.$[el].consumed'])
    expect(update.$set['rows.$[el].consumed']).toBe(true)
  })

  it('two concurrent picks against a 2-row set yield two different rows (atomic guarantee)', async () => {
    // Two pickers race against a 2-row set; the mock enforces
    // Mongo's row-level atomicity at the by-id findOneAndUpdate
    // path. Even though both pickers read the same eligible
    // candidate first (because the read isn't atomic with the
    // write), only one wins the per-row flip; the other retries
    // and finds the second row.
    setupSimulator([
      { id: 'r1', values: { email: 'a@x' }, consumed: false },
      { id: 'r2', values: { email: 'b@x' }, consumed: false },
    ])

    const [first, second] = await Promise.all([pickRow('w1', 's1'), pickRow('w1', 's1')])
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(first?.id).not.toEqual(second?.id)
    expect(new Set([first?.id, second?.id])).toEqual(new Set(['r1', 'r2']))

    // Third pick — pool empty.
    const third = await pickRow('w1', 's1')
    expect(third).toBeNull()
  })
})
