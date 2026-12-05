/**
 * Integration smoke test for the Better Auth backend wiring.
 *
 * Round-trips the full sign-up → sign-in → get-session → sign-out flow
 * against:
 *   - the real `createBetterAuth()` factory
 *   - a real Mongo connection (host port 27018, an isolated `ottotester-auth-test`
 *     database that's dropped after each run)
 *   - an in-process Express app with `toNodeHandler` mounted at /api/auth/*splat
 *
 * Catches the regressions that pure unit tests miss: misconfigured adapter,
 * cookie not set, JSON-skip middleware order, Express 5 wildcard syntax,
 * email-verification escape hatch.
 *
 * Skips if Mongo isn't reachable on localhost:27018 — keeps `pnpm test` green
 * on machines without docker up. CI can require the connection.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'

const TEST_DB = 'ottotester-auth-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

let server: http.Server
let baseURL: string

// Stash original env values so afterAll can restore them — preventing
// state leakage into other tests that share this Vitest process.
const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
] as const
const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

// Probe Mongo at module-load time so describe.skipIf can react before tests
// are registered. beforeAll runs too late for that signal.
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
// If reachable, mongoose is now connected to the test DB. beforeAll will
// drop the DB, set env, build auth, and start the listener — reusing this
// connection rather than re-establishing one.

beforeAll(async () => {
  if (!mongoReachable) return

  // Capture originals first so afterAll can restore.
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]

  // Throwaway secrets just for this test scope. Don't read from .env —
  // tests should be hermetic.
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  // Stop CORS_ORIGINS from defaulting to the dev frontend port.
  process.env.CORS_ORIGINS = 'http://localhost:8090'

  // Drop residue from any prior failed run before building the adapter.
  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()

  const app = express()
  // Mirror index.ts: skip JSON parsing for /api/auth/* so Better Auth
  // can read the raw body itself.
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))

  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve())
  })
  const port = (server.address() as { port: number }).port
  baseURL = `http://localhost:${port}`
})

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  // Restore env regardless of mongo reachability — beforeAll only sets
  // these when reachable, but if a future change moves any of them above
  // the reachability gate this still does the right thing.
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

describe.skipIf(!mongoReachable)('Better Auth Phase 1 — integration smoke', () => {
  const credentials = {
    email: 'smoke@example.test',
    password: 'p@ssw0rd-smoke-test',
    name: 'Smoke Tester',
  }

  it('GET /api/auth/get-session returns null for an unauthenticated request', async () => {
    const res = await fetch(`${baseURL}/api/auth/get-session`)
    expect(res.status).toBe(200)
    const body = await res.text()
    // Better Auth returns either `null` or an empty body for no session,
    // depending on version — accept both.
    expect(body === '' || body === 'null').toBe(true)
  })

  it('POST /api/auth/sign-up/email creates a user (verification bypassed in dev)', async () => {
    const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user?: { email?: string }; token?: string }
    expect(body.user?.email).toBe(credentials.email)
  })

  it('POST /api/auth/sign-in/email returns a Set-Cookie header', async () => {
    const res = await fetch(`${baseURL}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    })
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).toBeTruthy()
    expect(setCookie).toMatch(/better-auth\.session/i)
  })

  it('GET /api/auth/get-session with the session cookie returns the user', async () => {
    // Sign in fresh to obtain a cookie for this assertion (different test
    // scope — fetch doesn't persist cookies between calls without a jar).
    const signIn = await fetch(`${baseURL}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    })
    const cookie = signIn.headers.get('set-cookie')!.split(';')[0]

    const session = await fetch(`${baseURL}/api/auth/get-session`, {
      headers: { cookie },
    })
    expect(session.status).toBe(200)
    const body = (await session.json()) as { user?: { email?: string } } | null
    expect(body?.user?.email).toBe(credentials.email)
  })

  it('POST /api/auth/sign-out invalidates the session', async () => {
    const signIn = await fetch(`${baseURL}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    })
    const cookie = signIn.headers.get('set-cookie')!.split(';')[0]

    const out = await fetch(`${baseURL}/api/auth/sign-out`, {
      method: 'POST',
      headers: { cookie },
    })
    expect(out.status).toBe(200)

    // Now the same cookie should no longer resolve to a session.
    const session = await fetch(`${baseURL}/api/auth/get-session`, {
      headers: { cookie },
    })
    const body = await session.text()
    expect(body === '' || body === 'null').toBe(true)
  })
})
