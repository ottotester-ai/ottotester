/**
 * The read behind the Fix history panel.
 *
 * Integration rather than unit because the two things worth checking are
 * Mongo's: that the projection leaves out each attempt's earlier copy of
 * the script, and that another workspace's script is not found.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'

import { listFixTries } from '../scriptRepository.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-script-fixes-integration'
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
  console.warn(`[listFixTries.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const WS = 'ws-fixes'

function attempt(runId: string, wasSuccessful: boolean, at: string) {
  return {
    runId,
    healedAt: new Date(at),
    previousScriptCode: `A WHOLE PREVIOUS SCRIPT ${runId}`,
    failureReason: `error in ${runId}`,
    changesDescription: `changed in ${runId}`,
    wasSuccessful,
  }
}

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

suite('listFixTries — real Mongo', () => {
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

  it('lists every attempt newest first, including the ones that did not work', async () => {
    const script = await seed({
      healingHistory: [
        attempt('r1', false, '2026-07-07T10:00:00Z'),
        attempt('r2', false, '2026-07-07T11:00:00Z'),
        attempt('r3', true, '2026-07-09T10:00:00Z'),
      ],
    })
    const tries = await listFixTries(script._id, WS)
    expect(tries!.map(t => [t.runId, t.wasSuccessful])).toEqual([['r3', true], ['r2', false], ['r1', false]])
    expect(tries![0]).toMatchObject({ failureReason: 'error in r3', changesDescription: 'changed in r3' })
  })

  it('never carries the earlier copies of the script', async () => {
    const script = await seed({ healingHistory: [attempt('r1', false, '2026-07-07T10:00:00Z')] })
    const tries = await listFixTries(script._id, WS)
    expect(JSON.stringify(tries)).not.toContain('A WHOLE PREVIOUS SCRIPT')
    expect(Object.keys(tries![0]).sort()).toEqual(
      ['changesDescription', 'failureReason', 'healedAt', 'runId', 'wasSuccessful'],
    )
  })

  it('returns an empty list for a script never fixed, even one older than the field', async () => {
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
    })
    expect(await listFixTries('legacy-1', WS)).toEqual([])
  })

  it('does not find another workspace\'s script', async () => {
    const script = await seed({ healingHistory: [attempt('r1', true, '2026-07-07T10:00:00Z')] })
    expect(await listFixTries(script._id, 'ws-other')).toBeNull()
  })
})
