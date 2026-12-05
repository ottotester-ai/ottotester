/**
 * `requireWorkspaceMember` workspace-tier role resolution.
 *
 * Focused unit test for the multi-path resolution logic: direct
 * user grant + team-mediated grants + Owner implicit,
 * with the MAX role winning. Existing integration tests (phase5a,
 * phase5c1, phase8) implicitly cover the middleware end-to-end via
 * real Mongo and HTTP — this file pins the resolution rules
 * directly so a regression in `maxRole` selection or grant-chain
 * shape fails loudly without a full integration spin-up.
 *
 * Adds coverage for the team-grant code path, which has no other
 * direct test.
 */
import express, { type Express, type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock every dependency the middleware consults so the test stays
// pure-resolution and doesn't need a Mongo connection.

vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  getOrgById: vi.fn(),
  getMemberRoleInActiveOrg: vi.fn(),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getWorkspaceByIdIncludingDeleted: vi.fn(),
}))
vi.mock('@server/domain/workspaces/memberships/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/workspaces/memberships/index.js')>()
  return {
    ...actual,
    getDirectMembershipForUser: vi.fn(),
    listTeamGrantsForWorkspace: vi.fn(),
  }
})
vi.mock('@server/domain/teams/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/teams/index.js')>()
  return {
    ...actual,
    listTeamsForUser: vi.fn(),
  }
})
vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: () => ({
    api: {
      getSession: vi.fn().mockResolvedValue({ user: { id: 'u-1', email: 'u@x.io' } }),
    },
  }),
}))

import { getOrgById, getMemberRoleInActiveOrg } from '@server/domain/orgs/orgRepository.js'
import { getWorkspaceByIdIncludingDeleted } from '@server/domain/workspaces/workspaceRepository.js'
import {
  getDirectMembershipForUser,
  listTeamGrantsForWorkspace,
} from '@server/domain/workspaces/memberships/index.js'
import { listTeamsForUser } from '@server/domain/teams/index.js'

const { requireWorkspaceMember } = await import('@server/infrastructure/auth/middleware.js')

async function startTestServer(): Promise<{
  url: string
  close: () => Promise<void>
  capturedReq: { workspaceRole?: string; workspaceGrantPath?: string[] }
}> {
  const captured: { workspaceRole?: string; workspaceGrantPath?: string[] } = {}
  const app: Express = express()
  app.get(
    '/api/workspaces/:workspaceId/probe',
    requireWorkspaceMember,
    (req: Request & { workspaceRole?: string; workspaceGrantPath?: string[] }, res: Response) => {
      captured.workspaceRole = req.workspaceRole
      captured.workspaceGrantPath = req.workspaceGrantPath
      res.json({ ok: true })
    },
  )
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/workspaces/ws-1/probe`,
    capturedReq: captured,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

beforeEach(() => {
  // Reasonable defaults so each test only stubs what it cares about.
  vi.mocked(getWorkspaceByIdIncludingDeleted).mockResolvedValue({
    _id: 'ws-1',
    orgId: 'org-1',
    name: 'WS',
  } as never)
  vi.mocked(getOrgById).mockResolvedValue({ _id: 'org-1', name: 'Org' } as never)
  vi.mocked(getMemberRoleInActiveOrg).mockResolvedValue('member')
  vi.mocked(getDirectMembershipForUser).mockResolvedValue(null)
  vi.mocked(listTeamsForUser).mockResolvedValue([])
  vi.mocked(listTeamGrantsForWorkspace).mockResolvedValue([])
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('requireWorkspaceMember — workspace-tier role resolution', () => {
  it('403s when there is no direct grant, no team grant, and no Owner implicit', async () => {
    const { url, close } = await startTestServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(403)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/not a member of this workspace/i)
    } finally {
      await close()
    }
  })

  it('resolves a direct user grant to that row\'s role', async () => {
    vi.mocked(getDirectMembershipForUser).mockResolvedValue({
      _id: 'm-1',
      workspaceId: 'ws-1',
      subjectType: 'user',
      subjectId: 'u-1',
      role: 'tester',
    } as never)
    const { url, close, capturedReq } = await startTestServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(capturedReq.workspaceRole).toBe('tester')
      expect(capturedReq.workspaceGrantPath).toEqual([
        'direct',
        'workspace:ws-1:tester',
      ])
    } finally {
      await close()
    }
  })

  it('resolves a team-mediated grant when the user has no direct grant', async () => {
    vi.mocked(listTeamsForUser).mockResolvedValue(['team-A'])
    vi.mocked(listTeamGrantsForWorkspace).mockResolvedValue([
      { _id: 'm-2', workspaceId: 'ws-1', subjectType: 'team', subjectId: 'team-A', role: 'tester' },
    ] as never)
    const { url, close, capturedReq } = await startTestServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(capturedReq.workspaceRole).toBe('tester')
      expect(capturedReq.workspaceGrantPath).toEqual([
        'team:team-A',
        'workspace:ws-1:tester',
      ])
    } finally {
      await close()
    }
  })

  it('picks MAX across direct + team grants (admin wins over tester)', async () => {
    vi.mocked(getDirectMembershipForUser).mockResolvedValue({
      _id: 'm-1',
      workspaceId: 'ws-1',
      subjectType: 'user',
      subjectId: 'u-1',
      role: 'tester',
    } as never)
    vi.mocked(listTeamsForUser).mockResolvedValue(['team-A'])
    vi.mocked(listTeamGrantsForWorkspace).mockResolvedValue([
      { _id: 'm-2', workspaceId: 'ws-1', subjectType: 'team', subjectId: 'team-A', role: 'admin' },
    ] as never)
    const { url, close, capturedReq } = await startTestServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(capturedReq.workspaceRole).toBe('admin')
      // Both chain entries appear, but the resolved role at the end is admin.
      expect(capturedReq.workspaceGrantPath).toContain('direct')
      expect(capturedReq.workspaceGrantPath).toContain('team:team-A')
      expect(capturedReq.workspaceGrantPath?.at(-1)).toBe('workspace:ws-1:admin')
    } finally {
      await close()
    }
  })

  it('picks MAX across multiple team grants (admin wins over reviewer)', async () => {
    vi.mocked(listTeamsForUser).mockResolvedValue(['team-A', 'team-B'])
    vi.mocked(listTeamGrantsForWorkspace).mockResolvedValue([
      { _id: 'm-1', workspaceId: 'ws-1', subjectType: 'team', subjectId: 'team-A', role: 'reviewer' },
      { _id: 'm-2', workspaceId: 'ws-1', subjectType: 'team', subjectId: 'team-B', role: 'admin' },
    ] as never)
    const { url, close, capturedReq } = await startTestServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(capturedReq.workspaceRole).toBe('admin')
      expect(capturedReq.workspaceGrantPath).toContain('team:team-A')
      expect(capturedReq.workspaceGrantPath).toContain('team:team-B')
      expect(capturedReq.workspaceGrantPath?.at(-1)).toBe('workspace:ws-1:admin')
    } finally {
      await close()
    }
  })

  it('Org Owner gets implicit admin even with no direct grant + no teams', async () => {
    vi.mocked(getMemberRoleInActiveOrg).mockResolvedValue('owner')
    const { url, close, capturedReq } = await startTestServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(capturedReq.workspaceRole).toBe('admin')
      expect(capturedReq.workspaceGrantPath).toEqual([
        'org-owner-implicit',
        'workspace:ws-1:admin',
      ])
    } finally {
      await close()
    }
  })

  it('Org Owner implicit admin wins even when an explicit lower-role grant exists', async () => {
    // Surprising but correct per ADR §"Owner break-glass": the Owner
    // implicit `admin` ALWAYS wins (MAX of any grant + implicit).
    vi.mocked(getMemberRoleInActiveOrg).mockResolvedValue('owner')
    vi.mocked(getDirectMembershipForUser).mockResolvedValue({
      _id: 'm-1',
      workspaceId: 'ws-1',
      subjectType: 'user',
      subjectId: 'u-1',
      role: 'reviewer',
    } as never)
    const { url, close, capturedReq } = await startTestServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      expect(capturedReq.workspaceRole).toBe('admin')
      // Chain shows both — auditor can see Owner used implicit reach
      // despite holding an explicit lower-role grant.
      expect(capturedReq.workspaceGrantPath).toContain('direct')
      expect(capturedReq.workspaceGrantPath).toContain('org-owner-implicit')
    } finally {
      await close()
    }
  })
})
