/**
 * Repository-level coverage for the tombstone protocol of
 * `deleteAllForVariant` — the "Delete Agent Memory" affordance.
 *
 * The earlier implementation called `Hint.deleteMany`. That
 * left dangling references in the BI store's `HintRetrieval` rows
 * (which key on hint id by value) and surfaced as raw UUIDs on the
 * Agent Memory analytics page. We now tombstone — set `deletedAt` +
 * `active: false` — instead. Tests verify:
 *   - the update query is workspace-scoped (no cross-tenant reach)
 *   - the update payload sets `deletedAt` to a Date + `active: false`
 *   - already-tombstoned rows are not re-stamped (idempotent under
 *     repeat clicks)
 *   - the returned count is `modifiedCount` (matches the prior
 *     `deletedCount` semantics for caller "we wiped N rows" messages)
 *   - `findAllForVariant` excludes tombstoned (Hints page list)
 *   - `findForEfficacyReport` excludes tombstoned (analytics rollup)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/db/models/Hint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/Hint.js')>()
  return {
    ...actual,
    Hint: {
      updateMany: vi.fn(),
      find: vi.fn(),
    },
  }
})

import {
  deleteAllForVariant,
  findAllForVariant,
  findForEfficacyReport,
} from '@server/domain/hints/hintRepository.js'
import { Hint } from '@server/db/models/Hint.js'

beforeEach(() => {
  vi.mocked(Hint.updateMany).mockReset()
  vi.mocked(Hint.find).mockReset()
})

describe('deleteAllForVariant — tombstone protocol', () => {
  it('updateMany filter is workspace-scoped on (variantId, workspaceId) AND excludes already-tombstoned', async () => {
    vi.mocked(Hint.updateMany).mockResolvedValueOnce({ modifiedCount: 3 } as never)
    await deleteAllForVariant('var-1', 'ws-1')
    const call = vi.mocked(Hint.updateMany).mock.calls[0]
    expect(call?.[0]).toEqual({
      variantId: 'var-1',
      workspaceId: 'ws-1',
      // Skip already-tombstoned rows so repeat clicks don't bump the
      // tombstone timestamp forward.
      deletedAt: { $exists: false },
    })
  })

  it('update payload sets deletedAt to a Date and active to false', async () => {
    vi.mocked(Hint.updateMany).mockResolvedValueOnce({ modifiedCount: 1 } as never)
    await deleteAllForVariant('var-1', 'ws-1')
    const call = vi.mocked(Hint.updateMany).mock.calls[0]
    const update = call?.[1] as { $set: { deletedAt: Date; active: boolean } }
    expect(update.$set.active).toBe(false)
    expect(update.$set.deletedAt).toBeInstanceOf(Date)
  })

  it('returns modifiedCount as the wiped count (back-compat with the prior deletedCount shape)', async () => {
    vi.mocked(Hint.updateMany).mockResolvedValueOnce({ modifiedCount: 42 } as never)
    const wiped = await deleteAllForVariant('var-1', 'ws-1')
    expect(wiped).toBe(42)
  })

  it('returns zero when no hints matched (idempotent — second click on an empty corpus)', async () => {
    vi.mocked(Hint.updateMany).mockResolvedValueOnce({ modifiedCount: 0 } as never)
    const wiped = await deleteAllForVariant('var-1', 'ws-1')
    expect(wiped).toBe(0)
  })
})

describe('findAllForVariant — excludes tombstoned', () => {
  it('filter narrows on variantId AND deletedAt: { $exists: false }', async () => {
    const chain = {
      lean: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    }
    vi.mocked(Hint.find).mockReturnValueOnce(chain as never)
    await findAllForVariant('var-1')
    const call = vi.mocked(Hint.find).mock.calls[0]
    expect(call?.[0]).toEqual({
      variantId: 'var-1',
      deletedAt: { $exists: false },
    })
  })
})

describe('findForEfficacyReport — excludes tombstoned', () => {
  it('always applies deletedAt: { $exists: false } even when filter is empty', async () => {
    const chain = {
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      lean: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    }
    vi.mocked(Hint.find).mockReturnValueOnce(chain as never)
    await findForEfficacyReport({})
    const call = vi.mocked(Hint.find).mock.calls[0]
    expect((call?.[0] as unknown as Record<string, unknown>).deletedAt).toEqual({ $exists: false })
  })

  it('layers deletedAt filter alongside workspace + variant scope', async () => {
    const chain = {
      sort: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      lean: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    }
    vi.mocked(Hint.find).mockReturnValueOnce(chain as never)
    await findForEfficacyReport({ workspaceId: 'ws-1', variantId: 'var-1' })
    const call = vi.mocked(Hint.find).mock.calls[0]
    expect(call?.[0]).toMatchObject({
      workspaceId: 'ws-1',
      variantId: 'var-1',
      deletedAt: { $exists: false },
    })
  })
})
