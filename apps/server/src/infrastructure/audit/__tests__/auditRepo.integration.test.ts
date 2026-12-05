/**
 * auditRepo — integration + surface tests.
 *
 * Two flavors:
 *
 *   1. **Surface tests** (always run): assert that the exported
 *      `auditRepo` carries only `record` + `query` at runtime AND
 *      that the TypeScript type rejects mutating method names.
 *      These are the load-bearing append-only guarantees — they pin
 *      both layers of the enforcement story documented in `repo.ts`.
 *
 *   2. **Integration tests** (skip when Mongo isn't reachable):
 *      round-trip `record` and `query` against a real Mongo at
 *      `localhost:27018`, the same isolated test instance the
 *      Better Auth integration tests use. Verifies the schema
 *      defaults (auto `ts`), the sort order, the `since/until`
 *      range filter, and that concurrent `record` calls don't
 *      lose rows.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { auditRepo } from '@server/infrastructure/audit/index.js'

const TEST_DB = 'ottotester-audit-test'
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

const mongoReachable = await probeMongo()

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!mongoReachable) return
  // Drop at the collection layer, not via the (intentionally
  // module-private) Mongoose model. Tests live below the repo's
  // append-only seam — the test infra is allowed to reset state, but
  // does so through mongoose-the-driver, not the application model
  // handle (which doesn't exist in test scope by design).
  await mongoose.connection.collection('auditEvents').deleteMany({})
})

// ── Always-on surface tests ───────────────────────────────────

describe('auditRepo public surface', () => {
  it('exposes only record + query + count at runtime (no mutating methods)', () => {
    expect(Object.keys(auditRepo).sort()).toEqual(['count', 'query', 'record'])
    // Belt-and-suspenders: explicit confirmation that the mutating
    // names callers might reach for are not present.
    const repoAny = auditRepo as unknown as Record<string, unknown>
    expect(repoAny.update).toBeUndefined()
    expect(repoAny.delete).toBeUndefined()
    expect(repoAny.updateOne).toBeUndefined()
    expect(repoAny.deleteOne).toBeUndefined()
    expect(repoAny.findOneAndUpdate).toBeUndefined()
    expect(repoAny.findOneAndDelete).toBeUndefined()
    expect(repoAny.replaceOne).toBeUndefined()
  })

  it('TypeScript-level: mutating methods are not part of the AuditRepo type', () => {
    // These `@ts-expect-error` lines fail typecheck if a mutating
    // method ever leaks onto the exported type — the second layer of
    // append-only enforcement. If any of these stops erroring, the
    // public surface has regressed and must be tightened.
    // @ts-expect-error - update is not on AuditRepo
    auditRepo.update
    // @ts-expect-error - delete is not on AuditRepo
    auditRepo.delete
    // @ts-expect-error - updateOne is not on AuditRepo
    auditRepo.updateOne
    // @ts-expect-error - deleteOne is not on AuditRepo
    auditRepo.deleteOne
    // @ts-expect-error - findOneAndUpdate is not on AuditRepo
    auditRepo.findOneAndUpdate
    // @ts-expect-error - findOneAndDelete is not on AuditRepo
    auditRepo.findOneAndDelete
    // @ts-expect-error - replaceOne is not on AuditRepo
    auditRepo.replaceOne
    expect(true).toBe(true)
  })

  it('TypeScript-level: returned AuditEvent rows have no Document instance methods', async () => {
    // Returning hydrated Mongoose Documents from `record`/`query`
    // would let consumers call `.save()` / `.deleteOne()` / `.set()`
    // etc. on a retrieved row
    // and bypass the append-only repo entirely. The fix: `record`
    // returns a `.toObject()` POJO; `query` uses `.lean()`. This
    // test pins the public row type — if the return type ever
    // regresses back to a hydrated Document, every `@ts-expect-error`
    // below stops erroring and the test fails to compile.
    type Row = Awaited<ReturnType<typeof auditRepo.record>>
    const row = {} as Row
    // @ts-expect-error - .save is a Document method; AuditEvent should be a POJO
    row.save
    // @ts-expect-error - .deleteOne is a Document method; AuditEvent should be a POJO
    row.deleteOne
    // @ts-expect-error - .set is a Document method
    row.set
    // @ts-expect-error - .markModified is a Document method
    row.markModified
    // @ts-expect-error - .isModified is a Document method
    row.isModified
    expect(true).toBe(true)
  })
})

// ── Integration tests (require Mongo @ 27018) ─────────────────

describe.skipIf(!mongoReachable)('auditRepo (integration)', () => {
  it('record writes a doc with auto-set ts and returns the persisted shape', async () => {
    const before = Date.now()
    const event = await auditRepo.record({
      actorUserId: 'user-1',
      action: 'org.member.add',
      targetType: 'member',
      targetId: 'm-1',
      result: 'success',
    })
    const after = Date.now()

    expect(event._id).toBeTruthy()
    expect(event.actorUserId).toBe('user-1')
    expect(event.action).toBe('org.member.add')
    expect(event.targetType).toBe('member')
    expect(event.targetId).toBe('m-1')
    expect(event.result).toBe('success')
    expect(event.ts).toBeInstanceOf(Date)
    const ts = event.ts.getTime()
    expect(ts).toBeGreaterThanOrEqual(before)
    expect(ts).toBeLessThanOrEqual(after)
    // Runtime confirmation of the type-level guarantee above: the
    // returned row is a plain object, not a Mongoose Document.
    expect(typeof (event as unknown as Record<string, unknown>).save).toBe('undefined')
    expect(typeof (event as unknown as Record<string, unknown>).deleteOne).toBe('undefined')
  })

  it('record honors an explicit ts when caller provides one', async () => {
    const explicit = new Date('2025-01-15T12:00:00Z')
    const event = await auditRepo.record({
      ts: explicit,
      actorUserId: 'user-1',
      action: 'org.create',
      targetType: 'org',
      targetId: 'org-1',
      result: 'success',
    })
    expect(event.ts.toISOString()).toBe(explicit.toISOString())
  })

  it('query by actorUserId returns only matching records, sorted desc by ts', async () => {
    const t0 = new Date('2025-01-01T00:00:00Z')
    const t1 = new Date('2025-01-02T00:00:00Z')
    const t2 = new Date('2025-01-03T00:00:00Z')
    await auditRepo.record({ ts: t0, actorUserId: 'alice', action: 'a', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t1, actorUserId: 'alice', action: 'b', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t2, actorUserId: 'bob',   action: 'c', targetType: 'org', targetId: 'o', result: 'success' })

    const events = await auditRepo.query({ actorUserId: 'alice' })
    expect(events).toHaveLength(2)
    expect(events.map(e => e.action)).toEqual(['b', 'a'])
    expect(events.every(e => e.actorUserId === 'alice')).toBe(true)
  })

  it('query by actorUserIdPrefix anchors at the start (uses {actorUserId, ts} index as leading-prefix scan)', async () => {
    // The audit-reader's "actor id prefix" filter feeds
    // this field. Pin the anchored-at-start semantics so a paste
    // of `69fddd73` matches `69fddd739b270d0b42c24c1b` but NOT
    // some other id that happens to CONTAIN those chars
    // mid-string.
    await auditRepo.record({ actorUserId: '69fddd739b270d0b42c24c1b', action: 'a', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ actorUserId: '69fddd73aaaaaaaaaaaaaaaa', action: 'b', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ actorUserId: 'xxxxx69fddd73yyyyyyyyyyy', action: 'c', targetType: 'org', targetId: 'o', result: 'success' })

    const events = await auditRepo.query({ actorUserIdPrefix: '69fddd73' })
    expect(events.map((e) => e.action).sort()).toEqual(['a', 'b'])
    // The mid-string match is excluded — anchor is at the start.
    expect(events.find((e) => e.action === 'c')).toBeUndefined()
  })

  it('query by actorUserIdPrefix escapes regex special chars (paste-safety)', async () => {
    // Pasted ids generally don't contain regex metacharacters, but
    // a defensive escape keeps a pathological paste (e.g. `^.*` or
    // `[abc]`) from blowing up the query.
    await auditRepo.record({ actorUserId: 'literal.dot.x', action: 'a', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ actorUserId: 'literalAdotZ',  action: 'b', targetType: 'org', targetId: 'o', result: 'success' })

    // Without escaping, the `.` would match any char and pick up
    // both rows. With escaping, only the literal-dot row matches.
    const events = await auditRepo.query({ actorUserIdPrefix: 'literal.' })
    expect(events).toHaveLength(1)
    expect(events[0].action).toBe('a')
  })

  it('query by actorUserIdIn matches the OR set, ignores ids not in the list', async () => {
    // The route uses this field after resolving email →
    // user id(s). Pin the `$in` semantics.
    await auditRepo.record({ actorUserId: 'u-alice', action: 'a', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ actorUserId: 'u-bob',   action: 'b', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ actorUserId: 'u-cara',  action: 'c', targetType: 'org', targetId: 'o', result: 'success' })

    const events = await auditRepo.query({ actorUserIdIn: ['u-alice', 'u-cara'] })
    expect(events.map((e) => e.action).sort()).toEqual(['a', 'c'])
  })

  it('when multiple actor filters are set, actorUserId (exact) wins per documented precedence', async () => {
    // Repo behavior is "exact > prefix > in-list" — repo doesn't
    // throw on misuse (some callers build filters incrementally),
    // it just honors the first one in precedence order. Higher
    // layers (the /api/admin/audit route) enforce mutual
    // exclusion at the user-input boundary.
    await auditRepo.record({ actorUserId: 'u-alice', action: 'a', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ actorUserId: 'u-bob',   action: 'b', targetType: 'org', targetId: 'o', result: 'success' })

    const events = await auditRepo.query({
      actorUserId: 'u-alice',
      actorUserIdPrefix: 'u-b', // would match u-bob if it won
      actorUserIdIn: ['u-bob'],  // would match u-bob if it won
    })
    expect(events.map((e) => e.action)).toEqual(['a'])
  })

  it('query with since/until filters to a half-open ts range', async () => {
    const t0 = new Date('2025-01-01T00:00:00Z')
    const t1 = new Date('2025-01-02T00:00:00Z')
    const t2 = new Date('2025-01-03T00:00:00Z')
    const t3 = new Date('2025-01-04T00:00:00Z')
    await auditRepo.record({ ts: t0, actorUserId: 'u', action: 'a0', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t1, actorUserId: 'u', action: 'a1', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t2, actorUserId: 'u', action: 'a2', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t3, actorUserId: 'u', action: 'a3', targetType: 'org', targetId: 'o', result: 'success' })

    // [t1, t3) — should include t1 and t2, exclude t0 and t3.
    const events = await auditRepo.query({ since: t1, until: t3 })
    expect(events.map(e => e.action).sort()).toEqual(['a1', 'a2'])
  })

  it('query by targetType+targetId returns "who touched this target"', async () => {
    await auditRepo.record({ actorUserId: 'alice', action: 'edit', targetType: 'credential', targetId: 'cred-1', result: 'success' })
    await auditRepo.record({ actorUserId: 'bob',   action: 'edit', targetType: 'credential', targetId: 'cred-1', result: 'success' })
    await auditRepo.record({ actorUserId: 'carol', action: 'edit', targetType: 'credential', targetId: 'cred-2', result: 'success' })

    const events = await auditRepo.query({ targetType: 'credential', targetId: 'cred-1' })
    expect(events).toHaveLength(2)
    expect(events.map(e => e.actorUserId).sort()).toEqual(['alice', 'bob'])
  })

  it('query honors sortDir=asc when requested', async () => {
    const t0 = new Date('2025-01-01T00:00:00Z')
    const t1 = new Date('2025-01-02T00:00:00Z')
    await auditRepo.record({ ts: t1, actorUserId: 'u', action: 'later', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t0, actorUserId: 'u', action: 'earlier', targetType: 'org', targetId: 'o', result: 'success' })

    const asc = await auditRepo.query({ actorUserId: 'u' }, { sortDir: 'asc' })
    expect(asc.map(e => e.action)).toEqual(['earlier', 'later'])
  })

  it('count returns the number of rows matching a bounded filter', async () => {
    // Pin the badge-polling shape: `count` returns matching rows under
    // the same filter algebra as `query`. Every assertion bounds the
    // count by a `since` predicate (the load-bearing safety
    // primitive) or by an exact actor — we don't bless `count({})`
    // here because the public /count route forbids it (would degrade
    // to an unbounded collection scan once the collection grows).
    const t0 = new Date('2025-01-01T00:00:00Z')
    const t1 = new Date('2025-01-02T00:00:00Z')
    const t2 = new Date('2025-01-03T00:00:00Z')
    await auditRepo.record({ ts: t0, actorUserId: 'u', action: 'a0', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t1, actorUserId: 'u', action: 'a1', targetType: 'org', targetId: 'o', result: 'success' })
    await auditRepo.record({ ts: t2, actorUserId: 'u', action: 'a2', targetType: 'org', targetId: 'o', result: 'success' })

    expect(await auditRepo.count({ since: t0 })).toBe(3)
    expect(await auditRepo.count({ since: t1 })).toBe(2)
    expect(await auditRepo.count({ since: t2 })).toBe(1)
    expect(await auditRepo.count({ actorUserId: 'nobody' })).toBe(0)
  })

  it('concurrent record calls under Promise.all all persist (no race)', async () => {
    const N = 25
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        auditRepo.record({
          actorUserId: `user-${i}`,
          action: 'parallel',
          targetType: 'org',
          targetId: 'org-1',
          result: 'success',
          meta: { i },
        }),
      ),
    )
    const events = await auditRepo.query({ action: 'parallel' }, { limit: N + 5 })
    expect(events).toHaveLength(N)
    // Distinct actorUserIds — confirms each insert kept its own data.
    const distinct = new Set(events.map(e => e.actorUserId))
    expect(distinct.size).toBe(N)
  })
})
