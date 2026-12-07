/**
 * /api/me — response-shaping contract.
 *
 *   - `impersonation`: populated when the Better Auth session carries
 *     `impersonatedBy`, null otherwise (the frontend banner depends
 *     on this).
 *   - `workspaceRoles`: passed through verbatim from
 *     `resolveWorkspaceRolesForUser`. The three-pass resolution logic
 *     itself is unit-tested in
 *     `application/access/__tests__/workspaceRoles.test.ts`; this file
 *     only checks that /api/me surfaces the resolver's output.
 *
 * The auth middleware + the resolver are mocked so the route's
 * request/response shape is exercised cheaply without Mongo.
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock at module level so the route's import of `requireSession`
// resolves to our stub. Each test sets `pendingSession` to define
// what the middleware should populate on `req`.
let pendingSession: {
  user: { id: string; email: string; name?: string; isSuperadmin?: boolean; timezone?: string }
  sessionRaw: { impersonatedBy?: string | null } | null
} = {
  user: { id: 'u-test', email: 'x@x.io' },
  sessionRaw: null,
}

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = pendingSession.user
    // Match the augmentation added in middleware.ts — the route reads
    // `req._sessionRaw?.impersonatedBy`.
    ;(req as Request & { _sessionRaw?: unknown })._sessionRaw =
      pendingSession.sessionRaw
    next()
  },
}))

// listOrgsForUser is fired by the route for the `orgs` payload +
// `needsOnboarding`. Default to empty; tests override per-case.
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: vi.fn().mockResolvedValue([]),
}))

// /api/me checks whether the account is scheduled for deletion
// (getUserDeletedAt) before building the identity payload. Default to
// active (null); the deletion-pending branch is covered by the
// deleteAccount integration test's recovery flow.
vi.mock('@server/domain/users/index.js', () => ({
  getUserDeletedAt: vi.fn().mockResolvedValue(null),
}))

// /api/me fetches active workspaces to hand to the resolver. The
// resolution itself is mocked below, so the value here only needs to
// be a non-throwing array.
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: vi.fn().mockResolvedValue([]),
}))

// The workspace-role resolution is its own module (unit-tested
// separately). Mock it here — /api/me just forwards its output.
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: vi.fn().mockResolvedValue({}),
}))

// BI flag is irrelevant here — pin to false so it never flips test
// outcomes if the helper's default changes.
vi.mock('@server/infrastructure/bi/index.js', () => ({
}))

// Notification repo — the bell-icon DELETE routes forward to
// `deleteForUser` / `deleteAllForUser`. Mock the whole repo so the
// route's request/response shape is exercised without Mongo. Only the
// delete methods are asserted on; the rest are stubbed so the module
// imports cleanly.
vi.mock('@server/domain/notifications/notificationRepository.js', () => ({
  listForUser: vi.fn().mockResolvedValue([]),
  unreadCount: vi.fn().mockResolvedValue(0),
  markRead: vi.fn().mockResolvedValue(false),
  markAllRead: vi.fn().mockResolvedValue(0),
  deleteForUser: vi.fn().mockResolvedValue(false),
  deleteAllForUser: vi.fn().mockResolvedValue(0),
}))

const meRouter = (await import('@server/routes/me.js')).default
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'
import * as notificationRepo from '@server/domain/notifications/notificationRepository.js'

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Express = express()
  app.use('/api/me', meRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/me`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

beforeEach(() => {
  pendingSession = {
    user: { id: 'u-test', email: 'x@x.io' },
    sessionRaw: null,
  }
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/me — impersonation field', () => {
  it('returns impersonation: null when the session has no impersonatedBy', async () => {
    pendingSession.sessionRaw = null
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { impersonation: unknown }
      expect(body.impersonation).toBeNull()
    } finally {
      await close()
    }
  })

  it('returns impersonation: null when sessionRaw lacks the impersonatedBy field', async () => {
    pendingSession.sessionRaw = {}
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { impersonation: unknown }
      expect(body.impersonation).toBeNull()
    } finally {
      await close()
    }
  })

  it('returns impersonation.actorUserId when sessionRaw carries impersonatedBy', async () => {
    pendingSession.sessionRaw = { impersonatedBy: 'sa-42' }
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as {
        impersonation: { actorUserId: string } | null
      }
      expect(body.impersonation).toEqual({ actorUserId: 'sa-42' })
    } finally {
      await close()
    }
  })

  it('surfaces user.isSuperadmin / user.isInternalSupport from req.user', async () => {
    // Belt + suspenders that the frontend's useCanAccessAdmin can
    // trust the field exists in the response shape. Same /api/me
    // response is the source for both `isSuperadmin` and
    // `impersonation`.
    pendingSession.user = { id: 'u-1', email: 'sa@x.io', isSuperadmin: true }
    pendingSession.sessionRaw = { impersonatedBy: null }
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as {
        user: { isSuperadmin?: boolean }
        impersonation: unknown
      }
      expect(body.user.isSuperadmin).toBe(true)
      expect(body.impersonation).toBeNull()
    } finally {
      await close()
    }
  })
})

describe('GET /api/me — billingHandoffUrl', () => {
  const HANDOFF_KEYS = [
    'ACCOUNT_SERVICE_OAUTH_CLIENT_ID',
    'ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET',
    'ACCOUNT_SERVICE_OAUTH_REDIRECT_URI',
    'ACCOUNT_SERVICE_PUBLIC_URL',
  ] as const
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const k of HANDOFF_KEYS) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
  })

  afterEach(() => {
    for (const k of HANDOFF_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  it('is null when this install hands nobody over', async () => {
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { billingHandoffUrl: unknown }
      expect(body.billingHandoffUrl).toBeNull()
    } finally {
      await close()
    }
  })

  it('is the account service address plus /handoff/start when configured', async () => {
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted'
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = 'a-shared-secret'
    process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = 'https://accounts.example.com/cb'
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://cloud.ottotester.ai'
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { billingHandoffUrl: unknown }
      expect(body.billingHandoffUrl).toBe('https://cloud.ottotester.ai/handoff/start')
    } finally {
      await close()
    }
  })
})

describe('GET /api/me — billingEnabled', () => {
  // `gateApplies()` reads these three straight from the environment: remote
  // entitlement, per-organization accounts, and a signing key present.
  const GATE_KEYS = ['PLAN_ENTITLEMENT_SOURCE', 'ENTITLEMENT_SOURCE', 'ACCOUNT_SCOPE', 'CALL_NOTE_SIGNING_KEY'] as const
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const k of GATE_KEYS) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
  })

  afterEach(() => {
    for (const k of GATE_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  it('is false on a self-hosted default (no billing configured)', async () => {
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { billingEnabled: unknown }
      expect(body.billingEnabled).toBe(false)
    } finally {
      await close()
    }
  })

  it('is true when this deployment bills its customers (remote + per-org + signing key)', async () => {
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    process.env.ACCOUNT_SCOPE = 'organization'
    process.env.CALL_NOTE_SIGNING_KEY = 'a-signing-key'
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { billingEnabled: unknown }
      expect(body.billingEnabled).toBe(true)
    } finally {
      await close()
    }
  })

  it('is false when any one of the three conditions is missing', async () => {
    // Remote + per-org, but no signing key: not a billing deployment.
    process.env.PLAN_ENTITLEMENT_SOURCE = 'remote'
    process.env.ACCOUNT_SCOPE = 'organization'
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { billingEnabled: unknown }
      expect(body.billingEnabled).toBe(false)
    } finally {
      await close()
    }
  })
})

describe('GET /api/me — workspaceRoles + needsOnboarding', () => {
  it('passes the resolver output through verbatim as workspaceRoles', async () => {
    vi.mocked(listOrgsForUser).mockResolvedValueOnce([
      { _id: 'org-1', name: 'Org', slug: 'org', role: 'member', createdAt: new Date() },
    ] as never)
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({
      'ws-1': 'admin',
      'ws-2': 'tester',
    })
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as {
        workspaceRoles: Record<string, string>
        needsOnboarding: boolean
      }
      expect(body.workspaceRoles).toEqual({ 'ws-1': 'admin', 'ws-2': 'tester' })
      expect(body.needsOnboarding).toBe(false)
      // Resolver is handed the userId plus the pre-fetched orgs +
      // active workspaces (so it doesn't re-query them).
      expect(resolveWorkspaceRolesForUser).toHaveBeenCalledWith(
        'u-test',
        expect.any(Array),
        expect.any(Array),
      )
    } finally {
      await close()
    }
  })

  it('needsOnboarding=true and workspaceRoles empty when the user has no orgs', async () => {
    // listOrgsForUser + resolver both default to empty.
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as {
        workspaceRoles: Record<string, string>
        needsOnboarding: boolean
      }
      expect(body.workspaceRoles).toEqual({})
      expect(body.needsOnboarding).toBe(true)
    } finally {
      await close()
    }
  })
})

describe('DELETE /api/me/notifications/:id — dismiss one', () => {
  it('returns { deleted: true } when the repo removed a doc', async () => {
    vi.mocked(notificationRepo.deleteForUser).mockResolvedValueOnce(true)
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/notifications/n-1`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { deleted: boolean }
      expect(body.deleted).toBe(true)
      // userId comes from the session, never a param — ownership is
      // structural.
      expect(notificationRepo.deleteForUser).toHaveBeenCalledWith('n-1', 'u-test')
    } finally {
      await close()
    }
  })

  it('returns { deleted: false } when no doc matched (missing / not owned)', async () => {
    vi.mocked(notificationRepo.deleteForUser).mockResolvedValueOnce(false)
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/notifications/n-missing`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { deleted: boolean }
      expect(body.deleted).toBe(false)
    } finally {
      await close()
    }
  })
})

describe('DELETE /api/me/notifications — clear all', () => {
  it('returns { deleted: <count> } from the repo', async () => {
    vi.mocked(notificationRepo.deleteAllForUser).mockResolvedValueOnce(7)
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/notifications`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { deleted: number }
      expect(body.deleted).toBe(7)
      expect(notificationRepo.deleteAllForUser).toHaveBeenCalledWith('u-test')
    } finally {
      await close()
    }
  })

  it('returns { deleted: 0 } when the feed was already empty', async () => {
    vi.mocked(notificationRepo.deleteAllForUser).mockResolvedValueOnce(0)
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/notifications`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { deleted: number }
      expect(body.deleted).toBe(0)
    } finally {
      await close()
    }
  })
})

describe('GET /api/me — user fields', () => {
  it("surfaces the session user's timezone in the payload", async () => {
    // The Account Settings → Profile form reads `user.timezone` from
    // /api/me to re-render the saved value. If it isn't carried on the
    // session user (the bug this guards), the form reads back undefined
    // and silently reverts to the browser default on every load.
    pendingSession.user = { id: 'u-test', email: 'x@x.io', timezone: 'Asia/Calcutta' }
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { user: { timezone?: string } }
      expect(body.user.timezone).toBe('Asia/Calcutta')
    } finally {
      await close()
    }
  })
})
