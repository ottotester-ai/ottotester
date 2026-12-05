import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/db/models/TeamMember.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/TeamMember.js')>()
  return {
    ...actual,
    TeamMember: {
      create: vi.fn(),
      find: vi.fn(),
      deleteOne: vi.fn(),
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
  addTeamMember,
  removeTeamMember,
  listTeamMembers,
  listTeamsForUser,
  TeamMembershipAlreadyExistsError,
  TeamMembershipNotFoundError,
} from '@server/domain/teams/teamMembershipRepository.js'
import { TeamMember } from '@server/db/models/TeamMember.js'
import { Team } from '@server/db/models/Team.js'

beforeEach(() => {
  vi.mocked(TeamMember.create).mockReset()
  vi.mocked(TeamMember.find).mockReset()
  vi.mocked(TeamMember.deleteOne).mockReset()
  vi.mocked(TeamMember.deleteMany).mockReset()
  vi.mocked(Team.find).mockReset()
})

describe('addTeamMember', () => {
  it('writes a fresh row with addedBy + addedAt', async () => {
    const created = { _id: 'tm-1', teamId: 't1', userId: 'u1' }
    vi.mocked(TeamMember.create).mockResolvedValueOnce(created as never)
    const result = await addTeamMember('t1', 'u1', 'u2')
    expect(TeamMember.create).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 't1',
        userId: 'u1',
        addedBy: 'u2',
      }),
    )
    expect(result).toBe(created)
  })

  it('translates duplicate-key to TeamMembershipAlreadyExistsError', async () => {
    const dupErr = Object.assign(new Error('E11000'), { code: 11000 })
    vi.mocked(TeamMember.create).mockRejectedValueOnce(dupErr)
    await expect(addTeamMember('t1', 'u1', 'u2')).rejects.toBeInstanceOf(
      TeamMembershipAlreadyExistsError,
    )
  })

  it('passes through non-duplicate errors', async () => {
    const other = new Error('boom')
    vi.mocked(TeamMember.create).mockRejectedValueOnce(other)
    await expect(addTeamMember('t1', 'u1', 'u2')).rejects.toBe(other)
  })
})

describe('removeTeamMember', () => {
  it('removes a matching row', async () => {
    vi.mocked(TeamMember.deleteOne).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 1 }),
    } as never)
    await expect(removeTeamMember('t1', 'u1')).resolves.toBeUndefined()
    expect(TeamMember.deleteOne).toHaveBeenCalledWith({ teamId: 't1', userId: 'u1' })
  })

  it('throws TeamMembershipNotFoundError when no row matched', async () => {
    vi.mocked(TeamMember.deleteOne).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 0 }),
    } as never)
    await expect(removeTeamMember('t1', 'u1')).rejects.toBeInstanceOf(
      TeamMembershipNotFoundError,
    )
  })
})

describe('listTeamMembers', () => {
  it('lists rows for a team', async () => {
    const rows = [{ _id: 'tm-1' }, { _id: 'tm-2' }]
    vi.mocked(TeamMember.find).mockReturnValueOnce({ exec: () => Promise.resolve(rows) } as never)
    expect(await listTeamMembers('t1')).toEqual(rows)
    expect(TeamMember.find).toHaveBeenCalledWith({ teamId: 't1' })
  })
})

describe('listTeamsForUser', () => {
  it('returns [] when the user has no team memberships', async () => {
    vi.mocked(TeamMember.find).mockReturnValueOnce({
      select: () => ({ lean: () => Promise.resolve([]) }),
    } as never)
    expect(await listTeamsForUser('u1')).toEqual([])
    expect(Team.find).not.toHaveBeenCalled()
  })

  it('returns every teamId without an orgId filter', async () => {
    vi.mocked(TeamMember.find).mockReturnValueOnce({
      select: () => ({ lean: () => Promise.resolve([{ teamId: 't1' }, { teamId: 't2' }]) }),
    } as never)
    expect(await listTeamsForUser('u1')).toEqual(['t1', 't2'])
    expect(Team.find).not.toHaveBeenCalled()
  })

  it('narrows to the orgId when given', async () => {
    vi.mocked(TeamMember.find).mockReturnValueOnce({
      select: () => ({
        lean: () => Promise.resolve([{ teamId: 't1' }, { teamId: 't2' }, { teamId: 't3' }]),
      }),
    } as never)
    // Only t1 and t3 belong to org `o1`; t2 belongs to a different org.
    vi.mocked(Team.find).mockReturnValueOnce({
      select: () => ({
        lean: () => Promise.resolve([{ _id: 't1' }, { _id: 't3' }]),
      }),
    } as never)
    expect(await listTeamsForUser('u1', 'o1')).toEqual(['t1', 't3'])
    expect(Team.find).toHaveBeenCalledWith({ _id: { $in: ['t1', 't2', 't3'] }, orgId: 'o1' })
  })
})
