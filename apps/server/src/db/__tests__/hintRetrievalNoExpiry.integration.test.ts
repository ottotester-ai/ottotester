/**
 * The hint-shown log keeps its rows, against REAL Mongo.
 *
 * The log used to carry a 30-day expiry index on `createdAt`. Removing
 * `expires` from the schema does nothing to an install that already built
 * that index, because Mongoose never drops an index on its own. The boot
 * index sync is what removes it, and only a real database can show that:
 * a mocked model has no indexes to drop.
 *
 * Two cases: an upgraded install seeded with the old expiry index, and a
 * fresh database. Both run the same `syncBiIndexes` the boot path runs.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file isolated DB on the test Mongo (27018), outside
 * `PROTECTED_DATABASES` so the orphan sweep may drop it. */
const TEST_DB = 'ottotester-hint-retrieval-no-expiry-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB, getBiConnection, syncBiIndexes } = await import(
  '@server/db/biConnection.js'
)

const mongoReachable = await probeBiMongo(TEST_BI_URI)
if (!mongoReachable) {
  console.warn(`[hintRetrievalNoExpiry.integration] BI Mongo not reachable at ${TEST_BI_URI} — skipping`)
}

const COLLECTION = 'hintRetrievals'
const raw = () => getBiConnection().db!.collection(COLLECTION)

/** Index name to its expiry, in seconds, or undefined when it has none. */
async function indexExpiries(): Promise<Map<string, number | undefined>> {
  const indexes = await raw().indexes()
  return new Map(indexes.map(i => [i.name!, i.expireAfterSeconds]))
}

/** The read-path indexes the schema declares. They must survive the sync. */
const READ_INDEXES = [
  'runId_1_agentPhase_1',
  'variantId_1_agentPhase_1_createdAt_-1',
  'testCaseId_1_agentPhase_1_createdAt_-1',
  'workspaceId_1_createdAt_-1',
]

describe.skipIf(!mongoReachable)('hint-shown log keeps its rows', () => {
  beforeEach(async () => {
    // Dropping only this collection, never the database: the BI connection
    // is cached, so another integration file in the same worker may share it.
    await raw().drop().catch(() => { /* absent on first run */ })
  })

  afterAll(async () => {
    await raw().drop().catch(() => { /* ignore */ })
    await disconnectBiDB()
  })

  it('removes the old 30-day expiry index from an upgraded install', async () => {
    await raw().createIndex({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 })
    expect((await indexExpiries()).get('createdAt_1')).toBe(60 * 60 * 24 * 30)

    await syncBiIndexes()

    const after = await indexExpiries()
    expect(after.has('createdAt_1')).toBe(false)
    expect([...after.values()].every(ttl => ttl === undefined)).toBe(true)
    for (const name of READ_INDEXES) expect(after.has(name)).toBe(true)
  })

  it('builds the read indexes with no expiry on a fresh database', async () => {
    await syncBiIndexes()

    const after = await indexExpiries()
    expect([...after.values()].every(ttl => ttl === undefined)).toBe(true)
    for (const name of READ_INDEXES) expect(after.has(name)).toBe(true)
  })
})
