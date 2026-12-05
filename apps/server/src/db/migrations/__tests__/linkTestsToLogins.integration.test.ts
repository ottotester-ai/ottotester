/**
 * Real-Mongo integration test for the startup update that gives saved
 * logins their fixed key and links test cases to their login.
 *
 * It runs on every boot of an existing install, so it has to leave every
 * existing script working (keys are today's role names), fill only what is
 * missing (safe to re-run, and a stopped run finishes next time), and never
 * merge or relabel a row. These check all of that against the real
 * collections, since the update writes them raw.
 *
 * Skip-when-unreachable: probe Mongo at the test port (27018) at file load;
 * CI brings the container up, host-side runs without Mongo skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { linkTestsToLogins } from '../linkTestsToLogins.js'

const TEST_DB = 'ottotester-link-tests-to-logins-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeAll(async () => {
  if (mongoReachable) await mongoose.connection.db!.dropDatabase()
})

beforeEach(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.collection('testdata').deleteMany({})
  await mongoose.connection.db!.collection('testcases').deleteMany({})
})

const testData = () => mongoose.connection.db!.collection('testdata')
const testCases = () => mongoose.connection.db!.collection('testcases')

describe.skipIf(!mongoReachable)('linkTestsToLogins', () => {
  it('keys each login by its current role and links tests, setup steps and state steps, changing no role', async () => {
    await testData().insertOne({
      _id: 'v1' as never,
      credentials: [{ id: 'login-1', role: 'Wrokspace Admin', steps: [] }, { id: 'login-2', role: 'Member', steps: [] }],
    })
    await testCases().insertMany([
      { _id: 'tc-1' as never, variantId: 'v1', role: 'wrokspace admin', type: 'test' },
      { _id: 'fx-1' as never, variantId: 'v1', role: 'Wrokspace Admin', type: 'fixture' },
      { _id: 'st-1' as never, variantId: 'v1', role: 'Wrokspace Admin', type: 'fixture', stateId: 'team:exists' },
      { _id: 'tc-2' as never, variantId: 'v1', role: 'Guest', type: 'test' },
      { _id: 'tc-3' as never, variantId: 'v1', type: 'test' },
    ])

    expect(await linkTestsToLogins()).toEqual({ loginsKeyed: 2, testCasesLinked: 3 })

    const logins = (await testData().findOne({ _id: 'v1' as never }))!.credentials
    expect(logins.map((c: { key: string }) => c.key)).toEqual(['Wrokspace Admin', 'Member'])
    const rows = Object.fromEntries((await testCases().find({}).toArray()).map(r => [String(r._id), r]))
    expect(rows['tc-1']).toMatchObject({ loginId: 'login-1', role: 'wrokspace admin' })
    expect(rows['fx-1']).toMatchObject({ loginId: 'login-1', role: 'Wrokspace Admin' })
    expect(rows['st-1']).toMatchObject({ loginId: 'login-1', stateId: 'team:exists' })
    // No login matches "Guest", and a row with no role has nothing to match.
    expect(rows['tc-2']!.loginId).toBeUndefined()
    expect(rows['tc-3']!.loginId).toBeUndefined()
    expect(await testCases().countDocuments({})).toBe(5)
  })

  it('writes nothing on a second run', async () => {
    await testData().insertOne({ _id: 'v1' as never, credentials: [{ id: 'login-1', role: 'Admin', steps: [] }] })
    await testCases().insertOne({ _id: 'tc-1' as never, variantId: 'v1', role: 'Admin', type: 'test' })
    await linkTestsToLogins()
    expect(await linkTestsToLogins()).toEqual({ loginsKeyed: 0, testCasesLinked: 0 })
  })

  it('finishes a run that stopped partway, leaving what it had done alone', async () => {
    await testData().insertOne({
      _id: 'v1' as never,
      credentials: [{ id: 'login-1', role: 'Workspace Admin', key: 'Wrokspace Admin', steps: [] }],
    })
    await testCases().insertMany([
      { _id: 'tc-1' as never, variantId: 'v1', role: 'Wrokspace Admin', type: 'test', loginId: 'login-1' },
      { _id: 'tc-2' as never, variantId: 'v1', role: 'Wrokspace Admin', type: 'test' },
      // Matches only the login's current name: left for the next save of the
      // logins, which also changes its role to the key.
      { _id: 'tc-3' as never, variantId: 'v1', role: 'Workspace Admin', type: 'test' },
    ])
    expect(await linkTestsToLogins()).toEqual({ loginsKeyed: 0, testCasesLinked: 1 })
    // The key was not moved to the login's current name.
    expect((await testData().findOne({ _id: 'v1' as never }))!.credentials[0].key).toBe('Wrokspace Admin')
    expect(await testCases().findOne({ _id: 'tc-2' as never })).toMatchObject({ loginId: 'login-1' })
    expect((await testCases().findOne({ _id: 'tc-3' as never }))!.loginId).toBeUndefined()
  })

  it('keeps both names when two existing logins share setting names, and warns, so no old script changes account', async () => {
    await testData().insertOne({
      _id: 'v1' as never,
      credentials: [{ id: 'login-1', role: 'Admin!', steps: [] }, { id: 'login-2', role: 'Admin?', steps: [] }],
    })
    const warnings: string[] = []
    await linkTestsToLogins((level, msg) => { if (level === 'warn') warnings.push(msg) })
    const logins = (await testData().findOne({ _id: 'v1' as never }))!.credentials
    expect(logins.map((c: { key: string }) => c.key)).toEqual(['Admin!', 'Admin?'])
    expect(warnings).toEqual([expect.stringContaining('"Admin!" and "Admin?" share their sign-in settings')])
  })
})
