/**
 * The password reset command, against real Mongo and the real Better
 * Auth: make a link, reset through Better Auth's own endpoint, and be
 * refused the second time.
 *
 * Real storage on purpose. The command writes its token through Better
 * Auth's storage, and only a real round trip shows the endpoint finds
 * it. It also fails if a Better Auth upgrade changes how reset tokens
 * are stored.
 *
 * Skips when Mongo isn't reachable on localhost:27018, like the other
 * auth integration tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'
import { auditRepo } from '@server/infrastructure/audit/index.js'
import { makeResetLink } from '../resetPasswordLink.js'

const TEST_DB = 'ottotester-reset-link-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const ENV_KEYS = ['BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'DISABLE_EMAIL_VERIFICATION', 'NODE_ENV', 'CORS_ORIGINS', 'FRONTEND_URL'] as const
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
let auth: ReturnType<typeof createBetterAuth>

const person = { email: 'locked-out@example.test', password: 'first-password-1', name: 'Locked Out' }

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
  process.env.FRONTEND_URL = 'http://app.example.test'

  await mongoose.connection.db!.dropDatabase()
  auth = createBetterAuth()
  await auth.api.signUpEmail({ body: person })
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

function tokenFrom(link: string): string {
  const url = new URL(link)
  expect(`${url.origin}${url.pathname}`).toBe('http://app.example.test/auth/reset-confirm')
  return url.searchParams.get('token')!
}

describe.skipIf(!mongoReachable)('resetPasswordLink command', () => {
  it('prints a link that sets the password once, then stops working', async () => {
    const outcome = await makeResetLink(person.email, auth)
    expect(outcome.ok).toBe(true)
    const token = tokenFrom((outcome as { link: string }).link)

    await auth.api.resetPassword({ body: { token, newPassword: 'second-password-2' } })
    const signedIn = await auth.api.signInEmail({
      body: { email: person.email, password: 'second-password-2' },
    })
    expect(signedIn.user.email).toBe(person.email)

    await expect(
      auth.api.resetPassword({ body: { token, newPassword: 'third-password-3' } }),
    ).rejects.toThrow()
  })

  it('expires on the same schedule as an emailed reset link', async () => {
    const before = Date.now()
    const outcome = await makeResetLink(person.email, auth)
    const token = tokenFrom((outcome as { link: string }).link)

    const row = await mongoose.connection.db!
      .collection('verifications')
      .findOne({ identifier: `reset-password:${token}` })
    const lifetimeMs = new Date(row!.expiresAt as Date).getTime() - before
    expect(lifetimeMs).toBeGreaterThan(3590 * 1000)
    expect(lifetimeMs).toBeLessThanOrEqual(3600 * 1000 + 1000)
  })

  it('records an audit entry naming the user, with no link in it', async () => {
    const outcome = await makeResetLink(person.email, auth)
    const token = tokenFrom((outcome as { link: string }).link)

    const entries = await auditRepo.query({ action: 'auth.password_reset_link_created' })
    expect(entries.length).toBeGreaterThan(0)
    const user = await mongoose.connection.db!.collection('users').findOne({ email: person.email })
    expect(entries[0]!.targetId).toBe(String(user!._id))
    expect(JSON.stringify(entries)).not.toContain(token)
  })

  it('refuses an address with no account', async () => {
    const outcome = await makeResetLink('nobody@example.test', auth)
    expect(outcome).toEqual({
      ok: false,
      message: 'No account uses nobody@example.test. Check the address and try again.',
    })
  })

  it('makes no token when the audit entry cannot be written', async () => {
    const verifications = mongoose.connection.db!.collection('verifications')
    const countBefore = await verifications.countDocuments({ identifier: /^reset-password:/ })
    const spy = vi.spyOn(auditRepo, 'record').mockRejectedValueOnce(new Error('audit store down'))

    const outcome = await makeResetLink(person.email, auth)

    expect(outcome.ok).toBe(false)
    expect(await verifications.countDocuments({ identifier: /^reset-password:/ })).toBe(countBefore)
    spy.mockRestore()
  })
})
