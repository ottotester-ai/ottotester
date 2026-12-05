/**
 * The release version check runs before the index sync, against a real
 * database.
 *
 * The index sync drops any index its schema does not declare. So if an
 * older release synced before checking, it would remove an index a newer
 * release created, and only then refuse to start. This checks the order
 * through `connectDB`, the way the server starts: a refused release leaves
 * the newer index alone. The second case proves the sync really does drop
 * such an index, so the first one is not passing for the wrong reason.
 *
 * Skips when the local test Mongo is not running.
 */
import mongoose from 'mongoose'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { connectDB, disconnectDB } from '../connection.js'
import { AppSettings, APP_SETTINGS_SINGLETON_ID } from '../models/AppSettings.js'
import { checkVersionAtStartup, DataTooNewError } from '../versionGuard.js'

const TEST_DB = 'ottotester-connection-version-order-test'
const NEWER_INDEX = 'added_by_a_newer_release'
let mongoUp = false

beforeAll(async () => {
  process.env.MONGODB_URI = `mongodb://localhost:27018/${TEST_DB}`
  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 1500 })
    mongoUp = true
    await mongoose.connection.dropDatabase()
  } catch { /* not running */ }
  try { await mongoose.disconnect() } catch { /* ignore */ }
})

afterEach(async () => {
  if (!mongoUp) return
  await disconnectDB()
  await mongoose.connect(process.env.MONGODB_URI!)
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

/** A database a newer release has used: committed as v2.0.0, with an
 * index on the hints collection that this release's schema does not
 * declare. */
async function seedNewerDatabase(): Promise<void> {
  await mongoose.connect(process.env.MONGODB_URI!)
  await mongoose.connection.db!.collection('hints').createIndex({ addedLater: 1 }, { name: NEWER_INDEX })
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID },
    { $set: { committedVersion: 'v2.0.0' } },
    { upsert: true },
  )
  await mongoose.disconnect()
}

async function hintIndexNames(): Promise<string[]> {
  return (await mongoose.connection.db!.collection('hints').indexes()).map((i) => i.name as string)
}

describe('connectDB with the version check', () => {
  it('an older release refuses before the index sync, so the newer index stays', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await seedNewerDatabase()

    const err = await connectDB({ beforeIndexSync: async () => { await checkVersionAtStartup('v1.0.0') } }).catch((e) => e)
    expect(err).toBeInstanceOf(DataTooNewError)
    expect(await hintIndexNames()).toContain(NEWER_INDEX)
  })

  it('an accepted release runs the sync, which drops an undeclared index', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await seedNewerDatabase()

    await connectDB({ beforeIndexSync: async () => { await checkVersionAtStartup('v2.0.0') } })
    expect(await hintIndexNames()).not.toContain(NEWER_INDEX)
  })
})
