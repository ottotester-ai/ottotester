/**
 * Integration test for operator tokens, the `requireOperatorCapability`
 * gate, and the three-layer confinement.
 *
 * Real Better Auth + real Mongo (host port 27018; skipped if unreachable),
 * same harness as `apiKey.integration.test.ts`. The operator RUN routes
 * that consume an operator token are a follow-up slice, so this test
 * mounts a tiny test-only route on `requireOperatorCapability` to
 * exercise the gate's accept/reject paths directly.
 *
 * What it pins:
 *   - Mint is superadmin-only and stamps `metadata.capability = 'operator'`.
 *   - The gate accepts an operator token ONLY while its owner is a current
 *     superadmin (grant-collection anchor) — revoking the grant makes the
 *     token inert on the next request. A full superadmin session also
 *     passes; a plain PAT (no capability) does not.
 *   - Confinement: an operator token is rejected (403) on requireSuperadmin,
 *     requireSession, and requireWorkspaceMember — so it reaches ONLY the
 *     gate's routes, by construction.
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
import { requireOperatorCapability } from '@server/infrastructure/auth/middleware.js'
import meRouter from '@server/routes/me.js'
import orgsRouter from '@server/routes/orgs.js'
import workspacesRouter from '@server/routes/workspaces.js'
import adminOperatorTokensRouter from '@server/routes/admin/operatorTokens.js'
import { createGrant, deleteGrantByUserId } from '@server/domain/superadminGrants/index.js'
import { createOrgForTest } from '@server/infrastructure/auth/__tests__/_orgTestHelper.js'

const TEST_DB = 'ottotester-operator-token-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

let server: http.Server
let baseURL: string

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
] as const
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

/** Set the superadmin flag the interactive escalation check reads
 * (`req.user.isSuperadmin`, projected from the User doc). Match by the
 * unique email, not `_id`: Better Auth stores `users._id` as an ObjectId
 * for 24-hex ids, so the grant-sync helpers' string-`_id` probe misses
 * in this harness (see `deleteOrphanUser.integration`). The grant
 * collection itself keys on the string `userId` and is unaffected. */
async function setSuperadminFlag(email: string, value: boolean): Promise<void> {
  await mongoose.connection
    .db!.collection('users')
    .updateOne({ email }, { $set: { isSuperadmin: value } })
}

beforeAll(async () => {
  if (!mongoReachable) return

  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'

  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  try {
    setAuthSingleton(auth)
  } catch {
    /* already set by an earlier test in the same vitest worker — fine */
  }

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  app.use('/api/me', meRouter)
  app.use('/api/orgs', orgsRouter)
  app.use('/api/workspaces', workspacesRouter)
  app.use('/api/admin/operator-tokens', adminOperatorTokensRouter)
  // Test-only stand-in for the operator run routes (follow-up slice):
  // the only route that should ACCEPT an operator token.
  app.get('/test/operator-only', requireOperatorCapability, (_req, res) => {
    res.json({ ok: true })
  })

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve())
  })
  const port = (server.address() as { port: number }).port
  baseURL = `http://localhost:${port}`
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

describe.skipIf(!mongoReachable)('operator tokens + requireOperatorCapability', () => {
  const admin = {
    email: 'op-admin@example.test',
    password: 'p@ssw0rd-op-admin',
    name: 'Op Admin',
  }
  const plain = {
    email: 'op-plain@example.test',
    password: 'p@ssw0rd-op-plain',
    name: 'Op Plain',
  }

  let adminCookie = ''
  let adminUserId = ''
  let plainCookie = ''
  let workspaceA = ''

  let operatorPlaintext = ''
  let operatorId = ''

  it('setup: superadmin user + org + workspace, and a non-superadmin user', async () => {
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(admin),
    })
    expect(signup.status).toBe(200)
    adminCookie = signup.headers.get('set-cookie')!.split(';')[0]

    const me = await fetch(`${baseURL}/api/me`, { headers: { cookie: adminCookie } })
    adminUserId = ((await me.json()) as { user: { id: string } }).user.id

    // Make them a real superadmin: a grant (the gate's source of truth,
    // keyed on the session id the gate checks) plus the user-doc flag the
    // interactive escalation check reads.
    await createGrant({ userId: adminUserId, grantedBy: 'system:bootstrap' })
    await setSuperadminFlag(admin.email, true)

    const org = await createOrgForTest({ cookie: adminCookie, userId: adminUserId, name: 'Op Co' })
    const wsA = await fetch(`${baseURL}/api/orgs/${org.orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ name: 'Workspace A' }),
    })
    expect(wsA.status).toBe(201)
    workspaceA = ((await wsA.json()) as { _id: string })._id

    const signup2 = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(plain),
    })
    expect(signup2.status).toBe(200)
    plainCookie = signup2.headers.get('set-cookie')!.split(';')[0]
  })

  it('mint requires the superadmin escalation header (403 without it)', async () => {
    const res = await fetch(`${baseURL}/api/admin/operator-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ name: 'no-header' }),
    })
    expect(res.status).toBe(403)
  })

  it('a non-superadmin cannot mint (403)', async () => {
    const res = await fetch(`${baseURL}/api/admin/operator-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: plainCookie, 'x-superadmin-mode': 'on' },
      body: JSON.stringify({ name: 'sneaky' }),
    })
    expect(res.status).toBe(403)
  })

  it('a superadmin mints an operator token (201, otto_op_ prefix, capability stamped)', async () => {
    const res = await fetch(`${baseURL}/api/admin/operator-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, 'x-superadmin-mode': 'on' },
      body: JSON.stringify({ name: 'nightly-runs', expiresInDays: 30 }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { token: { id: string; name: string; key: string } }
    expect(body.token.key).toMatch(/^otto_op_/)
    operatorPlaintext = body.token.key
    operatorId = body.token.id

    // The persisted key carries the capability marker the gate reads.
    const doc = await mongoose.connection.db!
      .collection('apikeys')
      .findOne<{ metadata?: unknown }>({ name: 'nightly-runs' })
    const meta =
      typeof doc?.metadata === 'string' ? JSON.parse(doc.metadata) : doc?.metadata
    expect((meta as { capability?: string }).capability).toBe('operator')
  })

  it('list returns the operator token (safe fields, no key)', async () => {
    const res = await fetch(`${baseURL}/api/admin/operator-tokens`, {
      headers: { cookie: adminCookie, 'x-superadmin-mode': 'on' },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tokens: Array<{ id: string; name: string | null; key?: string }> }
    const row = body.tokens.find((t) => t.id === operatorId)
    expect(row?.name).toBe('nightly-runs')
    expect(row).not.toHaveProperty('key')
  })

  // ── Gate accept path ──────────────────────────────────────────────────

  it('the operator token is ACCEPTED on the operator route (owner is a superadmin)', async () => {
    const res = await fetch(`${baseURL}/test/operator-only`, {
      headers: { Authorization: `Bearer ${operatorPlaintext}` },
    })
    expect(res.status).toBe(200)
  })

  it('a full superadmin session (+ header) is also accepted on the operator route', async () => {
    const res = await fetch(`${baseURL}/test/operator-only`, {
      headers: { cookie: adminCookie, 'x-superadmin-mode': 'on' },
    })
    expect(res.status).toBe(200)
  })

  it('a plain PAT (no operator capability) is NOT accepted on the operator route', async () => {
    const create = await fetch(`${baseURL}/api/auth/api-key/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ name: 'plain-pat', metadata: { workspaceIds: [] } }),
    })
    const plainKey = ((await create.json()) as { key: string }).key
    const res = await fetch(`${baseURL}/test/operator-only`, {
      headers: { Authorization: `Bearer ${plainKey}` },
    })
    expect(res.status).toBe(403)
  })

  // ── Confinement: denied on every OTHER gate ────────────────────────────

  it('the operator token is DENIED on a requireSuperadmin route (confinement)', async () => {
    const res = await fetch(`${baseURL}/api/admin/operator-tokens`, {
      headers: { Authorization: `Bearer ${operatorPlaintext}` },
    })
    expect(res.status).toBe(403)
  })

  it('the operator token is DENIED on a requireSession route (confinement)', async () => {
    const res = await fetch(`${baseURL}/api/me`, {
      headers: { Authorization: `Bearer ${operatorPlaintext}` },
    })
    expect(res.status).toBe(403)
  })

  it('the operator token is DENIED on a requireWorkspaceMember route (confinement)', async () => {
    // Without the workspace deny this would 200 — the owner is a member
    // of workspace A and the token carries no workspace scope.
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceA}`, {
      headers: { Authorization: `Bearer ${operatorPlaintext}` },
    })
    expect(res.status).toBe(403)
  })

  // ── Grant anchor + revoke ──────────────────────────────────────────────

  it('revoking the owner\'s superadmin grant makes the operator token inert (next request)', async () => {
    // The operator path checks only the grant (not the user-doc flag), so
    // removing the grant is enough to make the token inert.
    await deleteGrantByUserId(adminUserId)
    const res = await fetch(`${baseURL}/test/operator-only`, {
      headers: { Authorization: `Bearer ${operatorPlaintext}` },
    })
    expect(res.status).toBe(403)

    // Restore the grant so the revoke-via-route assertion below can run.
    await createGrant({ userId: adminUserId, grantedBy: 'system:bootstrap' })
    const restored = await fetch(`${baseURL}/test/operator-only`, {
      headers: { Authorization: `Bearer ${operatorPlaintext}` },
    })
    expect(restored.status).toBe(200)
  })

  it('revoke via the route removes the token (gate then rejects it)', async () => {
    const del = await fetch(`${baseURL}/api/admin/operator-tokens/${encodeURIComponent(operatorId)}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie, 'x-superadmin-mode': 'on' },
    })
    expect(del.status).toBe(204)
    const after = await fetch(`${baseURL}/test/operator-only`, {
      headers: { Authorization: `Bearer ${operatorPlaintext}` },
    })
    expect(after.status).not.toBe(200)
  })
})
