/**
 * Tests for `claimUsageAccounting` — the
 * atomic claim of the `TestRun.usageAccountedAt` idempotency marker.
 *
 * The claim's correctness rests on the `findOneAndUpdate` filter
 * carrying `usageAccountedAt: { $exists: false }` — so only the
 * FIRST finalization of a run matches and sets the marker, and a
 * re-finalization matches nothing. The `TestRun` model is mocked so
 * the filter + update document can be inspected; the read-and-set
 * atomicity itself is a documented Mongo `findOneAndUpdate` property.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const modelState = vi.hoisted(() => ({
  findOneAndUpdate: vi.fn(),
}))

vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    findOneAndUpdate: modelState.findOneAndUpdate,
  },
}))

import { claimUsageAccounting } from '../runRepository.js'

beforeEach(() => {
  modelState.findOneAndUpdate.mockReset()
})

describe('claimUsageAccounting', () => {
  it('filters on usageAccountedAt absent and $sets the marker', async () => {
    modelState.findOneAndUpdate.mockResolvedValue({ _id: 'run-1' })
    const at = new Date('2026-05-22T12:00:00Z')

    await claimUsageAccounting('run-1', at)

    expect(modelState.findOneAndUpdate).toHaveBeenCalledTimes(1)
    const [filter, update] = modelState.findOneAndUpdate.mock.calls[0]
    // The "marker absent" clause is what makes the claim a one-shot.
    expect(filter).toEqual({
      _id: 'run-1',
      usageAccountedAt: { $exists: false },
    })
    expect(update).toEqual({ $set: { usageAccountedAt: at } })
  })

  it('returns true when this call won the claim (a doc was matched)', async () => {
    modelState.findOneAndUpdate.mockResolvedValue({ _id: 'run-1' })
    expect(await claimUsageAccounting('run-1')).toBe(true)
  })

  it('returns false when the marker was already set (re-finalize)', async () => {
    // A second finalization matches no doc — the marker filter
    // excludes the already-stamped run.
    modelState.findOneAndUpdate.mockResolvedValue(null)
    expect(await claimUsageAccounting('run-1')).toBe(false)
  })

  it('returns false when the run does not exist (conservative)', async () => {
    // "run not found" and "marker already set" both yield null —
    // both collapse to "did not win the claim," the correct
    // do-not-increment answer.
    modelState.findOneAndUpdate.mockResolvedValue(null)
    expect(await claimUsageAccounting('missing-run')).toBe(false)
  })
})
