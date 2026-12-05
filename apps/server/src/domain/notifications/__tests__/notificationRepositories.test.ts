/**
 * Notification storage primitives — repo + migration coverage.
 *
 * Mocks Mongoose models so the tests run without Mongo. Each repo
 * is exercised for its public contract (create / read / mutation
 * shape) and the migration's idempotent semantics are verified.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock mongoose's connection.db so the migration's
// `mongoose.connection.db.collection('users').find(...).toArray()` chain
// returns whatever the test queues. `vi.spyOn` doesn't work for
// `connection.db` because it's a real property (not a getter), so we
// stub the whole connection at module-import time.
const dbStub = {
  collection: vi.fn<(name: string) => { find: (...a: unknown[]) => { toArray: () => Promise<unknown[]> } }>(),
}
vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: {
      ...actual.default,
      connection: { db: dbStub },
    },
  }
})

// ── Mock the three models so the repos don't actually hit Mongo. ──

const notifMock = {
  create: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  find: vi.fn<(...a: unknown[]) => unknown>(),
  countDocuments: vi.fn<(...a: unknown[]) => Promise<number>>(),
  updateOne: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  updateMany: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  deleteMany: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
}
vi.mock('@server/db/models/Notification.js', () => ({
  Notification: notifMock,
  // Mirror the real NOTIFICATION_EVENT_TYPES — `fullMatrixForUser`
  // (real, not mocked) iterates this list, so it must stay in sync
  // with the production literal or the matrix loses events.
  NOTIFICATION_EVENT_TYPES: [
    'run.failed',
    'run.regressed',
    'schedule.dispatch_failed',
    'agent.budget_tripped',
    'member.invited',
  ] as const,
}))

const outboxMock = {
  create: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  find: vi.fn<(...a: unknown[]) => unknown>(),
  findById: vi.fn<(...a: unknown[]) => unknown>(),
  findOneAndUpdate: vi.fn<(...a: unknown[]) => unknown>(),
  updateOne: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  deleteMany: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
}
vi.mock('@server/db/models/NotificationOutbox.js', () => ({
  NotificationOutbox: outboxMock,
  TRANSPORTS: ['email', 'inApp'] as const,
  MAX_DELIVERY_ATTEMPTS: 5,
  LEASE_DURATION_MS: 5 * 60 * 1000,
}))

const prefMock = {
  findOne: vi.fn<(...a: unknown[]) => unknown>(),
  findOneAndUpdate: vi.fn<(...a: unknown[]) => unknown>(),
  create: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  deleteMany: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
}
vi.mock('@server/db/models/NotificationPreference.js', async () => {
  const actual = await vi.importActual<typeof import('@server/db/models/NotificationPreference.js')>(
    '@server/db/models/NotificationPreference.js',
  )
  return {
    ...actual,
    NotificationPreference: prefMock,
  }
})

// Imports must come after the mocks so the repos pick up stubbed
// model objects. The actual NotificationPreference module gets only
// the model swapped — DEFAULT_PREFERENCES / resolveTransports /
// fullMatrixForUser remain real because the repo + migration tests
// assert on their behavior.
const notifRepo = await import('../notificationRepository.js')
const outboxRepo = await import('../notificationOutboxRepository.js')
const prefRepo = await import('../notificationPreferenceRepository.js')
const { seedNotificationPreferences } = await import('@server/db/migrations/seedNotificationPreferences.js')
const { DEFAULT_PREFERENCES, resolveTransports, fullMatrixForUser } = await import(
  '@server/db/models/NotificationPreference.js'
)

/** Helper to build a chained Mongoose-style query: `.sort().limit().lean().exec()`. */
function buildChain(resolvesTo: unknown) {
  const chain = {
    sort: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    lean: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(resolvesTo),
    toArray: vi.fn().mockResolvedValue(resolvesTo),
  }
  return chain
}

beforeEach(() => {
  notifMock.create.mockReset()
  notifMock.find.mockReset()
  notifMock.countDocuments.mockReset()
  notifMock.updateOne.mockReset()
  notifMock.updateMany.mockReset()
  outboxMock.create.mockReset()
  outboxMock.find.mockReset()
  outboxMock.findById.mockReset()
  outboxMock.updateOne.mockReset()
  prefMock.findOne.mockReset()
  prefMock.findOneAndUpdate.mockReset()
  prefMock.create.mockReset()
  dbStub.collection.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── notificationRepository ────────────────────────────────────────

describe('notificationRepository', () => {
  it('createFromOutbox persists with read=false and the FK columns intact', async () => {
    notifMock.create.mockResolvedValueOnce({
      toObject: () => ({
        _id: 'n-1',
        userId: 'u-1',
        eventType: 'run.failed',
        severity: 'warning',
        title: 'Run failed',
        body: '5 of 22 tests failed',
        payload: {},
        read: false,
      }),
    })

    const result = await notifRepo.createFromOutbox({
      userId: 'u-1',
      eventType: 'run.failed',
      severity: 'warning',
      title: 'Run failed',
      body: '5 of 22 tests failed',
      payload: { runId: 'r-1' },
      workspaceId: 'w-1',
      runId: 'r-1',
    })

    expect(result._id).toBe('n-1')
    expect(notifMock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-1',
        eventType: 'run.failed',
        workspaceId: 'w-1',
        runId: 'r-1',
        read: false,
      }),
    )
  })

  it('listForUser returns newest-first, limited', async () => {
    notifMock.find.mockReturnValueOnce(buildChain([{ _id: 'n-2' }, { _id: 'n-1' }]))
    const rows = await notifRepo.listForUser('u-1', { limit: 10 })
    expect(rows).toHaveLength(2)
    expect(notifMock.find).toHaveBeenCalledWith({ userId: 'u-1' })
  })

  it('listForUser supports paginating with `before`', async () => {
    notifMock.find.mockReturnValueOnce(buildChain([]))
    const before = new Date('2026-05-18T00:00:00Z')
    await notifRepo.listForUser('u-1', { limit: 10, before })
    expect(notifMock.find).toHaveBeenCalledWith({
      userId: 'u-1',
      createdAt: { $lt: before },
    })
  })

  it('markRead enforces the userId ownership clause', async () => {
    notifMock.updateOne.mockResolvedValueOnce({ modifiedCount: 1 })
    const ok = await notifRepo.markRead('n-1', 'u-1')
    expect(ok).toBe(true)
    const filter = notifMock.updateOne.mock.calls[0]![0] as Record<string, unknown>
    expect(filter).toEqual({ _id: 'n-1', userId: 'u-1', read: false })
  })

  it('markRead returns false when nothing was updated (already-read or wrong user)', async () => {
    notifMock.updateOne.mockResolvedValueOnce({ modifiedCount: 0 })
    const ok = await notifRepo.markRead('n-1', 'u-1')
    expect(ok).toBe(false)
  })

  it('markAllRead bulk-flips and returns count of newly-read entries', async () => {
    notifMock.updateMany.mockResolvedValueOnce({ modifiedCount: 7 })
    const count = await notifRepo.markAllRead('u-1')
    expect(count).toBe(7)
  })

  it('unreadCount queries the read:false slice', async () => {
    notifMock.countDocuments.mockResolvedValueOnce(3)
    const n = await notifRepo.unreadCount('u-1')
    expect(n).toBe(3)
    expect(notifMock.countDocuments).toHaveBeenCalledWith({ userId: 'u-1', read: false })
  })
})

// ── notificationOutboxRepository ──────────────────────────────────

describe('notificationOutboxRepository', () => {
  it('enqueue persists a pending row with attempts=0', async () => {
    outboxMock.create.mockResolvedValueOnce({
      toObject: () => ({
        _id: 'o-1',
        userId: 'u-1',
        eventType: 'run.failed',
        transport: 'email',
        severity: 'warning',
        payload: {},
        status: 'pending',
        attempts: 0,
      }),
    })

    const row = await outboxRepo.enqueue({
      userId: 'u-1',
      eventType: 'run.failed',
      transport: 'email',
      severity: 'warning',
      payload: { runId: 'r-1' },
    })

    expect(row.status).toBe('pending')
    expect(row.attempts).toBe(0)
    expect(outboxMock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-1',
        eventType: 'run.failed',
        transport: 'email',
        status: 'pending',
        attempts: 0,
      }),
    )
  })

  it('findPending uses the eligibility filter (pending + retryAfter null or elapsed)', async () => {
    outboxMock.find.mockReturnValueOnce(buildChain([]))
    const now = new Date('2026-05-18T12:00:00Z')
    await outboxRepo.findPending({ limit: 50, now })

    const filter = outboxMock.find.mock.calls[0]![0] as Record<string, unknown>
    expect(filter.status).toBe('pending')
    expect(filter.$or).toEqual([
      { retryAfter: { $exists: false } },
      { retryAfter: null },
      { retryAfter: { $lte: now } },
    ])
  })

  it('markSent flips status + sets sentAt + clears retryAfter and leaseExpiresAt', async () => {
    outboxMock.updateOne.mockResolvedValueOnce({ modifiedCount: 1 })
    await outboxRepo.markSent('o-1')

    const update = outboxMock.updateOne.mock.calls[0]![1] as Record<string, unknown>
    const $set = update.$set as Record<string, unknown>
    expect($set.status).toBe('sent')
    expect($set.sentAt).toBeInstanceOf(Date)
    expect(update.$unset).toEqual({ retryAfter: 1, leaseExpiresAt: 1 })
  })

  it('markFailed schedules retry with backoff when attempts < MAX, outcome=retrying, status stays pending', async () => {
    outboxMock.findById.mockReturnValueOnce({
      lean: () => Promise.resolve({ _id: 'o-1', attempts: 2 }),
    })
    outboxMock.updateOne.mockResolvedValueOnce({ modifiedCount: 1 })

    const outcome = await outboxRepo.markFailed('o-1', 'SMTP timeout', 60)
    expect(outcome).toBe('retrying')

    const update = outboxMock.updateOne.mock.calls[0]![1] as Record<string, unknown>
    const $set = update.$set as Record<string, unknown>
    expect($set.status).toBe('pending')
    expect($set.attempts).toBe(3)
    expect($set.failureReason).toBe('SMTP timeout')
    expect($set.retryAfter).toBeInstanceOf(Date)
    // Lease must be released so the row is claimable again at retryAfter.
    expect(update.$unset).toEqual({ leaseExpiresAt: 1 })
  })

  it('markFailed flips to dead when bumping attempts hits MAX_DELIVERY_ATTEMPTS, outcome=dead', async () => {
    // attempts=4 → bumping to 5 = MAX → dead
    outboxMock.findById.mockReturnValueOnce({
      lean: () => Promise.resolve({ _id: 'o-1', attempts: 4 }),
    })
    outboxMock.updateOne.mockResolvedValueOnce({ modifiedCount: 1 })

    const outcome = await outboxRepo.markFailed('o-1', 'permanent failure', 60)
    expect(outcome).toBe('dead')

    const update = outboxMock.updateOne.mock.calls[0]![1] as Record<string, unknown>
    const $set = update.$set as Record<string, unknown>
    expect($set.status).toBe('dead')
    expect($set.attempts).toBe(5)
    expect(update.$unset).toEqual({ retryAfter: 1, leaseExpiresAt: 1 })
  })

  it('markFailed returns "missing" when the row was deleted between poll and settle', async () => {
    // findById returns null — the row went away. This is a contract
    // violation worth flagging distinctly from "transport failure."
    outboxMock.findById.mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    })

    const outcome = await outboxRepo.markFailed('o-gone', 'doesnt matter', 60)
    expect(outcome).toBe('missing')
    // No updateOne should fire — there's nothing to update.
    expect(outboxMock.updateOne).not.toHaveBeenCalled()
  })

  it('markFailed truncates long failure reasons', async () => {
    outboxMock.findById.mockReturnValueOnce({
      lean: () => Promise.resolve({ _id: 'o-1', attempts: 0 }),
    })
    outboxMock.updateOne.mockResolvedValueOnce({ modifiedCount: 1 })

    const longReason = 'x'.repeat(800)
    await outboxRepo.markFailed('o-1', longReason, 60)

    const $set = (outboxMock.updateOne.mock.calls[0]![1] as { $set: Record<string, unknown> }).$set
    const stored = $set.failureReason as string
    expect(stored.length).toBeLessThanOrEqual(520) // 500 + "... [truncated]"
    expect(stored.endsWith('[truncated]')).toBe(true)
  })

  it('markDead bypasses attempts count and clears retryAfter + leaseExpiresAt', async () => {
    outboxMock.updateOne.mockResolvedValueOnce({ modifiedCount: 1 })
    await outboxRepo.markDead('o-1', 'user no longer exists')

    const update = outboxMock.updateOne.mock.calls[0]![1] as Record<string, unknown>
    const $set = update.$set as Record<string, unknown>
    expect($set.status).toBe('dead')
    expect($set.failureReason).toBe('user no longer exists')
    expect(update.$unset).toEqual({ retryAfter: 1, leaseExpiresAt: 1 })
  })

  it('claimOne atomically transitions a pending row to inFlight with a lease', async () => {
    const now = new Date('2026-05-18T12:00:00Z')
    const claimed = {
      _id: 'o-1',
      status: 'inFlight',
      leaseExpiresAt: new Date(now.getTime() + 5 * 60 * 1000),
    }
    outboxMock.findOneAndUpdate.mockReturnValueOnce({
      lean: () => Promise.resolve(claimed),
    })

    const result = await outboxRepo.claimOne({ now })

    expect(result).toEqual(claimed)
    const [filter, update, opts] = outboxMock.findOneAndUpdate.mock.calls[0]!
    // Filter must accept BOTH fresh-pending AND orphaned-inFlight.
    const $or = (filter as { $or: unknown[] }).$or
    expect($or).toHaveLength(2)
    expect($or[0]).toMatchObject({ status: 'pending' })
    expect($or[1]).toMatchObject({ status: 'inFlight', leaseExpiresAt: { $lte: now } })
    // Update must set status + lease.
    const $set = (update as { $set: Record<string, unknown> }).$set
    expect($set.status).toBe('inFlight')
    expect($set.leaseExpiresAt).toBeInstanceOf(Date)
    // Sort + return-after options.
    expect((opts as { sort: unknown }).sort).toEqual({ createdAt: 1 })
    expect((opts as { returnDocument: string }).returnDocument).toBe('after')
  })

  it('claimOne returns null when no row is claimable', async () => {
    outboxMock.findOneAndUpdate.mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    })
    const result = await outboxRepo.claimOne()
    expect(result).toBeNull()
  })
})

// ── notificationPreferenceRepository + resolveTransports ──────────

describe('notificationPreferenceRepository', () => {
  it('getForUser returns null when no doc exists', async () => {
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    })
    const doc = await prefRepo.getForUser('u-1')
    expect(doc).toBeNull()
  })

  it('resolveForEvent falls through to DEFAULT_PREFERENCES when no doc', async () => {
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    })
    const prefs = await prefRepo.resolveForEvent('u-1', 'run.failed')
    expect(prefs).toEqual(DEFAULT_PREFERENCES['run.failed'])
  })

  it('resolveForEvent reads stored value when the entry is present in the array', async () => {
    const preferences = [{ eventType: 'run.failed', inApp: false, email: true }]
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences }),
    })
    const prefs = await prefRepo.resolveForEvent('u-1', 'run.failed')
    expect(prefs).toEqual({ inApp: false, email: true })
  })

  it('resolveForEvent falls through to defaults when the array exists but lacks the requested event', async () => {
    const preferences = [{ eventType: 'run.failed', inApp: false, email: false }]
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences }),
    })
    const prefs = await prefRepo.resolveForEvent('u-1', 'member.invited')
    expect(prefs).toEqual(DEFAULT_PREFERENCES['member.invited'])
  })

  it('resolveForEvent treats legacy non-array preferences as empty (defensive read)', async () => {
    // Docs persisted under the previous Mongoose-Map schema surface
    // as plain objects under .lean(). Treat those as "no prefs
    // stored" rather than crashing — the user gets defaults until
    // their first save overwrites the field with a fresh array.
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences: {} }),
    })
    const prefs = await prefRepo.resolveForEvent('u-1', 'run.failed')
    expect(prefs).toEqual(DEFAULT_PREFERENCES['run.failed'])
  })

  it('getMatrixForUser returns a fully-populated matrix with defaults filled in', async () => {
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    })
    const matrix = await prefRepo.getMatrixForUser('u-1')
    expect(matrix['run.failed']).toEqual(DEFAULT_PREFERENCES['run.failed'])
    expect(matrix['member.invited']).toEqual(DEFAULT_PREFERENCES['member.invited'])
    // One key per event type — derived from DEFAULT_PREFERENCES so a
    // new event added to the matrix doesn't drift this assertion.
    expect(Object.keys(matrix)).toHaveLength(Object.keys(DEFAULT_PREFERENCES).length)
  })

  it('upsertForUser writes preferences as a fresh array atomically (no dotted paths, no Map)', async () => {
    // History: an earlier dotted-path `$set` ('preferences.run.failed')
    // made Mongo nest as {preferences:{run:{failed:...}}};
    // the follow-up Mongoose-Map shape threw at cast time because
    // Mongoose Maps reject keys with `.` (every event type has one).
    // Final shape: a plain subdoc array, written atomically. This
    // test pins it.
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve(null), // No existing doc
    })
    prefMock.findOneAndUpdate.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences: [] }),
    })

    await prefRepo.upsertForUser('u-1', {
      'run.failed': { inApp: true, email: true },
    })

    const update = prefMock.findOneAndUpdate.mock.calls[0]![1] as Record<string, unknown>
    const $set = update.$set as { preferences: unknown }
    expect(Array.isArray($set.preferences)).toBe(true)
    expect($set.preferences).toEqual([
      { eventType: 'run.failed', inApp: true, email: true },
    ])
    // The historical bug shapes MUST NOT appear.
    expect(($set as Record<string, unknown>)['preferences.run.failed']).toBeUndefined()
    expect($set.preferences).not.toBeInstanceOf(Map)
  })

  it('upsertForUser merges new prefs into existing prefs (preserves untouched events)', async () => {
    // The read-merge-write pattern means existing events the caller
    // didn't include in the input stay intact.
    const existing = [
      { eventType: 'run.regressed', inApp: false, email: true },
      { eventType: 'agent.budget_tripped', inApp: true, email: false },
    ]
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences: existing }),
    })
    prefMock.findOneAndUpdate.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences: [] }),
    })

    await prefRepo.upsertForUser('u-1', {
      'run.failed': { inApp: true, email: true },
    })

    const $set = (prefMock.findOneAndUpdate.mock.calls[0]![1] as { $set: { preferences: Array<{ eventType: string; inApp: boolean; email: boolean }> } }).$set
    const byType = new Map($set.preferences.map((e) => [e.eventType, { inApp: e.inApp, email: e.email }]))
    expect(byType.get('run.failed')).toEqual({ inApp: true, email: true })
    // Pre-existing events still present after merge.
    expect(byType.get('run.regressed')).toEqual({ inApp: false, email: true })
    expect(byType.get('agent.budget_tripped')).toEqual({ inApp: true, email: false })
  })

  it('upsertForUser silently drops unknown event-type keys (input validation)', async () => {
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve(null),
    })
    prefMock.findOneAndUpdate.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences: [] }),
    })

    // Mix known + unknown keys. Unknown keys must NOT reach the
    // written array (typos / stale client builds / malicious input).
    // Cast intentionally invalid input to bypass type checking —
    // the runtime filter (against NOTIFICATION_EVENT_TYPES) catches
    // keys TypeScript would either reject or accept depending on
    // excess-properties checking.
    const sneakyInput = {
      'run.failed': { inApp: true, email: true },
      'malicious.event': { inApp: true, email: true },
      'run.regresed': { inApp: true, email: true },
    } as Parameters<typeof prefRepo.upsertForUser>[1]
    await prefRepo.upsertForUser('u-1', sneakyInput)

    const $set = (prefMock.findOneAndUpdate.mock.calls[0]![1] as { $set: { preferences: Array<{ eventType: string }> } }).$set
    const types = new Set($set.preferences.map((e) => e.eventType))
    expect(types.has('run.failed')).toBe(true)
    expect(types.has('malicious.event')).toBe(false)
    expect(types.has('run.regresed')).toBe(false)
  })

  it('upsertForUser ignores legacy non-array preferences from the prior Map schema', async () => {
    // Docs persisted before the array migration may surface
    // `preferences` as a plain object `{}` under .lean(). The merge
    // must treat that as "no existing prefs" rather than choking, so
    // the first save after the migration replaces the field cleanly.
    prefMock.findOne.mockReturnValueOnce({
      lean: () => Promise.resolve({
        userId: 'u-1',
        preferences: { /* legacy empty Map persistence shape */ },
      }),
    })
    prefMock.findOneAndUpdate.mockReturnValueOnce({
      lean: () => Promise.resolve({ userId: 'u-1', preferences: [] }),
    })

    await prefRepo.upsertForUser('u-1', {
      'run.failed': { inApp: true, email: true },
    })

    const $set = (prefMock.findOneAndUpdate.mock.calls[0]![1] as { $set: { preferences: unknown } }).$set
    expect($set.preferences).toEqual([
      { eventType: 'run.failed', inApp: true, email: true },
    ])
  })

  it('seedDefaults creates a doc via atomic upsert when missing', async () => {
    // findOneAndUpdate with rawResult returns ModifyResult; on
    // insert, lastErrorObject.updatedExisting === false.
    prefMock.findOneAndUpdate.mockResolvedValueOnce({
      value: null,
      lastErrorObject: { updatedExisting: false, n: 1, upserted: 'p-1' },
      ok: 1,
    })

    const res = await prefRepo.seedDefaults('u-1')
    expect(res.created).toBe(true)

    const setOnInsert = (prefMock.findOneAndUpdate.mock.calls[0]![1] as {
      $setOnInsert: { userId: string; preferences: Array<{ eventType: string; inApp: boolean; email: boolean }> }
    }).$setOnInsert
    expect(setOnInsert.userId).toBe('u-1')
    expect(Array.isArray(setOnInsert.preferences)).toBe(true)
    // One seeded entry per event type — derived from DEFAULT_PREFERENCES
    // so a new event doesn't drift this assertion.
    expect(setOnInsert.preferences).toHaveLength(Object.keys(DEFAULT_PREFERENCES).length)
    const seeded = setOnInsert.preferences.find((e) => e.eventType === 'run.failed')
    expect(seeded).toEqual({ eventType: 'run.failed', ...DEFAULT_PREFERENCES['run.failed'] })
  })

  it('seedDefaults is idempotent — atomic upsert no-ops when doc exists', async () => {
    // On match (no insert), lastErrorObject.updatedExisting === true.
    prefMock.findOneAndUpdate.mockResolvedValueOnce({
      value: { _id: 'p-1', userId: 'u-1', preferences: [] },
      lastErrorObject: { updatedExisting: true, n: 1 },
      ok: 1,
    })

    const res = await prefRepo.seedDefaults('u-1')
    expect(res.created).toBe(false)
    // create() is NOT called — the whole point of the upsert
    // refactor was to remove the findOne-then-create race window.
    expect(prefMock.create).not.toHaveBeenCalled()
  })

  it('resolveTransports (pure) falls through correctly with null doc', () => {
    expect(resolveTransports(null, 'run.failed')).toEqual(DEFAULT_PREFERENCES['run.failed'])
  })

  it('fullMatrixForUser (pure) populates every event key from defaults when given null', () => {
    const matrix = fullMatrixForUser(null)
    expect(matrix).toEqual(DEFAULT_PREFERENCES)
  })
})

// ── seedNotificationPreferences (boot migration) ──────────────────

describe('seedNotificationPreferences migration', () => {
  /** Helper: stub the users collection's find cursor to return the
   * given user docs. */
  function stubUsers(userDocs: Array<{ _id: string }>) {
    const cursor = { toArray: () => Promise.resolve(userDocs) }
    dbStub.collection.mockReturnValueOnce({
      find: vi.fn().mockReturnValueOnce(cursor),
    })
  }

  it('seeds one doc per user without one; counts both checked and created', async () => {
    stubUsers([{ _id: 'u-1' }, { _id: 'u-2' }, { _id: 'u-3' }])

    // seedDefaults now uses atomic findOneAndUpdate with rawResult.
    // updatedExisting=false means "row was inserted by THIS call".
    // First + third user: insert (created=true). Second: already
    // existed (created=false).
    prefMock.findOneAndUpdate
      .mockResolvedValueOnce({
        value: null,
        lastErrorObject: { updatedExisting: false, n: 1, upserted: 'p-1' },
        ok: 1,
      })
      .mockResolvedValueOnce({
        value: { _id: 'p-2', userId: 'u-2', preferences: [] },
        lastErrorObject: { updatedExisting: true, n: 1 },
        ok: 1,
      })
      .mockResolvedValueOnce({
        value: null,
        lastErrorObject: { updatedExisting: false, n: 1, upserted: 'p-3' },
        ok: 1,
      })

    const res = await seedNotificationPreferences()
    expect(res.checked).toBe(3)
    expect(res.created).toBe(2)
    expect(prefMock.findOneAndUpdate).toHaveBeenCalledTimes(3)
  })

  it('keeps going past per-user failures (best-effort)', async () => {
    stubUsers([{ _id: 'u-1' }, { _id: 'u-2' }])

    prefMock.findOneAndUpdate
      .mockRejectedValueOnce(new Error('mongo blip'))
      .mockResolvedValueOnce({
        value: null,
        lastErrorObject: { updatedExisting: false, n: 1, upserted: 'p-2' },
        ok: 1,
      })

    const warnings: string[] = []
    const res = await seedNotificationPreferences((level, msg) => {
      if (level === 'warn') warnings.push(msg)
    })

    expect(res.checked).toBe(2)
    expect(res.created).toBe(1)
    expect(warnings.some(w => w.includes('Failed to seed prefs for user u-1'))).toBe(true)
  })
})
