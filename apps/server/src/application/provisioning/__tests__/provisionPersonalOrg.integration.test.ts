/**
 * Integration test: provision a user's personal
 * org with its full side effect.
 *
 * This is the load-bearing test for the provisioner: it exercises the
 * session-gated `createOrganization` through a REAL Better Auth session
 * (the just-signed-up user's own cookie). It asserts the full side effect
 * (org + default workspace + owner workspace grant + unbounded entitlements
 * with no plan), idempotency, and the marketing-safe naming.
 *
 * The provisioner is driven through `POST /api/onboarding/resolve` — the
 * single onboarding entry point (ADR 0027). The old `POST /api/me/provision`
 * was retired; `/resolve` calls the same `provisionPersonalOrg`, forwarding
 * the caller's session, so this test still covers the exact thing the
 * abandoned `user.create` hook couldn't do. In the open engine `/resolve`
 * provisions the personal org and returns `{ action: 'workspace', orgId }`.
 *
 * Mirrors the phase5 / phase8 harness: skip when Mongo (dev port 27018)
 * is unreachable; isolated DB dropped around the run.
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
import meRouter from '@server/routes/me.js'
import onboardingRouter from '@server/routes/onboarding.js'
import { entitlement } from '@server/application/entitlement/index.js'
import { listWorkspacesInOrg } from '@server/domain/workspaces/workspaceRepository.js'
import { getDirectMembershipForUser } from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import { personalOrgSlug, personalOrgSlugs } from '../personalOrgIdentity.js'

const TEST_DB = 'ottotester-provision-personal-org-integration'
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
  console.warn(`[provisionPersonalOrg.integration] Mongo not reachable at ${TEST_URI} — skipping`)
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
    body: JSON.stringify({ email, password: 'p@ssw0rd-provision', name }),
  })
  expect(res.status).toBe(200)
  return res.headers.get('set-cookie')!.split(';')[0]
}

interface MeBody {
  user: { id: string; email: string; name: string }
  orgs: Array<{ _id: string; name: string; slug: string; role: string }>
  needsOnboarding: boolean
}
async function getMe(cookie: string): Promise<MeBody> {
  const res = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
  expect(res.status).toBe(200)
  return (await res.json()) as MeBody
}

/** Drive provisioning the way the onboarding gate does: `POST
 * /api/onboarding/resolve`. Resolve provisions the personal org and returns
 * `{ action: 'workspace', orgId }` (the same `provisionPersonalOrg` call the
 * retired `/me/provision` made). `action: 'recover'` is the soft-deleted-org
 * branch (no `orgId`). */
async function provision(cookie: string): Promise<{ action: string; orgId: string | null }> {
  const res = await fetch(`${baseURL}/api/onboarding/resolve`, {
    method: 'POST',
    headers: { cookie },
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { action: string; orgId?: string }
  return { action: body.action, orgId: body.orgId ?? null }
}

describe.skipIf(!mongoReachable)('provision personal org via /signup/resolve', () => {
  it('a brand-new signup gets one personal org + Default workspace + owner grant', async () => {
    const cookie = await signUp('jane.provision@example.test', 'Jane Doe')

    // Pure /me: a fresh user is org-less and the gate condition is set.
    const before = await getMe(cookie)
    expect(before.needsOnboarding).toBe(true)
    expect(before.orgs).toHaveLength(0)

    // The frontend onboarding gate calls /resolve; then /me reflects it.
    const result = await provision(cookie)
    expect(result.action).toBe('workspace')
    expect(result.orgId).toBeTruthy()
    const me = await getMe(cookie)

    expect(me.needsOnboarding).toBe(false)
    expect(me.orgs).toHaveLength(1)
    const org = me.orgs[0]
    expect(org.name).toBe("Jane Doe's Organization")
    expect(org.slug).toBe(personalOrgSlug('Jane Doe', 'jane.provision@example.test', me.user.id))
    expect(org.role).toBe('owner')

    // Default workspace + owner workspace membership exist.
    const workspaces = await listWorkspacesInOrg(org._id)
    expect(workspaces).toHaveLength(1)
    expect(workspaces[0].name).toBe('Default')
    const membership = await getDirectMembershipForUser(workspaces[0]._id, me.user.id)
    expect(membership?.role).toBe('admin')

    // The open engine imposes no caps: the entitlement port answers
    // unbounded for a self-hosted org (no plan, no billing).
    const entitlements = await entitlement().effectiveFor(org._id)
    expect(entitlements.limits.maxTestScripts).toBeNull()
    expect(entitlements.limits.maxMonthlyRuns).toBeNull()
  })

  it('is idempotent — a second resolve does not mint a second org or workspace', async () => {
    const cookie = await signUp('idem.provision@example.test', 'Idem User')
    const first = await provision(cookie)
    expect(first.action).toBe('workspace')
    const orgId = first.orgId!
    expect(orgId).toBeTruthy()

    // Second call is a no-op: same org, not re-created.
    const second = await provision(cookie)
    expect(second.action).toBe('workspace')
    expect(second.orgId).toBe(orgId)

    const me = await getMe(cookie)
    expect(me.orgs).toHaveLength(1)
    expect(me.orgs[0]._id).toBe(orgId)
    const workspaces = await listWorkspacesInOrg(orgId)
    expect(workspaces).toHaveLength(1) // no duplicate workspace
  })

  it('derives the org name from the email when the signup has no name', async () => {
    const cookie = await signUp('jane.doe@example.test', '')
    const { orgId } = await provision(cookie)
    const me = await getMe(cookie)
    // The org resolve returned is the one the user is in.
    expect(me.orgs.map((o) => o._id)).toEqual([orgId])
    expect(me.orgs[0].name).toBe("Jane Doe's Organization")
  })

  // The soft-deleted personal-org branches. The test runtime window
  // Two same-name users can share the short slug: its suffix is the first 8
  // characters of the user id, which for an ObjectId is the second it was
  // made in. The clash is set up directly here, by giving another user's org
  // this user's short slug, rather than waited for.
  describe("another user's org on this user's short slug", () => {
    const orgColl = () => mongoose.connection.db!.collection('organizations')
    const memberColl = () => mongoose.connection.db!.collection('members')

    /** Make `email`'s short slug belong to an org owned by another user.
     * Each case passes its own `name`, so cases never share a slug even
     * when they run in the same second. */
    async function clash(name: string, otherEmail: string, email: string, deletedAt?: Date) {
      const other = await signUp(otherEmail, name)
      const otherOrgId = (await provision(other)).orgId!
      const cookie = await signUp(email, name)
      const userId = (await getMe(cookie)).user.id
      const [shortSlug, fullSlug] = personalOrgSlugs(name, email, userId)
      await orgColl().updateOne(
        { _id: new mongoose.Types.ObjectId(otherOrgId) },
        { $set: { slug: shortSlug, ...(deletedAt ? { deletedAt } : {}) } },
      )
      return { cookie, userId, otherOrgId, fullSlug, shortSlug }
    }

    it('is never adopted: the user gets their own org on the full-id slug', async () => {
      const { cookie, otherOrgId, fullSlug } = await clash('Clash One', 'clash.one.a@example.test', 'clash.one.b@example.test')

      const result = await provision(cookie)

      expect(result.action).toBe('workspace')
      expect(result.orgId).not.toBe(otherOrgId)
      const me = await getMe(cookie)
      expect(me.orgs.map((o) => o._id)).toEqual([result.orgId])
      expect(me.orgs[0].slug).toBe(fullSlug)
      // The other user's workspace did not gain this user.
      const [otherWorkspace] = await listWorkspacesInOrg(otherOrgId)
      expect(await getDirectMembershipForUser(otherWorkspace!._id, me.user.id)).toBeNull()
    })

    it('is never reused when the user is only an ordinary member of it', async () => {
      const { cookie, userId, otherOrgId } = await clash('Clash Two', 'clash.two.a@example.test', 'clash.two.b@example.test')
      await memberColl().insertOne({
        organizationId: new mongoose.Types.ObjectId(otherOrgId),
        userId: new mongoose.Types.ObjectId(userId),
        role: 'member',
        createdAt: new Date(),
      })

      const result = await provision(cookie)

      expect(result.orgId).not.toBe(otherOrgId)
      const [otherWorkspace] = await listWorkspacesInOrg(otherOrgId)
      expect(await getDirectMembershipForUser(otherWorkspace!._id, userId)).toBeNull()
    })

    it('is never offered for restore when it is soft-deleted', async () => {
      const { cookie, otherOrgId } = await clash('Clash Three', 'clash.three.a@example.test', 'clash.three.b@example.test', new Date())

      const result = await provision(cookie)

      expect(result.action).toBe('workspace')
      expect(result.orgId).not.toBe(otherOrgId)
      expect(await orgColl().countDocuments({ _id: new mongoose.Types.ObjectId(otherOrgId) })).toBe(1)
    })

    it('finds the full-id org again on the next resolve', async () => {
      const { cookie } = await clash('Clash Four', 'clash.four.a@example.test', 'clash.four.b@example.test')
      const first = await provision(cookie)

      const second = await provision(cookie)

      expect(second.orgId).toBe(first.orgId)
      expect((await getMe(cookie)).orgs).toHaveLength(1)
    })

    it('offers to restore its deleted full-id org even when the short slug has since come free', async () => {
      const { cookie, otherOrgId } = await clash('Clash Five', 'clash.five.a@example.test', 'clash.five.b@example.test')
      const own = await provision(cookie)
      // The user deletes their org; the clashing org later disappears for good.
      await orgColl().updateOne({ _id: new mongoose.Types.ObjectId(own.orgId!) }, { $set: { deletedAt: new Date() } })
      await orgColl().deleteOne({ _id: new mongoose.Types.ObjectId(otherOrgId) })

      const result = await provision(cookie)

      expect(result.action).toBe('recover')
      expect(result.orgId).toBe(own.orgId)
    })
  })

  // is a positive 30 days (vitest.setup), so these exercise the recovery
  // path; window 0 is covered separately in recoveryWindowZero.integration.
  describe('soft-deleted personal org', () => {
    const orgColl = () => mongoose.connection.db!.collection('organizations')

    it('within window: resolve returns recover with the org id + purge time, no duplicate minted', async () => {
      const cookie = await signUp('within.window@example.test', 'Within Window')
      const first = await provision(cookie)
      const orgId = first.orgId!

      // Soft-delete it (deletedAt = now → inside the 30-day window).
      await orgColl().updateOne(
        { _id: new mongoose.Types.ObjectId(orgId) },
        { $set: { deletedAt: new Date() } },
      )

      const res = await fetch(`${baseURL}/api/onboarding/resolve`, {
        method: 'POST',
        headers: { cookie },
      })
      const body = (await res.json()) as {
        action: string
        orgId?: string
        recoverableUntil?: number
      }
      expect(body.action).toBe('recover')
      expect(body.orgId).toBe(orgId)
      expect(body.recoverableUntil).toBeGreaterThan(Date.now())

      // No duplicate was minted — the soft-deleted row is the only one.
      const count = await orgColl().countDocuments({
        _id: new mongoose.Types.ObjectId(orgId),
      })
      expect(count).toBe(1)
    })

    it('past window: resolve reclaims the slug (hard-deletes the expired row) and mints fresh', async () => {
      const cookie = await signUp('past.window@example.test', 'Past Window')
      const first = await provision(cookie)
      const orgId = first.orgId!

      // Soft-delete with a deletedAt older than the window, WITHOUT running
      // the sweep — the expired-but-not-purged state.
      const { RECOVERY_WINDOW_MS } = await import('@server/domain/orgs/index.js')
      await orgColl().updateOne(
        { _id: new mongoose.Types.ObjectId(orgId) },
        { $set: { deletedAt: new Date(Date.now() - RECOVERY_WINDOW_MS - 60_000) } },
      )

      const res = await fetch(`${baseURL}/api/onboarding/resolve`, {
        method: 'POST',
        headers: { cookie },
      })
      const body = (await res.json()) as { action: string; orgId?: string }
      // Fresh org minted at the reclaimed slug — not the recover dead-end.
      expect(body.action).toBe('workspace')
      expect(body.orgId).toBeTruthy()
      expect(body.orgId).not.toBe(orgId)

      // The expired row was hard-deleted, and exactly one active org remains.
      const expired = await orgColl().findOne({
        _id: new mongoose.Types.ObjectId(orgId),
      })
      expect(expired).toBeNull()
      const me = await getMe(cookie)
      expect(me.orgs).toHaveLength(1)
      expect(me.orgs[0]._id).toBe(body.orgId)
    })
  })
})
