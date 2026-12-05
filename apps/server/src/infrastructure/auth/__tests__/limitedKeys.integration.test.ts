/**
 * A limited API key stays limited above the workspace.
 *
 * Two kinds of key carry a limit: one made for some workspaces only, and an
 * operator key, made for its two run routes. The workspace gate always
 * honored both. This checks the gates that work above a workspace honor
 * them too: the organization gate, both superadmin gates, the operator
 * gate, and the auth library's own organization endpoints, which take a
 * key as a full session of its owner.
 *
 * Every key here is made through the auth library and resolved on each
 * request, as in production. Each refused caller would otherwise be
 * allowed: the key's owner is the organization's owner, and for the admin
 * gates also holds a live superadmin grant and sends the admin-mode
 * header. So a 403 here can only come from the limit. Each refusal that
 * could change something is followed by a check that nothing changed.
 *
 * Runs against the isolated Mongo on host port 27018, like the other auth
 * integration tests, and is skipped when it isn't reachable.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import {
  requireOperatorCapability,
  requireSuperadmin,
  requireSuperadminWithoutAccessLog,
  requireUnlimitedTokenForOrgAuth,
} from '@server/infrastructure/auth/middleware.js'
import { createGrant } from '@server/domain/superadminGrants/superadminGrantRepository.js'
import meRouter from '@server/routes/me.js'
import orgsRouter from '@server/routes/orgs.js'
import workspacesRouter from '@server/routes/workspaces.js'
import { createOrgForTest } from './_orgTestHelper.js'

const TEST_DB = 'ottotester-limited-keys-test'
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
    /* already set by an earlier test in the same vitest worker */
  }

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  // The same mount the server makes, ahead of the auth handler.
  app.use(['/api/auth/organization', '/api/auth/sso'], requireUnlimitedTokenForOrgAuth)
  app.all('/api/auth/*splat', toNodeHandler(auth))
  app.use('/api/me', meRouter)
  app.use('/api/orgs', orgsRouter)
  app.use('/api/workspaces', workspacesRouter)
  // One plain route behind each admin gate, so the gate alone decides.
  const ok = (_req: express.Request, res: express.Response) => { res.json({ ok: true }) }
  app.get('/gate/superadmin', requireSuperadmin, ok)
  app.get('/gate/superadmin-no-log', requireSuperadminWithoutAccessLog, ok)
  app.get('/gate/operator', requireOperatorCapability, ok)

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

describe.skipIf(!mongoReachable)('limited API keys above the workspace', () => {
  let cookie = ''
  let userId = ''
  let orgId = ''
  let workspaceA = ''
  let ownerMemberId = ''
  let limitedKey = ''
  let unrestrictedKey = ''
  let operatorKey = ''
  let emptiedKey = ''

  const bearer = (key: string, extra: Record<string, string> = {}) => ({
    'content-type': 'application/json',
    Authorization: `Bearer ${key}`,
    ...extra,
  })

  async function makeKey(name: string, metadata: Record<string, unknown>): Promise<string> {
    const res = await fetch(`${baseURL}/api/auth/api-key/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name, expiresIn: 60 * 60 * 24 * 30, metadata }),
    })
    expect(res.status).toBe(200)
    return ((await res.json()) as { key: string }).key
  }

  /** The organization as the owner sees it in a browser. */
  async function orgNow(): Promise<{ name: string; deletedAt?: string | null }> {
    const res = await fetch(`${baseURL}/api/orgs/${orgId}`, { headers: { cookie } })
    expect(res.status).toBe(200)
    return (await res.json()) as { name: string; deletedAt?: string | null }
  }

  async function ownerRole(): Promise<string | undefined> {
    const res = await fetch(`${baseURL}/api/orgs/${orgId}/members`, { headers: { cookie } })
    const body = (await res.json()) as { members?: Array<{ id: string; role: string }> }
    return body.members?.find((m) => m.id === ownerMemberId)?.role
  }

  it('setup: an org owner who is also a superadmin, and three keys', async () => {
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'limited-keys@example.test', password: 'p@ssw0rd-limited-keys', name: 'Limited Keys' }),
    })
    expect(signup.status).toBe(200)
    cookie = signup.headers.get('set-cookie')!.split(';')[0]
    const me = (await (await fetch(`${baseURL}/api/me`, { headers: { cookie } })).json()) as { user: { id: string } }
    userId = me.user.id
    orgId = (await createOrgForTest({ cookie, userId, name: 'Limited Keys Co' })).orgId

    const ws = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Workspace A' }),
    })
    expect(ws.status).toBe(201)
    workspaceA = ((await ws.json()) as { _id: string })._id

    const members = (await (await fetch(`${baseURL}/api/orgs/${orgId}/members`, { headers: { cookie } })).json()) as {
      members: Array<{ id: string; userId: string }>
    }
    ownerMemberId = members.members.find((m) => m.userId === userId)!.id

    // A live grant, and the flag the admin-mode header is read against.
    await createGrant({ userId, grantedBy: 'test' })
    await mongoose.connection.db!.collection('users').updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $set: { isSuperadmin: true } },
    )

    limitedKey = await makeKey('limited', { workspaceIds: [workspaceA] })
    unrestrictedKey = await makeKey('unrestricted', { workspaceIds: [] })
    operatorKey = await makeKey('operator', { capability: 'operator' })
    // A list with only bad entries: they are dropped, and the empty list
    // left over is still a limit, not the same as no limit.
    emptiedKey = await makeKey('emptied', { workspaceIds: [123] })
  })

  describe('a workspace-limited key', () => {
    it('still works on the workspace it is limited to', async () => {
      const res = await fetch(`${baseURL}/api/workspaces/${workspaceA}`, { headers: bearer(limitedKey) })
      expect(res.status).toBe(200)
    })

    it('is refused on an org read', async () => {
      const res = await fetch(`${baseURL}/api/orgs/${orgId}`, { headers: bearer(limitedKey) })
      expect(res.status).toBe(403)
    })

    it('is refused renaming the org, and the name is unchanged', async () => {
      const res = await fetch(`${baseURL}/api/orgs/${orgId}`, {
        method: 'PATCH',
        headers: bearer(limitedKey),
        body: JSON.stringify({ name: 'Renamed by key' }),
      })
      expect(res.status).toBe(403)
      expect((await orgNow()).name).toBe('Limited Keys Co')
    })

    it('is refused changing a member role, and the role is unchanged', async () => {
      const res = await fetch(`${baseURL}/api/orgs/${orgId}/members/${ownerMemberId}`, {
        method: 'PATCH',
        headers: bearer(limitedKey),
        body: JSON.stringify({ role: 'admin' }),
      })
      expect(res.status).toBe(403)
      expect(await ownerRole()).toBe('owner')
    })

    it('is refused deleting the org, and the org is not deleted', async () => {
      const res = await fetch(`${baseURL}/api/orgs/${orgId}`, { method: 'DELETE', headers: bearer(limitedKey) })
      expect(res.status).toBe(403)
      expect((await orgNow()).deletedAt ?? null).toBeNull()
    })

    it('is refused on the auth library’s org update, and the name is unchanged', async () => {
      const res = await fetch(`${baseURL}/api/auth/organization/update`, {
        method: 'POST',
        headers: bearer(limitedKey),
        body: JSON.stringify({ organizationId: orgId, data: { name: 'Renamed by key' } }),
      })
      expect(res.status).toBe(403)
      expect((await orgNow()).name).toBe('Limited Keys Co')
    })

    it('is refused on the auth library’s org delete, and the org is still there', async () => {
      const res = await fetch(`${baseURL}/api/auth/organization/delete`, {
        method: 'POST',
        headers: bearer(limitedKey),
        body: JSON.stringify({ organizationId: orgId }),
      })
      expect(res.status).toBe(403)
      expect((await orgNow()).name).toBe('Limited Keys Co')
    })

    it('is refused on the auth library’s sign-on setup', async () => {
      const res = await fetch(`${baseURL}/api/auth/sso/register`, {
        method: 'POST',
        headers: bearer(limitedKey),
        body: JSON.stringify({ organizationId: orgId }),
      })
      expect(res.status).toBe(403)
    })

    for (const gate of ['superadmin', 'superadmin-no-log', 'operator']) {
      it(`is refused at the ${gate} gate, with a live grant and the admin-mode header`, async () => {
        const res = await fetch(`${baseURL}/gate/${gate}`, {
          headers: bearer(limitedKey, { 'x-superadmin-mode': 'on' }),
        })
        expect(res.status).toBe(403)
        expect(((await res.json()) as { error: string }).error).toMatch(/limited to certain workspaces/)
      })
    }
  })

  describe('a key whose workspace list had only bad entries', () => {
    it('is refused on an org route, the auth library’s org endpoint and the superadmin gate', async () => {
      expect((await fetch(`${baseURL}/api/orgs/${orgId}`, { headers: bearer(emptiedKey) })).status).toBe(403)
      const res = await fetch(`${baseURL}/api/auth/organization/list-members?organizationId=${orgId}`, { headers: bearer(emptiedKey) })
      expect(res.status).toBe(403)
      const admin = await fetch(`${baseURL}/gate/superadmin`, { headers: bearer(emptiedKey, { 'x-superadmin-mode': 'on' }) })
      expect(admin.status).toBe(403)
    })
  })

  describe('an operator key', () => {
    it('is refused on an org route', async () => {
      const res = await fetch(`${baseURL}/api/orgs/${orgId}`, { headers: bearer(operatorKey) })
      expect(res.status).toBe(403)
    })

    it('is refused on the auth library’s org update, and the name is unchanged', async () => {
      const res = await fetch(`${baseURL}/api/auth/organization/update`, {
        method: 'POST',
        headers: bearer(operatorKey),
        body: JSON.stringify({ organizationId: orgId, data: { name: 'Renamed by operator key' } }),
      })
      expect(res.status).toBe(403)
      expect((await orgNow()).name).toBe('Limited Keys Co')
    })

    it('still passes its own gate', async () => {
      const res = await fetch(`${baseURL}/gate/operator`, { headers: bearer(operatorKey) })
      expect(res.status).toBe(200)
    })
  })

  describe('as today', () => {
    it('an unrestricted key reads the org and lists members on the auth library’s endpoint', async () => {
      expect((await fetch(`${baseURL}/api/orgs/${orgId}`, { headers: bearer(unrestrictedKey) })).status).toBe(200)
      const res = await fetch(`${baseURL}/api/auth/organization/list-members?organizationId=${orgId}`, {
        headers: bearer(unrestrictedKey),
      })
      expect(res.status).toBe(200)
    })

    it('an unrestricted key with the admin-mode header passes the superadmin gate', async () => {
      const res = await fetch(`${baseURL}/gate/superadmin`, {
        headers: bearer(unrestrictedKey, { 'x-superadmin-mode': 'on' }),
      })
      expect(res.status).toBe(200)
    })

    it('a browser session renames the org', async () => {
      const res = await fetch(`${baseURL}/api/orgs/${orgId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ name: 'Renamed in browser' }),
      })
      expect(res.status).toBe(200)
      expect((await orgNow()).name).toBe('Renamed in browser')
    })

    it('a browser session passes the superadmin gate with the header', async () => {
      const res = await fetch(`${baseURL}/gate/superadmin`, { headers: { cookie, 'x-superadmin-mode': 'on' } })
      expect(res.status).toBe(200)
    })
  })
})
