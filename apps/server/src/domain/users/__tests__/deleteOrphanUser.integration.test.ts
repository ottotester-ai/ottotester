/**
 * Integration test for `deleteOrphanUser` — exercises the real
 * cascade against a real Mongo, because the load-bearing risk is in the
 * Mongo layer the route test can't see:
 *
 *   - that the `$in: [string, ObjectId]` id-shape matching actually
 *     removes the auth-owned rows (Better Auth stores `users._id` as an
 *     ObjectId for 24-hex ids; a string-only match would silently delete
 *     nothing and leave a half-deleted account),
 *   - that the orphan re-check and superadmin guard genuinely block the
 *     delete (the server, not the UI, is the authority), and
 *   - that the audit log is PRESERVED (deleting an actor's history would
 *     defeat the audit trail).
 *
 * Mirrors the provisioning/billing integration harness: skip when Mongo
 * (dev port 27018) is unreachable; isolated DB dropped around the run.
 */
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  deleteOrphanUser,
  UserIsSuperadminError,
  UserNotFoundError,
  UserNotOrphanError,
} from '../index.js'
import { NotificationPreference } from '@server/db/models/NotificationPreference.js'
import { SuperadminGrantModel } from '@server/db/models/SuperadminGrant.js'

const TEST_DB = 'ottotester-delete-orphan-user-integration'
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
  console.warn(`[deleteOrphanUser.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

function db() {
  const handle = mongoose.connection.db
  if (!handle) throw new Error('mongoose.connection.db is undefined')
  return handle
}

/** Seed an orphan's auth identity + user-only config the way Better
 * Auth / the app store them: `users._id` as an ObjectId, the satellite
 * collections keyed on the string id. */
async function seedAuthRows(uid: mongoose.Types.ObjectId, email: string): Promise<void> {
  const idStr = String(uid)
  await db().collection('users').insertOne({ _id: uid, email, createdAt: new Date() } as never)
  await db().collection('accounts').insertOne({ userId: idStr, providerId: 'credential' })
  await db().collection('sessions').insertOne({ userId: idStr, createdAt: new Date() })
  await db().collection('apikeys').insertOne({ userId: idStr, key: 'hashed-token' })
  await NotificationPreference.collection.insertOne({ userId: idStr, preferences: {} })
}

beforeAll(async () => {
  if (!mongoReachable) return
  // probeMongo already connected on success.
})

afterEach(async () => {
  if (!mongoReachable) return
  for (const c of ['users', 'accounts', 'sessions', 'apikeys', 'members', 'auditevents', 'superadminGrants']) {
    await db().collection(c).deleteMany({})
  }
  await NotificationPreference.collection.deleteMany({})
})

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

describe.skipIf(!mongoReachable)('deleteOrphanUser (real Mongo)', () => {
  it("hard-deletes an orphan's auth + config rows and preserves the audit log", async () => {
    const uid = new mongoose.Types.ObjectId()
    const idStr = String(uid)
    await seedAuthRows(uid, 'orphan@x.io')
    // A pre-existing audit row referencing the user as actor — must survive.
    await db().collection('auditevents').insertOne({
      actorUserId: idStr,
      action: 'user.detail_viewed',
      ts: new Date(),
    })

    const result = await deleteOrphanUser(idStr)

    // Self-contained before-snapshot for the audit row.
    expect(result.before.email).toBe('orphan@x.io')
    expect(result.before.providers).toContain('credential')
    expect(result.deletedCounts).toMatchObject({
      user: 1,
      accounts: 1,
      sessions: 1,
      apiKeys: 1,
      notificationPreferences: 1,
    })

    // Auth + config rows gone — proves the id-shape match worked.
    expect(await db().collection('users').countDocuments({ _id: uid } as never)).toBe(0)
    expect(await db().collection('accounts').countDocuments({ userId: idStr })).toBe(0)
    expect(await db().collection('sessions').countDocuments({ userId: idStr })).toBe(0)
    expect(await db().collection('apikeys').countDocuments({ userId: idStr })).toBe(0)
    expect(await NotificationPreference.collection.countDocuments({ userId: idStr })).toBe(0)

    // Audit history preserved.
    expect(await db().collection('auditevents').countDocuments({ actorUserId: idStr })).toBe(1)
  })

  it('refuses — and deletes nothing — when the user still belongs to an org', async () => {
    const uid = new mongoose.Types.ObjectId()
    const idStr = String(uid)
    await seedAuthRows(uid, 'member@x.io')
    // Better Auth stores members.userId as an ObjectId for 24-hex ids.
    await db().collection('members').insertOne({
      userId: uid,
      organizationId: new mongoose.Types.ObjectId(),
      role: 'member',
    } as never)

    await expect(deleteOrphanUser(idStr)).rejects.toBeInstanceOf(UserNotOrphanError)
    // The guard fired before any delete — auth rows untouched.
    expect(await db().collection('users').countDocuments({ _id: uid } as never)).toBe(1)
    expect(await db().collection('accounts').countDocuments({ userId: idStr })).toBe(1)
    expect(await db().collection('sessions').countDocuments({ userId: idStr })).toBe(1)
  })

  it('refuses — and deletes nothing — when the user holds a superadmin grant', async () => {
    const uid = new mongoose.Types.ObjectId()
    const idStr = String(uid)
    await seedAuthRows(uid, 'sa@x.io')
    await SuperadminGrantModel.collection.insertOne({
      userId: idStr,
      grantedBy: 'system:bootstrap',
      grantedAt: new Date(),
    })

    await expect(deleteOrphanUser(idStr)).rejects.toBeInstanceOf(UserIsSuperadminError)
    expect(await db().collection('users').countDocuments({ _id: uid } as never)).toBe(1)
    expect(await db().collection('accounts').countDocuments({ userId: idStr })).toBe(1)
  })

  it('throws UserNotFoundError for an unknown id', async () => {
    await expect(
      deleteOrphanUser(String(new mongoose.Types.ObjectId())),
    ).rejects.toBeInstanceOf(UserNotFoundError)
  })
})
