/**
 * resolveWorkspaceRolesForUser — the three-pass workspace-access
 * resolver. The caller supplies `orgs` + `activeWorkspaces`; the
 * resolver owns the per-user membership/team queries, which are
 * mocked here. `maxRole` is kept real (pure function the MAX-wins
 * assertions depend on).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/domain/workspaces/memberships/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/workspaces/memberships/index.js')>()
  return {
    ...actual,
    listDirectMembershipsForUser: vi.fn().mockResolvedValue([]),
    listTeamGrantsForWorkspaces: vi.fn().mockResolvedValue([]),
  }
})
vi.mock('@server/domain/teams/index.js', () => ({
  listTeamsForUser: vi.fn().mockResolvedValue([]),
}))

const { resolveWorkspaceRolesForUser } = await import('../workspaceRoles.js')
import {
  listDirectMembershipsForUser,
  listTeamGrantsForWorkspaces,
} from '@server/domain/workspaces/memberships/index.js'
import { listTeamsForUser } from '@server/domain/teams/index.js'

/** One org, two active workspaces — the collections a caller passes in. */
const ORGS_MEMBER = [{ _id: 'org-1', role: 'member' }]
const ORGS_OWNER = [{ _id: 'org-1', role: 'owner' }]
const TWO_WS = [
  { _id: 'ws-1', orgId: 'org-1' },
  { _id: 'ws-2', orgId: 'org-1' },
]

afterEach(() => {
  vi.clearAllMocks()
})

describe('resolveWorkspaceRolesForUser', () => {
  it('returns an empty map when the user has no orgs', async () => {
    const roles = await resolveWorkspaceRolesForUser('u-1', [], [])
    expect(roles).toEqual({})
  })

  it('reflects a direct user grant on a single workspace', async () => {
    vi.mocked(listDirectMembershipsForUser).mockResolvedValueOnce([
      { workspaceId: 'ws-1', subjectType: 'user', subjectId: 'u-1', role: 'tester' },
    ] as never)
    const roles = await resolveWorkspaceRolesForUser('u-1', ORGS_MEMBER, TWO_WS)
    expect(roles).toEqual({ 'ws-1': 'tester' })
  })

  it('reflects a team-mediated grant (no direct grant)', async () => {
    vi.mocked(listTeamsForUser).mockResolvedValueOnce(['team-A'])
    vi.mocked(listTeamGrantsForWorkspaces).mockResolvedValueOnce([
      { workspaceId: 'ws-2', subjectType: 'team', subjectId: 'team-A', role: 'tester' },
    ] as never)
    const roles = await resolveWorkspaceRolesForUser('u-1', ORGS_MEMBER, TWO_WS)
    expect(roles).toEqual({ 'ws-2': 'tester' })
  })

  it('picks MAX role across direct + team grants on the same workspace', async () => {
    vi.mocked(listDirectMembershipsForUser).mockResolvedValueOnce([
      { workspaceId: 'ws-1', subjectType: 'user', subjectId: 'u-1', role: 'tester' },
    ] as never)
    vi.mocked(listTeamsForUser).mockResolvedValueOnce(['team-A'])
    vi.mocked(listTeamGrantsForWorkspaces).mockResolvedValueOnce([
      { workspaceId: 'ws-1', subjectType: 'team', subjectId: 'team-A', role: 'admin' },
    ] as never)
    const roles = await resolveWorkspaceRolesForUser('u-1', ORGS_MEMBER, TWO_WS)
    expect(roles).toEqual({ 'ws-1': 'admin' })
  })

  it('picks MAX across multiple team-mediated grants on different workspaces', async () => {
    vi.mocked(listTeamsForUser).mockResolvedValueOnce(['team-A', 'team-B'])
    vi.mocked(listTeamGrantsForWorkspaces).mockResolvedValueOnce([
      { workspaceId: 'ws-1', subjectType: 'team', subjectId: 'team-A', role: 'reviewer' },
      { workspaceId: 'ws-1', subjectType: 'team', subjectId: 'team-B', role: 'admin' },
      { workspaceId: 'ws-2', subjectType: 'team', subjectId: 'team-A', role: 'tester' },
    ] as never)
    const roles = await resolveWorkspaceRolesForUser('u-1', ORGS_MEMBER, TWO_WS)
    expect(roles).toEqual({ 'ws-1': 'admin', 'ws-2': 'tester' })
  })

  it('Org Owner gets implicit admin on every workspace, winning over lower explicit grants', async () => {
    vi.mocked(listDirectMembershipsForUser).mockResolvedValueOnce([
      { workspaceId: 'ws-1', subjectType: 'user', subjectId: 'u-1', role: 'reviewer' },
    ] as never)
    const roles = await resolveWorkspaceRolesForUser('u-1', ORGS_OWNER, TWO_WS)
    expect(roles).toEqual({ 'ws-1': 'admin', 'ws-2': 'admin' })
  })

  it('excludes workspaces not in the active set (soft-deleted / outside the orgs)', async () => {
    vi.mocked(listDirectMembershipsForUser).mockResolvedValueOnce([
      { workspaceId: 'ws-1', subjectType: 'user', subjectId: 'u-1', role: 'tester' },
      { workspaceId: 'ws-DELETED', subjectType: 'user', subjectId: 'u-1', role: 'admin' },
    ] as never)
    // Only ws-1 is passed in as active — the grant on ws-DELETED must
    // not surface.
    const roles = await resolveWorkspaceRolesForUser('u-1', ORGS_MEMBER, [
      { _id: 'ws-1', orgId: 'org-1' },
    ])
    expect(roles).toEqual({ 'ws-1': 'tester' })
    expect(roles).not.toHaveProperty('ws-DELETED')
  })

  it('returns an empty map when the user is an org member with no grants and no owner orgs — the invited-member case', async () => {
    // The exact state of a freshly-invited org member: in the org, but
    // no WorkspaceMembership row and not an owner. The resolver
    // returning {} is what lets /workspaces/me 404 cleanly instead of
    // handing back a workspace that 403s.
    const roles = await resolveWorkspaceRolesForUser('u-1', ORGS_MEMBER, TWO_WS)
    expect(roles).toEqual({})
  })
})
