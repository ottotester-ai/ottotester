/**
 * The queue of records waiting to reach the pool — real Mongoose.
 *
 * The two things worth pinning here are both indexes, and a mocked model
 * cannot evaluate an index. A unit test would assert that we called a
 * mock with an object, and would pass against a partial filter naming the
 * wrong statuses or a unique constraint that was never created. So this
 * runs against local Mongo, probe-and-skip, following
 * `countByReferenceDoc.integration.test.ts`.
 *
 * The behaviors the pool depends on: a record is queued once and only
 * once, two paths finishing the same run cannot both queue it, and an
 * install with telemetry off has an empty collection rather than a held
 * one.
 */
import mongoose from 'mongoose'
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest'
import type { RunRecord } from '../runRecord.js'
import type { ProposalRecord } from '../proposalRecord.js'

const TEST_DB = 'ottotester-telemetry-outbox-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
    return false
  }
}

const mongoReachable = await probeMongo()

const { TelemetryOutbox } = await import('@server/db/models/TelemetryOutbox.js')
const { enqueueRunRecords, enqueueProposalRecords, telemetryOutboxRepository } = await import(
  '../outboxRepository.js'
)
const { TELEMETRY_SETTING } = await import('../enabled.js')

const ON = { [TELEMETRY_SETTING]: 'true' }

function makeRecord(over: Record<string, unknown> = {}): RunRecord {
  return {
    recordId: crypto.randomUUID(),
    schemaVersion: 1,
    ranAt: '2026-09-09T10:00:00.000Z',
    runId: '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d',
    part: 'totals',
    model: 'z-ai/glm-4.7-flash',
    modelFloats: false,
    agentRole: 'generator',
    judge: { model: 'anthropic/claude-opus-4-6', modelFloats: false, promptVersion: 3 },
    appShape: { frameworks: ['react'], spa: true, authType: 'form', testCountBand: '10-50' },
    agent: { tokens: 41000, costCents: 12.5, durationMs: 91000, iterations: 4 },
    outcome: { testsPassed: 9, testsFailed: 3, scriptsGenerated: 12, testsExecuted: 12 },
    scores: [{ composite: 82, dimensions: { behaviorCorrectness: 4 }, flags: { emptyAssertion: 0 } }],
    ...over,
  } as unknown as RunRecord
}

/** Queue run records under the own id the row is keyed by. The records hold
 * the telemetry id, which is a different one in real use; these tests key the
 * row by it only so a lookup can find the row again. */
const queueRuns = (records: RunRecord[], env: NodeJS.ProcessEnv = ON, ownRunId: string = records[0]!.runId) =>
  enqueueRunRecords(records, ownRunId, env)
const queueProposals = (
  records: ProposalRecord[],
  env: NodeJS.ProcessEnv = ON,
  ownKey: string = records[0]!.proposalId,
) => enqueueProposalRecords(records, ownKey, env)

const suite = mongoReachable ? describe : describe.skip

suite('the queue of records waiting to reach the pool', () => {
  beforeAll(async () => {
    // Built rather than left to the background, so the very first test
    // is subject to the same constraints as the thousandth.
    await TelemetryOutbox.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await TelemetryOutbox.deleteMany({})
  })

  it('queues one row per record, saying what each is about', async () => {
    const runId = crypto.randomUUID()
    const records = [makeRecord({ runId }), makeRecord({ runId, part: 'scores-only' })]

    const outcome = await queueRuns(records, ON)
    expect(outcome).toEqual({ kind: 'queued', rows: 2 })

    const rows = await TelemetryOutbox.find({ runId }).sort({ partIndex: 1 }).lean()
    expect(rows.map((r) => r.partIndex)).toEqual([0, 1])
    expect(rows.map((r) => r.agentRole)).toEqual(['generator', 'generator'])
    expect(rows.map((r) => r.status)).toEqual(['pending', 'pending'])
    expect(rows[0]!.recordId).toBe(records[0]!.recordId)
  })

  it('keys the row by the install own id and leaves it out of the record', async () => {
    const own = crypto.randomUUID()
    const record = makeRecord()
    await queueRuns([record], ON, own)
    const row = await TelemetryOutbox.findOne({ recordId: record.recordId }).lean()
    expect(row!.runId).toBe(own)
    expect(JSON.stringify(row!.payload)).not.toContain(own)
  })

  it('stores the record untouched, so what is queued is what is sent', async () => {
    const record = makeRecord()
    await queueRuns([record], ON)
    const stored = await TelemetryOutbox.findOne({ recordId: record.recordId }).lean()
    expect(stored!.payload).toEqual(record)
  })

  describe('an install with telemetry off', () => {
    it('queues nothing at all, rather than holding it back', async () => {
      // Telemetry off sends nothing, checked one layer before the
      // dispatcher. An empty collection means somebody who later turns
      // telemetry on does not ship a month of history they never agreed
      // to send.
      const outcome = await queueRuns([makeRecord()], { [TELEMETRY_SETTING]: 'false' })
      expect(outcome).toEqual({ kind: 'off', reason: 'set-off' })
      expect(await TelemetryOutbox.countDocuments({})).toBe(0)
    })

    it('treats a name somebody plainly meant as the setting the same way', async () => {
      const outcome = await queueRuns([makeRecord()], { TELEMETRY_ENABLE: 'false' })
      expect(outcome).toEqual({ kind: 'off', reason: 'near-miss-name' })
      expect(await TelemetryOutbox.countDocuments({})).toBe(0)
    })

    it('queues when nothing is set, because contributing is the default', async () => {
      const outcome = await queueRuns([makeRecord()], {})
      expect(outcome).toEqual({ kind: 'queued', rows: 1 })
    })
  })

  describe('a record is queued once', () => {
    it('refuses a second row carrying the same record id', async () => {
      const record = makeRecord()
      await queueRuns([record], ON)
      // A different run and part, so only the record id collides. The
      // index is what makes this a caught duplicate rather than the pool
      // receiving one measurement twice.
      const again = await queueRuns(
        [makeRecord({ recordId: record.recordId, runId: crypto.randomUUID() })],
        ON,
      )
      expect(again).toEqual({ kind: 'already-queued' })
      expect(await TelemetryOutbox.countDocuments({ recordId: record.recordId })).toBe(1)
    })

    it('refuses a second pending row for the same run, agent and part', async () => {
      // Two pipeline paths finishing the same run at once. The check
      // before the insert is a read and is not atomic with it, so the
      // constraint has to live in the collection.
      const runId = crypto.randomUUID()
      await queueRuns([makeRecord({ runId })], ON)
      const again = await queueRuns([makeRecord({ runId })], ON)
      expect(again).toEqual({ kind: 'already-queued' })
      expect(await TelemetryOutbox.countDocuments({ runId })).toBe(1)
    })

    it('does not let a settled row block the same part later', async () => {
      // Terminal rows sit outside the partial filter on purpose: the
      // constraint is about work in flight, not about history.
      const runId = crypto.randomUUID()
      await queueRuns([makeRecord({ runId })], ON)
      const first = await TelemetryOutbox.findOne({ runId }).lean()
      await telemetryOutboxRepository.markSent(first!._id)

      const again = await queueRuns([makeRecord({ runId })], ON)
      expect(again).toEqual({ kind: 'queued', rows: 1 })
      expect(await TelemetryOutbox.countDocuments({ runId })).toBe(2)
    })
  })

  it('queues the tail when an earlier part is already there', async () => {
    // The bug Copilot found in review. A worker that inserted part 0 and
    // stopped leaves the tail missing; returning on the first collision
    // meant a retry saw part 0, called it already-queued, and never
    // queued part 1 at all.
    const runId = crypto.randomUUID()
    const records = [makeRecord({ runId }), makeRecord({ runId, part: 'scores-only' })]
    await queueRuns([records[0]!], ON)
    expect(await TelemetryOutbox.countDocuments({ runId })).toBe(1)

    // The retry re-sends both parts. Part 0 collides, part 1 must not.
    const again = await queueRuns(records, ON)
    expect(again).toEqual({ kind: 'queued', rows: 1 })
    const parts = await TelemetryOutbox.find({ runId }).sort({ partIndex: 1 }).lean()
    expect(parts.map((p) => p.partIndex)).toEqual([0, 1])
  })

  it('says already-queued only when nothing at all landed', async () => {
    const runId = crypto.randomUUID()
    const records = [makeRecord({ runId }), makeRecord({ runId })]
    await queueRuns(records, ON)
    expect(await queueRuns(records, ON)).toEqual({ kind: 'already-queued' })
  })

  it('reports the rows it did queue when a later one collides', async () => {
    // A partial success is not a failure. The rows that landed are
    // queued and the caller is told how many, rather than being left to
    // assume none of them were.
    const runId = crypto.randomUUID()
    await queueRuns([makeRecord({ runId }), makeRecord({ runId })], ON)
    await TelemetryOutbox.deleteOne({ runId, partIndex: 0 })

    const outcome = await queueRuns([makeRecord({ runId }), makeRecord({ runId })], ON)
    expect(outcome).toEqual({ kind: 'queued', rows: 1 })
  })

  describe('proposal records', () => {
    function proposal(over: Record<string, unknown> = {}): ProposalRecord {
      return {
        recordId: crypto.randomUUID(),
        schemaVersion: 1,
        proposalId: crypto.randomUUID(),
        pass: 'proposer',
        proposedAt: '2026-10-26T10:00:00.000Z',
        model: 'moonshotai/kimi-k2.6',
        modelFloats: false,
        judge: { model: 'anthropic/claude-sonnet-4-5', modelFloats: false, promptVersion: 4 },
        tokens: 9000,
        costCents: null,
        scores: [{ ordinal: 0, intent: 'negative', kept: true, composite: 70, dimensions: { requirementsFidelity: 3, testability: 2 } }],
        ...over,
      } as unknown as ProposalRecord
    }

    it('queues a row per pass, marked as a proposal', async () => {
      const proposalId = crypto.randomUUID()
      const outcome = await queueProposals(
        [proposal({ proposalId }), proposal({ proposalId, pass: 'refiner' })],
        ON,
      )
      expect(outcome).toEqual({ kind: 'queued', rows: 2 })
      const rows = await TelemetryOutbox.find({ proposalId }).sort({ pass: 1 }).lean()
      expect(rows.map((r) => [r.kind, r.pass, r.runId])).toEqual([
        ['proposal', 'proposer', undefined],
        ['proposal', 'refiner', undefined],
      ])
    })

    it('does not collide with other pending proposals on the empty run fields', async () => {
      // The run dedup index keys on run, agent and part. Proposal rows have
      // none, and before the index was limited to rows with a run, every
      // pending proposal row indexed as the same empty run.
      for (let i = 0; i < 3; i++) {
        expect(await queueProposals([proposal()], ON)).toEqual({ kind: 'queued', rows: 1 })
      }
      expect(await TelemetryOutbox.countDocuments({ kind: 'proposal' })).toBe(3)
    })

    it('refuses a second pending row for the same proposal and pass', async () => {
      const proposalId = crypto.randomUUID()
      await queueProposals([proposal({ proposalId })], ON)
      expect(await queueProposals([proposal({ proposalId })], ON)).toEqual({ kind: 'already-queued' })
    })

    it('still dedups run rows with proposal rows pending beside them', async () => {
      await queueProposals([proposal()], ON)
      await queueProposals([proposal()], ON)
      const runId = crypto.randomUUID()
      await queueRuns([makeRecord({ runId })], ON)
      expect(await queueRuns([makeRecord({ runId })], ON)).toEqual({ kind: 'already-queued' })
    })

    it('requires each kind to carry its own fields', async () => {
      await expect(
        telemetryOutboxRepository.enqueue({ transport: 'pool', recordId: crypto.randomUUID(), kind: 'proposal', payload: {} }),
      ).rejects.toThrow(/proposalId/)
      await expect(
        telemetryOutboxRepository.enqueue({ transport: 'pool', recordId: crypto.randomUUID(), payload: {} }),
      ).rejects.toThrow(/runId/)
    })

    it('queues nothing with telemetry off', async () => {
      expect(await queueProposals([proposal()], { [TELEMETRY_SETTING]: 'false' })).toEqual({
        kind: 'off',
        reason: 'set-off',
      })
      expect(await TelemetryOutbox.countDocuments({})).toBe(0)
    })
  })

  it('replaces the old run dedup index when indexes are synced', async () => {
    // An install upgraded from before proposal records has the old index,
    // which Mongo cannot re-filter in place. The boot sync drops it.
    await TelemetryOutbox.collection.dropIndex('run_agent_part_unique_pending_runs')
    await TelemetryOutbox.collection.createIndex(
      { runId: 1, agentRole: 1, partIndex: 1 },
      {
        name: 'run_agent_part_unique_pending',
        unique: true,
        partialFilterExpression: { status: { $in: ['pending', 'inFlight'] } },
      },
    )
    await TelemetryOutbox.syncIndexes()
    const names = (await TelemetryOutbox.collection.indexes()).map((i) => i.name)
    expect(names).not.toContain('run_agent_part_unique_pending')
    expect(names).toContain('run_agent_part_unique_pending_runs')
    expect(names).toContain('proposal_pass_unique_pending')
  })

  it('holds the transport to the one this channel ships', async () => {
    await expect(
      telemetryOutboxRepository.enqueue({
        transport: 'somewhere-else' as 'pool',
        recordId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentRole: 'generator',
        partIndex: 0,
        payload: {},
      }),
    ).rejects.toThrow(/transport must be one of/)
  })

  it('holds the agent role to the three that are scored', async () => {
    await expect(
      telemetryOutboxRepository.enqueue({
        transport: 'pool',
        recordId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        agentRole: 'scanner' as 'generator',
        partIndex: 0,
        payload: {},
      }),
    ).rejects.toThrow()
  })
})
