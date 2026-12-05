/**
 * The script list the Tests page reads.
 *
 * Integration rather than unit because the interesting parts are Mongo's:
 * `$size` over a missing field, and a projection that must not carry the
 * history. A mocked model cannot tell you whether `$ifNull` is needed —
 * and it is, though not for the reason it first appears: Mongoose defaults
 * the array, so a row IT created always has one. A row predating the field
 * does not, and `$size` of an absent path fails the whole query.
 *
 * The projection matters as much as the count. This response used to
 * serialize whole documents, so every Tests page load carried each
 * script's `healingHistory`, and every entry in one holds a full
 * `previousScriptCode`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'

import { listByWorkspace } from '../scriptRepository.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-script-list-integration'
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

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[listByWorkspace.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const WS = 'ws-scripts'

async function seed(fields: Record<string, unknown>) {
  return TestScript.create({
    workspaceId: WS,
    applicationId: 'app-1',
    variantId: 'v-1',
    testCaseId: 'tc-1',
    name: 'Search patents',
    scriptCode: 'test("x", async () => {})',
    hash: 'h1',
    createdByRunId: 'run-1',
    ...fields,
  })
}

suite('listByWorkspace — real Mongo', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await TestScript.init()
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    await mongoose.connection.db!.collection('testscripts').deleteMany({})
  })

  it('counts a script that has never been healed as zero', async () => {
    await seed({ testCaseId: 'tc-fresh', hash: 'h-fresh' })
    const rows = await listByWorkspace({ workspaceId: WS })
    expect(rows).toHaveLength(1)
    expect(rows[0].healAttempts).toBe(0)
  })

  it('survives a row with no healingHistory field at all', async () => {
    // Mongoose defaults the array, so a row it created always has one and
    // `$size` alone would do. A row that predates the field does NOT, and
    // `$size` of a missing path is an error that fails the ENTIRE query —
    // one legacy document would empty the Tests page for that workspace.
    // Written through the raw driver because that is the only way to
    // produce the shape the guard exists for.
    await mongoose.connection.db!.collection('testscripts').insertOne({
      _id: 'legacy-1' as never,
      workspaceId: WS,
      applicationId: 'app-1',
      variantId: 'v-1',
      testCaseId: 'tc-legacy',
      name: 'Older than the field',
      scriptCode: 'test("x", async () => {})',
      hash: 'h-legacy',
      createdByRunId: 'run-0',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const rows = await listByWorkspace({ workspaceId: WS })
    expect(rows).toHaveLength(1)
    expect(rows[0].healAttempts).toBe(0)
    expect(rows[0].healSuccesses).toBe(0)
  })

  it('counts every attempt, successful or not', async () => {
    await seed({
      testCaseId: 'tc-healed',
      hash: 'h-healed',
      healingHistory: [
        { runId: 'r1', healedAt: new Date(), previousScriptCode: 'old1', failureReason: 'a', changesDescription: 'x', wasSuccessful: false },
        { runId: 'r2', healedAt: new Date(), previousScriptCode: 'old2', failureReason: 'b', changesDescription: 'y', wasSuccessful: true },
      ],
    })
    const rows = await listByWorkspace({ workspaceId: WS })
    // "Attempted fix twice before" counts tries, not successes — a fix
    // that worked and later broke again is still an attempt that happened.
    expect(rows[0].healAttempts).toBe(2)
    expect(rows[0].healSuccesses).toBe(1)
  })

  it('never carries the history itself', async () => {
    await seed({
      testCaseId: 'tc-healed',
      hash: 'h-healed',
      healingHistory: [
        { runId: 'r1', healedAt: new Date(), previousScriptCode: 'A WHOLE PREVIOUS SCRIPT', failureReason: 'a', changesDescription: 'x', wasSuccessful: false },
      ],
    })
    const rows = await listByWorkspace({ workspaceId: WS })
    // The bodies must not reach the server's memory, let alone the client.
    expect(JSON.stringify(rows)).not.toContain('A WHOLE PREVIOUS SCRIPT')
    expect((rows[0] as unknown as Record<string, unknown>).healingHistory).toBeUndefined()
  })

  it('returns _id as the string the type promises', async () => {
    // Review asked whether the aggregation yields an ObjectId, since
    // `$project` does not coerce. It does not here: TestScript declares
    // `_id: { type: String, default: randomUUID }`, so the stored value is
    // already a string. Asserted rather than argued, because the answer
    // depends on the model and the next reader should not have to go and
    // check it.
    await seed({ testCaseId: 'tc-id', hash: 'h-id' })
    const rows = await listByWorkspace({ workspaceId: WS })
    expect(typeof rows[0]._id).toBe('string')
  })

  it('still filters by application and variant', async () => {
    await seed({ testCaseId: 'tc-a', hash: 'h-a' })
    await seed({ testCaseId: 'tc-b', hash: 'h-b', variantId: 'v-2' })
    const rows = await listByWorkspace({ workspaceId: WS, variantId: 'v-1' })
    expect(rows.map(r => r.testCaseId)).toEqual(['tc-a'])
  })
})
