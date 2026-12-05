/**
 * Tests for `orgUsageRepository`.
 *
 * The repository's job is to build the right Mongo update document:
 *
 *  • `incrementUsage` — a single-document `$inc` upsert with
 *    `$setOnInsert` carrying identity. The atomicity itself is a
 *    Mongo property (document-level `$inc` serialization); what's
 *    testable here without a live Mongo is that the produced update
 *    is an `$inc` (not a `$set`), carries only the moved dimensions,
 *    and upserts.
 *  • `overwriteUsage` — a `$set` upsert (recompute REPLACES, not
 *    adds).
 *
 * The `OrgUsage` model is mocked so the produced update document can
 * be inspected. The on-the-wire Mongo behavior (the unique
 * `(orgId, period)` index making the upsert race-safe, `$inc`
 * document-level atomicity) is covered by Mongo's documented
 * semantics + the schema's index definition.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const modelState = vi.hoisted(() => ({
  updateOne: vi.fn().mockResolvedValue({ acknowledged: true }),
  findOne: vi.fn(),
}))

vi.mock('@server/db/models/OrgUsage.js', () => ({
  OrgUsage: {
    updateOne: modelState.updateOne,
    findOne: modelState.findOne,
  },
}))

import * as orgUsageRepo from '../orgUsageRepository.js'

beforeEach(() => {
  modelState.updateOne.mockClear()
  modelState.findOne.mockClear()
})

describe('incrementUsage', () => {
  it('issues an $inc upsert keyed on (orgId, period)', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 250,
      runCount: 1,
      authoringRunCount: 1,
      replayCount: 0,
    })

    expect(modelState.updateOne).toHaveBeenCalledTimes(1)
    const [filter, update, opts] = modelState.updateOne.mock.calls[0]
    expect(filter).toEqual({ orgId: 'org-1', period: '2026-05' })
    // It must be an $inc — concurrent finalizations rely on Mongo's
    // document-level $inc serialization, a $set would lose updates.
    expect(update.$inc).toEqual({
      agentCostCents: 250,
      runCount: 1,
      authoringRunCount: 1,
    })
    // replayCount was 0 — a no-op increment is omitted, not written
    // as `$inc: { replayCount: 0 }`.
    expect(update.$inc).not.toHaveProperty('replayCount')
    // Identity is $setOnInsert so a re-increment never rewrites it.
    expect(update.$setOnInsert).toMatchObject({ orgId: 'org-1', period: '2026-05' })
    expect(update.$setOnInsert._id).toBeTypeOf('string')
    expect(opts).toEqual({ upsert: true })
  })

  it('omits dimensions whose increment is zero or absent', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 0,
      runCount: 1,
      replayCount: 1,
    })

    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$inc).toEqual({ runCount: 1, replayCount: 1 })
  })

  it('skips the write entirely for an all-zero increment', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 0,
      runCount: 0,
    })
    // An all-zero increment is a no-op — no doc materialized.
    expect(modelState.updateOne).not.toHaveBeenCalled()
  })

  // ── bySource breakdown ──
  it('builds dotted bySource.<source>.costCents $inc paths, keyed by source', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 200,
      bySource: { scanner: { costCents: 200 } },
    })

    const [, update] = modelState.updateOne.mock.calls[0]
    // The summary total AND the per-source dotted path both move. The
    // key comes from the `source` param verbatim — no per-source branch.
    expect(update.$inc).toEqual({
      agentCostCents: 200,
      'bySource.scanner.costCents': 200,
    })
  })

  it('omits a bySource entry whose costCents is zero', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 100,
      bySource: { scanner: { costCents: 0 } },
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    // Zero per-source cost is skipped, same as the other counters.
    expect(update.$inc).toEqual({ agentCostCents: 100 })
    expect(update.$inc).not.toHaveProperty('bySource.scanner.costCents')
  })

  it('skips the write when bySource is the only field and it is zero', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      bySource: { scanner: { costCents: 0 } },
    })
    // No non-zero dimension → no-op, no doc materialized.
    expect(modelState.updateOne).not.toHaveBeenCalled()
  })

  it('drops a bySource entry whose source key contains unsafe path chars', async () => {
    // A `.` or `$` in the key would be read by Mongo as a path/operator
    // segment in the dotted `$inc`. The guard drops it rather than build
    // a malformed path — and accounting is best-effort, so it never throws.
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 100,
      bySource: {
        scanner: { costCents: 100 },
        'evil.$inject': { costCents: 50 },
      },
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    // The safe source landed; the unsafe one was dropped.
    expect(update.$inc).toEqual({
      agentCostCents: 100,
      'bySource.scanner.costCents': 100,
    })
    expect(update.$inc).not.toHaveProperty('bySource.evil.$inject.costCents')
  })

  // ── byUser breakdown ──
  it('builds dotted byUser.<userId>.costCents $inc paths, keyed by user id', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 300,
      runCount: 1,
      authoringRunCount: 1,
      byUser: { 'aB3xY7_kL9-Qz': { costCents: 300 } },
    })

    const [, update] = modelState.updateOne.mock.calls[0]
    // The summary total, the run counters, AND the per-user dotted path all
    // move. The key comes from the (already-resolved) caller verbatim.
    expect(update.$inc).toEqual({
      agentCostCents: 300,
      runCount: 1,
      authoringRunCount: 1,
      'byUser.aB3xY7_kL9-Qz.costCents': 300,
    })
  })

  it('keys byUser under the reserved system bucket when the caller resolved it there', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 120,
      byUser: { system: { costCents: 120 } },
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$inc).toEqual({
      agentCostCents: 120,
      'byUser.system.costCents': 120,
    })
  })

  it('omits a byUser entry whose costCents is zero', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 100,
      byUser: { userA: { costCents: 0 } },
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$inc).toEqual({ agentCostCents: 100 })
    expect(update.$inc).not.toHaveProperty('byUser.userA.costCents')
  })

  it('backstops an unsafe byUser key by dropping it (never a malformed $inc path)', async () => {
    // Every caller resolves the key via `resolveByUserKey` first, so an
    // unsafe key should never reach here — but if one does (a future caller
    // forgot), the backstop drops it rather than build a malformed dotted
    // path. Same defense-in-depth as bySource.
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 100,
      byUser: {
        userA: { costCents: 100 },
        'evil.$inject': { costCents: 50 },
      },
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$inc).toEqual({
      agentCostCents: 100,
      'byUser.userA.costCents': 100,
    })
    expect(update.$inc).not.toHaveProperty('byUser.evil.$inject.costCents')
  })
})

describe('overwriteUsage', () => {
  it('issues a $set upsert with the full snapshot', async () => {
    await orgUsageRepo.overwriteUsage('org-2', '2026-04', {
      agentCostCents: 9999,
      runCount: 42,
      authoringRunCount: 30,
      replayCount: 12,
    })

    expect(modelState.updateOne).toHaveBeenCalledTimes(1)
    const [filter, update, opts] = modelState.updateOne.mock.calls[0]
    expect(filter).toEqual({ orgId: 'org-2', period: '2026-04' })
    // A recompute REPLACES the cached counters — $set, never $inc.
    expect(update.$set).toEqual({
      agentCostCents: 9999,
      runCount: 42,
      authoringRunCount: 30,
      replayCount: 12,
    })
    expect(update.$inc).toBeUndefined()
    expect(update.$setOnInsert).toMatchObject({ orgId: 'org-2', period: '2026-04' })
    expect(opts).toEqual({ upsert: true })
  })

  it('writes an explicit zeroed snapshot when a period had no runs', async () => {
    await orgUsageRepo.overwriteUsage('org-3', '2026-03', {
      agentCostCents: 0,
      runCount: 0,
      authoringRunCount: 0,
      replayCount: 0,
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    // Zeroes are written explicitly — a recompute of an empty period
    // overwrites a stale doc with zeros, it doesn't skip the write.
    expect(update.$set).toEqual({
      agentCostCents: 0,
      runCount: 0,
      authoringRunCount: 0,
      replayCount: 0,
    })
  })

  // ── byUser snapshot ──
  it('$sets byUser as a whole field when the snapshot carries it (drops stale keys)', async () => {
    await orgUsageRepo.overwriteUsage('org-2', '2026-04', {
      agentCostCents: 500,
      runCount: 2,
      authoringRunCount: 1,
      replayCount: 1,
      byUser: { userA: { costCents: 300 }, userB: { costCents: 200 } },
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    // Whole-field $set (not a dotted path) so a stale user key a prior
    // rebuild wrote is dropped on recompute.
    expect(update.$set.byUser).toEqual({
      userA: { costCents: 300 },
      userB: { costCents: 200 },
    })
  })

  it('omits byUser from the $set when the snapshot does not carry it', async () => {
    await orgUsageRepo.overwriteUsage('org-2', '2026-04', {
      agentCostCents: 500,
      runCount: 1,
      authoringRunCount: 1,
      replayCount: 0,
      // byUser omitted — nothing to write, leave the field untouched.
    })
    const [, update] = modelState.updateOne.mock.calls[0]
    expect(update.$set).not.toHaveProperty('byUser')
  })
})

describe('resolveByUserKey', () => {
  it('returns a safe user id unchanged', () => {
    expect(orgUsageRepo.resolveByUserKey('aB3xY7_kL9-Qz')).toBe('aB3xY7_kL9-Qz')
  })

  it('coerces an absent id (undefined) to the system bucket without logging', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(orgUsageRepo.resolveByUserKey(undefined)).toBe('system')
    // Genuine absence (an automated run) is the expected path — no warning.
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('coerces a null or empty-string id to system without logging', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(orgUsageRepo.resolveByUserKey(null)).toBe('system')
    expect(orgUsageRepo.resolveByUserKey('')).toBe('system')
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('coerces a PRESENT but unsafe id (an email) to system AND logs', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // An email has `@`/`.` — exactly the value the map-key guard would
    // silently drop. It must route to system, never vanish, and surface a
    // warning because a present-but-unsafe id is an anomaly.
    expect(orgUsageRepo.resolveByUserKey('user@example.com')).toBe('system')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('coercing unsafe byUser key')
    warn.mockRestore()
  })
})

describe('findByOrgPeriod', () => {
  it('queries the (orgId, period) key and returns the lean doc', async () => {
    modelState.findOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({ orgId: 'org-1', period: '2026-05', runCount: 3 }),
    })
    const doc = await orgUsageRepo.findByOrgPeriod('org-1', '2026-05')
    expect(modelState.findOne).toHaveBeenCalledWith({ orgId: 'org-1', period: '2026-05' })
    expect(doc).toMatchObject({ orgId: 'org-1', runCount: 3 })
  })
})
