/**
 * A production server on a built-in database with no password: the
 * startup check warns while its release is still being confirmed, or for a
 * build that isn't a release, and refuses once the release is confirmed.
 * Either of the two databases counts. Development, and databases outside
 * the install, are left alone.
 *
 * The first part checks the decision alone. The second runs the server's
 * own startup check (`checkDatabaseAtStartup`) through `connectDB` against
 * a real database, with the release state stored there, and shows a refusal
 * stops before the index sync. Skips when the local test Mongo is not
 * running.
 */
import mongoose from 'mongoose'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  checkDatabaseAtStartup,
  connectDB,
  disconnectDB,
  OWN_DATABASE_OPEN_WARNING,
  OWN_DATABASE_PASSWORD_HELP,
  isOpenOwnDatabase,
  ownDatabasePasswordCheck,
  OwnDatabaseOpenError,
} from '../connection.js'
import { AppSettings, APP_SETTINGS_SINGLETON_ID } from '../models/AppSettings.js'

const OPEN = 'mongodb://mongo:27017/ottotester'
const OPEN_BI = 'mongodb://mongo:27017/ottotester_bi'
const SIGNED = 'mongodb://ottotester:secret@mongo:27017/ottotester?authSource=admin'
const SIGNED_BI = 'mongodb://ottotester:secret@mongo:27017/ottotester_bi?authSource=admin'
const OUTSIDE = 'mongodb://db.example.com:27017/ottotester'
const OUTSIDE_BI = 'mongodb://db.example.com:27017/ottotester_bi'

const prod = (main: string, bi: string) => ({ NODE_ENV: 'production', MONGODB_URI: main, MONGODB_BI_URI: bi }) as NodeJS.ProcessEnv

describe('isOpenOwnDatabase', () => {
  it.each([
    'mongodb://mongo:27017/ottotester',
    'mongodb://mongo/ottotester',
    'mongodb://mongo',
    'mongodb://mongo:27017',
    'mongodb://MONGO:27017/ottotester',
    'mongodb://mongo?directConnection=true',
    'mongodb://ottotester@mongo:27017/ottotester',
    'mongodb://ottotester:@mongo:27017/ottotester',
  ])('counts %s as the built-in database with no password', (uri) => {
    expect(isOpenOwnDatabase(uri)).toBe(true)
  })

  it.each([
    'mongodb://ottotester:secret@mongo:27017/ottotester?authSource=admin',
    'mongodb://ottotester:secret@MONGO/ottotester',
    'mongodb://db.example.com:27017/ottotester',
    'mongodb://mongo.example.com/ottotester',
    'mongodb://mongodb:27017/ottotester',
    'mongodb://mongo:27017,mongo2:27017/ottotester',
    'mongodb+srv://cluster.example.com/ottotester',
    'mongodb://localhost:27017/ottotester',
  ])('leaves %s alone', (uri) => {
    expect(isOpenOwnDatabase(uri)).toBe(false)
  })
})

describe('ownDatabasePasswordCheck', () => {
  it.each([
    ['the main database', prod(OPEN, SIGNED_BI)],
    ['the analytics database', prod(SIGNED, OPEN_BI)],
    ['both', prod(OPEN, OPEN_BI)],
    ['the analytics one, beside a main one outside the install', prod(OUTSIDE, OPEN_BI)],
  ])('refuses a confirmed release when %s is open, and warns before then', (_label, env) => {
    expect(ownDatabasePasswordCheck('committed', env)).toBe('refuse')
    expect(ownDatabasePasswordCheck('pending', env)).toBe('warn')
    expect(ownDatabasePasswordCheck('not-a-release', env)).toBe('warn')
  })

  it.each([
    ['both with their password', prod(SIGNED, SIGNED_BI)],
    ['both outside the install', prod(OUTSIDE, OUTSIDE_BI)],
    ['an outside host whose name starts with mongo', prod('mongodb://mongo.example.com/ottotester', 'mongodb://mongo.example.com/b')],
    ['the development setup', { NODE_ENV: 'development', MONGODB_URI: OPEN, MONGODB_BI_URI: OPEN_BI } as NodeJS.ProcessEnv],
    ['no NODE_ENV', { MONGODB_URI: OPEN } as NodeJS.ProcessEnv],
  ])('is quiet for %s, even when confirmed', (_label, env) => {
    expect(ownDatabasePasswordCheck('committed', env)).toBe('quiet')
  })

  it('says what to do and where to read how, naming no address', () => {
    const { message } = new OwnDatabaseOpenError()
    expect(message).toBe(
      "This install's database has no password, so OttoTester will not start. " +
      `Get the helper for this version and run its start command, which turns the password on: ${OWN_DATABASE_PASSWORD_HELP}`,
    )
    expect(OWN_DATABASE_PASSWORD_HELP).toBe('https://docs.ottotester.ai/your-own-copy/#if-ottotester-wont-start-the-database-has-no-password')
    expect(OWN_DATABASE_OPEN_WARNING).toContain('./ottotester update')
  })
})

const TEST_DB = 'ottotester-own-database-password-test'
const NEWER_INDEX = 'added_by_a_newer_release'
let mongoUp = false

/** A database this release has run on: confirmed as v1.2.3 or still
 * pending, with an index the sync would drop if it ran. */
async function seed(state: 'committed' | 'pending'): Promise<void> {
  await mongoose.connect(process.env.MONGODB_URI!)
  await mongoose.connection.db!.collection('hints').createIndex({ addedLater: 1 }, { name: NEWER_INDEX })
  await AppSettings.updateOne(
    { _id: APP_SETTINGS_SINGLETON_ID },
    { $set: state === 'committed' ? { committedVersion: 'v1.2.3' } : { committedVersion: 'v1.2.2', pendingVersion: 'v1.2.3' } },
    { upsert: true },
  )
  await mongoose.disconnect()
}

const hintIndexNames = async () => (await mongoose.connection.db!.collection('hints').indexes()).map(i => i.name as string)

/** Start as the server does, on a release, with these database addresses
 * as the checks see them. */
const start = (running: string | null, env: NodeJS.ProcessEnv) =>
  connectDB({ beforeIndexSync: async () => { await checkDatabaseAtStartup(running, env) } })

describe('the server startup check, against a real database', () => {
  beforeAll(async () => {
    process.env.MONGODB_URI = `mongodb://localhost:27018/${TEST_DB}`
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 1500 })
      mongoUp = true
      await mongoose.connection.dropDatabase()
    } catch { /* not running */ }
    try { await mongoose.disconnect() } catch { /* ignore */ }
  }, 60_000)

  afterEach(async () => {
    vi.restoreAllMocks()
    if (!mongoUp) return
    await disconnectDB()
    await mongoose.connect(process.env.MONGODB_URI!)
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  }, 60_000)

  it('stops a confirmed release on an open database before the index sync', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await seed('committed')
    const err = await start('v1.2.3', prod(SIGNED, OPEN_BI)).catch(e => e)
    expect(err).toBeInstanceOf(OwnDatabaseOpenError)
    expect(await hintIndexNames()).toContain(NEWER_INDEX)
  })

  it('starts a release still being confirmed, and warns', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await seed('pending')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await start('v1.2.3', prod(OPEN, OPEN_BI))
    expect(warn).toHaveBeenCalledWith(OWN_DATABASE_OPEN_WARNING)
    expect(await hintIndexNames()).not.toContain(NEWER_INDEX)
  })

  it('starts a build that is not a release, and warns', async (ctx) => {
    if (!mongoUp) return ctx.skip()
    await seed('committed')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await start(null, prod(OPEN, OPEN_BI))
    expect(warn).toHaveBeenCalledWith(OWN_DATABASE_OPEN_WARNING)
  })

  it.each([
    ['databases with their password', prod(SIGNED, SIGNED_BI)],
    ['databases outside the install', prod(OUTSIDE, OUTSIDE_BI)],
    ['the development setup', { NODE_ENV: 'development', MONGODB_URI: OPEN, MONGODB_BI_URI: OPEN_BI } as NodeJS.ProcessEnv],
  ])('starts a confirmed release quietly with %s', async (_label, env) => {
    if (!mongoUp) return
    await seed('committed')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await start('v1.2.3', env)
    expect(warn).not.toHaveBeenCalled()
  })
})
