/**
 * userScope — matrix-visibility logic.
 *
 * Pins the "which events does this user see in the matrix" decision
 * for every scope kind. Cover one user shape per kind:
 *   - superadmin → only superadmin events visible
 *   - regular tester → workspace[tester,...] events visible; admin-
 *     only and superadmin-only events hidden
 *   - org admin → org[owner,admin] events visible; workspace events
 *     depend on their workspace memberships
 *   - user with no memberships → only the "anyone could be creator"
 *     events visible (creatorAndTeam scope)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { workspaceMembershipMock, workspaceRepoMock, teamMembershipMock, orgRepoMock, superadminMock } = vi.hoisted(() => ({
  workspaceMembershipMock: {
    listDirectMembershipsForUser: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    listMembershipsForTeam: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  },
  workspaceRepoMock: {
    findManyByIds: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  },
  teamMembershipMock: {
    listTeamsForUser: vi.fn<(...a: unknown[]) => Promise<string[]>>(),
  },
  orgRepoMock: {
    listOrgsForUser: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  },
  superadminMock: {
    listSuperadminUserIds: vi.fn<() => Promise<string[]>>(),
  },
}))
vi.mock('@server/domain/workspaces/memberships/workspaceMembershipRepository.js', () => workspaceMembershipMock)
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => workspaceRepoMock)
vi.mock('@server/domain/teams/teamMembershipRepository.js', () => teamMembershipMock)
vi.mock('@server/domain/orgs/orgRepository.js', () => orgRepoMock)
vi.mock('@server/infrastructure/auth/superadminBootstrap.js', () => superadminMock)

import { listEventsInScopeForUser, isEventVisibleToUser, describeRolesForUser } from '../userScope.js'

beforeEach(() => {
  workspaceMembershipMock.listDirectMembershipsForUser.mockReset()
  workspaceMembershipMock.listMembershipsForTeam.mockReset()
  workspaceRepoMock.findManyByIds.mockReset()
  teamMembershipMock.listTeamsForUser.mockReset()
  orgRepoMock.listOrgsForUser.mockReset()
  superadminMock.listSuperadminUserIds.mockReset()
  // Default empty so tests can opt into specific facts.
  superadminMock.listSuperadminUserIds.mockResolvedValue([])
  workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([])
  workspaceRepoMock.findManyByIds.mockResolvedValue([])
  teamMembershipMock.listTeamsForUser.mockResolvedValue([])
  orgRepoMock.listOrgsForUser.mockResolvedValue([])
})

describe('listEventsInScopeForUser', () => {
  it('regular tester sees run.* + schedule.dispatch_failed (creatorAndTeam open to all); NOT agent.budget_tripped or member.invited', async () => {
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-1', role: 'tester' },
    ])
    orgRepoMock.listOrgsForUser.mockResolvedValue([{ _id: 'o-1', role: 'member' }])

    const events = await listEventsInScopeForUser('u-1')
    const types = events.map((e) => e.type).sort()

    expect(types).toContain('run.failed')
    expect(types).toContain('run.regressed')
    expect(types).toContain('schedule.dispatch_failed') // creatorAndTeam scope — everyone in
    expect(types).not.toContain('agent.budget_tripped')
    expect(types).not.toContain('member.invited')
  })

  it('superadmin sees agent.budget_tripped (plus everything else they have role for)', async () => {
    superadminMock.listSuperadminUserIds.mockResolvedValue(['sa-1'])
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-1', role: 'admin' },
    ])
    orgRepoMock.listOrgsForUser.mockResolvedValue([{ _id: 'o-1', role: 'owner' }])

    const events = await listEventsInScopeForUser('sa-1')
    const types = events.map((e) => e.type).sort()

    expect(types).toContain('agent.budget_tripped')
    expect(types).toContain('run.failed')
    expect(types).toContain('member.invited') // they're an org owner
  })

  it('org admin sees member.invited; org member does not', async () => {
    orgRepoMock.listOrgsForUser.mockResolvedValueOnce([{ _id: 'o-1', role: 'admin' }])
    const adminEvents = await listEventsInScopeForUser('u-admin')
    expect(adminEvents.map((e) => e.type)).toContain('member.invited')

    orgRepoMock.listOrgsForUser.mockResolvedValueOnce([{ _id: 'o-1', role: 'member' }])
    const memberEvents = await listEventsInScopeForUser('u-member')
    expect(memberEvents.map((e) => e.type)).not.toContain('member.invited')
  })

  it('user with no memberships sees only creatorAndTeam events (anyone could be a creator)', async () => {
    const events = await listEventsInScopeForUser('u-fresh')
    const types = events.map((e) => e.type)
    expect(types).toEqual(['schedule.dispatch_failed'])
  })

  it('org owner with NO explicit workspace memberships still sees workspace-scoped events (implicit admin)', async () => {
    // Regression: the auth middleware grants org owners
    // an implicit workspace `admin` role at request time (so they
    // can access workspaces without an explicit membership doc).
    // The Notifications matrix MUST mirror that or org owners see
    // no workspace-scoped events (no run.failed, no run.regressed,
    // no run.completed) even though they're in fact in-scope.
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([])
    teamMembershipMock.listTeamsForUser.mockResolvedValue([])
    orgRepoMock.listOrgsForUser.mockResolvedValue([
      { _id: 'o-1', role: 'owner' },
    ])

    const events = await listEventsInScopeForUser('u-org-owner')
    const types = events.map((e) => e.type)
    // workspace-scoped events show up (the implicit `admin` matches
    // every run.* event's scope).
    expect(types).toContain('run.failed')
    expect(types).toContain('run.regressed')
    expect(types).toContain('run.completed')
    // org-scoped events also visible because they ARE the org owner.
    expect(types).toContain('member.invited')
  })

  it('team-mediated workspace admin grant still admits workspace:[admin] events', async () => {
    // User has no DIRECT workspace membership but is in a team that
    // has an admin grant on the workspace.
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([])
    teamMembershipMock.listTeamsForUser.mockResolvedValue(['t-1'])
    workspaceMembershipMock.listMembershipsForTeam.mockResolvedValue([
      { workspaceId: 'w-1', role: 'admin' },
    ])

    const events = await listEventsInScopeForUser('u-team-admin')
    // run.* is workspace:[admin,tester,reviewer] — admin matches.
    expect(events.map((e) => e.type)).toContain('run.failed')
  })

  it('returns events sorted by group then label (UI determinism)', async () => {
    superadminMock.listSuperadminUserIds.mockResolvedValue(['sa-1'])
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-1', role: 'admin' },
    ])
    orgRepoMock.listOrgsForUser.mockResolvedValue([{ _id: 'o-1', role: 'owner' }])

    const events = await listEventsInScopeForUser('sa-1')
    const groups = events.map((e) => e.group)
    // Lexicographic: Agents < Membership < Runs < Schedule
    const sortedGroups = [...groups].sort()
    expect(groups).toEqual(sortedGroups)
  })
})

describe('describeRolesForUser (role-context strip)', () => {
  it('workspace tester with one org member role: names both, not a Global Admin', async () => {
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-1', role: 'tester' },
    ])
    workspaceRepoMock.findManyByIds.mockResolvedValue([{ _id: 'w-1', name: 'Acme Web' }])
    orgRepoMock.listOrgsForUser.mockResolvedValue([{ _id: 'o-1', name: 'Acme Inc', role: 'member' }])

    const ctx = await describeRolesForUser('u-1')
    expect(ctx).toEqual({
      workspaces: [{ name: 'Acme Web', role: 'tester' }],
      orgs: [{ name: 'Acme Inc', role: 'member' }],
      isGlobalAdmin: false,
    })
  })

  it('superadmin flag surfaces as isGlobalAdmin', async () => {
    superadminMock.listSuperadminUserIds.mockResolvedValue(['sa-1'])
    const ctx = await describeRolesForUser('sa-1')
    expect(ctx.isGlobalAdmin).toBe(true)
  })

  it('takes the MAX role per workspace across direct + team grants', async () => {
    // Direct grant is reviewer; a team grants admin on the same
    // workspace — admin (the higher rank) wins.
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-1', role: 'reviewer' },
    ])
    teamMembershipMock.listTeamsForUser.mockResolvedValue(['t-1'])
    workspaceMembershipMock.listMembershipsForTeam.mockResolvedValue([
      { workspaceId: 'w-1', role: 'admin' },
    ])
    workspaceRepoMock.findManyByIds.mockResolvedValue([{ _id: 'w-1', name: 'Acme Web' }])

    const ctx = await describeRolesForUser('u-1')
    expect(ctx.workspaces).toEqual([{ name: 'Acme Web', role: 'admin' }])
  })

  it('drops a workspace whose name no longer resolves (deleted under a stale grant)', async () => {
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-gone', role: 'admin' },
    ])
    workspaceRepoMock.findManyByIds.mockResolvedValue([]) // not found
    const ctx = await describeRolesForUser('u-1')
    expect(ctx.workspaces).toEqual([])
  })

  it('org-owner implicit workspace reach is NOT expanded into per-workspace badges', async () => {
    // An org owner with no explicit/team workspace membership: the
    // strip shows the Org Owner badge only — not one badge per
    // workspace in the org (that would flood the strip).
    orgRepoMock.listOrgsForUser.mockResolvedValue([{ _id: 'o-1', name: 'Acme Inc', role: 'owner' }])
    const ctx = await describeRolesForUser('u-owner')
    expect(ctx.workspaces).toEqual([])
    expect(ctx.orgs).toEqual([{ name: 'Acme Inc', role: 'owner' }])
  })
})

describe('isEventVisibleToUser (defense-in-depth for PUT)', () => {
  it('rejects out-of-scope writes (tester writing agent.budget_tripped → false)', async () => {
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-1', role: 'tester' },
    ])
    const allowed = await isEventVisibleToUser('u-tester', 'agent.budget_tripped')
    expect(allowed).toBe(false)
  })

  it('allows in-scope writes (tester writing run.failed → true)', async () => {
    workspaceMembershipMock.listDirectMembershipsForUser.mockResolvedValue([
      { workspaceId: 'w-1', role: 'tester' },
    ])
    const allowed = await isEventVisibleToUser('u-tester', 'run.failed')
    expect(allowed).toBe(true)
  })
})
