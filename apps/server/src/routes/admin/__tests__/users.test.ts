/**
 * /api/admin/users — list, detail.
 *
 * Mirrors the stub pattern from `superadminGrants.test.ts` and
 * `adminOrgs.test.ts`: the auth middleware is stubbed (no Better
 * Auth needed), the domain users repo is stubbed (in-memory map),
 * and the audit repo is stubbed so we can assert the
 * audit-on-read contract.
 *
 * Covers (the load-bearing invariants per the issue's "Verification"
 * section):
 *   • List filter coverage — each filter primitive narrows correctly
 *     (search, orphan, signedInBefore, signedInAfter, provider,
 *     orgId).
 *   • Audit-on-read — both endpoints record an audit row before
 *     returning. Even no-result list reads audit.
 *   • Cross-org isolation does NOT apply — the list returns users
 *     from every org by design.
 *   • Detail membership-graph completeness — N+M memberships all
 *     surface.
 *   • Pagination — limit + offset work and `rows.length < limit`
 *     signals end-of-feed.
 *   • Detail 404 does NOT audit (a 404 is an idle URL poke, not an
 *     inspect-before-act event).
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────
const actorId = { value: 'sa-1', email: 'sa@x.io' }

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: actorId.value, email: actorId.email, isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: actorId.value, email: actorId.email, isSuperadmin: true }
    next()
  },
}))

// ── Domain users repo stub ────────────────────────────────────────────

interface FakeRow {
  id: string
  email: string
  name?: string
  lastSignInAt: string | null
  providers: string[]
  isOrphan: boolean
  primaryOrg: { id: string; name: string } | null
  orgMembershipCount: number
  createdAt?: string
  emailVerified?: boolean
}

interface FakeDetail {
  id: string
  email: string
  name?: string
  lastSignInAt: string | null
  providers: string[]
  suspended: boolean
  isSuperadmin: boolean
  orgs: Array<{ orgId: string; orgName: string; role: string }>
  workspaces: Array<{
    workspaceId: string
    workspaceName: string
    orgId: string
    orgName: string
    role: string
    grantedOrigin: 'direct' | 'team'
  }>
}

// Real error classes — the route catches `err instanceof X`, so the
// mock must export constructable classes (not undefined) AND throw the
// SAME classes the route imports from this module.
class UserNotFoundError extends Error {}
class UserNotOrphanError extends Error {}
class UserIsSuperadminError extends Error {}

const usersState = vi.hoisted(() => ({
  /** Master row set the stubs filter against. */
  rows: [] as Array<FakeRow & { orgIds: string[]; workspaceIds: string[]; sessions: Date[] }>,
  details: new Map<string, FakeDetail>(),
  listUsers: vi.fn(),
  getUserDetail: vi.fn(),
  deleteOrphanUser: vi.fn(),
}))

vi.mock('@server/domain/users/index.js', () => ({
  listUsers: (...args: unknown[]) => usersState.listUsers(...args),
  getUserDetail: (...args: unknown[]) => usersState.getUserDetail(...args),
  deleteOrphanUser: (...args: unknown[]) => usersState.deleteOrphanUser(...args),
  UserNotFoundError,
  UserNotOrphanError,
  UserIsSuperadminError,
}))

// ── Audit stub ─────────────────────────────────────────────────────────

const auditState = vi.hoisted(() => ({
  records: [] as Array<{ action: string; result: string; meta?: unknown; after?: unknown; targetId?: string }>,
  record: vi.fn(),
}))

vi.mock('@server/infrastructure/audit/repo.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/repo.js')
  >('@server/infrastructure/audit/repo.js')
  return {
    ...actual,
    auditRepo: {
      record: auditState.record,
      query: vi.fn(),
      count: vi.fn(),
    },
  }
})

// ── Server ─────────────────────────────────────────────────────────────

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const usersRouter = (await import('../users.js')).default
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/users', usersRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/admin/users`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

let server: { url: string; close: () => Promise<void> }

beforeEach(async () => {
  actorId.value = 'sa-1'
  actorId.email = 'sa@x.io'
  usersState.rows = []
  usersState.details.clear()
  auditState.records = []
  auditState.record.mockReset()
  auditState.record.mockImplementation(
    async (event: { action: string; result: string; meta?: unknown; after?: unknown; targetId?: string }) => {
      auditState.records.push({
        action: event.action,
        result: event.result,
        meta: event.meta,
        after: event.after,
        targetId: event.targetId,
      })
      return { _id: 'audit-1', ...event }
    },
  )

  // ── Default in-memory implementations of the domain repo ────────
  usersState.listUsers.mockImplementation(
    async (
      filter: {
        search?: string
        orgId?: string
        workspaceId?: string
        role?: string
        signedInBefore?: Date
        signedInAfter?: Date
        provider?: string
        orphan?: boolean
        signedIn?: boolean
      },
      options: { limit?: number; offset?: number } = {},
    ) => {
      let rows = [...usersState.rows]
      if (filter.search) {
        const s = filter.search.toLowerCase()
        rows = rows.filter(
          (r) =>
            r.email.toLowerCase().includes(s) ||
            (r.name?.toLowerCase().includes(s) ?? false),
        )
      }
      if (filter.orgId !== undefined) {
        rows = rows.filter((r) => r.orgIds.includes(filter.orgId!))
      }
      if (filter.workspaceId !== undefined) {
        rows = rows.filter((r) => r.workspaceIds.includes(filter.workspaceId!))
      }
      if (filter.provider !== undefined) {
        rows = rows.filter((r) => r.providers.includes(filter.provider!))
      }
      if (filter.orphan === true) {
        rows = rows.filter((r) => r.isOrphan)
      }
      if (filter.orphan === false) {
        rows = rows.filter((r) => !r.isOrphan)
      }
      if (filter.signedInBefore !== undefined) {
        rows = rows.filter((r) => {
          if (r.sessions.length === 0) return false
          const last = r.sessions.reduce((a, b) => (a > b ? a : b))
          return last < filter.signedInBefore!
        })
      }
      if (filter.signedInAfter !== undefined) {
        rows = rows.filter((r) => {
          if (r.sessions.length === 0) return false
          const last = r.sessions.reduce((a, b) => (a > b ? a : b))
          return last >= filter.signedInAfter!
        })
      }
      if (filter.signedIn === true) {
        rows = rows.filter((r) => r.sessions.length > 0)
      }
      if (filter.signedIn === false) {
        rows = rows.filter((r) => r.sessions.length === 0)
      }
      const limit = Math.max(1, Math.min(options.limit ?? 100, 1000))
      const offset = Math.max(0, options.offset ?? 0)
      const page = rows.slice(offset, offset + limit)
      return {
        rows: page.map(
          ({ orgIds: _o, workspaceIds: _w, sessions: _s, ...visible }) => visible,
        ),
        limit,
        offset,
      }
    },
  )

  usersState.getUserDetail.mockImplementation(async (userId: string) => {
    return usersState.details.get(userId) ?? null
  })

  // Default delete impl — happy path. Individual tests override to
  // exercise the race-window typed-error translation.
  usersState.deleteOrphanUser.mockReset()
  usersState.deleteOrphanUser.mockImplementation(async (userId: string) => ({
    before: { email: `${userId}@x.io`, providers: ['credential'] },
    deletedCounts: { sessions: 1, accounts: 1, apiKeys: 0, notificationPreferences: 0, user: 1 },
  }))

  server = await startServer()
})

afterEach(async () => {
  await server.close()
})

// ── Test data factory ────────────────────────────────────────────────

function seedUser(overrides: Partial<FakeRow & { orgIds: string[]; workspaceIds: string[]; sessions: Date[] }>): void {
  const row = {
    id: overrides.id ?? `u-${usersState.rows.length + 1}`,
    email: overrides.email ?? 'user@example.com',
    name: overrides.name,
    lastSignInAt: overrides.lastSignInAt ?? null,
    providers: overrides.providers ?? ['credential'],
    isOrphan: overrides.isOrphan ?? false,
    primaryOrg: overrides.primaryOrg ?? null,
    orgMembershipCount: overrides.orgMembershipCount ?? 0,
    createdAt: overrides.createdAt,
    emailVerified: overrides.emailVerified,
    orgIds: overrides.orgIds ?? [],
    workspaceIds: overrides.workspaceIds ?? [],
    sessions: overrides.sessions ?? [],
  }
  usersState.rows.push(row)
}

// ── GET / — list ─────────────────────────────────────────────────────

describe('GET /api/admin/users — filter coverage', () => {
  it('search narrows by email AND name (case-insensitive substring)', async () => {
    seedUser({ id: 'u-1', email: 'alice@org1.io', name: 'Alice' })
    seedUser({ id: 'u-2', email: 'bob@org2.io', name: 'Robert Smith' })
    seedUser({ id: 'u-3', email: 'carol@org1.io', name: 'Carol' })

    const r = await fetch(`${server.url}?search=ali`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id)).toEqual(['u-1'])
  })

  it('orphan=true returns only users with zero org memberships', async () => {
    seedUser({ id: 'u-1', email: 'a@x.io', orgIds: ['o-1'], isOrphan: false, orgMembershipCount: 1 })
    seedUser({ id: 'u-2', email: 'b@x.io', orgIds: [], isOrphan: true, orgMembershipCount: 0 })
    seedUser({ id: 'u-3', email: 'c@x.io', orgIds: [], isOrphan: true, orgMembershipCount: 0 })

    const r = await fetch(`${server.url}?orphan=true`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string; isOrphan: boolean }> }
    expect(body.rows.map((u) => u.id).sort()).toEqual(['u-2', 'u-3'])
    expect(body.rows.every((r) => r.isOrphan)).toBe(true)
  })

  it('signedInBefore excludes users with a recent sign-in', async () => {
    seedUser({
      id: 'u-1',
      email: 'recent@x.io',
      sessions: [new Date('2026-05-29T00:00:00Z')],
    })
    seedUser({
      id: 'u-2',
      email: 'old@x.io',
      sessions: [new Date('2025-01-01T00:00:00Z')],
    })
    seedUser({ id: 'u-3', email: 'never@x.io', sessions: [] })

    const r = await fetch(`${server.url}?signedInBefore=2026-01-01T00:00:00Z`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id)).toEqual(['u-2'])
  })

  it('signedInAfter excludes users with no recent sign-in', async () => {
    seedUser({
      id: 'u-1',
      email: 'recent@x.io',
      sessions: [new Date('2026-05-29T00:00:00Z')],
    })
    seedUser({
      id: 'u-2',
      email: 'old@x.io',
      sessions: [new Date('2025-01-01T00:00:00Z')],
    })

    const r = await fetch(`${server.url}?signedInAfter=2026-01-01T00:00:00Z`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id)).toEqual(['u-1'])
  })

  it('provider=google returns only users with a google account row', async () => {
    seedUser({ id: 'u-1', email: 'em@x.io', providers: ['credential'] })
    seedUser({ id: 'u-2', email: 'gh@x.io', providers: ['google'] })
    seedUser({ id: 'u-3', email: 'both@x.io', providers: ['credential', 'google'] })

    const r = await fetch(`${server.url}?provider=google`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id).sort()).toEqual(['u-2', 'u-3'])
  })

  it('orgId narrows to members of that org regardless of which other orgs they belong to', async () => {
    seedUser({ id: 'u-1', email: 'a@x.io', orgIds: ['org-A'] })
    seedUser({ id: 'u-2', email: 'b@x.io', orgIds: ['org-B'] })
    seedUser({ id: 'u-3', email: 'c@x.io', orgIds: ['org-A', 'org-B'] })

    const r = await fetch(`${server.url}?orgId=org-A`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id).sort()).toEqual(['u-1', 'u-3'])
  })

  it('cross-org isolation does NOT apply — listing returns users from every org', async () => {
    seedUser({ id: 'u-1', email: 'a@x.io', orgIds: ['org-A'] })
    seedUser({ id: 'u-2', email: 'b@x.io', orgIds: ['org-B'] })

    const r = await fetch(server.url)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id).sort()).toEqual(['u-1', 'u-2'])
  })

  it('400 on malformed signedInBefore (non-ISO date)', async () => {
    const r = await fetch(`${server.url}?signedInBefore=not-a-date`)
    expect(r.status).toBe(400)
  })

  it('400 on non-boolean orphan value', async () => {
    const r = await fetch(`${server.url}?orphan=maybe`)
    expect(r.status).toBe(400)
  })

  it('signedIn=false returns only users with zero sessions ("Never signed in" preset)', async () => {
    seedUser({
      id: 'u-recent',
      email: 'recent@x.io',
      sessions: [new Date('2026-05-20T00:00:00Z')],
    })
    seedUser({ id: 'u-never', email: 'never@x.io', sessions: [] })
    seedUser({ id: 'u-never2', email: 'never2@x.io', sessions: [] })
    const r = await fetch(`${server.url}?signedIn=false`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id).sort()).toEqual(['u-never', 'u-never2'])
  })

  it('signedIn=true returns only users with at least one session', async () => {
    seedUser({
      id: 'u-active',
      email: 'a@x.io',
      sessions: [new Date('2026-05-01T00:00:00Z')],
    })
    seedUser({ id: 'u-never', email: 'never@x.io', sessions: [] })
    const r = await fetch(`${server.url}?signedIn=true`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { rows: Array<{ id: string }> }
    expect(body.rows.map((u) => u.id)).toEqual(['u-active'])
  })
})

describe('GET /api/admin/users — pagination', () => {
  it('limit + offset advance through a large list without dropping rows', async () => {
    for (let i = 0; i < 250; i++) {
      seedUser({ id: `u-${i}`, email: `u${i}@x.io` })
    }
    const seenIds = new Set<string>()
    for (let offset = 0; offset < 300; offset += 100) {
      const r = await fetch(`${server.url}?limit=100&offset=${offset}`)
      expect(r.status).toBe(200)
      const body = (await r.json()) as { rows: Array<{ id: string }>; limit: number; offset: number }
      expect(body.limit).toBe(100)
      expect(body.offset).toBe(offset)
      for (const row of body.rows) seenIds.add(row.id)
    }
    expect(seenIds.size).toBe(250)
  })

  it('rows.length < limit signals end-of-feed', async () => {
    for (let i = 0; i < 5; i++) seedUser({ id: `u-${i}`, email: `u${i}@x.io` })
    const r = await fetch(`${server.url}?limit=100`)
    const body = (await r.json()) as { rows: Array<unknown>; limit: number }
    expect(body.rows.length).toBe(5)
    expect(body.rows.length < body.limit).toBe(true)
  })

  it('clamps limit at 1000 instead of 400-ing on an over-spec request', async () => {
    seedUser({ id: 'u-1', email: 'a@x.io' })
    const r = await fetch(`${server.url}?limit=99999`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { limit: number }
    expect(body.limit).toBe(1000)
  })
})

describe('GET /api/admin/users — audit-on-read', () => {
  it('records `user.list_viewed` with filter shape in meta BEFORE returning', async () => {
    seedUser({ id: 'u-1', email: 'a@x.io' })
    const r = await fetch(`${server.url}?search=a&orphan=false`)
    expect(r.status).toBe(200)
    // Audit row written.
    expect(auditState.records).toHaveLength(1)
    const row = auditState.records[0]
    expect(row?.action).toBe('user.list_viewed')
    expect(row?.result).toBe('success')
    expect(row?.targetId).toBe('list')
    // Meta carries the resolved filter for the investigator's
    // "what was being looked for at this list view."
    expect(row?.meta).toMatchObject({
      filter: { search: 'a', orphan: false },
      limit: 100,
      offset: 0,
    })
    // After-snapshot records the row count.
    expect(row?.after).toMatchObject({ rowCount: 1 })
  })

  it('records `user.list_viewed` even when the result set is empty', async () => {
    const r = await fetch(`${server.url}?search=ghostly`)
    expect(r.status).toBe(200)
    expect(auditState.records).toHaveLength(1)
    expect(auditState.records[0]?.action).toBe('user.list_viewed')
    expect(auditState.records[0]?.after).toMatchObject({ rowCount: 0 })
  })

  it('records `user.list_viewed` once per request — no recursion', async () => {
    seedUser({ id: 'u-1', email: 'a@x.io' })
    await fetch(server.url)
    await fetch(server.url)
    expect(auditState.records).toHaveLength(2)
    // Both rows are list_viewed; nothing else recursed into the
    // collection.
    for (const row of auditState.records) {
      expect(row.action).toBe('user.list_viewed')
    }
  })
})

// ── GET /:userId — detail ────────────────────────────────────────────

describe('GET /api/admin/users/:userId — detail', () => {
  it('returns the full membership graph (N orgs + M workspaces)', async () => {
    usersState.details.set('u-7', {
      id: 'u-7',
      email: 'jane@x.io',
      name: 'Jane',
      lastSignInAt: '2026-05-01T00:00:00Z',
      providers: ['credential', 'google'],
      suspended: false,
      isSuperadmin: false,
      orgs: [
        { orgId: 'org-A', orgName: 'Acme', role: 'owner' },
        { orgId: 'org-B', orgName: 'Beta', role: 'member' },
        { orgId: 'org-C', orgName: 'Gamma', role: 'admin' },
      ],
      workspaces: [
        {
          workspaceId: 'ws-1',
          workspaceName: 'Engineering',
          orgId: 'org-A',
          orgName: 'Acme',
          role: 'admin',
          grantedOrigin: 'direct',
        },
        {
          workspaceId: 'ws-2',
          workspaceName: 'QA',
          orgId: 'org-A',
          orgName: 'Acme',
          role: 'member',
          grantedOrigin: 'direct',
        },
      ],
    })
    const r = await fetch(`${server.url}/u-7`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { user: { orgs: unknown[]; workspaces: unknown[] } }
    expect(body.user.orgs).toHaveLength(3)
    expect(body.user.workspaces).toHaveLength(2)
  })

  it('returns suspended=false for every user in v1 (Tier-2 placeholder)', async () => {
    usersState.details.set('u-7', {
      id: 'u-7',
      email: 'jane@x.io',
      lastSignInAt: null,
      providers: [],
      suspended: false,
      isSuperadmin: false,
      orgs: [],
      workspaces: [],
    })
    const r = await fetch(`${server.url}/u-7`)
    const body = (await r.json()) as { user: { suspended: boolean } }
    expect(body.user.suspended).toBe(false)
  })

  it('records `user.detail_viewed` BEFORE returning with target = user id', async () => {
    usersState.details.set('u-7', {
      id: 'u-7',
      email: 'jane@x.io',
      lastSignInAt: null,
      providers: [],
      suspended: false,
      isSuperadmin: false,
      orgs: [
        { orgId: 'org-A', orgName: 'Acme', role: 'owner' },
      ],
      workspaces: [],
    })
    const r = await fetch(`${server.url}/u-7`)
    expect(r.status).toBe(200)
    expect(auditState.records).toHaveLength(1)
    const row = auditState.records[0]
    expect(row?.action).toBe('user.detail_viewed')
    expect(row?.targetId).toBe('u-7')
    expect(row?.result).toBe('success')
    expect(row?.after).toMatchObject({ orgCount: 1, workspaceCount: 0 })
  })

  it('404 does NOT write an audit row (idle URL poke != inspect-before-act)', async () => {
    const r = await fetch(`${server.url}/u-ghost`)
    expect(r.status).toBe(404)
    expect(auditState.records).toHaveLength(0)
  })
})

// ── DELETE /:userId — hard-delete an orphan ──────────────────────────
//
// The route runs `deleteOrphanUser` (the authority) OUTSIDE the audit
// wrapper, so EVERY refusal — whether the typed error or the self-delete
// guard — returns before any audit row is written. These tests pin that:
// refusals call deleteOrphanUser at most once and leave the audit log
// empty; only a completed delete writes `user.deleted`.

describe('DELETE /api/admin/users/:userId — orphan delete', () => {
  it('deletes an orphan → 204 + a self-contained `user.deleted` audit row from the delete-time snapshot', async () => {
    const r = await fetch(`${server.url}/u-orphan`, { method: 'DELETE' })
    expect(r.status).toBe(204)
    // Domain delete was invoked with the target id.
    expect(usersState.deleteOrphanUser).toHaveBeenCalledWith('u-orphan')
    // One success audit row, self-contained (email from the delete-time
    // snapshot, not a pre-flight read), with the per-collection counts
    // in after.
    expect(auditState.records).toHaveLength(1)
    const row = auditState.records[0]
    expect(row?.action).toBe('user.deleted')
    expect(row?.result).toBe('success')
    expect(row?.targetId).toBe('u-orphan')
    expect(row?.meta).toMatchObject({ orphan: true, email: 'u-orphan@x.io' })
    expect(row?.after).toMatchObject({ deletedCounts: { user: 1 } })
  })

  it('refuses a user with org memberships → 409, NO audit row', async () => {
    usersState.deleteOrphanUser.mockImplementationOnce(async () => {
      throw new UserNotOrphanError('still a member')
    })
    const r = await fetch(`${server.url}/u-member`, { method: 'DELETE' })
    expect(r.status).toBe(409)
    expect(auditState.records).toHaveLength(0)
  })

  it('refuses a superadmin → 409, NO audit row', async () => {
    usersState.deleteOrphanUser.mockImplementationOnce(async () => {
      throw new UserIsSuperadminError('holds a grant')
    })
    const r = await fetch(`${server.url}/u-sa`, { method: 'DELETE' })
    expect(r.status).toBe(409)
    expect(auditState.records).toHaveLength(0)
  })

  it('refuses self-delete → 403, no delete call, NO audit row', async () => {
    // actorId.value is 'sa-1' (the stubbed caller).
    const r = await fetch(`${server.url}/sa-1`, { method: 'DELETE' })
    expect(r.status).toBe(403)
    expect(usersState.deleteOrphanUser).not.toHaveBeenCalled()
    expect(auditState.records).toHaveLength(0)
  })

  it('404 for an unknown user → NO audit row', async () => {
    usersState.deleteOrphanUser.mockImplementationOnce(async () => {
      throw new UserNotFoundError('gone')
    })
    const r = await fetch(`${server.url}/u-ghost`, { method: 'DELETE' })
    expect(r.status).toBe(404)
    expect(auditState.records).toHaveLength(0)
  })
})
