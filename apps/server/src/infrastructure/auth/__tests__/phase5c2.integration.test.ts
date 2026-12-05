/**
 * Integration test for recovery + invitations
 * + hard-delete cascade.
 *
 * What this catches that unit tests miss:
 *   - Recovery list returns soft-deleted items the user is eligible
 *     for (owner of org, owner+admin of workspace's parent org)
 *   - Recovering an org actually flips deletedAt back
 *   - Email-mismatch on invitation accept returns 403 with the
 *     "sign in as X" message
 *   - hardDeleteOrgCascade walks workspaces + members + scoped data
 *
 * Mirrors the phase5a/c1 scaffolding pattern.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Mock the email module before any auth/route import so the org
// plugin's sendInvitationEmail callback resolves to a no-op rather
// than trying to talk to SES.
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
import recoverRouter from '@server/routes/recover.js'
import invitationsRouter from '@server/routes/invitations.js'
import { hardDeleteOrgCascade } from '@server/domain/orgs/orgRepository.js'
import { Workspace } from '@server/db/models/Workspace.js'
import { createOrgForTest } from './_orgTestHelper.js'

const TEST_DB = 'ottotester-phase5c2-test'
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
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

beforeAll(async () => {
  if (!mongoReachable) return

  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]

  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'z').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'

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
  app.use('/api/recover', recoverRouter)
  app.use('/api/invitations', invitationsRouter)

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

describe.skipIf(!mongoReachable)('Phase 5c-2 — recovery flow', () => {
  const owner = { email: 'owner-5c2@example.test', password: 'p@ssw0rd-owner', name: 'Owner' }

  let cookie = ''
  let orgId = ''
  let workspaceId = ''

  it('signs up + creates org + workspace + soft-deletes org (setup)', async () => {
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(owner),
    })
    expect(signup.status).toBe(200)
    cookie = signup.headers.get('set-cookie')!.split(';')[0]

    // Self-serve POST /api/orgs is gone; provisioning is admin-tier.
    // Use the test helper to set up the org via Better Auth directly.
    const me = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    const meBody = (await me.json()) as { user: { id: string } }
    const created = await createOrgForTest({
      cookie,
      userId: meBody.user.id,
      name: 'Recovery Test Co',
    })
    orgId = created.orgId

    const wsRes = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Marketing' }),
    })
    expect(wsRes.status).toBe(201)
    workspaceId = ((await wsRes.json()) as { _id: string })._id

    const del = await fetch(`${baseURL}/api/orgs/${orgId}`, {
      method: 'DELETE',
      headers: { cookie },
    })
    expect(del.status).toBe(200)
  })

  it('GET /api/recover lists the soft-deleted org for the former owner', async () => {
    const res = await fetch(`${baseURL}/api/recover`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      orgs: Array<{ _id: string; name: string; recoverableUntil: number }>
      workspaces: unknown[]
    }
    expect(body.orgs.length).toBe(1)
    expect(body.orgs[0]._id).toBe(orgId)
    expect(body.orgs[0].recoverableUntil).toBeGreaterThan(Date.now())
  })

  it('POST /api/recover/orgs/:id restores the org and brings it back into /api/me', async () => {
    const recover = await fetch(`${baseURL}/api/recover/orgs/${orgId}`, {
      method: 'POST',
      headers: { cookie },
    })
    expect(recover.status).toBe(200)

    const me = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    const body = (await me.json()) as { orgs: Array<{ _id: string }> }
    expect(body.orgs.map(o => o._id)).toContain(orgId)
  })

  it('POST /api/recover/orgs/:id 403s for non-owner', async () => {
    // Sign up a second user (no membership in the test org)
    const stranger = { email: 'stranger@example.test', password: 'p@ssw0rd-stranger', name: 'Stranger' }
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(stranger),
    })
    expect(signup.status).toBe(200)
    const strangerCookie = signup.headers.get('set-cookie')!.split(';')[0]

    // Soft-delete the org again so there's something to attempt recovery on
    await fetch(`${baseURL}/api/orgs/${orgId}`, { method: 'DELETE', headers: { cookie } })

    const res = await fetch(`${baseURL}/api/recover/orgs/${orgId}`, {
      method: 'POST',
      headers: { cookie: strangerCookie },
    })
    expect(res.status).toBe(403)

    // Restore for follow-up tests
    await fetch(`${baseURL}/api/recover/orgs/${orgId}`, { method: 'POST', headers: { cookie } })
  })
})

describe.skipIf(!mongoReachable)('Phase 5c-2 — invitation accept email mismatch', () => {
  let inviterCookie = ''
  let strangerCookie = ''
  let inviterOrgId = ''
  let invitationId = ''

  it('sets up an inviter with an org and a stranger signed in', async () => {
    const inviter = { email: 'inviter@example.test', password: 'p@ssw0rd-i', name: 'Inviter' }
    const stranger = { email: 'stranger-2@example.test', password: 'p@ssw0rd-s2', name: 'Stranger2' }

    const su1 = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(inviter),
    })
    inviterCookie = su1.headers.get('set-cookie')!.split(';')[0]

    const inviterMe = await fetch(`${baseURL}/api/me`, { headers: { cookie: inviterCookie } })
    const inviterMeBody = (await inviterMe.json()) as { user: { id: string } }
    const inviterCreated = await createOrgForTest({
      cookie: inviterCookie,
      userId: inviterMeBody.user.id,
      name: 'Inviter Org',
    })
    inviterOrgId = inviterCreated.orgId

    const su2 = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(stranger),
    })
    strangerCookie = su2.headers.get('set-cookie')!.split(';')[0]
  })

  it('inviter creates an invitation for some-other-email@example.test', async () => {
    const res = await fetch(`${baseURL}/api/orgs/${inviterOrgId}/invitations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: inviterCookie },
      body: JSON.stringify({ email: 'some-other-email@example.test', role: 'member' }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { id?: string; invitationId?: string }
    invitationId = body.id ?? body.invitationId!
    expect(invitationId).toBeTruthy()
  })

  it('stranger (signed in as different email) gets 403 with friendly message on accept', async () => {
    const res = await fetch(`${baseURL}/api/invitations/${invitationId}/accept`, {
      method: 'POST',
      headers: { cookie: strangerCookie },
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/some-other-email@example\.test/i)
  })
})

describe.skipIf(!mongoReachable)('Phase 5c-2 — hard-delete cascade', () => {
  it('hardDeleteOrgCascade removes org + workspaces + members + scoped data', async () => {
    // Build an isolated tenant for the cascade test
    const cred = { email: 'cascade-victim@example.test', password: 'p@ssw0rd-c', name: 'Victim' }
    const su = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cred),
    })
    const c = su.headers.get('set-cookie')!.split(';')[0]

    const victimMe = await fetch(`${baseURL}/api/me`, { headers: { cookie: c } })
    const victimMeBody = (await victimMe.json()) as { user: { id: string } }
    const victimCreated = await createOrgForTest({
      cookie: c,
      userId: victimMeBody.user.id,
      name: 'Cascade Victim Co',
    })
    const targetOrgId = victimCreated.orgId

    await fetch(`${baseURL}/api/orgs/${targetOrgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c },
      body: JSON.stringify({ name: 'Doomed' }),
    })

    // Pre-cascade state
    const wsBefore = await Workspace.countDocuments({ orgId: targetOrgId })
    expect(wsBefore).toBe(1)
    // A late-charge lookup for the organization alone, with no workspace.
    const { CallChargeLookupOutbox } = await import('@server/db/models/CallChargeLookupOutbox.js')
    await CallChargeLookupOutbox.create({
      transport: 'call-charge-lookup', target: 'org', orgId: targetOrgId, source: 'scanner', calledAt: new Date(),
      callId: `cascade-${targetOrgId}`, agent: 'scanner', modelSpec: 'ottocloud:test/x', payload: {},
    })

    // Run the cascade directly (the cron schedule is daily; tests
    // hit the helper to avoid date arithmetic).
    const result = await hardDeleteOrgCascade(targetOrgId)
    expect(result.workspaces).toBe(1)
    expect(result.members).toBeGreaterThan(0)

    // Post-cascade state — org gone, workspace gone
    const wsAfter = await Workspace.countDocuments({ orgId: targetOrgId })
    expect(wsAfter).toBe(0)
    const orgAfter = await mongoose.connection.db!
      .collection('organizations')
      .findOne({ _id: targetOrgId } as never)
    expect(orgAfter).toBeNull()
    // Its organization-only lookup went with it, so no charge can land on
    // an organization that no longer exists.
    expect(await CallChargeLookupOutbox.countDocuments({ orgId: targetOrgId })).toBe(0)

    // Re-running is idempotent (no error, deleted counts = 0)
    const second = await hardDeleteOrgCascade(targetOrgId)
    expect(second.workspaces).toBe(0)
    expect(second.members).toBe(0)
  })
})
