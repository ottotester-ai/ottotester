/**
 * /api/orgs/:orgId/teams — integration test covering team CRUD plus
 * member add/remove. Mocks middleware passthrough (matches the
 * pattern in `testCases.delete.test.ts`) and the domain modules so
 * the route handlers exercise their composition without touching
 * Mongo or Better Auth.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  listTeamsInOrg: vi.fn(),
  getTeamById: vi.fn(),
  createTeam: vi.fn(),
  updateTeam: vi.fn(),
  deleteTeam: vi.fn(),
  addTeamMember: vi.fn(),
  removeTeamMember: vi.fn(),
  listTeamMembers: vi.fn(),
  cascadeTeamMembersOnDelete: vi.fn(),
  cascadeWorkspaceGrantsOnDelete: vi.fn(),
  getMemberRoleInActiveOrg: vi.fn(),
  resolveUsersByIds: vi.fn(),
}))

// Domain mocks — the route only goes through these surfaces.
vi.mock('@server/domain/teams/index.js', async () => {
  // Re-export typed errors as real classes so `instanceof` checks in
  // the route work; mock the function exports.
  class TeamNameAlreadyExistsError extends Error {
    constructor(_orgId: string, name: string) {
      super(`A team named '${name}' already exists in this org.`)
      this.name = 'TeamNameAlreadyExistsError'
    }
  }
  class TeamNotFoundError extends Error {
    constructor(teamId: string) {
      super(`Team '${teamId}' not found.`)
      this.name = 'TeamNotFoundError'
    }
  }
  class TeamMembershipAlreadyExistsError extends Error {
    constructor(teamId: string, userId: string) {
      super(`User ${userId} is already a member of team ${teamId}.`)
      this.name = 'TeamMembershipAlreadyExistsError'
    }
  }
  class TeamMembershipNotFoundError extends Error {
    constructor(teamId: string, userId: string) {
      super(`User ${userId} is not a member of team ${teamId}.`)
      this.name = 'TeamMembershipNotFoundError'
    }
  }
  return {
    TeamNameAlreadyExistsError,
    TeamNotFoundError,
    TeamMembershipAlreadyExistsError,
    TeamMembershipNotFoundError,
    listTeamsInOrg: (...args: unknown[]) => hoisted.listTeamsInOrg(...args),
    getTeamById: (...args: unknown[]) => hoisted.getTeamById(...args),
    createTeam: (...args: unknown[]) => hoisted.createTeam(...args),
    updateTeam: (...args: unknown[]) => hoisted.updateTeam(...args),
    deleteTeam: (...args: unknown[]) => hoisted.deleteTeam(...args),
    addTeamMember: (...args: unknown[]) => hoisted.addTeamMember(...args),
    removeTeamMember: (...args: unknown[]) => hoisted.removeTeamMember(...args),
    listTeamMembers: (...args: unknown[]) => hoisted.listTeamMembers(...args),
    cascadeOnTeamDelete: (...args: unknown[]) => hoisted.cascadeTeamMembersOnDelete(...args),
  }
})

vi.mock('@server/domain/workspaces/memberships/index.js', () => ({
  cascadeOnTeamDelete: (...args: unknown[]) => hoisted.cascadeWorkspaceGrantsOnDelete(...args),
}))

// Display-name enrichment on the detail route. Mocked so the
// test controls what resolves; the real helper is fail-soft and would
// return `{}` here anyway (no Mongo), which would silently pass a test
// that meant to assert names.
vi.mock('@server/infrastructure/users/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveUsersByIds: (...args: unknown[]) => hoisted.resolveUsersByIds(...args),
}))

vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  getMemberRoleInActiveOrg: (...args: unknown[]) => hoisted.getMemberRoleInActiveOrg(...args),
}))

// Audit primitives — keep them inert; route logic exercises happy and
// error paths without inspecting audit rows.
vi.mock('@server/infrastructure/audit/index.js', () => ({
  // auditedAction(ctx, fn, captureAfter?) → return await fn()
  auditedAction: async (
    _ctx: unknown,
    fn: () => Promise<unknown>,
    _capture?: unknown,
  ) => fn(),
  AUDIT_ACTIONS: {
    team: {
      created: 'team.created',
      updated: 'team.updated',
      deleted: 'team.deleted',
      member_added: 'team.member_added',
      member_removed: 'team.member_removed',
    },
  },
  AUDIT_TARGET_TYPES: { team: 'team' },
}))

// Middleware passthrough — pretend the request is authorized + carries
// an org context so the route logic exercises its handlers. Matches the
// shape of `testCases.delete.test.ts`.
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const requireOrgPermission = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-actor' }
    const raw = req.params.orgId
    const orgId = Array.isArray(raw) ? raw[0] : raw ?? 'o1'
    ;(req as unknown as { org: { _id: string } }).org = { _id: orgId }
    next()
  }
  return { requireOrgPermission }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/teams.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/orgs/:orgId/teams', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/orgs/o1/teams`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.listTeamsInOrg.mockReset()
  hoisted.getTeamById.mockReset()
  hoisted.createTeam.mockReset()
  hoisted.updateTeam.mockReset()
  hoisted.deleteTeam.mockReset()
  hoisted.addTeamMember.mockReset()
  hoisted.removeTeamMember.mockReset()
  hoisted.listTeamMembers.mockReset()
  hoisted.cascadeTeamMembersOnDelete.mockReset()
  hoisted.cascadeWorkspaceGrantsOnDelete.mockReset()
  hoisted.getMemberRoleInActiveOrg.mockReset()
  // Default to "nothing resolved" so tests that don't care about
  // names still exercise the fail-soft path rather than an undefined.
  hoisted.resolveUsersByIds.mockReset()
  hoisted.resolveUsersByIds.mockResolvedValue({})
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

// ── List + create ─────────────────────────────────────────────────────

describe('GET /api/orgs/:orgId/teams', () => {
  it('lists teams in the org', async () => {
    hoisted.listTeamsInOrg.mockResolvedValueOnce([{ _id: 't1' }, { _id: 't2' }])
    const res = await fetch(url)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<{ _id: string }>
    expect(body.map((t) => t._id)).toEqual(['t1', 't2'])
    expect(hoisted.listTeamsInOrg).toHaveBeenCalledWith('o1')
  })
})

describe('POST /api/orgs/:orgId/teams', () => {
  it('creates a team', async () => {
    const created = { _id: 't-new', orgId: 'o1', name: 'Eng', createdBy: 'u-actor' }
    hoisted.createTeam.mockResolvedValueOnce(created)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Eng' }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { _id: string }
    expect(body._id).toBe('t-new')
    // The route pre-generates
    // a UUID and passes it as `_id` so the audit row's `targetId`
    // matches the real team id from the first event. Match on shape
    // + UUID format rather than the omitted-field exact equality the
    // pre-fix test used.
    expect(hoisted.createTeam).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
        orgId: 'o1',
        name: 'Eng',
        description: undefined,
        createdBy: 'u-actor',
      }),
    )
  })

  it('400 when name is missing', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    expect(hoisted.createTeam).not.toHaveBeenCalled()
  })

  it('409 when the team name is duplicate', async () => {
    const { TeamNameAlreadyExistsError } = await import('@server/domain/teams/index.js')
    hoisted.createTeam.mockRejectedValueOnce(new TeamNameAlreadyExistsError('o1', 'Eng'))
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Eng' }),
    })
    expect(res.status).toBe(409)
  })
})

// ── Detail + update ──────────────────────────────────────────────────

describe('GET /api/orgs/:orgId/teams/:teamId', () => {
  it('returns team + members for an in-org team', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.listTeamMembers.mockResolvedValueOnce([{ _id: 'tm-1', userId: 'u1' }])
    const res = await fetch(`${url}/t1`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { team: { _id: string }; members: Array<{ _id: string }> }
    expect(body.team._id).toBe('t1')
    expect(body.members.map((m) => m._id)).toEqual(['tm-1'])
  })

  it('attaches display names for the members without disturbing team/members', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.listTeamMembers.mockResolvedValueOnce([{ _id: 'tm-1', userId: 'u1' }])
    hoisted.resolveUsersByIds.mockResolvedValueOnce({ u1: { name: 'Ada', email: 'ada@x.io' } })
    const res = await fetch(`${url}/t1`)
    const body = (await res.json()) as Record<string, unknown>
    // `users` is additive — `teamsAPI.get` destructures all three keys
    // by name, so the original two must survive unchanged.
    expect(Object.keys(body).sort()).toEqual(['members', 'team', 'users'])
    expect(hoisted.resolveUsersByIds).toHaveBeenCalledWith(['u1'])
    expect(body.users).toEqual({ u1: { name: 'Ada', email: 'ada@x.io' } })
  })

  it('returns the member list even when no name resolves', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.listTeamMembers.mockResolvedValueOnce([{ _id: 'tm-1', userId: 'u1' }])
    hoisted.resolveUsersByIds.mockResolvedValueOnce({})
    const res = await fetch(`${url}/t1`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { members: Array<{ _id: string }>; users: unknown }
    expect(body.members).toHaveLength(1)
    expect(body.users).toEqual({})
  })

  it('404 when the team belongs to a different org', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o-other', name: 'Eng' })
    const res = await fetch(`${url}/t1`)
    expect(res.status).toBe(404)
  })

  it('404 when the team is missing', async () => {
    hoisted.getTeamById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing`)
    expect(res.status).toBe(404)
  })
})

describe('PATCH /api/orgs/:orgId/teams/:teamId', () => {
  it('renames a team', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'old' })
    hoisted.updateTeam.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'new' })
    const res = await fetch(`${url}/t1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'new' }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { name: string }
    expect(body.name).toBe('new')
    expect(hoisted.updateTeam).toHaveBeenCalledWith('t1', { name: 'new', description: undefined })
  })

  it('400 when no updatable fields are provided', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'old' })
    const res = await fetch(`${url}/t1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    expect(hoisted.updateTeam).not.toHaveBeenCalled()
  })
})

// ── Delete + cascade ─────────────────────────────────────────────────

describe('DELETE /api/orgs/:orgId/teams/:teamId', () => {
  it('runs both cascades and deletes the team', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.cascadeWorkspaceGrantsOnDelete.mockResolvedValueOnce({
      removed: 2,
      affectedWorkspaceIds: ['w1', 'w2'],
    })
    hoisted.cascadeTeamMembersOnDelete.mockResolvedValueOnce({ removed: 3 })
    hoisted.deleteTeam.mockResolvedValueOnce(undefined)

    const res = await fetch(`${url}/t1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(hoisted.cascadeWorkspaceGrantsOnDelete).toHaveBeenCalledWith('t1')
    expect(hoisted.cascadeTeamMembersOnDelete).toHaveBeenCalledWith('t1')
    expect(hoisted.deleteTeam).toHaveBeenCalledWith('t1')
  })

  it('404 when team belongs to a different org', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o-other', name: 'Eng' })
    const res = await fetch(`${url}/t1`, { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(hoisted.deleteTeam).not.toHaveBeenCalled()
  })
})

// ── Team membership ──────────────────────────────────────────────────

describe('POST /api/orgs/:orgId/teams/:teamId/members', () => {
  it('adds a member after validating org membership', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.getMemberRoleInActiveOrg.mockResolvedValueOnce('tester')
    hoisted.addTeamMember.mockResolvedValueOnce({ _id: 'tm-1', teamId: 't1', userId: 'u1' })

    const res = await fetch(`${url}/t1/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'u1' }),
    })
    expect(res.status).toBe(201)
    expect(hoisted.addTeamMember).toHaveBeenCalledWith('t1', 'u1', 'u-actor')
  })

  it('400 when the target user is not an org member', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.getMemberRoleInActiveOrg.mockResolvedValueOnce(null)

    const res = await fetch(`${url}/t1/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'u-stranger' }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.addTeamMember).not.toHaveBeenCalled()
  })

  it('409 on duplicate membership', async () => {
    const { TeamMembershipAlreadyExistsError } = await import('@server/domain/teams/index.js')
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.getMemberRoleInActiveOrg.mockResolvedValueOnce('tester')
    hoisted.addTeamMember.mockRejectedValueOnce(new TeamMembershipAlreadyExistsError('t1', 'u1'))

    const res = await fetch(`${url}/t1/members`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'u1' }),
    })
    expect(res.status).toBe(409)
  })
})

describe('DELETE /api/orgs/:orgId/teams/:teamId/members/:userId', () => {
  it('removes a member', async () => {
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.removeTeamMember.mockResolvedValueOnce(undefined)
    const res = await fetch(`${url}/t1/members/u1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(hoisted.removeTeamMember).toHaveBeenCalledWith('t1', 'u1')
  })

  it('404 when no membership row exists', async () => {
    const { TeamMembershipNotFoundError } = await import('@server/domain/teams/index.js')
    hoisted.getTeamById.mockResolvedValueOnce({ _id: 't1', orgId: 'o1', name: 'Eng' })
    hoisted.removeTeamMember.mockRejectedValueOnce(new TeamMembershipNotFoundError('t1', 'u1'))
    const res = await fetch(`${url}/t1/members/u1`, { method: 'DELETE' })
    expect(res.status).toBe(404)
  })
})
