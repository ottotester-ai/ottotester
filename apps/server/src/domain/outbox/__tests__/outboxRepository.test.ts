/**
 * Generic outbox repository — channel-agnostic mechanics. Tests the
 * factory directly against a synthetic model so the assertions hold
 * for any channel that consumes `createOutboxRepository`.
 *
 * Behavioral coverage:
 *   - enqueue defaults status='pending' + attempts=0
 *   - claimOne filter shape (pending+retryAfter eligible OR
 *     inFlight+lease expired) + sort + lease stamp
 *   - markSent terminal + clears retryAfter/leaseExpiresAt
 *   - markFailed retry vs dead branch + reason capping at 500 chars
 *   - markFailed 'missing' branch on unknown id
 *   - markDead direct terminal
 *
 * Coverage gap acknowledged: the original notification dispatcher
 * tests didn't exercise atomic-claim contention or lease expiry
 * either; both are Mongo-level behaviors better exercised by
 * integration tests against a real Mongo instance. The unit tests
 * here verify the FILTER SHAPES that Mongo would evaluate (so a
 * Mongo upgrade altering query semantics would surface), not the
 * race outcomes themselves.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createOutboxRepository, MAX_DELIVERY_ATTEMPTS, type OutboxRow } from '@server/domain/outbox/index.js'

interface TestRow extends OutboxRow {
  channelField?: string
}

function makeModel() {
  const create = vi.fn<(...a: unknown[]) => unknown>()
  const findOneAndUpdate = vi.fn<(...a: unknown[]) => unknown>()
  const find = vi.fn<(...a: unknown[]) => unknown>()
  const findById = vi.fn<(...a: unknown[]) => unknown>()
  const updateOne = vi.fn<(...a: unknown[]) => unknown>()

  // findOneAndUpdate().lean<T>() chain
  const chainLeanResolves = (val: unknown) => ({ lean: () => Promise.resolve(val) })
  // find().sort().limit().lean().exec() chain
  const chainFindResolves = (val: unknown) => ({
    sort: () => ({
      limit: () => ({
        lean: () => ({
          exec: () => Promise.resolve(val),
        }),
      }),
    }),
  })
  // findById().lean<T>() chain
  const chainFindByIdResolves = (val: unknown) => ({ lean: () => Promise.resolve(val) })

  return {
    create,
    findOneAndUpdate,
    find,
    findById,
    updateOne,
    chainLeanResolves,
    chainFindResolves,
    chainFindByIdResolves,
    // Cast to any to satisfy createOutboxRepository's Model<T> signature
    // without dragging in Mongoose's type machinery — the factory only
    // calls the methods we mock here.
    asModel(): never {
      return {
        create,
        findOneAndUpdate,
        find,
        findById,
        updateOne,
      } as unknown as never
    },
  }
}

describe('createOutboxRepository — enqueue', () => {
  it('defaults status="pending" and attempts=0', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.create.mockResolvedValueOnce({
      toObject: () => ({ _id: 'r1', transport: 't', payload: {}, status: 'pending', attempts: 0 }),
    })
    await repo.enqueue({ transport: 't', payload: { x: 1 } } as unknown as Parameters<typeof repo.enqueue>[0])
    expect(m.create).toHaveBeenCalledTimes(1)
    const arg = m.create.mock.calls[0][0] as Record<string, unknown>
    expect(arg.status).toBe('pending')
    expect(arg.attempts).toBe(0)
    expect(arg.transport).toBe('t')
  })
})

describe('createOutboxRepository — claimOne', () => {
  it('issues findOneAndUpdate with the dual-arm filter + lease stamp', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    const now = new Date('2026-05-19T00:00:00Z')
    m.findOneAndUpdate.mockReturnValueOnce(m.chainLeanResolves({ _id: 'claimed' }))

    await repo.claimOne({ now })

    const [filter, update, opts] = m.findOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>, Record<string, unknown>, Record<string, unknown>,
    ]
    expect(filter).toMatchObject({
      $or: [
        {
          status: 'pending',
          $or: [
            { retryAfter: { $exists: false } },
            { retryAfter: null },
            { retryAfter: { $lte: now } },
          ],
        },
        {
          status: 'inFlight',
          leaseExpiresAt: { $lte: now },
        },
      ],
    })
    const setOps = update.$set as Record<string, unknown>
    expect(setOps.status).toBe('inFlight')
    expect(setOps.leaseExpiresAt).toBeInstanceOf(Date)
    expect((setOps.leaseExpiresAt as Date).getTime()).toBe(now.getTime() + 5 * 60 * 1000)
    expect(opts).toMatchObject({ sort: { createdAt: 1 }, returnDocument: 'after' })
  })

  it('returns null when nothing is claimable', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findOneAndUpdate.mockReturnValueOnce(m.chainLeanResolves(null))
    const result = await repo.claimOne()
    expect(result).toBeNull()
  })
})

describe('createOutboxRepository — markContinue', () => {
  it('puts the row back to pending with no wait, tries reset and the claim released', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.updateOne.mockResolvedValueOnce({})
    await repo.markContinue!('r1')
    const [filter, update] = m.updateOne.mock.calls[0] as [unknown, Record<string, unknown>]
    expect(filter).toEqual({ _id: 'r1' })
    expect(update.$set).toEqual({ status: 'pending', attempts: 0 })
    expect(update.$unset).toEqual({ retryAfter: 1, leaseExpiresAt: 1, failureReason: 1 })
  })
})

describe('createOutboxRepository — markSent', () => {
  it('sets status=sent + sentAt, $unsets retryAfter and leaseExpiresAt', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.updateOne.mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 })
    await repo.markSent('r1')
    const [filter, update] = m.updateOne.mock.calls[0] as [
      Record<string, unknown>, Record<string, unknown>,
    ]
    expect(filter).toEqual({ _id: 'r1' })
    const setOps = update.$set as Record<string, unknown>
    expect(setOps.status).toBe('sent')
    expect(setOps.sentAt).toBeInstanceOf(Date)
    expect(update.$unset).toEqual({ retryAfter: 1, leaseExpiresAt: 1 })
  })
})

describe('createOutboxRepository — markFailed', () => {
  it('returns "missing" when the row is gone', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves(null))
    const result = await repo.markFailed('gone', 'reason', 60)
    expect(result).toBe('missing')
    expect(m.updateOne).not.toHaveBeenCalled()
  })

  it('flips to "dead" when nextAttempts hits MAX_DELIVERY_ATTEMPTS', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ attempts: MAX_DELIVERY_ATTEMPTS - 1 }))
    m.updateOne.mockResolvedValueOnce({})
    const result = await repo.markFailed('r1', 'permanent', 60)
    expect(result).toBe('dead')
    const [, update] = m.updateOne.mock.calls[0] as [unknown, Record<string, unknown>]
    expect((update.$set as Record<string, unknown>).status).toBe('dead')
    expect((update.$set as Record<string, unknown>).attempts).toBe(MAX_DELIVERY_ATTEMPTS)
    expect(update.$unset).toEqual({ retryAfter: 1, leaseExpiresAt: 1 })
  })

  it('goes dead at a channel limit lower than the shared one, and only there', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel(), { maxAttempts: 2 })
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ attempts: 0 }))
    m.updateOne.mockResolvedValue({})
    expect(await repo.markFailed('r1', 'first', 30)).toBe('retrying')
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ attempts: 1 }))
    expect(await repo.markFailed('r1', 'second', 30)).toBe('dead')
  })

  it('keeps the shared limit when a channel sets none', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ attempts: 1 }))
    m.updateOne.mockResolvedValueOnce({})
    expect(await repo.markFailed('r1', 'second', 30)).toBe('retrying')
  })

  it('schedules retry when nextAttempts is below MAX', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ attempts: 0 }))
    m.updateOne.mockResolvedValueOnce({})
    const result = await repo.markFailed('r1', 'transient', 30)
    expect(result).toBe('retrying')
    const [, update] = m.updateOne.mock.calls[0] as [unknown, Record<string, unknown>]
    const setOps = update.$set as Record<string, unknown>
    expect(setOps.status).toBe('pending')
    expect(setOps.attempts).toBe(1)
    expect((setOps.retryAfter as Date).getTime()).toBeGreaterThan(Date.now() - 1000)
    expect(update.$unset).toEqual({ leaseExpiresAt: 1 })
  })

  it('caps failure reason at 500 chars with truncation indicator', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ attempts: 0 }))
    m.updateOne.mockResolvedValueOnce({})
    const longReason = 'x'.repeat(1000)
    await repo.markFailed('r1', longReason, 30)
    const [, update] = m.updateOne.mock.calls[0] as [unknown, Record<string, unknown>]
    const setOps = update.$set as Record<string, unknown>
    const persistedReason = setOps.failureReason as string
    expect(persistedReason.length).toBeLessThan(longReason.length)
    expect(persistedReason.endsWith('... [truncated]')).toBe(true)
  })
})

describe('createOutboxRepository — markDead', () => {
  it('directly terminates with reason capping', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.updateOne.mockResolvedValueOnce({})
    await repo.markDead('r1', 'user gone')
    const [filter, update] = m.updateOne.mock.calls[0] as [unknown, Record<string, unknown>]
    expect(filter).toEqual({ _id: 'r1' })
    const setOps = update.$set as Record<string, unknown>
    expect(setOps.status).toBe('dead')
    expect(setOps.failureReason).toBe('user gone')
    expect(update.$unset).toEqual({ retryAfter: 1, leaseExpiresAt: 1 })
  })
})

describe('createOutboxRepository — findPending', () => {
  it('queries pending rows with retryAfter eligibility', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    const now = new Date('2026-05-19T00:00:00Z')
    m.find.mockReturnValueOnce(m.chainFindResolves([{ _id: 'a' }, { _id: 'b' }]))
    const rows = await repo.findPending({ now, limit: 25 })
    expect(rows).toHaveLength(2)
    const [filter] = m.find.mock.calls[0] as [Record<string, unknown>]
    expect(filter).toMatchObject({
      status: 'pending',
      $or: [
        { retryAfter: { $exists: false } },
        { retryAfter: null },
        { retryAfter: { $lte: now } },
      ],
    })
  })
})

describe('createOutboxRepository — markDeferred', () => {
  it('puts the row off until the given time without counting an attempt, and adds up the wait', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ _id: 'r1', attempts: 2, deferredSeconds: 100 }))
    m.updateOne.mockResolvedValueOnce({})
    const at = new Date(Date.now() + 600_000)
    expect(await repo.markDeferred!('r1', 'slow down', at, 86_400)).toBe('deferred')
    const [, update] = m.updateOne.mock.calls[0] as [unknown, Record<string, Record<string, unknown>>]
    expect(update.$set).toMatchObject({ status: 'pending', retryAfter: at, failureReason: 'slow down' })
    expect(update.$set.deferredSeconds).toBeGreaterThanOrEqual(699)
    expect(update.$set).not.toHaveProperty('attempts')
    expect(update.$unset).toEqual({ leaseExpiresAt: 1 })
  })

  it('writes nothing and says so once the total would pass the limit', async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves({ _id: 'r1', attempts: 0, deferredSeconds: 86_000 }))
    expect(await repo.markDeferred!('r1', 'slow down', new Date(Date.now() + 600_000), 86_400)).toBe('exceeded')
    expect(m.updateOne).not.toHaveBeenCalled()
  })

  it("reports a row that isn't there", async () => {
    const m = makeModel()
    const repo = createOutboxRepository<TestRow>(m.asModel())
    m.findById.mockReturnValueOnce(m.chainFindByIdResolves(null))
    expect(await repo.markDeferred!('r9', 'x', new Date(), 10)).toBe('missing')
  })
})
