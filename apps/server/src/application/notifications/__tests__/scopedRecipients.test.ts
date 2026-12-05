/**
 * Scoped recipient resolvers — per-scope-kind coverage.
 *
 * Each scope kind has its own resolver in `recipients.ts`; this
 * test pins the contract independently of which event happens to
 * carry which scope today. New scope kinds added later should land
 * with their own block.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { workspaceMembershipMock, teamMembershipMock, orgRepoMock, superadminMock, workspaceRepoMock } = vi.hoisted(() => ({
  workspaceMembershipMock: {
    listMembershipsForWorkspace: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    listTeamGrantsForWorkspace: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    listMembershipsForTeam: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    listDirectMembershipsForUser: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    getDirectMembershipForUser: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
  teamMembershipMock: {
    listTeamMembers: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    listTeamsForUser: vi.fn<(...a: unknown[]) => Promise<string[]>>(),
  },
  orgRepoMock: {
    listMembersWithRoleForOrg: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    listMemberUserIdsForOrg: vi.fn<(...a: unknown[]) => Promise<string[]>>(),
    listOrgsForUser: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    getMemberRoleInActiveOrg: vi.fn<(...a: unknown[]) => Promise<string | null>>(),
  },
  superadminMock: {
    listSuperadminUserIds: vi.fn<() => Promise<string[]>>(),
  },
  workspaceRepoMock: {
    getWorkspaceByIdActive: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
}))
vi.mock('@server/domain/workspaces/memberships/workspaceMembershipRepository.js', () => workspaceMembershipMock)
vi.mock('@server/domain/teams/teamMembershipRepository.js', () => teamMembershipMock)
vi.mock('@server/domain/orgs/orgRepository.js', () => orgRepoMock)
vi.mock('@server/infrastructure/auth/superadminBootstrap.js', () => superadminMock)
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => workspaceRepoMock)

import { resolveScopedRecipients } from '../recipients.js'

beforeEach(() => {
  workspaceMembershipMock.listMembershipsForWorkspace.mockReset()
  workspaceMembershipMock.listTeamGrantsForWorkspace.mockReset()
  workspaceMembershipMock.listMembershipsForTeam.mockReset()
  teamMembershipMock.listTeamMembers.mockReset()
  teamMembershipMock.listTeamsForUser.mockReset()
  orgRepoMock.listMembersWithRoleForOrg.mockReset()
  superadminMock.listSuperadminUserIds.mockReset()
  workspaceRepoMock.getWorkspaceByIdActive.mockReset()
  // By default the creator is a direct member of the workspace.
  workspaceMembershipMock.getDirectMembershipForUser.mockReset().mockResolvedValue({ subjectId: 'creator' })
  orgRepoMock.getMemberRoleInActiveOrg.mockReset().mockResolvedValue(null)
})

describe('scope: superadmin', () => {
  it('returns every superadmin user id', async () => {
    superadminMock.listSuperadminUserIds.mockResolvedValue(['sa-1', 'sa-2'])
    const result = await resolveScopedRecipients({ kind: 'superadmin' }, {})
    expect(result.sort()).toEqual(['sa-1', 'sa-2'])
  })
})

describe('scope: workspace', () => {
  it('returns only users with matching roles, including team-mediated grants', async () => {
    workspaceMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-admin-1', role: 'admin' },
      { subjectType: 'user', subjectId: 'u-tester-1', role: 'tester' },
      { subjectType: 'user', subjectId: 'u-reviewer-1', role: 'reviewer' },
      { subjectType: 'team', subjectId: 't-1', role: 'admin' }, // team-grant admin
    ])
    teamMembershipMock.listTeamMembers.mockResolvedValueOnce([
      { userId: 'u-team-admin-1' },
      { userId: 'u-team-admin-2' },
    ])

    const result = await resolveScopedRecipients(
      { kind: 'workspace', roles: ['admin'] },
      { workspaceId: 'w-1' },
    )

    expect(result.sort()).toEqual(['u-admin-1', 'u-team-admin-1', 'u-team-admin-2'])
  })

  it('returns empty when no membership matches the role list', async () => {
    workspaceMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-tester-1', role: 'tester' },
    ])
    const result = await resolveScopedRecipients(
      { kind: 'workspace', roles: ['admin'] },
      { workspaceId: 'w-1' },
    )
    expect(result).toEqual([])
  })

  it('returns empty (with warn) when workspaceId is missing from context', async () => {
    const result = await resolveScopedRecipients(
      { kind: 'workspace', roles: ['admin'] },
      {},
    )
    expect(result).toEqual([])
  })

  it('admits multiple roles in the role list', async () => {
    workspaceMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-admin', role: 'admin' },
      { subjectType: 'user', subjectId: 'u-tester', role: 'tester' },
      { subjectType: 'user', subjectId: 'u-reviewer', role: 'reviewer' },
    ])
    const result = await resolveScopedRecipients(
      { kind: 'workspace', roles: ['admin', 'tester'] },
      { workspaceId: 'w-1' },
    )
    expect(result.sort()).toEqual(['u-admin', 'u-tester'])
  })

  it('includes org owners as implicit admins when the role list includes admin', async () => {
    // The auth middleware grants org owners admin on every
    // workspace in their org without an explicit membership doc.
    // The fan-out must mirror that — otherwise an org owner who
    // opted in via Settings receives nothing because they have
    // no direct/team membership to be found.
    workspaceMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-tester', role: 'tester' },
    ])
    workspaceRepoMock.getWorkspaceByIdActive.mockResolvedValue({
      _id: 'w-1',
      orgId: 'o-1',
    })
    orgRepoMock.listMembersWithRoleForOrg.mockResolvedValue([
      { userId: 'u-owner', role: 'owner' },
      { userId: 'u-org-admin', role: 'admin' }, // org admin, NOT workspace-implicit
    ])

    const result = await resolveScopedRecipients(
      { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] },
      { workspaceId: 'w-1' },
    )

    // Tester explicit member + owner implicit admin.
    expect(result.sort()).toEqual(['u-owner', 'u-tester'])
    // Org admin is NOT implicitly a workspace admin (only owners).
    expect(result).not.toContain('u-org-admin')
  })

  it('does NOT include org owners when the role list excludes admin', async () => {
    // An event scoped to e.g. just `['tester']` doesn't grant the
    // implicit-admin path — an org owner isn't an implicit tester.
    workspaceMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-tester', role: 'tester' },
    ])

    const result = await resolveScopedRecipients(
      { kind: 'workspace', roles: ['tester'] },
      { workspaceId: 'w-1' },
    )

    // workspaceRepo lookup not even attempted — the cheap pre-check
    // on the role set short-circuits.
    expect(workspaceRepoMock.getWorkspaceByIdActive).not.toHaveBeenCalled()
    expect(result).toEqual(['u-tester'])
  })

  it('dedupes when an org owner ALSO has an explicit workspace membership', async () => {
    // The org owner happens to be an explicit tester too — they
    // should appear ONCE in the recipient list (Set dedupes).
    workspaceMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-owner-and-tester', role: 'tester' },
    ])
    workspaceRepoMock.getWorkspaceByIdActive.mockResolvedValue({
      _id: 'w-1',
      orgId: 'o-1',
    })
    orgRepoMock.listMembersWithRoleForOrg.mockResolvedValue([
      { userId: 'u-owner-and-tester', role: 'owner' },
    ])

    const result = await resolveScopedRecipients(
      { kind: 'workspace', roles: ['admin', 'tester', 'reviewer'] },
      { workspaceId: 'w-1' },
    )
    expect(result).toEqual(['u-owner-and-tester'])
  })
})

describe('scope: org', () => {
  it('returns only members with matching org roles', async () => {
    orgRepoMock.listMembersWithRoleForOrg.mockResolvedValue([
      { userId: 'u-owner', role: 'owner' },
      { userId: 'u-admin', role: 'admin' },
      { userId: 'u-billing', role: 'billing' },
      { userId: 'u-member', role: 'member' },
    ])

    const result = await resolveScopedRecipients(
      { kind: 'org', roles: ['owner', 'admin'] },
      { orgId: 'org-1' },
    )

    expect(result.sort()).toEqual(['u-admin', 'u-owner'])
  })

  it('returns empty when orgId missing', async () => {
    const result = await resolveScopedRecipients({ kind: 'org', roles: ['admin'] }, {})
    expect(result).toEqual([])
  })
})

describe('scope: team', () => {
  it('returns every team member, deduped', async () => {
    teamMembershipMock.listTeamMembers.mockResolvedValue([
      { userId: 'u-1' },
      { userId: 'u-2' },
      { userId: 'u-1' }, // dup
    ])
    const result = await resolveScopedRecipients({ kind: 'team' }, { teamId: 't-1' })
    expect(result.sort()).toEqual(['u-1', 'u-2'])
  })

  it('returns empty when teamId missing', async () => {
    const result = await resolveScopedRecipients({ kind: 'team' }, {})
    expect(result).toEqual([])
  })
})

describe('scope: creatorAndTeam', () => {
  it('returns creator + members of every team the creator is in that has a workspace grant', async () => {
    teamMembershipMock.listTeamsForUser.mockResolvedValue(['t-1', 't-2', 't-3'])
    // Only t-1 and t-2 have grants on the workspace; t-3 does not.
    workspaceMembershipMock.listTeamGrantsForWorkspace.mockResolvedValue([
      { subjectType: 'team', subjectId: 't-1', role: 'admin' },
      { subjectType: 'team', subjectId: 't-2', role: 'tester' },
    ])
    teamMembershipMock.listTeamMembers
      .mockResolvedValueOnce([{ userId: 'creator' }, { userId: 'mate-1' }])
      .mockResolvedValueOnce([{ userId: 'mate-2' }])

    const result = await resolveScopedRecipients(
      { kind: 'creatorAndTeam' },
      { creatorUserId: 'creator', workspaceId: 'w-1' },
    )

    expect(result.sort()).toEqual(['creator', 'mate-1', 'mate-2'])
  })

  it('returns just the creator when they have no teams', async () => {
    teamMembershipMock.listTeamsForUser.mockResolvedValue([])
    const result = await resolveScopedRecipients(
      { kind: 'creatorAndTeam' },
      { creatorUserId: 'creator', workspaceId: 'w-1' },
    )
    expect(result).toEqual(['creator'])
  })

  it('returns just the creator when none of their teams have a workspace grant', async () => {
    teamMembershipMock.listTeamsForUser.mockResolvedValue(['t-1'])
    workspaceMembershipMock.listTeamGrantsForWorkspace.mockResolvedValue([])
    const result = await resolveScopedRecipients(
      { kind: 'creatorAndTeam' },
      { creatorUserId: 'creator', workspaceId: 'w-1' },
    )
    expect(result).toEqual(['creator'])
  })

  // A schedule's creator could be changed to anyone before its update
  // route refused it; such a creator, or one who has left, gets nothing.
  it('leaves out a creator who can no longer open the workspace', async () => {
    teamMembershipMock.listTeamsForUser.mockResolvedValue([])
    workspaceMembershipMock.getDirectMembershipForUser.mockResolvedValue(null)
    workspaceRepoMock.getWorkspaceByIdActive.mockResolvedValue({ _id: 'w-1', orgId: 'org-1' })
    orgRepoMock.getMemberRoleInActiveOrg.mockResolvedValue('member')
    const result = await resolveScopedRecipients(
      { kind: 'creatorAndTeam' },
      { creatorUserId: 'stranger', workspaceId: 'w-1' },
    )
    expect(result).toEqual([])
  })

  it("keeps a creator who owns the workspace's org, with no direct membership", async () => {
    teamMembershipMock.listTeamsForUser.mockResolvedValue([])
    workspaceMembershipMock.getDirectMembershipForUser.mockResolvedValue(null)
    workspaceRepoMock.getWorkspaceByIdActive.mockResolvedValue({ _id: 'w-1', orgId: 'org-1' })
    orgRepoMock.getMemberRoleInActiveOrg.mockResolvedValue('owner')
    const result = await resolveScopedRecipients(
      { kind: 'creatorAndTeam' },
      { creatorUserId: 'creator', workspaceId: 'w-1' },
    )
    expect(result).toEqual(['creator'])
  })

  it('returns empty when creatorUserId missing', async () => {
    const result = await resolveScopedRecipients({ kind: 'creatorAndTeam' }, {})
    expect(result).toEqual([])
  })

  it('returns just the creator when workspaceId missing (degrades safely)', async () => {
    const result = await resolveScopedRecipients(
      { kind: 'creatorAndTeam' },
      { creatorUserId: 'creator' },
    )
    expect(result).toEqual(['creator'])
  })
})
