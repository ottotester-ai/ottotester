import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/db/models/TeamMember.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/TeamMember.js')>()
  return {
    ...actual,
    TeamMember: {
      find: vi.fn(),
      deleteMany: vi.fn(),
    },
  }
})

vi.mock('@server/db/models/Team.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/Team.js')>()
  return {
    ...actual,
    Team: {
      find: vi.fn(),
    },
  }
})

import {
  cascadeOnTeamDelete,
  cascadeOnOrgMemberRemoval,
} from '@server/domain/teams/cascade.js'
import { TeamMember } from '@server/db/models/TeamMember.js'
import { Team } from '@server/db/models/Team.js'

beforeEach(() => {
  vi.mocked(TeamMember.find).mockReset()
  vi.mocked(TeamMember.deleteMany).mockReset()
  vi.mocked(Team.find).mockReset()
})

describe('cascadeOnTeamDelete', () => {
  it('removes every TeamMember row for the team', async () => {
    vi.mocked(TeamMember.deleteMany).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 4 }),
    } as never)
    const result = await cascadeOnTeamDelete('t1')
    expect(TeamMember.deleteMany).toHaveBeenCalledWith({ teamId: 't1' })
    expect(result.removed).toBe(4)
  })

  it('returns 0 when no members exist', async () => {
    vi.mocked(TeamMember.deleteMany).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 0 }),
    } as never)
    const result = await cascadeOnTeamDelete('t-empty')
    expect(result.removed).toBe(0)
  })
})

describe('cascadeOnOrgMemberRemoval', () => {
  it('no-ops when the user has no team memberships at all', async () => {
    vi.mocked(TeamMember.find).mockReturnValueOnce({
      select: () => ({ lean: () => Promise.resolve([]) }),
    } as never)
    const result = await cascadeOnOrgMemberRemoval('u1', 'o1')
    expect(result).toEqual({ removed: 0, affectedTeamIds: [] })
    expect(Team.find).not.toHaveBeenCalled()
    expect(TeamMember.deleteMany).not.toHaveBeenCalled()
  })

  it('removes only the team memberships scoped to the given org', async () => {
    vi.mocked(TeamMember.find).mockReturnValueOnce({
      select: () => ({
        lean: () =>
          Promise.resolve([
            { _id: 'tm-1', teamId: 't1' },
            { _id: 'tm-2', teamId: 't2' },
            { _id: 'tm-3', teamId: 't3' },
          ]),
      }),
    } as never)
    // Only t1 and t3 are in org o1; t2 is in a different org.
    vi.mocked(Team.find).mockReturnValueOnce({
      select: () => ({ lean: () => Promise.resolve([{ _id: 't1' }, { _id: 't3' }]) }),
    } as never)
    vi.mocked(TeamMember.deleteMany).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 2 }),
    } as never)

    const result = await cascadeOnOrgMemberRemoval('u1', 'o1')
    expect(TeamMember.deleteMany).toHaveBeenCalledWith({ _id: { $in: ['tm-1', 'tm-3'] } })
    expect(result.removed).toBe(2)
    expect(result.affectedTeamIds.sort()).toEqual(['t1', 't3'])
  })

  it('no-ops when none of the user\'s teams belong to the given org', async () => {
    vi.mocked(TeamMember.find).mockReturnValueOnce({
      select: () => ({
        lean: () => Promise.resolve([{ _id: 'tm-1', teamId: 't-other' }]),
      }),
    } as never)
    vi.mocked(Team.find).mockReturnValueOnce({
      select: () => ({ lean: () => Promise.resolve([]) }),
    } as never)
    const result = await cascadeOnOrgMemberRemoval('u1', 'o1')
    expect(result).toEqual({ removed: 0, affectedTeamIds: [] })
    expect(TeamMember.deleteMany).not.toHaveBeenCalled()
  })
})
