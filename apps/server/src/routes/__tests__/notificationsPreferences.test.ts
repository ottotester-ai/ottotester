/**
 * /api/me/notifications/preferences route integration.
 *
 * Mocks the pref repo, userScope helpers, and auth so the test
 * exercises the request/response shape, input validation, role-
 * scope filtering, and write rejection without touching Mongo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  getMatrixForUser: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  upsertForUser: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  listEventsInScopeForUser: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  loadUserScopeFacts: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  isScopeVisibleToUser: vi.fn<(...a: unknown[]) => boolean>(),
  describeRolesForUser: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  canSend: vi.fn<() => boolean>(),
}))

vi.mock('@server/infrastructure/email/transport.js', () => ({
  canSend: () => hoisted.canSend(),
}))

vi.mock('@server/domain/notifications/notificationPreferenceRepository.js', () => ({
  getMatrixForUser: (...a: unknown[]) => hoisted.getMatrixForUser(...a),
  upsertForUser: (...a: unknown[]) => hoisted.upsertForUser(...a),
}))

vi.mock('@server/application/notifications/userScope.js', () => ({
  listEventsInScopeForUser: (...a: unknown[]) => hoisted.listEventsInScopeForUser(...a),
  loadUserScopeFacts: (...a: unknown[]) => hoisted.loadUserScopeFacts(...a),
  isScopeVisibleToUser: (...a: unknown[]) => hoisted.isScopeVisibleToUser(...a),
  describeRolesForUser: (...a: unknown[]) => hoisted.describeRolesForUser(...a),
}))

// Other repos imported by routes/me.ts — stub so the import succeeds.
vi.mock('@server/domain/notifications/notificationRepository.js', () => ({
  listForUser: vi.fn(),
  unreadCount: vi.fn(),
  markRead: vi.fn(),
  markAllRead: vi.fn(),
}))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({ listOrgsForUser: vi.fn() }))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ listWorkspacesInOrgs: vi.fn() }))
vi.mock('@server/domain/workspaces/memberships/index.js', () => ({
  listDirectMembershipsForUser: vi.fn(),
  listTeamGrantsForWorkspaces: vi.fn(),
  maxRole: vi.fn(),
}))
vi.mock('@server/domain/teams/index.js', () => ({ listTeamsForUser: vi.fn() }))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-1' }
    next()
  }
  return { requireSession: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

// Sample full matrix the repo returns.
const SAMPLE_MATRIX = {
  'run.failed':              { inApp: true, email: false },
  'run.regressed':           { inApp: true, email: false },
  'schedule.dispatch_failed': { inApp: true, email: true },
  'agent.budget_tripped':    { inApp: true, email: true },
  'member.invited':          { inApp: true, email: false },
}

// Sample scoped-event-list the userScope helper returns. For "u-1"
// (mocked tester user), only the run.* + schedule.* events visible.
const SCOPED_TESTER_EVENTS = [
  { type: 'run.failed', label: 'Run failed', description: 'desc', group: 'Runs', scope: { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] } },
  { type: 'run.regressed', label: 'Run regressed', description: 'desc', group: 'Runs', scope: { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] } },
  { type: 'schedule.dispatch_failed', label: 'Scheduled run failed to dispatch', description: 'desc', group: 'Schedule', scope: { kind: 'creatorAndTeam' } },
]

// Sample role context the describe-my-roles helper returns.
// The GET response surfaces this so the UI can render the
// role-context strip.
const SAMPLE_ROLE_CONTEXT = {
  workspaces: [{ name: 'Acme Web', role: 'tester' }],
  orgs: [{ name: 'Acme Inc', role: 'member' }],
  isGlobalAdmin: false,
}

beforeEach(async () => {
  hoisted.getMatrixForUser.mockReset()
  hoisted.upsertForUser.mockReset()
  hoisted.listEventsInScopeForUser.mockReset()
  hoisted.loadUserScopeFacts.mockReset()
  hoisted.isScopeVisibleToUser.mockReset()
  hoisted.describeRolesForUser.mockReset()
  hoisted.canSend.mockReset()
  hoisted.canSend.mockReturnValue(true)
  hoisted.describeRolesForUser.mockResolvedValue(SAMPLE_ROLE_CONTEXT)
  hoisted.getMatrixForUser.mockResolvedValue(SAMPLE_MATRIX)
  hoisted.upsertForUser.mockResolvedValue({})
  hoisted.listEventsInScopeForUser.mockResolvedValue(SCOPED_TESTER_EVENTS)
  hoisted.loadUserScopeFacts.mockResolvedValue({
    isSuperadmin: false,
    workspaceRoles: new Set(['tester']),
    orgRoles: new Set(['member']),
    hasAnyTeamMembership: false,
  })
  // Default: in-scope events return true, out-of-scope return false.
  // Tests override on a per-case basis.
  hoisted.isScopeVisibleToUser.mockImplementation((_scope, _facts) => true)

  const mod = await import('@server/routes/me.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/me', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/me/notifications/preferences`
})

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
  }
})

describe('GET /api/me/notifications/preferences', () => {
  it('returns scoped events array with metadata + per-event prefs + scope, plus roleContext', async () => {
    const res = await fetch(url)
    const body = (await res.json()) as {
      events: Array<{ type: string; prefs: unknown; scope: unknown }>
      roleContext: { workspaces: unknown[]; orgs: unknown[]; isGlobalAdmin: boolean }
    }

    expect(res.status).toBe(200)
    // Only the 3 in-scope events (per SCOPED_TESTER_EVENTS mock).
    expect(body.events).toHaveLength(3)
    expect(body.events.map((e) => e.type).sort()).toEqual([
      'run.failed', 'run.regressed', 'schedule.dispatch_failed',
    ])
    // Each event carries its prefs from the matrix.
    expect(body.events.find((e) => e.type === 'run.failed')?.prefs).toEqual({
      inApp: true, email: false,
    })
    // …and its scope, so the UI can badge groups + fence Platform.
    expect(body.events.find((e) => e.type === 'run.failed')?.scope).toEqual({
      kind: 'workspace', roles: ['admin', 'tester', 'reviewer'],
    })
    // The viewer's role context backs the role-context strip.
    expect(body.roleContext).toEqual(SAMPLE_ROLE_CONTEXT)
    expect(hoisted.getMatrixForUser).toHaveBeenCalledWith('u-1')
    expect(hoisted.listEventsInScopeForUser).toHaveBeenCalledWith('u-1')
    expect(hoisted.describeRolesForUser).toHaveBeenCalledWith('u-1')
  })

  it("adds an event's email sentence only when email is on", async () => {
    hoisted.listEventsInScopeForUser.mockResolvedValue([
      { ...SCOPED_TESTER_EVENTS[0], description: 'Every run.', emailNote: 'The email has a PDF.' },
    ])
    const describe = async () =>
      ((await (await fetch(url)).json()) as { events: Array<{ description: string }> }).events[0]!
        .description

    expect(await describe()).toBe('Every run. The email has a PDF.')
    hoisted.canSend.mockReturnValue(false)
    expect(await describe()).toBe('Every run.')
  })

  it('returns 500 if the repo throws', async () => {
    hoisted.getMatrixForUser.mockRejectedValueOnce(new Error('mongo down'))
    const res = await fetch(url)
    expect(res.status).toBe(500)
  })
})

describe('PUT /api/me/notifications/preferences', () => {
  it('persists in-scope event and returns the post-write events array', async () => {
    const body = { preferences: { 'run.failed': { inApp: false, email: true } } }
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await res.json()) as { events: unknown[] }

    expect(res.status).toBe(200)
    expect(data.events).toHaveLength(3)
    expect(hoisted.upsertForUser).toHaveBeenCalledWith('u-1', {
      'run.failed': { inApp: false, email: true },
    })
  })

  it('403s when writing an out-of-scope event (e.g. tester writing agent.budget_tripped)', async () => {
    // Mock the scope check to deny.
    hoisted.isScopeVisibleToUser.mockReturnValue(false)
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { 'agent.budget_tripped': { inApp: true, email: true } } }),
    })
    expect(res.status).toBe(403)
    expect(hoisted.upsertForUser).not.toHaveBeenCalled()
  })

  it('400s on unknown event type', async () => {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { 'not.a.real.event': { inApp: true, email: true } } }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.upsertForUser).not.toHaveBeenCalled()
  })

  it('400s when body lacks `preferences`', async () => {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wrong: {} }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.upsertForUser).not.toHaveBeenCalled()
  })

  it('400s when `preferences` is an array (rejects the wrong shape)', async () => {
    // Routes use Array.isArray as part of the shape guard — an array
    // value passes the `typeof === 'object'` check but isn't a map.
    // This branch once lost coverage
    // when the test file was rewritten.
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: [] }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.upsertForUser).not.toHaveBeenCalled()
  })

  it('400s when a transport value is not boolean', async () => {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { 'run.failed': { inApp: 'yes', email: false } } }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.upsertForUser).not.toHaveBeenCalled()
  })

  it('400s when an event value is not an object', async () => {
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferences: { 'run.failed': null } }),
    })
    expect(res.status).toBe(400)
  })
})
