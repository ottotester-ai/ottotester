/**
 * Real-Mongoose integration test for the scan's three-way sign-in answer.
 *
 * **Why this exists.** `scan.authRequired` is `true`, `false` or `null`,
 * where `null` means the scan couldn't tell. The schema keeps
 * `{ type: Boolean, default: false }` so scans saved before `null`
 * existed still read as `false`. Whether an explicit `null` survives a
 * save under that default is Mongoose's behavior, not ours, and only a
 * live model shows it. A mocked model would happily keep the `null`.
 *
 * What this test pins, through the same `variant.scan = result;
 * variant.save()` the rescan route uses:
 *   - `null` is stored and read back as `null`, not `false`.
 *   - `true` and `false` round-trip as before.
 *   - A scan saved without the field reads `false`, as old scans do.
 *
 * **Skip-when-unreachable.** Same pattern as the other Variant schema
 * tests: probe Mongo at file load and skip if it isn't reachable.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-variant-scan-auth-required-int-test'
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

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

describe.skipIf(!mongoReachable)('Variant schema — scan.authRequired', () => {
  beforeEach(async () => {
    const { Variant } = await import('@server/db/models/Variant.js')
    await Variant.deleteMany({})
  })

  async function saveScan(authRequired: boolean | null | undefined): Promise<unknown> {
    const { Variant } = await import('@server/db/models/Variant.js')
    const repo = await import('../variantRepository.js')
    const created = await repo.create({
      _id: `var-${Math.random().toString(36).slice(2, 10)}`,
      workspaceId: 'ws-int-1',
      applicationId: 'app-1',
      name: 'Test variant',
      baseUrl: 'https://example.com',
    })
    const variant = await Variant.findById(created._id)
    const scan: Record<string, unknown> = {
      applicationSummary: '',
      scanLimited: false,
      authFields: [],
      renderingType: 'server-rendered',
      framework: '',
      scannedAt: new Date(),
    }
    if (authRequired !== undefined) scan.authRequired = authRequired
    variant!.set('scan', scan)
    await variant!.save()
    const read = await Variant.findById(created._id).lean<{ scan?: { authRequired?: unknown } }>()
    return read?.scan?.authRequired
  }

  it("keeps null, the scan's \"couldn't tell\", instead of turning it into false", async () => {
    expect(await saveScan(null)).toBeNull()
  })

  it('round-trips true and false', async () => {
    expect(await saveScan(true)).toBe(true)
    expect(await saveScan(false)).toBe(false)
  })

  it('reads false for a scan saved without the field, as scans before null did', async () => {
    expect(await saveScan(undefined)).toBe(false)
  })
})
