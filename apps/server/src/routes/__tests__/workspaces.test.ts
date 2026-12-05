/**
 * /api/workspaces — `/me` + `/` membership-filtering contract.
 *
 * Both endpoints must return only workspaces the caller holds a
 * resolved workspace role on (direct grant / team grant / org-Owner
 * implicit) — NOT every workspace in their orgs. Returning an
 * org-but-not-workspace member a workspace they then 403 on from
 * `GET /:id` was the boot-crash bug for freshly-invited members.
 *
 * `resolveWorkspaceRolesForUser` is mocked (unit-tested separately);
 * these tests pin that the routes filter their candidate lists
 * through it.
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The workspace limit of the token the caller signed in with: a list for a
 * limited token, null for an unlimited one, undefined for a browser
 * session. Set per test; the real `requireSession` reads it off the token. */
const signIn = vi.hoisted(() => ({ tokenLimit: undefined as string[] | null | undefined }))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u-1', email: 'u@x.io' }
    if (signIn.tokenLimit !== undefined) req._apiKeyScope = signIn.tokenLimit
    next()
  },
  requireWorkspaceMember: (_req: Request, _res: Response, next: NextFunction) => next(),
  requireWorkspaceContext: (_req: Request, _res: Response, next: NextFunction) => next(),
  requireWorkspacePermission: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))

vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: vi.fn().mockResolvedValue([]),
  getMemberRoleInActiveOrg: vi.fn(),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: vi.fn().mockResolvedValue([]),
  softDeleteWorkspace: vi.fn(),
  updateWorkspaceNameById: vi.fn(),
}))
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: vi.fn().mockResolvedValue({}),
}))

const workspacesRouter = (await import('@server/routes/workspaces.js')).default
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Express = express()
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

const ORG = { _id: 'org-1', name: 'Org', slug: 'org', role: 'member', createdAt: new Date('2026-01-01') }

beforeEach(() => {
  vi.clearAllMocks()
  signIn.tokenLimit = undefined
  vi.mocked(listOrgsForUser).mockResolvedValue([])
  vi.mocked(listWorkspacesInOrgs).mockResolvedValue([])
  vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValue({})
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/workspaces/me', () => {
  it('404s when the caller has no orgs', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/me`)
      expect(res.status).toBe(404)
    } finally {
      await close()
    }
  })

  it('404s when the caller is an org member but holds no workspace role (the invited-member case)', async () => {
    vi.mocked(listOrgsForUser).mockResolvedValueOnce([ORG] as never)
    vi.mocked(listWorkspacesInOrgs).mockResolvedValueOnce([
      { _id: 'ws-1', orgId: 'org-1', name: 'A', createdAt: new Date('2026-02-01') },
    ] as never)
    // Resolver returns {} — org member, no workspace grant.
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({})
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/me`)
      expect(res.status).toBe(404)
    } finally {
      await close()
    }
  })

  it('returns an accessible workspace and skips inaccessible ones', async () => {
    vi.mocked(listOrgsForUser).mockResolvedValueOnce([ORG] as never)
    vi.mocked(listWorkspacesInOrgs).mockResolvedValueOnce([
      { _id: 'ws-noaccess', orgId: 'org-1', name: 'NoAccess', createdAt: new Date('2026-02-01') },
      { _id: 'ws-ok', orgId: 'org-1', name: 'Ok', createdAt: new Date('2026-02-02') },
    ] as never)
    // Caller only has a role on ws-ok — the earlier-created
    // ws-noaccess must be skipped, not returned.
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({ 'ws-ok': 'tester' })
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/me`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { _id: string }
      expect(body._id).toBe('ws-ok')
    } finally {
      await close()
    }
  })
})

describe('GET /api/workspaces (list)', () => {
  it('returns [] when the caller has no orgs', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual([])
    } finally {
      await close()
    }
  })

  it('filters the list to workspaces the caller can actually open', async () => {
    vi.mocked(listOrgsForUser).mockResolvedValueOnce([ORG] as never)
    vi.mocked(listWorkspacesInOrgs).mockResolvedValueOnce([
      { _id: 'ws-1', orgId: 'org-1', name: 'One', createdAt: new Date('2026-02-01') },
      { _id: 'ws-2', orgId: 'org-1', name: 'Two', createdAt: new Date('2026-02-02') },
      { _id: 'ws-3', orgId: 'org-1', name: 'Three', createdAt: new Date('2026-02-03') },
    ] as never)
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({
      'ws-1': 'admin',
      'ws-3': 'reviewer',
    })
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Array<{ _id: string }>
      expect(body.map((w) => w._id).sort()).toEqual(['ws-1', 'ws-3'])
    } finally {
      await close()
    }
  })

  it('returns [] when the caller is an org member with no workspace grants', async () => {
    vi.mocked(listOrgsForUser).mockResolvedValueOnce([ORG] as never)
    vi.mocked(listWorkspacesInOrgs).mockResolvedValueOnce([
      { _id: 'ws-1', orgId: 'org-1', name: 'One', createdAt: new Date('2026-02-01') },
    ] as never)
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({})
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual([])
    } finally {
      await close()
    }
  })

  /** Three workspaces the caller can open, for the token-limit tests. */
  function threeOpenWorkspaces() {
    vi.mocked(listOrgsForUser).mockResolvedValueOnce([ORG] as never)
    vi.mocked(listWorkspacesInOrgs).mockResolvedValueOnce([
      { _id: 'ws-1', orgId: 'org-1', name: 'One', createdAt: new Date('2026-02-01') },
      { _id: 'ws-2', orgId: 'org-1', name: 'Two', createdAt: new Date('2026-02-02') },
      { _id: 'ws-3', orgId: 'org-1', name: 'Three', createdAt: new Date('2026-02-03') },
    ] as never)
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({
      'ws-1': 'admin',
      'ws-2': 'tester',
      'ws-3': 'reviewer',
    })
  }

  it('lists only the workspaces a limited token covers', async () => {
    threeOpenWorkspaces()
    signIn.tokenLimit = ['ws-2', 'ws-3', 'ws-elsewhere']
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as Array<{ _id: string }>
      expect(body.map((w) => w._id).sort()).toEqual(['ws-2', 'ws-3'])
    } finally {
      await close()
    }
  })

  it('lists every workspace the caller can open for an unlimited token', async () => {
    threeOpenWorkspaces()
    signIn.tokenLimit = null
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as Array<{ _id: string }>
      expect(body.map((w) => w._id).sort()).toEqual(['ws-1', 'ws-2', 'ws-3'])
    } finally {
      await close()
    }
  })
})
