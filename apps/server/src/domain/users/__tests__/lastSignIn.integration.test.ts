/**
 * Integration test for the admin Users enrichment reads — `listUsers`
 * and `getUserDetail`'s `lastSignInAt` + `providers`.
 *
 * The load-bearing risk lives in the Mongo layer a mocked test can't
 * see: Better Auth stores `sessions.userId` and `accounts.userId` as an
 * **ObjectId** for 24-hex ids, but the enrichment lookups matched them
 * with STRING ids only — so `lastSignInAt` came back null and
 * `providers` empty for every user ("Never" everywhere).
 *
 * These tests therefore seed the auth rows the way production stores
 * them — `userId` as an **ObjectId**, NOT the string shape the sibling
 * `deleteOrphanUser` harness uses. That string shape is exactly what
 * masked this bug; a string-seeded test would pass against the broken
 * code. Run red against string-only matching, green against the
 * both-shapes (`userIdShapes`) + `$toString`-normalized fix.
 *
 * Mirrors the `deleteOrphanUser.integration.test.ts` harness: skip when
 * Mongo (dev port 27018) is unreachable; isolated DB dropped around the
 * run.
 */
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { listUsers, getUserDetail } from '../index.js'

const TEST_DB = 'ottotester-last-signin-integration'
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
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[lastSignIn.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

function db() {
  const handle = mongoose.connection.db
  if (!handle) throw new Error('mongoose.connection.db is undefined')
  return handle
}

/** Seed a user row the way Better Auth stores it — `_id` as an ObjectId. */
async function seedUser(uid: mongoose.Types.ObjectId, email: string, createdAt: Date): Promise<void> {
  await db().collection('users').insertOne({ _id: uid, email, createdAt } as never)
}

/** Seed a session. `userId` accepts either shape so the mixed-shape case
 * can seed a string-keyed and an ObjectId-keyed row for one user. */
async function seedSession(
  userId: mongoose.Types.ObjectId | string,
  createdAt: Date,
): Promise<void> {
  await db().collection('sessions').insertOne({ userId, createdAt } as never)
}

/** Seed an account (provider) row — `userId` as an ObjectId, matching
 * Better Auth's real shape. */
async function seedAccount(uid: mongoose.Types.ObjectId, providerId: string): Promise<void> {
  await db().collection('accounts').insertOne({ userId: uid, providerId } as never)
}

beforeAll(async () => {
  if (!mongoReachable) return
  // probeMongo already connected on success.
})

afterEach(async () => {
  if (!mongoReachable) return
  for (const c of ['users', 'accounts', 'sessions', 'members']) {
    await db().collection(c).deleteMany({})
  }
})

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

describe.skipIf(!mongoReachable)('admin Users enrichment — lastSignInAt + providers (real Mongo)', () => {
  it('populates lastSignInAt and providers when auth rows are keyed by ObjectId (the real Better Auth shape)', async () => {
    const uid = new mongoose.Types.ObjectId()
    const idStr = String(uid)
    const signedInAt = new Date('2026-08-04T21:01:16.895Z')
    await seedUser(uid, 'signed-in@x.io', new Date('2026-05-08T12:56:19.301Z'))
    await seedSession(uid, signedInAt)
    await seedAccount(uid, 'credential')
    await seedAccount(uid, 'github')

    const list = await listUsers({}, { limit: 100 })
    const row = list.rows.find((r) => r.id === idStr)
    expect(row, 'user row present in list').toBeTruthy()
    // The core regression: this was `null` (→ "Never") before the fix.
    expect(row!.lastSignInAt).toBe(signedInAt.toISOString())
    expect(row!.providers.sort()).toEqual(['credential', 'github'])

    const detail = await getUserDetail(idStr)
    expect(detail!.lastSignInAt).toBe(signedInAt.toISOString())
    expect(detail!.providers.sort()).toEqual(['credential', 'github'])
  })

  it('returns null lastSignInAt and empty providers for a user with no sessions or accounts', async () => {
    const uid = new mongoose.Types.ObjectId()
    const idStr = String(uid)
    await seedUser(uid, 'never@x.io', new Date('2026-08-04T16:55:51.000Z'))

    const list = await listUsers({}, { limit: 100 })
    const row = list.rows.find((r) => r.id === idStr)
    expect(row!.lastSignInAt).toBeNull()
    expect(row!.providers).toEqual([])

    const detail = await getUserDetail(idStr)
    expect(detail!.lastSignInAt).toBeNull()
    expect(detail!.providers).toEqual([])
  })

  it('returns the newest timestamp when one user has both string- and ObjectId-keyed sessions (mixed shape)', async () => {
    const uid = new mongoose.Types.ObjectId()
    const idStr = String(uid)
    const older = new Date('2026-07-01T09:00:00.000Z')
    const newer = new Date('2026-08-04T20:44:06.527Z')
    await seedUser(uid, 'mixed@x.io', new Date('2026-06-17T23:50:43.000Z'))
    // Older session keyed by the STRING id, newer session keyed by the
    // ObjectId id — the true max must win, not whichever group lands last.
    await seedSession(idStr, older)
    await seedSession(uid, newer)

    const list = await listUsers({}, { limit: 100 })
    const row = list.rows.find((r) => r.id === idStr)
    expect(row!.lastSignInAt).toBe(newer.toISOString())

    const detail = await getUserDetail(idStr)
    expect(detail!.lastSignInAt).toBe(newer.toISOString())
  })
})
