/**
 * Integration test for the default recovery window of 0.
 *
 * With `RECOVERY_WINDOW_DAYS=0` a delete is permanent on the spot: the org
 * is HARD-deleted (its row is gone, not merely `deletedAt`-stamped), so the
 * deterministic personal-org slug is free again and the next
 * `/api/onboarding/resolve` mints a fresh org and returns `workspace` — never
 * the `recover` dead-end. This is the out-of-the-box behavior, so it gets a
 * direct test rather than riding the positive-window suites.
 *
 * The window is read at module load, so `RECOVERY_WINDOW_DAYS='0'` is set in
 * a `vi.hoisted` block that runs before the imports (the shared
 * `vitest.setup.ts` otherwise defaults the test runtime to 30).
 *
 * Mirrors the provisionPersonalOrg harness: skip when Mongo (dev port 27018)
 * is unreachable; isolated DB dropped around the run.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.RECOVERY_WINDOW_DAYS = '0'
})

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
import meRouter from '@server/routes/me.js'
import onboardingRouter from '@server/routes/onboarding.js'
import orgsRouter from '@server/routes/orgs.js'
import { RECOVERY_WINDOW_DAYS } from '@server/domain/orgs/index.js'

const TEST_DB = 'ottotester-recovery-window-zero-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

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
  console.warn(`[recoveryWindowZero.integration] Mongo not reachable at ${TEST_URI} — skipping`)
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
  app.use('/api/orgs', orgsRouter)
  app.use('/api/me', meRouter)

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
  // `vi.hoisted` forced RECOVERY_WINDOW_DAYS='0' before imports; restore the
  // suite default so later serially-run integration files (which read the
  // window at module load) aren't left with a 0 hold from this file.
  process.env.RECOVERY_WINDOW_DAYS = '30'
})

async function signUp(email: string, name: string): Promise<string> {
  const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'p@ssw0rd-recovery0', name }),
  })
  expect(res.status).toBe(200)
  return res.headers.get('set-cookie')!.split(';')[0]
}

async function resolve(cookie: string): Promise<{ action: string; orgId: string | null }> {
  const res = await fetch(`${baseURL}/api/onboarding/resolve`, { method: 'POST', headers: { cookie } })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { action: string; orgId?: string }
  return { action: body.action, orgId: body.orgId ?? null }
}

describe.skipIf(!mongoReachable)('recovery window 0 — permanent delete', () => {
  it('the window resolves to 0 from the env', () => {
    expect(RECOVERY_WINDOW_DAYS).toBe(0)
  })

  it('deleting an org hard-deletes it, and the next resolve mints a fresh one (no recover dead-end)', async () => {
    const cookie = await signUp('zero.window@example.test', 'Zero Window')

    // Provision the personal org.
    const first = await resolve(cookie)
    expect(first.action).toBe('workspace')
    const orgId = first.orgId!
    expect(orgId).toBeTruthy()

    // Delete it. At window 0 the response reports a permanent delete.
    const del = await fetch(`${baseURL}/api/orgs/${orgId}`, { method: 'DELETE', headers: { cookie } })
    expect(del.status).toBe(200)
    expect((await del.json()).permanent).toBe(true)

    // Hard-deleted: the org document is gone from the collection, not merely
    // stamped with `deletedAt` (which a soft-delete would leave behind).
    const orgDoc = await mongoose.connection
      .db!.collection('organizations')
      .findOne({ _id: new mongoose.Types.ObjectId(orgId) })
    expect(orgDoc).toBeNull()

    // The slug is free again, so the next resolve mints a fresh org and
    // returns `workspace` — it must NOT get stuck on `recover`.
    const second = await resolve(cookie)
    expect(second.action).toBe('workspace')
    expect(second.orgId).toBeTruthy()
    expect(second.orgId).not.toBe(orgId)
  })
})
