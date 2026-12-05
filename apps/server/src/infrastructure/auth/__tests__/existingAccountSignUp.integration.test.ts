/**
 * Integration test for signing up with an email that already has an
 * account, and for the one-account-per-email index.
 *
 * Runs the real `createBetterAuth()` with email verification ON, as in
 * production. That is the setting where Better Auth on its own would
 * answer a repeat sign-up like a new one and send nothing; the
 * `refuseExistingEmailSignUp` hook turns it into a plain "already
 * exists". The email module is mocked so nothing is sent. Mongo is real,
 * because the index is a rule only the database enforces.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/email/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/email/index.js')>('@server/infrastructure/email/index.js')
  return {
    ...actual,
    sendInvitationEmail: vi.fn().mockResolvedValue(undefined),
    sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
    sendVerificationEmail: vi.fn().mockResolvedValue(undefined),
    sendPasswordResetEmail: vi.fn().mockResolvedValue(undefined),
  }
})

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'
import { UNIQUE_EMAIL_INDEX, ensureUniqueEmailIndex } from '@server/infrastructure/auth/userRepository.js'
import { sendVerificationEmail } from '@server/infrastructure/email/index.js'

const TEST_DB = 'ottotester-existing-account-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'EMAIL_PROVIDER',
  'NODE_ENV',
  'CORS_ORIGINS',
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

let server: http.Server
let baseURL: string
const verifyMock = vi.mocked(sendVerificationEmail)
const users = () => mongoose.connection.db!.collection('users')

async function signUp(email: string, base = baseURL): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'a-long-test-passphrase-9431', name: 'Casey' }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]

  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'e').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  // Verification on: no bypass flag, and a mail supplier that can send.
  delete process.env.DISABLE_EMAIL_VERIFICATION
  process.env.EMAIL_PROVIDER = 'smtp'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'

  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  const app = express()
  app.all('/api/auth/*splat', toNodeHandler(auth))
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve())
  })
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

beforeEach(() => {
  verifyMock.mockClear()
})

describe.skipIf(!mongoReachable)('sign-up with an email that already has an account', () => {
  it('a new email still signs up and gets a verification email', async () => {
    const res = await signUp('owner@example.test')
    expect(res.status).toBe(200)
    await vi.waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
  })

  it('the same email in any capitalization is refused with "already exists", and nothing is sent', async () => {
    for (const email of ['owner@example.test', 'OWNER@Example.test']) {
      const res = await signUp(email)
      expect(res.status).toBe(422)
      expect(res.body.code).toBe('USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL')
    }
    expect(verifyMock).not.toHaveBeenCalled()
    expect(await users().countDocuments({ email: { $regex: '^owner@example\\.test$', $options: 'i' } })).toBe(1)
  })

  it('an older account stored with capitals still counts', async () => {
    await users().insertOne({ email: 'Legacy@Example.test', name: 'Old row', emailVerified: true })
    const res = await signUp('legacy@example.test')
    expect(res.status).toBe(422)
    expect(res.body.code).toBe('USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL')
    await users().deleteOne({ email: 'Legacy@Example.test' })
  })

  it('with verification off, the same email gets the same refusal', async () => {
    // Better Auth reads this setting when it is built, so build a second
    // instance with it off and put the first one's setting back.
    process.env.DISABLE_EMAIL_VERIFICATION = 'true'
    const offAuth = createBetterAuth()
    delete process.env.DISABLE_EMAIL_VERIFICATION
    const app = express()
    app.all('/api/auth/*splat', toNodeHandler(offAuth))
    const off = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s))
    })
    try {
      const res = await signUp('owner@example.test', `http://localhost:${(off.address() as { port: number }).port}`)
      expect(res.status).toBe(422)
      expect(res.body.code).toBe('USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL')
    } finally {
      await new Promise<void>((resolve) => off.close(() => resolve()))
    }
  })
})

describe.skipIf(!mongoReachable)('one account per email', () => {
  it('skips the index and warns with a count, not the emails, when two accounts share an email', async () => {
    await users().insertMany([
      { email: 'shared@example.test', name: 'A' },
      { email: 'SHARED@example.test', name: 'B' },
    ])
    const log = vi.fn()

    expect(await ensureUniqueEmailIndex(log)).toBe('skipped-duplicates')
    const warning = log.mock.calls.find(([level]) => level === 'warn')?.[1] as string
    expect(warning).toContain('1 email address(es)')
    expect(warning).not.toContain('shared@')
    const names = (await users().indexes()).map((i) => i.name)
    expect(names).not.toContain(UNIQUE_EMAIL_INDEX)

    await users().deleteOne({ email: 'SHARED@example.test' })
  })

  it('adds a unique index that ignores capitalization and refuses a second account', async () => {
    expect(await ensureUniqueEmailIndex()).toBe('ensured')
    // Safe to run on every start.
    expect(await ensureUniqueEmailIndex()).toBe('ensured')

    const index = (await users().indexes()).find((i) => i.name === UNIQUE_EMAIL_INDEX)
    expect(index?.unique).toBe(true)
    expect(index?.collation).toMatchObject({ locale: 'en', strength: 2 })

    // The sign-up check's lookup uses this index instead of reading every user.
    const plan = await users()
      .find({ email: { $eq: 'SHARED@example.test', $type: 'string' } }, { collation: { locale: 'en', strength: 2 } })
      .explain('queryPlanner')
    expect(JSON.stringify(plan)).toContain(UNIQUE_EMAIL_INDEX)

    await expect(users().insertOne({ email: 'Shared@Example.test', name: 'C' })).rejects.toMatchObject({ code: 11000 })
    expect(await users().countDocuments({ email: { $regex: '^shared@example\\.test$', $options: 'i' } })).toBe(1)
  })

  it('two sign-ups with one new email at the same moment save one account; the other gets an error', async () => {
    const [a, b] = await Promise.all([signUp('race@example.test'), signUp('RACE@example.test')])
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1)
    expect([a.status, b.status].filter((s) => s >= 400)).toHaveLength(1)
    expect(await users().countDocuments({ email: { $regex: '^race@example\\.test$', $options: 'i' } })).toBe(1)
  })

  // Our rule covers only rows whose email is a string, so it still builds
  // over older rows that have none. That matters most where Better Auth's
  // own email index couldn't build: its index has no such exception, so an
  // install with two rows without an email starts without it, and ours is
  // then the only one-account-per-email rule there is.
  it("still builds over two rows with no email, where Better Auth's own email index can't", async () => {
    await users().dropIndex('users_email_uidx').catch(() => undefined)
    await users().dropIndex(UNIQUE_EMAIL_INDEX).catch(() => undefined)
    await users().insertMany([{ name: 'no email 1' }, { name: 'no email 2' }])

    expect(await ensureUniqueEmailIndex()).toBe('ensured')
    const index = (await users().indexes()).find((i) => i.name === UNIQUE_EMAIL_INDEX)
    expect(index?.partialFilterExpression).toEqual({ email: { $type: 'string' } })
    expect(await users().countDocuments({ email: { $exists: false } })).toBe(2)
  })
})

// Better Auth's MongoDB adapter builds its own unique index on a user's
// email (`users_email_uidx`) when it starts, in the background. A build
// that fails is logged and never thrown, so the server still starts and
// signs people up. Each case is seeded before a fresh Better Auth starts
// on it, as on an install that already holds such rows.
describe.skipIf(!mongoReachable)("Better Auth's email index over existing users", () => {
  const BETTER_AUTH_EMAIL_INDEX = 'users_email_uidx'
  let booted: http.Server | null = null

  /** Start Better Auth on the database as it is, the way the server does. */
  async function boot(): Promise<string> {
    const auth = createBetterAuth()
    const app = express()
    app.all('/api/auth/*splat', toNodeHandler(auth))
    await new Promise<void>((resolve) => {
      booted = app.listen(0, () => resolve())
    })
    return `http://localhost:${(booted!.address() as { port: number }).port}`
  }

  const hasBetterAuthEmailIndex = async () => (await users().indexes()).some((i) => i.name === BETTER_AUTH_EMAIL_INDEX)

  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
  })

  afterEach(async () => {
    if (booted) await new Promise<void>((resolve) => booted!.close(() => resolve()))
    booted = null
    vi.restoreAllMocks()
  })

  it('builds over one row with no email and two whose emails differ only in capitals, and sign-up works', async () => {
    await users().insertMany([
      { name: 'no email' },
      { email: 'Casey@Example.test', name: 'A' },
      { email: 'casey@example.test', name: 'B' },
    ])

    const base = await boot()

    await vi.waitFor(async () => expect(await hasBetterAuthEmailIndex()).toBe(true), { timeout: 10_000 })
    expect((await signUp('new@example.test', base)).status).toBe(200)
  })

  it('leaves the index out, logs why, and still starts and signs people up when two rows have no email', async () => {
    await users().insertMany([{ name: 'no email 1' }, { name: 'no email 2' }])
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const base = await boot()

    await vi.waitFor(
      () => expect(logged.mock.calls.flat().join(' ')).toMatch(new RegExp(`${BETTER_AUTH_EMAIL_INDEX}.*duplicate`)),
      { timeout: 10_000 },
    )
    expect(await hasBetterAuthEmailIndex()).toBe(false)
    expect((await signUp('new@example.test', base)).status).toBe(200)
  })
})
