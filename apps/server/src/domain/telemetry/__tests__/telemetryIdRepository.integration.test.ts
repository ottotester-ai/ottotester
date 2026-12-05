/**
 * The random id a run or proposal is sent under — real Mongoose.
 *
 * What it has to be good at is an index and a race, which a mocked model
 * cannot answer for, so this runs against local Mongo, probe-and-skip, like
 * the queue's own test beside it.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProposalRecord } from '../proposalRecord.js'

const sent: Record<string, unknown>[] = []
vi.mock('@server/infrastructure/telemetry/sender.js', () => ({
  sendRunRecord: async (r: Record<string, unknown>) => (sent.push(r), { kind: 'accepted' }),
  sendProposalRecord: async (r: Record<string, unknown>) => (sent.push(r), { kind: 'accepted' }),
}))

const TEST_DB = 'ottotester-telemetry-ids-integration'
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

const { TelemetryId } = await import('@server/db/models/TelemetryId.js')
const { TelemetryOutbox } = await import('@server/db/models/TelemetryOutbox.js')
const { telemetryIdFor } = await import('../telemetryIdRepository.js')
const { localProposalKey } = await import('../proposalRecord.js')
const { enqueueProposalRecords, telemetryOutboxRepository } = await import('../outboxRepository.js')
const { telemetryTransport } = await import('@server/application/telemetry/dispatcher.js')

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const suite = mongoReachable ? describe : describe.skip

suite('the random id a run or proposal is sent under', () => {
  beforeAll(async () => {
    await TelemetryId.syncIndexes()
    await TelemetryOutbox.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await TelemetryId.deleteMany({})
    await TelemetryOutbox.deleteMany({})
    sent.length = 0
  })

  it('is a random v4 UUID, and the same one each time it is asked', async () => {
    const own = crypto.randomUUID()
    const first = await telemetryIdFor('run', own)
    expect(first).toMatch(V4)
    expect(first).not.toBe(own)
    expect(await telemetryIdFor('run', own)).toBe(first)
    expect(await TelemetryId.countDocuments({})).toBe(1)
  })

  it('differs for another run, and for a proposal with the same own id', async () => {
    const own = crypto.randomUUID()
    const ids = [
      await telemetryIdFor('run', own),
      await telemetryIdFor('run', crypto.randomUUID()),
      await telemetryIdFor('proposal', own),
    ]
    expect(new Set(ids).size).toBe(3)
  })

  it('agrees when many ask at once', async () => {
    const own = crypto.randomUUID()
    const ids = await Promise.all(Array.from({ length: 12 }, () => telemetryIdFor('run', own)))
    expect(new Set(ids).size).toBe(1)
    expect(await TelemetryId.countDocuments({ kind: 'run', ownId: own })).toBe(1)
  })

  it('is refused a second id for one run by the index, not by the code that asks first', async () => {
    const own = crypto.randomUUID()
    await TelemetryId.create({ kind: 'run', ownId: own })
    await expect(TelemetryId.create({ kind: 'run', ownId: own })).rejects.toThrow(/duplicate key/i)
  })

  it('expires after 90 days', async () => {
    const indexes = await TelemetryId.collection.indexes()
    const expiry = indexes.find((i) => i.name === 'telemetry_id_expiry')
    expect(expiry?.expireAfterSeconds).toBe(90 * 24 * 60 * 60)
  })

  describe('an old queued document round beside a new collection of it', () => {
    const base = crypto.randomUUID()
    const roundId = `${base}:20`
    const key = localProposalKey(roundId)

    const record = (over: Record<string, unknown> = {}): ProposalRecord =>
      ({
        recordId: crypto.randomUUID(),
        schemaVersion: 1,
        proposalId: 'set-by-the-caller',
        pass: 'proposer',
        proposedAt: '2026-10-26T10:00:00.000Z',
        model: 'moonshotai/kimi-k2.6',
        modelFloats: false,
        judge: { model: 'anthropic/claude-sonnet-4-5', modelFloats: false, promptVersion: 4 },
        tokens: 9000,
        costCents: null,
        scores: [],
        ...over,
      }) as unknown as ProposalRecord

    /** A row as a version before this one wrote it: the converted key on the
     * row and in the payload alike. */
    async function queueOldRow(): Promise<void> {
      await telemetryOutboxRepository.enqueue({
        transport: 'pool',
        recordId: crypto.randomUUID(),
        kind: 'proposal',
        proposalId: key,
        pass: 'proposer',
        payload: record({ proposalId: key }) as unknown as Record<string, unknown>,
      })
    }

    it('refuses the second while the first waits, and both use one id', async () => {
      await queueOldRow()
      const made = await telemetryIdFor('proposal', key)
      const outcome = await enqueueProposalRecords([record({ proposalId: made })], key, { TELEMETRY_ENABLED: 'true' })
      expect(outcome).toEqual({ kind: 'already-queued' })

      const row = (await TelemetryOutbox.findOne({ proposalId: key }).lean()) as never
      await telemetryTransport.dispatch(row)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.proposalId).toBe(made)
      expect(JSON.stringify(sent[0])).not.toContain(key)
      expect(JSON.stringify(sent[0])).not.toContain(base)
    })

    it('agrees when the old row is sent while the new collection is made', async () => {
      await queueOldRow()
      const row = (await TelemetryOutbox.findOne({ proposalId: key }).lean()) as never
      const [, made] = await Promise.all([telemetryTransport.dispatch(row), telemetryIdFor('proposal', key)])
      expect(sent[0]!.proposalId).toBe(made)
      expect(await TelemetryId.countDocuments({ kind: 'proposal' })).toBe(1)
    })
  })
})
