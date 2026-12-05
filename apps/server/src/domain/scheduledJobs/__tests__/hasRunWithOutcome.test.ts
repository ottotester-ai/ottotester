/**
 * `hasRunWithOutcome`, against a real database.
 *
 * The boot catch-up for prices keys off this query, so it is checked on
 * stored rows rather than a mocked model: only a run that succeeded AND
 * recorded the asked-for outcome counts. A skip, a not-applicable pass and a
 * failure must not. Skips when the local test Mongo is not running.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ScheduledJobRun } from '@server/db/models/ScheduledJobRun.js'
import { hasRunWithOutcome } from '../scheduledJobRunRepository.js'

const TEST_DB = 'ottotester-has-run-with-outcome-test'
let mongoUp = false

beforeAll(async () => {
  try {
    await mongoose.connect(`mongodb://localhost:27018/${TEST_DB}`, { serverSelectionTimeoutMS: 1500 })
    mongoUp = true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
  }
})

afterAll(async () => {
  if (mongoUp) {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeEach(async () => {
  if (mongoUp) await ScheduledJobRun.deleteMany({})
})

let n = 0
async function run(status: string, metrics?: Record<string, unknown>) {
  n += 1
  await ScheduledJobRun.collection.insertOne({
    _id: `run-${n}` as never,
    jobId: 'modelPricingRefresh',
    status,
    startedAt: new Date(),
    ...(metrics ? { metrics } : {}),
  })
}

describe('hasRunWithOutcome', () => {
  it('is false with no runs, and for skipped, not-applicable, failed and metric-less runs', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    expect(await hasRunWithOutcome('modelPricingRefresh', 'ok')).toBe(false)
    await run('succeeded', { status: 'skipped', skipped: true })
    // A pass that wrote some rows but failed others: the boot catch-up must
    // keep retrying after it.
    await run('succeeded', { status: 'partial' })
    await run('succeeded', { status: 'not-applicable', notApplicable: true })
    await run('failed')
    await run('succeeded')
    expect(await hasRunWithOutcome('modelPricingRefresh', 'ok')).toBe(false)
  })

  it('is true once a run succeeded with that outcome', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await run('succeeded', { status: 'ok', skipped: false })
    expect(await hasRunWithOutcome('modelPricingRefresh', 'ok')).toBe(true)
    expect(await hasRunWithOutcome('otherJob', 'ok')).toBe(false)
  })

  it('a failed run that happens to carry the outcome does not count', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await run('failed', { status: 'ok' })
    expect(await hasRunWithOutcome('modelPricingRefresh', 'ok')).toBe(false)
  })
})
