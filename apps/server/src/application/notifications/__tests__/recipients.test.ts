/**
 * Workspace member fan-out resolution.
 *
 * Two paths exercised:
 *   1. Direct user memberships → unique user IDs in the result.
 *   2. Team-mediated grants → each team's members get expanded.
 *
 * Dedup must hold across both paths (a user who is BOTH a direct
 * member AND in a granted team appears once).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { wsMembershipMock, teamMembershipMock } = vi.hoisted(() => ({
  wsMembershipMock: {
    listMembershipsForWorkspace: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  },
  teamMembershipMock: {
    listTeamMembers: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  },
}))
vi.mock('@server/domain/workspaces/memberships/workspaceMembershipRepository.js', () => wsMembershipMock)
vi.mock('@server/domain/teams/teamMembershipRepository.js', () => teamMembershipMock)

import { resolveWorkspaceMemberUserIds } from '../recipients.js'

beforeEach(() => {
  wsMembershipMock.listMembershipsForWorkspace.mockReset()
  teamMembershipMock.listTeamMembers.mockReset()
})

describe('resolveWorkspaceMemberUserIds', () => {
  it('returns direct user memberships only when no team grants', async () => {
    wsMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-1' },
      { subjectType: 'user', subjectId: 'u-2' },
    ])

    const result = await resolveWorkspaceMemberUserIds('w-1')

    expect(result.sort()).toEqual(['u-1', 'u-2'])
    expect(teamMembershipMock.listTeamMembers).not.toHaveBeenCalled()
  })

  it('expands team grants to underlying user IDs', async () => {
    wsMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-1' },
      { subjectType: 'team', subjectId: 't-1' },
    ])
    teamMembershipMock.listTeamMembers.mockResolvedValueOnce([
      { userId: 'u-2' },
      { userId: 'u-3' },
    ])

    const result = await resolveWorkspaceMemberUserIds('w-1')

    expect(result.sort()).toEqual(['u-1', 'u-2', 'u-3'])
  })

  it('deduplicates users who appear via both direct and team paths', async () => {
    wsMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'user', subjectId: 'u-1' },
      { subjectType: 'team', subjectId: 't-1' },
    ])
    // u-1 is also a member of t-1 — must not appear twice.
    teamMembershipMock.listTeamMembers.mockResolvedValueOnce([
      { userId: 'u-1' },
      { userId: 'u-2' },
    ])

    const result = await resolveWorkspaceMemberUserIds('w-1')

    expect(result.sort()).toEqual(['u-1', 'u-2'])
  })

  it('handles multiple team grants in parallel', async () => {
    wsMembershipMock.listMembershipsForWorkspace.mockResolvedValue([
      { subjectType: 'team', subjectId: 't-1' },
      { subjectType: 'team', subjectId: 't-2' },
    ])
    teamMembershipMock.listTeamMembers
      .mockResolvedValueOnce([{ userId: 'u-1' }])
      .mockResolvedValueOnce([{ userId: 'u-2' }])

    const result = await resolveWorkspaceMemberUserIds('w-1')

    expect(result.sort()).toEqual(['u-1', 'u-2'])
    expect(teamMembershipMock.listTeamMembers).toHaveBeenCalledTimes(2)
  })

  it('returns an empty array when the workspace has no memberships', async () => {
    wsMembershipMock.listMembershipsForWorkspace.mockResolvedValue([])
    const result = await resolveWorkspaceMemberUserIds('w-1')
    expect(result).toEqual([])
  })
})
