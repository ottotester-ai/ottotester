/**
 * Integration test for self-service account deletion +
 * recovery, driven through the REAL endpoints (`POST /api/account/delete`,
 * `POST /api/account/recover`, `GET /api/me`) against real Better Auth +
 * real Mongo. This is the verification artifact for the slice: a green run
 * proves the backend fan-out / re-auth / soft-delete / recovery / block
 * behave as designed, without any frontend.
 *
 * Mirrors the `provisionPersonalOrg` harness: skip when Mongo (dev port
 * 27018) is unreachable; isolated DB dropped around the run.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/email/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/email/index.js')>(
    '@server/infrastructure/email/index.js',
  )
  return {
    ...actual,
    sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
    sendVerificationEmail: vi.fn().mockResolvedValue(undefined),
    sendInvitationEmail: vi.fn().mockResolvedValue(undefined),
    sendPasswordResetEmail: vi.fn().mockResolvedValue(undefined),
  }
})

import { createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import accountRouter from '@server/routes/account.js'
import meRouter from '@server/routes/me.js'
import onboardingRouter from '@server/routes/onboarding.js'
import { isUserSoftDeleted } from '@server/domain/users/index.js'
import { getOrgById } from '@server/domain/orgs/orgRepository.js'
import { runHardDeleteSweep } from '@server/application/scheduling/hardDeleteSweep.js'

const TEST_DB = 'ottotester-account-deletion-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`
const PASSWORD = 'p@ssw0rd-delete-acct'

let server: http.Server
let baseURL: string

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
  'MASTER_KEY',
  'FRONTEND_URL',
] as const
const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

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
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[deleteAccount.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'p').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
  process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')
  process.env.FRONTEND_URL = 'http://localhost:8090'
  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  try { setAuthSingleton(auth) } catch { /* claimed by another test — fine */ }

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  app.use('/api/onboarding', onboardingRouter)
  app.use('/api/me', meRouter)
  app.use('/api/account', accountRouter)

  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()) })
  baseURL = `http://localhost:${(server.address() as { port: number }).port}`
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

async function signUp(email: string, name: string): Promise<string> {
  const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, name }),
  })
  expect(res.status).toBe(200)
  return res.headers.get('set-cookie')!.split(';')[0]
}

async function signIn(email: string): Promise<string> {
  const res = await fetch(`${baseURL}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  })
  expect(res.status).toBe(200)
  return res.headers.get('set-cookie')!.split(';')[0]
}

interface MeBody {
  user: { id: string; email: string }
  orgs?: Array<{ _id: string; name: string; role: string }>
  deletionPending?: boolean
  recoverableUntil?: number
}
async function getMe(cookie: string): Promise<{ status: number; body: MeBody }> {
  const res = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as MeBody }
}

/** Provision the personal org the way onboarding does. Returns the org id. */
async function provision(cookie: string): Promise<string> {
  const res = await fetch(`${baseURL}/api/onboarding/resolve`, { method: 'POST', headers: { cookie } })
  expect(res.status).toBe(200)
  return ((await res.json()) as { orgId: string }).orgId
}

async function postDelete(cookie: string, password: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseURL}/api/account/delete`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

describe.skipIf(!mongoReachable)('self-service account deletion', () => {
  it('sole-member delete → soft-deletes the account + personal org, revokes sessions; recovery restores', async () => {
    const cookie = await signUp('del.solo@example.test', 'Solo User')
    const orgId = await provision(cookie)
    const { body: me } = await getMe(cookie)
    const userId = me.user.id

    // Delete with the correct password.
    const del = await postDelete(cookie, PASSWORD)
    expect(del.status).toBe(200)
    expect(del.body.ok).toBe(true)

    // Account soft-deleted, personal org soft-deleted, old session dead.
    expect(await isUserSoftDeleted(userId)).toBe(true)
    expect(await getOrgById(orgId)).toBeNull() // soft-deleted → not callable
    const meAfter = await getMe(cookie)
    expect(meAfter.status).toBe(401) // sessions revoked

    // Recovery is deliberate: re-login → /me reports deletionPending →
    // explicit recover → account + org restored.
    const cookie2 = await signIn('del.solo@example.test')
    const mePending = await getMe(cookie2)
    expect(mePending.status).toBe(200)
    expect(mePending.body.deletionPending).toBe(true)
    expect(typeof mePending.body.recoverableUntil).toBe('number')

    const rec = await fetch(`${baseURL}/api/account/recover`, { method: 'POST', headers: { cookie: cookie2 } })
    expect(rec.status).toBe(200)

    expect(await isUserSoftDeleted(userId)).toBe(false)
    expect(await getOrgById(orgId)).not.toBeNull() // org restored
    const meRestored = await getMe(cookie2)
    expect(meRestored.body.deletionPending).toBeFalsy()
    expect(meRestored.body.orgs?.some((o) => o._id === orgId)).toBe(true)
  })

  it('wrong password → 401 and nothing changes', async () => {
    const cookie = await signUp('del.badpw@example.test', 'Bad Pw')
    await provision(cookie)
    const { body: me } = await getMe(cookie)

    const del = await postDelete(cookie, 'not-the-password')
    expect(del.status).toBe(401)
    expect(del.body.code).toBe('REAUTH_FAILED')
    expect(await isUserSoftDeleted(me.user.id)).toBe(false)
  })

  it('sole owner of a shared org (other members present) → 409 block, nothing deleted', async () => {
    const cookie = await signUp('del.owner@example.test', 'Sole Owner')
    const orgId = await provision(cookie)
    const { body: me } = await getMe(cookie)

    // Simulate a shared org: seed a second member into THIS user's org so
    // they're the sole owner but not the sole member. organizationId uses
    // the same ObjectId shape `asId(orgId)` produces, so the classifier's
    // `listMembersWithRoleForOrg` query matches both rows.
    const members = mongoose.connection.db!.collection('members')
    await members.insertOne({
      organizationId: new mongoose.Types.ObjectId(orgId),
      userId: new mongoose.Types.ObjectId(),
      role: 'member',
      createdAt: new Date(),
    } as never)

    const del = await postDelete(cookie, PASSWORD)
    expect(del.status).toBe(409)
    expect(del.body.code).toBe('SOLE_OWNER_OF_SHARED_ORG')
    expect(await isUserSoftDeleted(me.user.id)).toBe(false)
    expect(await getOrgById(orgId)).not.toBeNull() // untouched
  })

  it('the hard-delete sweep purges an expired, orphaned account + its held org', async () => {
    const cookie = await signUp('del.sweep@example.test', 'Sweep User')
    const orgId = await provision(cookie)
    const userId = (await getMe(cookie)).body.user.id
    expect((await postDelete(cookie, PASSWORD)).status).toBe(200)

    // Backdate both holds past the 30-day window (can't wait 30 days).
    const past = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    await mongoose.connection.db!.collection('users').updateOne(
      { _id: new mongoose.Types.ObjectId(userId) } as never,
      { $set: { deletedAt: past } },
    )
    await mongoose.connection.db!.collection('organizations').updateOne(
      { _id: new mongoose.Types.ObjectId(orgId) } as never,
      { $set: { deletedAt: past } },
    )

    const result = await runHardDeleteSweep()
    expect(result.users).toBeGreaterThanOrEqual(1)

    // Org purged first (→ user becomes an orphan), then the account itself.
    const orgDoc = await mongoose.connection.db!
      .collection('organizations')
      .findOne({ _id: new mongoose.Types.ObjectId(orgId) } as never)
    expect(orgDoc).toBeNull()
    const userDoc = await mongoose.connection.db!
      .collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(userId) } as never)
    expect(userDoc).toBeNull()
  })

  it('defers an expired account that still holds a live org membership (not an orphan)', async () => {
    const cookie = await signUp('del.defer@example.test', 'Defer User')
    await provision(cookie) // org stays ACTIVE → the member row keeps them non-orphan
    const userId = (await getMe(cookie)).body.user.id

    // Past-window soft-delete on the user only; their org is untouched, so
    // they still hold a membership.
    await mongoose.connection.db!.collection('users').updateOne(
      { _id: new mongoose.Types.ObjectId(userId) } as never,
      { $set: { deletedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) } },
    )

    await runHardDeleteSweep()

    // Not purged — deleteOrphanUser refuses a non-orphan; it retries next sweep.
    const userDoc = await mongoose.connection.db!
      .collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(userId) } as never)
    expect(userDoc).not.toBeNull()
  })
})
