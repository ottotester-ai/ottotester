/**
 * Integration test for credential redaction +
 * test-data write gating.
 *
 * Builds an org with two members at different roles and exercises
 * the role × endpoint matrix on /api/test-data:
 *   - GET /:vid                       owner / admin / tester see plaintext
 *                                     reviewer sees null bearers (redacted)
 *   - PUT /:vid/credentials           owner / admin / tester allowed
 *                                     reviewer 403
 *
 * (The legacy shared-set + test-case-data write routes this matrix
 * used to cover were retired; credentials are the only
 * reviewer-gated write left on /test-data.)
 *
 * Reviewer-blocking on writes is asserted by directly mutating the
 * member record's role to 'reviewer' and re-issuing the same writes —
 * Better Auth's invitation surface doesn't have a built-in test
 * helper to set arbitrary roles without a real invite cycle.
 *
 * Mirrors the phase5* scaffolding pattern (skip when Mongo is
 * unreachable, isolated DB dropped after each run).
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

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

import { createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import meRouter from '@server/routes/me.js'
import orgsRouter from '@server/routes/orgs.js'
import workspacesRouter from '@server/routes/workspaces.js'
import testDataRouter from '@server/routes/testData.js'
import { requireWorkspaceMember } from '@server/infrastructure/auth/middleware.js'
import { asId } from '@server/domain/orgs/orgRepository.js'
import { createOrgForTest } from './_orgTestHelper.js'

const TEST_DB = 'ottotester-phase8-test'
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

beforeAll(async () => {
  if (!mongoReachable) return

  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]

  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'p').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
  // Master key for credential field encryption — needs a 32-byte
  // base64 value to satisfy the boot validator.
  process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  try {
    setAuthSingleton(auth)
  } catch {
    /* claimed by another test in this vitest process — fine */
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
  // Test-data lives under workspace scope. Mirror index.ts wiring.
  app.use(
    '/api/workspaces/:workspaceId/test-data',
    requireWorkspaceMember,
    testDataRouter,
  )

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
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

describe.skipIf(!mongoReachable)('Phase 8 — credential redaction + write gates', () => {
  let ownerCookie = ''
  let testerCookie = ''
  let orgId = ''
  let workspaceId = ''
  const variantId = 'phase8-test-variant'

  it('sets up: owner signs up, creates org+workspace, invites tester, tester accepts (setup)', async () => {
    // Owner
    const ownerSignup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'phase8-owner@example.test',
        password: 'p@ssw0rd-owner',
        name: 'Owner',
      }),
    })
    expect(ownerSignup.status).toBe(200)
    ownerCookie = ownerSignup.headers.get('set-cookie')!.split(';')[0]

    // Self-serve POST /api/orgs is gone; provisioning is admin-tier.
    // Use the test helper to set up the org via Better Auth directly.
    const ownerMe = await fetch(`${baseURL}/api/me`, { headers: { cookie: ownerCookie } })
    const ownerMeBody = (await ownerMe.json()) as { user: { id: string } }
    const ownerCreated = await createOrgForTest({
      cookie: ownerCookie,
      userId: ownerMeBody.user.id,
      name: 'Phase 8 Co',
    })
    orgId = ownerCreated.orgId

    const wsRes = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie },
      body: JSON.stringify({ name: 'Marketing' }),
    })
    workspaceId = ((await wsRes.json()) as { _id: string })._id

    // Tester (separate user). Sign up first, THEN insert a member
    // record directly — the full invite/accept cycle is tested in
    // phase5c-2; here we just need a populated tester role.
    const testerSignup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'phase8-tester@example.test',
        password: 'p@ssw0rd-tester',
        name: 'Tester',
      }),
    })
    expect(testerSignup.status).toBe(200)
    testerCookie = testerSignup.headers.get('set-cookie')!.split(';')[0]

    const testerUser = await mongoose.connection.db!
      .collection('users')
      .findOne({ email: 'phase8-tester@example.test' } as never)
    // `orgId` from Better Auth's API is a hex string, but the
    // adapter stores ObjectId in the DB. The middleware's lookup
    // uses `asId` to coerce — match that here so the inserted
    // member record can actually be found.
    await mongoose.connection.db!.collection('members').insertOne({
      _id: 'phase8-tester-member-id',
      organizationId: asId(orgId),
      userId: (testerUser as { _id: unknown })._id,
      role: 'tester',
      createdAt: new Date(),
    } as never)

    // A workspace-tier grant is required for workspace-scoped
    // access. This test predates the full-replacement model and only
    // inserted the org-tier member row; now the tester user
    // also needs an explicit WorkspaceMembership row mapping their
    // operational tier. Mirrors what the boot-backfill migration
    // does for pre-existing org members.
    // The variant whose logins are saved, in this workspace: the logins
    // routes answer 404 for a variant that isn't the workspace's.
    await mongoose.connection.db!.collection('variants').insertOne({
      _id: variantId, workspaceId, applicationId: 'phase8-app', name: 'Phase 8', baseUrl: 'https://p8.example.test',
    } as never)

    await mongoose.connection.db!.collection('workspaceMemberships').insertOne({
      _id: 'phase8-tester-ws-membership',
      workspaceId,
      subjectType: 'user',
      subjectId: String((testerUser as { _id: unknown })._id),
      role: 'tester',
      grantedBy: String((testerUser as { _id: unknown })._id),
      grantedOrigin: 'direct',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('owner can write credentials (PUT /credentials returns 200)', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}/test-data/${variantId}/credentials`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: ownerCookie },
      body: JSON.stringify([
        {
          id: 'cred-1',
          role: 'admin',
          steps: [
            {
              name: 'login',
              method: 'basic',
              username: 'alice',
              password: 'super-secret-pwd',
              token: 'tok-abc',
              totpSecret: 'totp-xyz',
            },
          ],
        },
      ]),
    })
    expect(res.status).toBe(200)
  })

  it('owner sees decrypted bearer values on GET', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}/test-data/${variantId}`, {
      headers: { cookie: ownerCookie },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      credentials: Array<{ steps: Array<{ password?: string; token?: string; totpSecret?: string }> }>
    }
    const step = body.credentials[0].steps[0]
    expect(step.password).toBe('super-secret-pwd')
    expect(step.token).toBe('tok-abc')
    expect(step.totpSecret).toBe('totp-xyz')
  })

  it('tester sees plaintext bearers on GET — full read access on test artifacts', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}/test-data/${variantId}`, {
      headers: { cookie: testerCookie },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      credentials: Array<{
        id: string
        roles: string[]
        steps: Array<{
          name: string
          username?: string
          password?: string
          token?: string
          totpSecret?: string
        }>
      }>
    }
    const cred = body.credentials[0]
    expect(cred.id).toBe('cred-1')
    // The read sends a login's roles as a list; this one was stored with
    // the old single role, which reads as a list of one.
    expect(cred.roles).toEqual(['admin'])
    expect(cred.steps[0].name).toBe('login')
    expect(cred.steps[0].username).toBe('alice')
    // Tester now sees plaintext (post-widening; locked decision §1
    // updated). Reviewer is the only redacted role.
    expect(cred.steps[0].password).toBe('super-secret-pwd')
    expect(cred.steps[0].token).toBe('tok-abc')
    expect(cred.steps[0].totpSecret).toBe('totp-xyz')
  })

  it('tester CAN write credentials (PUT /credentials → 200)', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}/test-data/${variantId}/credentials`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: testerCookie },
      body: JSON.stringify([
        {
          id: 'cred-1',
          role: 'admin',
          steps: [
            {
              name: 'login',
              method: 'basic',
              username: 'alice',
              password: 'super-secret-pwd',
              token: 'tok-abc',
              totpSecret: 'totp-xyz',
            },
          ],
        },
      ]),
    })
    expect(res.status).toBe(200)
  })

  it('reviewer (after role change) gets 403 on credential write', async () => {
    // Demote the tester member record to reviewer at the org tier
    // AND demote the workspace-tier grant in lockstep (workspace
    // authz lives in WorkspaceMembership now). Credentials
    // are the only reviewer-gated write left on /test-data after the
    // legacy shared-set + test-case-data routes were retired.
    await mongoose.connection.db!.collection('members').updateOne(
      { _id: 'phase8-tester-member-id' } as never,
      { $set: { role: 'reviewer' } },
    )
    await mongoose.connection.db!.collection('workspaceMemberships').updateOne(
      { _id: 'phase8-tester-ws-membership' } as never,
      { $set: { role: 'reviewer', updatedAt: new Date() } },
    )

    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}/test-data/${variantId}/credentials`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: testerCookie },
      body: JSON.stringify([
        { id: 'cred-r', role: 'rev', steps: [{ name: 'login', method: 'basic' }] },
      ]),
    })
    expect(res.status).toBe(403)
  })

  it('reviewer can still GET (with redacted bearers)', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}/test-data/${variantId}`, {
      headers: { cookie: testerCookie },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      credentials: Array<{ steps: Array<{ password?: string | null }> }>
    }
    expect(body.credentials[0].steps[0].password).toBeNull()
  })
})

describe.skipIf(!mongoReachable)('Phase 8 — migrateMemberRoleToTester', () => {
  it('renames legacy role:member rows to role:tester; idempotent', async () => {
    const { migrateMemberRoleToTester } = await import('@server/db/migrations/migrateMemberRoleToTester.js')

    // Seed two legacy + one already-renamed
    await mongoose.connection.db!.collection('members').insertMany([
      { _id: 'legacy-1', organizationId: 'org-x', userId: 'u-x', role: 'member', createdAt: new Date() },
      { _id: 'legacy-2', organizationId: 'org-x', userId: 'u-y', role: 'member', createdAt: new Date() },
      { _id: 'already', organizationId: 'org-x', userId: 'u-z', role: 'tester', createdAt: new Date() },
    ] as never)

    const first = await migrateMemberRoleToTester()
    expect(first.membersRenamed).toBe(2)

    const counts = await mongoose.connection.db!.collection('members').aggregate([
      { $group: { _id: '$role', n: { $sum: 1 } } },
    ]).toArray()
    const byRole = Object.fromEntries(counts.map(c => [c._id, c.n]))
    expect(byRole.member).toBeUndefined()
    expect(byRole.tester).toBeGreaterThanOrEqual(3)

    // Idempotent — second run finds nothing to do
    const second = await migrateMemberRoleToTester()
    expect(second.membersRenamed).toBe(0)
  })
})
