/**
 * The startup repair that turns off hints learned from the site under
 * test rate-limiting a run.
 *
 * What it must get right, and what fails silently if it doesn't:
 *
 * - **Which hints.** Only hints learned from a failure (`failure-analysis`,
 *   or the older `analyzer`) whose pattern or antipattern names a 429 or
 *   "too many requests". A person's own `custom` hint about the same words
 *   is theirs and stays on.
 * - **Once per hint.** A hint a person turns back on must stay on at the
 *   next start. Matching active hints alone would turn it off again, which
 *   is why the repair stamps what it reviewed and reactivation keeps the
 *   stamp.
 *
 * Real Mongoose against a local Mongo, not a mocked model: the repair is a
 * query, and a mock would test the mock's filter. Skipped when Mongo is
 * unreachable, like the other integration suites.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest'
import mongoose from 'mongoose'
import { Hint } from '@server/db/models/Hint.js'
import { reactivateHint } from '@server/domain/hints/hintRepository.js'
import { retireRateLimitHints, RATE_LIMIT_HINT_REASON } from '../retireRateLimitHints.js'

const TEST_DB = 'ottotester-retire-rate-limit-hints-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const mongoReachable = await probeMongo()
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[retireRateLimitHints] Mongo not reachable at ${TEST_URI} — skipping`)
}

beforeAll(async () => {
  if (mongoReachable && mongoose.connection.readyState !== 1) {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
  }
})

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  }
})

/** The two hints one USPTO run left on 2026-11-05, close to their words. */
const USPTO_TIMING = {
  category: 'timing',
  pattern: 'After clicking Search, wait for the results or the rate-limit alert (page.getByText(/too many requests/i)). If the alert appears, retry the search.',
  antipattern: 'do not assert on the result row right after clicking Search; a 429 leaves the page with no rows',
}
const USPTO_ASSERTION = {
  category: 'assertion',
  pattern: "Before checking the result row, assert the rate-limit alert is absent (expect(page.getByText(/too many requests/i)).toHaveCount(0)).",
}

let seq = 0
async function makeHint(over: Record<string, unknown> = {}) {
  seq += 1
  await Hint.create({
    _id: `h-${seq}`,
    workspaceId: 'ws1',
    applicationId: 'app1',
    variantId: 'v1',
    category: 'selector',
    source: 'failure-analysis',
    pattern: `use the Search button's accessible name ${seq}`,
    sourceRunId: 'run1',
    confirmationCount: 1,
    active: true,
    ...over,
  })
  return `h-${seq}`
}
const read = (id: string) => Hint.findOne({ _id: id }).lean()

beforeEach(async () => {
  await Hint.deleteMany({})
  seq = 0
})

describe.skipIf(!mongoReachable)('retireRateLimitHints', () => {
  it('turns off the hints a rate-limited run left, with the reason, and leaves other hints alone', async () => {
    const timing = await makeHint(USPTO_TIMING)
    const assertion = await makeHint({ ...USPTO_ASSERTION, source: 'analyzer' })
    const ordinary = await makeHint()
    const personal = await makeHint({ ...USPTO_ASSERTION, source: 'custom' })
    const fromHeal = await makeHint({ ...USPTO_TIMING, source: 'heal-analysis' })

    const result = await retireRateLimitHints()

    expect(result).toEqual({ deactivated: 2, reviewed: 2 })
    for (const id of [timing, assertion]) {
      const h = await read(id)
      expect(h).toMatchObject({ active: false, deactivationReason: RATE_LIMIT_HINT_REASON })
      expect(h?.rateLimitReviewedAt).toBeInstanceOf(Date)
    }
    for (const id of [ordinary, personal, fromHeal]) {
      const h = await read(id)
      expect(h?.active).toBe(true)
      expect(h?.rateLimitReviewedAt).toBeUndefined()
    }
  })

  it('only marks a matching hint that is already off, keeping its own reason', async () => {
    const off = await makeHint({ ...USPTO_TIMING, active: false, deactivationReason: 'Turned off by a person' })

    expect(await retireRateLimitHints()).toEqual({ deactivated: 0, reviewed: 1 })
    const h = await read(off)
    expect(h).toMatchObject({ active: false, deactivationReason: 'Turned off by a person' })
    expect(h?.rateLimitReviewedAt).toBeInstanceOf(Date)
  })

  it('keeps a hint on after a person turns it back on, at every later start', async () => {
    const timing = await makeHint(USPTO_TIMING)
    const later = await makeHint({ ...USPTO_ASSERTION, active: false })

    await retireRateLimitHints()
    await reactivateHint(timing)
    await reactivateHint(later)

    // Every later start is one read and no write.
    const writes = vi.spyOn(Hint, 'updateMany')
    try {
      expect(await retireRateLimitHints()).toEqual({ deactivated: 0, reviewed: 0 })
      expect(writes).not.toHaveBeenCalled()
    } finally {
      writes.mockRestore()
    }
    expect((await read(timing))?.active).toBe(true)
    expect((await read(later))?.active).toBe(true)
  })

  it('skips a deleted hint and writes nothing when no hint matches', async () => {
    const deleted = await makeHint({ ...USPTO_TIMING, active: false, deletedAt: new Date() })
    await makeHint()

    expect(await retireRateLimitHints()).toEqual({ deactivated: 0, reviewed: 0 })
    expect((await read(deleted))?.rateLimitReviewedAt).toBeUndefined()
  })
})
