import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock the Mongoose Team model before importing the repo. Vitest
// hoists vi.mock above the imports, so the repo sees the mocked
// model from the first call site. Same pattern as
// `workspaceMembershipRepository.test.ts`.
vi.mock('@server/db/models/Team.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/Team.js')>()
  return {
    ...actual,
    Team: {
      create: vi.fn(),
      findById: vi.fn(),
      find: vi.fn(),
      deleteOne: vi.fn(),
    },
  }
})

import {
  createTeam,
  updateTeam,
  deleteTeam,
  getTeamById,
  listTeamsInOrg,
  TeamNameAlreadyExistsError,
  TeamNotFoundError,
} from '@server/domain/teams/teamRepository.js'
import { Team } from '@server/db/models/Team.js'

beforeEach(() => {
  vi.mocked(Team.create).mockReset()
  vi.mocked(Team.findById).mockReset()
  vi.mocked(Team.find).mockReset()
  vi.mocked(Team.deleteOne).mockReset()
})

describe('createTeam', () => {
  it('creates a fresh row with a generated id', async () => {
    const created = { _id: 'auto-id', orgId: 'o1', name: 'Engineering', createdBy: 'u1' }
    vi.mocked(Team.create).mockResolvedValueOnce(created as never)

    const result = await createTeam({ orgId: 'o1', name: 'Engineering', createdBy: 'u1' })
    expect(Team.create).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'o1',
        name: 'Engineering',
        createdBy: 'u1',
      }),
    )
    expect(result).toBe(created)
  })

  it('honors an explicitly provided _id', async () => {
    vi.mocked(Team.create).mockResolvedValueOnce({} as never)
    await createTeam({ _id: 'custom-id', orgId: 'o1', name: 'QA', createdBy: 'u1' })
    expect(Team.create).toHaveBeenCalledWith(expect.objectContaining({ _id: 'custom-id' }))
  })

  it('translates a Mongo duplicate-key (E11000) error to TeamNameAlreadyExistsError', async () => {
    const dupErr = Object.assign(new Error('E11000 duplicate'), { code: 11000 })
    vi.mocked(Team.create).mockRejectedValueOnce(dupErr)

    await expect(
      createTeam({ orgId: 'o1', name: 'Engineering', createdBy: 'u1' }),
    ).rejects.toBeInstanceOf(TeamNameAlreadyExistsError)
  })

  it('passes through non-duplicate errors verbatim', async () => {
    const other = new Error('unrelated mongo failure')
    vi.mocked(Team.create).mockRejectedValueOnce(other)

    await expect(
      createTeam({ orgId: 'o1', name: 'Engineering', createdBy: 'u1' }),
    ).rejects.toBe(other)
  })
})

describe('getTeamById', () => {
  it('returns the team when one exists', async () => {
    const team = { _id: 't1', orgId: 'o1', name: 'Eng' }
    vi.mocked(Team.findById).mockReturnValueOnce({ exec: () => Promise.resolve(team) } as never)
    expect(await getTeamById('t1')).toBe(team)
  })

  it('returns null when no team matches', async () => {
    vi.mocked(Team.findById).mockReturnValueOnce({ exec: () => Promise.resolve(null) } as never)
    expect(await getTeamById('missing')).toBeNull()
  })
})

describe('listTeamsInOrg', () => {
  it('lists teams sorted by createdAt', async () => {
    const teams = [{ _id: 't1' }, { _id: 't2' }]
    vi.mocked(Team.find).mockReturnValueOnce({
      sort: () => ({ exec: () => Promise.resolve(teams) }),
    } as never)
    expect(await listTeamsInOrg('o1')).toEqual(teams)
    expect(Team.find).toHaveBeenCalledWith({ orgId: 'o1' })
  })
})

describe('updateTeam', () => {
  it('throws TeamNotFoundError when the team is missing', async () => {
    vi.mocked(Team.findById).mockReturnValueOnce({ exec: () => Promise.resolve(null) } as never)
    await expect(updateTeam('t-missing', { name: 'New' })).rejects.toBeInstanceOf(TeamNotFoundError)
  })

  it('updates name and description', async () => {
    const saveSpy = vi.fn().mockResolvedValue(undefined)
    const existing = {
      _id: 't1',
      orgId: 'o1',
      name: 'old',
      description: 'old desc',
      save: saveSpy,
    }
    vi.mocked(Team.findById).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)
    const result = await updateTeam('t1', { name: 'new', description: 'new desc' })
    expect(existing.name).toBe('new')
    expect(existing.description).toBe('new desc')
    expect(saveSpy).toHaveBeenCalled()
    expect(result).toBe(existing)
  })

  it('translates duplicate-key on rename to TeamNameAlreadyExistsError', async () => {
    const saveSpy = vi.fn().mockRejectedValueOnce(Object.assign(new Error('E11000'), { code: 11000 }))
    const existing = { _id: 't1', orgId: 'o1', name: 'orig', save: saveSpy }
    vi.mocked(Team.findById).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)
    await expect(updateTeam('t1', { name: 'taken' })).rejects.toBeInstanceOf(
      TeamNameAlreadyExistsError,
    )
  })
})

describe('deleteTeam', () => {
  it('removes the team', async () => {
    vi.mocked(Team.deleteOne).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 1 }),
    } as never)
    await expect(deleteTeam('t1')).resolves.toBeUndefined()
    expect(Team.deleteOne).toHaveBeenCalledWith({ _id: 't1' })
  })

  it('throws TeamNotFoundError when no row matched', async () => {
    vi.mocked(Team.deleteOne).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 0 }),
    } as never)
    await expect(deleteTeam('missing')).rejects.toBeInstanceOf(TeamNotFoundError)
  })
})
