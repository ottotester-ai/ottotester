/**
 * /api/admin/orgs — GET (directory) + POST (provision).
 *
 * Provisioning model: org creation is a privileged
 * superadmin action — there is no self-serve `POST /api/orgs` any
 * more, only this admin-tier endpoint. The auth middleware is stubbed
 * the same way `adminPricing.test.ts` does it (no Better Auth needed);
 * the userRepository + orgRepository + workspace listing are stubbed
 * so the route's behavior can be exercised without Mongo. Better
 * Auth's createOrganization is stubbed via a factory mock so we can
 * pin both success and error paths.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
}))

// ── User repo stub ─────────────────────────────────────────────────────

const userState = vi.hoisted(() => ({
  findUserByEmail: vi.fn(),
  findUsersByIds: vi.fn(),
}))

vi.mock('@server/infrastructure/auth/userRepository.js', () => ({
  findUserByEmail: (...args: unknown[]) => userState.findUserByEmail(...args),
  findUsersByIds: (...args: unknown[]) => userState.findUsersByIds(...args),
}))

// ── Org repo stub (asId / idToString — pure functions) ─────────────────
//
// We re-export the real helpers since they're pure string<->ObjectId
// coercion; the route's GET path also imports them. No collection
// access in the stub — that's covered by the mongoose mock below.
vi.mock('@server/domain/orgs/orgRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/orgs/orgRepository.js')
  >('@server/domain/orgs/orgRepository.js')
  return {
    asId: actual.asId,
    idToString: actual.idToString,
  }
})

// ── Workspace listing stub ─────────────────────────────────────────────

const workspaceState = vi.hoisted(() => ({
  listWorkspacesInOrgs: vi.fn(),
}))

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: (...args: unknown[]) =>
    workspaceState.listWorkspacesInOrgs(...args),
}))

// ── Better Auth stub ───────────────────────────────────────────────────

const authState = vi.hoisted(() => ({
  createOrganization: vi.fn(),
}))

vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: () => ({
    api: { createOrganization: authState.createOrganization },
  }),
}))

// ── Audit stub ─────────────────────────────────────────────────────────

const auditState = vi.hoisted(() => ({
  record: vi.fn().mockResolvedValue({}),
}))

vi.mock('@server/infrastructure/audit/repo.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/repo.js')
  >('@server/infrastructure/audit/repo.js')
  return {
    ...actual,
    auditRepo: { record: auditState.record, query: vi.fn() },
  }
})

// ── Mongoose collection stub (orgs + members readers) ──────────────────

const mongoState = vi.hoisted(() => ({
  orgsRows: [] as Array<{ _id: string; name: string; slug: string; createdAt: Date; deletedAt?: Date }>,
  membersRows: [] as Array<{ _id: string; organizationId: string; userId: string; role: string; createdAt: Date }>,
}))

function buildCursor<T>(rows: T[]) {
  return {
    sort: () => buildCursor(rows),
    toArray: async () => rows,
  }
}

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: {
      ...actual.default,
      connection: {
        db: {
          collection: (name: string) => {
            if (name === 'organizations') {
              return {
                find: () =>
                  buildCursor(
                    mongoState.orgsRows.filter((r) => r.deletedAt === undefined),
                  ),
              }
            }
            if (name === 'members') {
              return {
                find: (filter: { role?: string; organizationId?: { $in: unknown[] } }) => {
                  const rows = mongoState.membersRows.filter((m) => {
                    if (filter.role && m.role !== filter.role) return false
                    if (filter.organizationId?.$in) {
                      const set = new Set(
                        filter.organizationId.$in.map((x) => String(x)),
                      )
                      if (!set.has(m.organizationId)) return false
                    }
                    return true
                  })
                  return buildCursor(rows)
                },
              }
            }
            throw new Error(`unexpected collection ${name}`)
          },
        },
      },
    },
  }
})

const adminOrgsRouter = (await import('@server/routes/admin/orgs.js')).default

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/orgs', adminOrgsRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/admin/orgs`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

beforeEach(() => {
  mongoState.orgsRows = []
  mongoState.membersRows = []
  userState.findUserByEmail.mockReset()
  userState.findUsersByIds.mockReset()
  userState.findUsersByIds.mockResolvedValue(new Map())
  workspaceState.listWorkspacesInOrgs.mockReset()
  workspaceState.listWorkspacesInOrgs.mockResolvedValue([])
  authState.createOrganization.mockReset()
  auditState.record.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── GET ────────────────────────────────────────────────────────────────

describe('GET /api/admin/orgs', () => {
  it('returns active orgs with owner email + workspace count', async () => {
    mongoState.orgsRows = [
      { _id: 'org-a', name: 'Acme', slug: 'acme', createdAt: new Date('2026-01-01') },
      { _id: 'org-b', name: 'Beta', slug: 'beta', createdAt: new Date('2026-02-01') },
      // soft-deleted — must be filtered out
      { _id: 'org-c', name: 'Gone', slug: 'gone', createdAt: new Date('2026-03-01'), deletedAt: new Date() },
    ]
    mongoState.membersRows = [
      { _id: 'm1', organizationId: 'org-a', userId: 'u1', role: 'owner', createdAt: new Date('2026-01-01') },
      { _id: 'm2', organizationId: 'org-b', userId: 'u2', role: 'owner', createdAt: new Date('2026-02-01') },
      // a non-owner row for org-a — must be ignored by the owner lookup
      { _id: 'm3', organizationId: 'org-a', userId: 'u3', role: 'member', createdAt: new Date('2026-01-05') },
    ]
    userState.findUsersByIds.mockResolvedValueOnce(
      new Map([
        ['u1', { id: 'u1', email: 'u1@x.io' }],
        ['u2', { id: 'u2', email: 'u2@x.io' }],
      ]),
    )
    workspaceState.listWorkspacesInOrgs.mockResolvedValueOnce([
      { _id: 'w1', orgId: 'org-a' },
      { _id: 'w2', orgId: 'org-a' },
      { _id: 'w3', orgId: 'org-b' },
    ])

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        orgs: Array<{ id: string; ownerEmail?: string; workspaceCount: number }>
      }
      expect(body.orgs.map((o) => o.id)).toEqual(['org-a', 'org-b'])
      expect(body.orgs.find((o) => o.id === 'org-a')?.ownerEmail).toBe('u1@x.io')
      expect(body.orgs.find((o) => o.id === 'org-b')?.ownerEmail).toBe('u2@x.io')
      expect(body.orgs.find((o) => o.id === 'org-a')?.workspaceCount).toBe(2)
      expect(body.orgs.find((o) => o.id === 'org-b')?.workspaceCount).toBe(1)
    } finally {
      await close()
    }
  })

  it('returns an empty list when no orgs exist', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { orgs: unknown[] }
      expect(body.orgs).toEqual([])
    } finally {
      await close()
    }
  })

  it('surfaces orgs with no owner row (rare state) with ownerEmail undefined', async () => {
    // An org with members but no owner role is unusual but possible
    // (e.g. owner removed without transfer). The directory still
    // surfaces it so the superadmin can fix it.
    mongoState.orgsRows = [
      { _id: 'org-x', name: 'Orphan', slug: 'orphan', createdAt: new Date('2026-04-01') },
    ]
    mongoState.membersRows = []

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as {
        orgs: Array<{ id: string; ownerEmail?: string }>
      }
      expect(body.orgs).toHaveLength(1)
      expect(body.orgs[0]!.ownerEmail).toBeUndefined()
    } finally {
      await close()
    }
  })
})

// ── POST ───────────────────────────────────────────────────────────────

describe('POST /api/admin/orgs', () => {
  it('400s when name is missing', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerEmail: 'a@b.c' }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/name is required/i)
    } finally {
      await close()
    }
  })

  it('400s when ownerEmail is missing', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme' }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/ownerEmail is required/i)
    } finally {
      await close()
    }
  })

  it('400s when the owner email does not match any user', async () => {
    userState.findUserByEmail.mockResolvedValueOnce(null)
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', ownerEmail: 'nobody@x.io' }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/no user found/i)
      expect(authState.createOrganization).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('400s when the name produces an empty slug', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '---', ownerEmail: 'a@b.c' }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/empty slug/i)
    } finally {
      await close()
    }
  })

  it('creates the org with the designated owner and writes a success audit row', async () => {
    userState.findUserByEmail.mockResolvedValueOnce({
      id: 'u-new',
      email: 'new@x.io',
    })
    authState.createOrganization.mockResolvedValueOnce({
      id: 'org-new',
      name: 'Acme',
      slug: 'acme',
    })

    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', ownerEmail: 'new@x.io' }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { id: string; name: string }
      expect(body.id).toBe('org-new')

      // The designated user (NOT the calling superadmin sa-1) was
      // passed to createOrganization as the new org's userId.
      expect(authState.createOrganization).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { name: 'Acme', slug: 'acme', userId: 'u-new' },
        }),
      )

      // Success audit row was written with provenance metadata so an
      // investigator can later filter on admin-provisioned orgs.
      expect(auditState.record).toHaveBeenCalledWith(
        expect.objectContaining({
          result: 'success',
          actorUserId: 'sa-1',
          targetId: 'org-new',
          meta: expect.objectContaining({
            ownerUserId: 'u-new',
            ownerEmail: 'new@x.io',
            provisionedBy: 'admin',
          }),
        }),
      )
    } finally {
      await close()
    }
  })

  it('records a failure audit row and 500s when Better Auth returns no org', async () => {
    userState.findUserByEmail.mockResolvedValueOnce({
      id: 'u1',
      email: 'a@b.c',
    })
    authState.createOrganization.mockResolvedValueOnce(null as never)

    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', ownerEmail: 'a@b.c' }),
      })
      expect(res.status).toBe(500)

      expect(auditState.record).toHaveBeenCalledWith(
        expect.objectContaining({
          result: 'failure',
          failureReason: expect.stringMatching(/returned no org/i),
        }),
      )
    } finally {
      await close()
    }
  })

  it('records a failure audit row and propagates the Better Auth status when create throws', async () => {
    userState.findUserByEmail.mockResolvedValueOnce({
      id: 'u1',
      email: 'a@b.c',
    })
    // Better Auth's APIError extends Error and carries a `status`
    // sidecar — mirror that shape so the route's
    // `err instanceof Error ? err.message : String(err)` branch
    // captures the real message in the audit row.
    const apiError = new Error('Slug already taken') as Error & {
      status?: number
    }
    apiError.status = 409
    authState.createOrganization.mockRejectedValueOnce(apiError)

    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', ownerEmail: 'a@b.c' }),
      })
      expect(res.status).toBe(409)

      expect(auditState.record).toHaveBeenCalledWith(
        expect.objectContaining({
          result: 'failure',
          failureReason: expect.stringMatching(/slug already taken/i),
        }),
      )
    } finally {
      await close()
    }
  })
})
