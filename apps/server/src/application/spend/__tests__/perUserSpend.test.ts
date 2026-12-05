/**
 * Tests for `composePerUserSpend` — the ONE resolver that turns an
 * `OrgUsage.byUser` map into display-ready per-user spend rows, shared by
 * the credit card (`creditView`) and the Org → Usage tab (`usageView`).
 *
 * Pins the resolution the two composers rely on (user lookup mocked):
 *   - empty / undefined map → empty rows, zero total;
 *   - non-positive entries are dropped;
 *   - the reserved system key → one "System / automated" row, never a lookup;
 *   - a resolvable id → its email (or name); an unresolvable id → "Former
 *     user" (spend preserved, never dropped);
 *   - rows sort by spend descending with system pinned last, and reconcile
 *     to the running total.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const usersState = vi.hoisted(() => ({ resolveUsersByIds: vi.fn() }))
vi.mock('@server/infrastructure/users/userLookups.js', () => ({
  resolveUsersByIds: usersState.resolveUsersByIds,
}))

// `composePerUserSpend` imports `SYSTEM_USER_KEY` from the repo — preserve it.
vi.mock('@server/domain/spend/orgUsageRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/spend/orgUsageRepository.js')
  >('@server/domain/spend/orgUsageRepository.js')
  return { ...actual }
})

import { composePerUserSpend } from '../perUserSpend.js'

beforeEach(() => {
  usersState.resolveUsersByIds.mockReset().mockResolvedValue({})
})

describe('composePerUserSpend', () => {
  it('empty / undefined → empty rows, zero total', async () => {
    expect(await composePerUserSpend(undefined)).toEqual({ rows: [], totalCents: 0 })
    expect(await composePerUserSpend({})).toEqual({ rows: [], totalCents: 0 })
  })

  it('drops zero / negative entries', async () => {
    usersState.resolveUsersByIds.mockResolvedValue({ u1: { email: 'a@x.co' } })
    const out = await composePerUserSpend({
      u1: { costCents: 100 },
      u2: { costCents: 0 },
      u3: { costCents: -5 },
    })
    expect(out.rows).toHaveLength(1)
    expect(out.totalCents).toBe(100)
  })

  it('system-only → one System row, never resolved as a user', async () => {
    const out = await composePerUserSpend({ system: { costCents: 410 } })
    expect(out.rows).toEqual([{ kind: 'system', label: 'System / automated', costCents: 410 }])
    expect(usersState.resolveUsersByIds).toHaveBeenCalledWith([])
  })

  it('resolves labels, falls back to Former user, sorts by spend with system last, reconciles', async () => {
    usersState.resolveUsersByIds.mockResolvedValue({
      u1: { email: 'jordan@acme.co' },
      u2: { name: 'Priya' },
      // `deleted` is absent → a Former user row (spend preserved).
    })
    const out = await composePerUserSpend({
      u1: { costCents: 2140 },
      u2: { costCents: 905 },
      system: { costCents: 410 },
      deleted: { costCents: 300 },
    })

    // Only the real ids are looked up — the system key is excluded.
    expect(usersState.resolveUsersByIds).toHaveBeenCalledWith(['u1', 'u2', 'deleted'])
    expect(out.rows.map((r) => r.label)).toEqual([
      'jordan@acme.co',
      'Priya',
      'Former user',
      'System / automated',
    ])
    expect(out.rows[out.rows.length - 1].kind).toBe('system')
    // Rows reconcile to the running total.
    expect(out.totalCents).toBe(2140 + 905 + 410 + 300)
    expect(out.rows.reduce((s, r) => s + r.costCents, 0)).toBe(out.totalCents)
  })

  it('degrades every id to Former user when the lookup fails soft (returns {})', async () => {
    // `resolveUsersByIds` is fail-soft: a DB blip returns {} and spend must
    // still show (under a neutral label), never drop.
    usersState.resolveUsersByIds.mockResolvedValue({})
    const out = await composePerUserSpend({ u1: { costCents: 700 } })
    expect(out.rows).toEqual([{ kind: 'former', label: 'Former user', costCents: 700 }])
    expect(out.totalCents).toBe(700)
  })

  it('folds a period total with no byUser attribution entirely into System', async () => {
    // Legacy doc: spend was metered but never attributed per-user. The
    // whole total reconciles under System rather than showing empty.
    const out = await composePerUserSpend(undefined, 700)
    expect(out.rows).toEqual([{ kind: 'system', label: 'System / automated', costCents: 700 }])
    expect(out.totalCents).toBe(700)
    expect(usersState.resolveUsersByIds).toHaveBeenCalledWith([])
  })

  it('folds a shortfall into the existing System row so rows reconcile to the total', async () => {
    usersState.resolveUsersByIds.mockResolvedValue({ u1: { email: 'a@x.co' } })
    const out = await composePerUserSpend(
      { u1: { costCents: 400 }, system: { costCents: 100 } },
      700, // period total is 200 more than byUser attributed
    )
    // u1 keeps 400; System absorbs the 200 shortfall (100 + 200).
    expect(out.rows).toEqual([
      { kind: 'user', label: 'a@x.co', costCents: 400 },
      { kind: 'system', label: 'System / automated', costCents: 300 },
    ])
    expect(out.totalCents).toBe(700)
    expect(out.rows.reduce((s, r) => s + r.costCents, 0)).toBe(700)
  })

  it('leaves a fully-attributed period untouched (no phantom System row)', async () => {
    usersState.resolveUsersByIds.mockResolvedValue({ u1: { email: 'a@x.co' } })
    const out = await composePerUserSpend({ u1: { costCents: 700 } }, 700)
    expect(out.rows).toEqual([{ kind: 'user', label: 'a@x.co', costCents: 700 }])
    expect(out.totalCents).toBe(700)
  })
})
