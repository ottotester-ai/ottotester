/**
 * Integration test for the operator-tier run routes
 * (`POST /api/admin/runs`, `GET /api/admin/runs/:runId`).
 *
 * Real Better Auth + Mongo (host port 27018; skipped if unreachable),
 * same harness as `operatorTokens.integration.test.ts` — it mints a real
 * operator token through the mint route and exercises the run routes with
 * it.
 *
 * Scope: what's testable WITHOUT a live orchestrator run (no browser / no
 * LLM in CI). We pin the wiring, the auth, and the input handling:
 *   - the operator token REACHES both routes (the gate accepts it), and a
 *     plain PAT is rejected (403) — confinement holds on the new routes;
 *   - POST validates its body (missing templateId / bad modelOverrides →
 *     400) and, for a non-existent template, surfaces the launcher's
 *     typed error as a 4xx (proving the gate passed and the route ran
 *     `launchRun` → `buildRunRequest`, NOT an auth rejection);
 *   - GET returns 404 for an unknown / unmaterialized run (the CLI's
 *     poll-until-200 contract).
 *
 * The success path ("a run launched with generator:X actually runs the
 * generator on X") needs the full stack and is verified manually; the
 * override MERGE is unit-tested in `modelOverrides.test.ts` and run on
 * every in-app run through the shared `launchRun`.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  createBetterAuth,
  setAuthSingleton,
} from '@server/infrastructure/auth/betterAuth.js'
import meRouter from '@server/routes/me.js'
import adminOperatorTokensRouter from '@server/routes/admin/operatorTokens.js'
import adminRunsRouter from '@server/routes/admin/runs.js'
import { createGrant } from '@server/domain/superadminGrants/index.js'
import { connectBiDB, disconnectBiDB } from '@server/db/biConnection.js'

const TEST_DB = 'ottotester-operator-runs-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

let server: http.Server
let baseURL: string

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
  'MONGODB_BI_URI',
] as const

const BI_TEST_URI = `mongodb://localhost:27018/${TEST_DB}-bi`
const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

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

/** Set the superadmin flag by the unique email (Better Auth stores
 * users._id as an ObjectId for 24-hex ids, so a string-`_id` probe
 * misses — see operatorTokens.integration). */
async function setSuperadminFlag(email: string): Promise<void> {
  await mongoose.connection
    .db!.collection('users')
    .updateOne({ email }, { $set: { isSuperadmin: true } })
}

beforeAll(async () => {
  if (!mongoReachable) return

  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
  process.env.MONGODB_BI_URI = BI_TEST_URI

  await mongoose.connection.db!.dropDatabase()

  // The GET poll route delegates to getRunDrillDown, which reads the BI
  // store via getMetricsRepository — wire the (empty) BI connection so an
  // unknown run resolves to null → 404 rather than throwing.
  await connectBiDB()

  const auth = createBetterAuth()
  try {
    setAuthSingleton(auth)
  } catch {
    /* already set by an earlier test in the same worker — fine */
  }

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  app.use('/api/me', meRouter)
  app.use('/api/admin/operator-tokens', adminOperatorTokensRouter)
  app.use('/api/admin/runs', adminRunsRouter)

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve())
  })
  const port = (server.address() as { port: number }).port
  baseURL = `http://localhost:${port}`
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (mongoReachable) {
    try {
      await mongoose.connection.useDb(`${TEST_DB}-bi`).dropDatabase()
    } catch {
      /* ignore */
    }
    await disconnectBiDB()
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

describe.skipIf(!mongoReachable)('operator run routes', () => {
  const admin = { email: 'op-runs@example.test', password: 'p@ssw0rd-op-runs', name: 'Op Runs' }

  let operatorToken = ''
  let plainToken = ''

  it('setup: superadmin mints an operator token + a plain PAT', async () => {
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(admin),
    })
    expect(signup.status).toBe(200)
    const cookie = signup.headers.get('set-cookie')!.split(';')[0]

    const me = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    const userId = ((await me.json()) as { user: { id: string } }).user.id
    await createGrant({ userId, grantedBy: 'system:bootstrap' })
    await setSuperadminFlag(admin.email)

    const mint = await fetch(`${baseURL}/api/admin/operator-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-superadmin-mode': 'on' },
      body: JSON.stringify({ name: 'nightly-runs' }),
    })
    expect(mint.status).toBe(201)
    operatorToken = ((await mint.json()) as { token: { key: string } }).token.key

    // A plain workspace PAT (no operator capability) for the reject case.
    const pat = await fetch(`${baseURL}/api/auth/api-key/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'plain-pat', metadata: { workspaceIds: [] } }),
    })
    plainToken = ((await pat.json()) as { key: string }).key
  })

  // ── Confinement on the new routes ───────────────────────────────────────

  it('a plain PAT is rejected on POST /api/admin/runs (403)', async () => {
    const res = await fetch(`${baseURL}/api/admin/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${plainToken}` },
      body: JSON.stringify({ templateId: 'tpl-whatever' }),
    })
    expect(res.status).toBe(403)
  })

  it('a plain PAT is rejected on GET /api/admin/runs/:runId (403)', async () => {
    const res = await fetch(`${baseURL}/api/admin/runs/some-run`, {
      headers: { Authorization: `Bearer ${plainToken}` },
    })
    expect(res.status).toBe(403)
  })

  // ── POST validation (gate accepted → route ran) ─────────────────────────

  it('POST with no templateId → 400 (gate accepted, validation failed)', async () => {
    const res = await fetch(`${baseURL}/api/admin/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })

  it('POST with a malformed modelOverrides → 400', async () => {
    const res = await fetch(`${baseURL}/api/admin/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ templateId: 'tpl-x', modelOverrides: { bogusAgent: 'm' } }),
    })
    expect(res.status).toBe(400)
  })

  it('POST with a non-existent template → 4xx from the launcher, NOT an auth rejection', async () => {
    // The operator token reaches launchRun → buildRunRequest, which throws
    // a typed TriggerInputError for the missing template → respondLaunchError
    // maps it to a 4xx. The point: it's not 401/403 (the gate accepted) and
    // not 500 (the error was typed/handled).
    const res = await fetch(`${baseURL}/api/admin/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ templateId: 'tpl-does-not-exist' }),
    })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
    expect(res.status).not.toBe(401)
    expect(res.status).not.toBe(403)
  })

  // ── GET poll contract ───────────────────────────────────────────────────

  it('GET an unknown run → 404 (operator token accepted; poll-until-200 contract)', async () => {
    const res = await fetch(`${baseURL}/api/admin/runs/run-does-not-exist`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    })
    expect(res.status).toBe(404)
  })
})
