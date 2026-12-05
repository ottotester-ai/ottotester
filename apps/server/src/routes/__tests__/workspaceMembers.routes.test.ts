/**
 * GET /api/workspaces/:workspaceId/members — the display-enrichment
 * contract.
 *
 * The rows this endpoint returns carry ids only. Everything a user
 * reads on the Members screen comes from the two sidecar maps added
 * here, so these tests pin the response SHAPE (`memberships`, `users`,
 * `teams`) as much as the values: the frontend destructures those
 * exact keys, and a silent rename would blank the table.
 *
 * The fail-soft cases matter more than the happy path. Display
 * enrichment is best-effort by contract — a deleted account or a
 * degraded lookup must cost the admin a name, never the table.
 *
 * `workspaces.test.ts` covers the `/me` + `/` membership-filtering
 * contract; this file is the member-management surface, matching the
 * per-surface split already used by `teams.routes.test.ts`.
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  listMembershipsForWorkspace: vi.fn(),
  listTeamsInOrg: vi.fn(),
  resolveUsersByIds: vi.fn(),
  role: 'admin' as string,
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u-actor', email: 'actor@x.io' } as never
    next()
  },
  requireWorkspaceMember: (_req: Request, _res: Response, next: NextFunction) => next(),
  requireWorkspaceContext: (req: Request, _res: Response, next: NextFunction) => {
    const raw = req.params.workspaceId
    const workspaceId = Array.isArray(raw) ? raw[0] : (raw ?? 'ws-1')
    ;(req as unknown as { workspace: { _id: string; orgId: string } }).workspace = {
      _id: workspaceId,
      orgId: 'org-1',
    }
    ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
    ;(req as unknown as { role: string }).role = hoisted.role
    next()
  },
  requireWorkspacePermission: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))

vi.mock('@server/domain/workspaces/memberships/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listMembershipsForWorkspace: (...args: unknown[]) => hoisted.listMembershipsForWorkspace(...args),
}))

vi.mock('@server/domain/teams/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listTeamsInOrg: (...args: unknown[]) => hoisted.listTeamsInOrg(...args),
}))

vi.mock('@server/infrastructure/users/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveUsersByIds: (...args: unknown[]) => hoisted.resolveUsersByIds(...args),
}))

const workspacesRouter = (await import('@server/routes/workspaces.js')).default

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Express = express()
  app.use(express.json())
  app.use('/api/workspaces', workspacesRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/workspaces`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

/** The response shape under test. Declared rather than inferred so
 * tsc checks these assertions too — `res.json()` is `unknown`, and an
 * untyped body would let a renamed key pass the type check and fail
 * only at runtime. */
interface MembersBody {
  memberships: Array<Record<string, unknown>>
  users: Record<string, { name?: string; email?: string } | undefined>
  teams: Record<string, { name: string } | undefined>
}

const userRow = {
  _id: 'm-1',
  workspaceId: 'ws-1',
  subjectType: 'user',
  subjectId: 'u-subject',
  role: 'admin',
  grantedBy: 'u-grantor',
  grantedOrigin: 'direct',
}

const teamRow = {
  _id: 'm-2',
  workspaceId: 'ws-1',
  subjectType: 'team',
  subjectId: 't-1',
  role: 'tester',
  grantedBy: 'u-grantor',
  grantedOrigin: 'direct',
}

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.role = 'admin'
  hoisted.listMembershipsForWorkspace.mockResolvedValue([])
  hoisted.listTeamsInOrg.mockResolvedValue([])
  hoisted.resolveUsersByIds.mockResolvedValue({})
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/workspaces/:workspaceId/members', () => {
  it('returns the wrapper shape the frontend destructures', async () => {
    hoisted.listMembershipsForWorkspace.mockResolvedValueOnce([userRow])
    hoisted.resolveUsersByIds.mockResolvedValueOnce({
      'u-subject': { name: 'Ada Lovelace', email: 'ada@x.io' },
      'u-grantor': { name: 'Grace Hopper', email: 'grace@x.io' },
    })
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/ws-1/members`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as MembersBody
      // These three keys are the wire contract — renaming any of them
      // silently empties the Members table.
      expect(Object.keys(body).sort()).toEqual(['memberships', 'teams', 'users'])
      expect(body.memberships).toHaveLength(1)
      expect(body.users['u-subject']).toEqual({ name: 'Ada Lovelace', email: 'ada@x.io' })
      expect(body.users['u-grantor']).toEqual({ name: 'Grace Hopper', email: 'grace@x.io' })
    } finally {
      await close()
    }
  })

  it('asks for both the user subjects and every grantor', async () => {
    hoisted.listMembershipsForWorkspace.mockResolvedValueOnce([userRow, teamRow])
    const { url, close } = await startServer()
    try {
      await fetch(`${url}/ws-1/members`)
      const requested = hoisted.resolveUsersByIds.mock.calls[0]?.[0] as string[]
      // The team row's subjectId is a teamId, not a userId — looking
      // it up in the users collection would be meaningless.
      expect(requested).toContain('u-subject')
      expect(requested).toContain('u-grantor')
      expect(requested).not.toContain('t-1')
    } finally {
      await close()
    }
  })

  it('names team subjects from the org team list', async () => {
    hoisted.listMembershipsForWorkspace.mockResolvedValueOnce([teamRow])
    hoisted.listTeamsInOrg.mockResolvedValueOnce([
      { _id: 't-1', orgId: 'org-1', name: 'Platform' },
      { _id: 't-2', orgId: 'org-1', name: 'Unrelated' },
    ])
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/ws-1/members`)
      const body = (await res.json()) as MembersBody
      expect(hoisted.listTeamsInOrg).toHaveBeenCalledWith('org-1')
      expect(body.teams['t-1']).toEqual({ name: 'Platform' })
    } finally {
      await close()
    }
  })

  it('names only the teams holding a grant here, not the org roster', async () => {
    // The read gate admits a workspace Admin who may hold no org-tier
    // role, so returning every team in the org would disclose the names
    // of teams with no connection to this workspace.
    hoisted.listMembershipsForWorkspace.mockResolvedValueOnce([teamRow])
    hoisted.listTeamsInOrg.mockResolvedValueOnce([
      { _id: 't-1', orgId: 'org-1', name: 'Platform' },
      { _id: 't-2', orgId: 'org-1', name: 'Payroll' },
      { _id: 't-3', orgId: 'org-1', name: 'Executive Comp' },
    ])
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/ws-1/members`)
      const body = (await res.json()) as MembersBody
      expect(Object.keys(body.teams)).toEqual(['t-1'])
      expect(body.teams['t-2']).toBeUndefined()
      expect(body.teams['t-3']).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('skips the team lookup entirely when no team holds a grant', async () => {
    hoisted.listMembershipsForWorkspace.mockResolvedValueOnce([userRow])
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/ws-1/members`)
      const body = (await res.json()) as MembersBody
      expect(hoisted.listTeamsInOrg).not.toHaveBeenCalled()
      expect(body.teams).toEqual({})
    } finally {
      await close()
    }
  })

  it('still returns every row when the name lookup resolves nothing', async () => {
    // The fail-soft contract: a wholesale lookup failure degrades to
    // `{}`, and the admin still sees who has access — by id.
    hoisted.listMembershipsForWorkspace.mockResolvedValueOnce([userRow])
    hoisted.resolveUsersByIds.mockResolvedValueOnce({})
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/ws-1/members`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as MembersBody
      expect(body.memberships).toHaveLength(1)
      expect(body.users).toEqual({})
    } finally {
      await close()
    }
  })

  it('omits a user it cannot resolve without dropping their row', async () => {
    hoisted.listMembershipsForWorkspace.mockResolvedValueOnce([userRow])
    // Grantor resolves, subject does not — a deleted account.
    hoisted.resolveUsersByIds.mockResolvedValueOnce({
      'u-grantor': { name: 'Grace Hopper', email: 'grace@x.io' },
    })
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/ws-1/members`)
      const body = (await res.json()) as MembersBody
      expect(body.memberships).toHaveLength(1)
      expect(body.users['u-subject']).toBeUndefined()
      expect(body.users['u-grantor']).toBeDefined()
    } finally {
      await close()
    }
  })

  it('403s a caller who cannot manage members, without leaking names', async () => {
    hoisted.role = 'member'
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/ws-1/members`)
      expect(res.status).toBe(403)
      expect(hoisted.resolveUsersByIds).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })
})
