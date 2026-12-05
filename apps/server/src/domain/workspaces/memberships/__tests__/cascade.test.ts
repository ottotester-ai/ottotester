import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/db/models/WorkspaceMembership.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/WorkspaceMembership.js')>()
  return {
    ...actual,
    WorkspaceMembership: {
      deleteMany: vi.fn(),
      find: vi.fn(),
    },
  }
})

import {
  cascadeOnWorkspaceHardDelete,
  cascadeOnOrgMemberRemoval,
  cascadeOnTeamDelete,
} from '@server/domain/workspaces/memberships/cascade.js'
import { WorkspaceMembership } from '@server/db/models/WorkspaceMembership.js'

beforeEach(() => {
  vi.mocked(WorkspaceMembership.deleteMany).mockReset()
  vi.mocked(WorkspaceMembership.find).mockReset()
})

describe('cascadeOnWorkspaceHardDelete', () => {
  it('removes every row for the workspace', async () => {
    vi.mocked(WorkspaceMembership.deleteMany).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 3 }),
    } as never)

    const result = await cascadeOnWorkspaceHardDelete('w1')
    expect(WorkspaceMembership.deleteMany).toHaveBeenCalledWith({ workspaceId: 'w1' })
    expect(result.removed).toBe(3)
  })

  it('returns 0 when no rows exist', async () => {
    vi.mocked(WorkspaceMembership.deleteMany).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 0 }),
    } as never)

    const result = await cascadeOnWorkspaceHardDelete('w-empty')
    expect(result.removed).toBe(0)
  })
})

describe('cascadeOnOrgMemberRemoval', () => {
  it('no-ops when the org has no workspaces', async () => {
    const result = await cascadeOnOrgMemberRemoval('u1', [])
    expect(result).toEqual({ removed: 0, affectedWorkspaceIds: [] })
    expect(WorkspaceMembership.find).not.toHaveBeenCalled()
    expect(WorkspaceMembership.deleteMany).not.toHaveBeenCalled()
  })

  it('removes direct user grants in the org and reports affected workspace ids', async () => {
    const matched = [
      { _id: 'm-1', workspaceId: 'w1' },
      { _id: 'm-2', workspaceId: 'w2' },
      { _id: 'm-3', workspaceId: 'w1' },
    ]
    vi.mocked(WorkspaceMembership.find).mockReturnValueOnce({
      select: () => ({ exec: () => Promise.resolve(matched) }),
    } as never)
    vi.mocked(WorkspaceMembership.deleteMany).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 3 }),
    } as never)

    const result = await cascadeOnOrgMemberRemoval('u1', ['w1', 'w2', 'w3'])
    expect(WorkspaceMembership.find).toHaveBeenCalledWith({
      subjectType: 'user',
      subjectId: 'u1',
      workspaceId: { $in: ['w1', 'w2', 'w3'] },
    })
    expect(WorkspaceMembership.deleteMany).toHaveBeenCalledWith({
      _id: { $in: ['m-1', 'm-2', 'm-3'] },
    })
    expect(result.removed).toBe(3)
    expect(result.affectedWorkspaceIds.sort()).toEqual(['w1', 'w2'])
  })

  it('no-ops when the user has no grants in this org', async () => {
    vi.mocked(WorkspaceMembership.find).mockReturnValueOnce({
      select: () => ({ exec: () => Promise.resolve([]) }),
    } as never)

    const result = await cascadeOnOrgMemberRemoval('u1', ['w1'])
    expect(result).toEqual({ removed: 0, affectedWorkspaceIds: [] })
    expect(WorkspaceMembership.deleteMany).not.toHaveBeenCalled()
  })
})

describe('cascadeOnTeamDelete', () => {
  it('removes every team-grant row and reports affected workspace ids', async () => {
    const matched = [
      { _id: 'm-1', workspaceId: 'w1' },
      { _id: 'm-2', workspaceId: 'w2' },
    ]
    vi.mocked(WorkspaceMembership.find).mockReturnValueOnce({
      select: () => ({ exec: () => Promise.resolve(matched) }),
    } as never)
    vi.mocked(WorkspaceMembership.deleteMany).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 2 }),
    } as never)

    const result = await cascadeOnTeamDelete('t1')
    expect(WorkspaceMembership.find).toHaveBeenCalledWith({ subjectType: 'team', subjectId: 't1' })
    expect(result.removed).toBe(2)
    expect(result.affectedWorkspaceIds.sort()).toEqual(['w1', 'w2'])
  })

  it('no-ops when the team has no grants', async () => {
    vi.mocked(WorkspaceMembership.find).mockReturnValueOnce({
      select: () => ({ exec: () => Promise.resolve([]) }),
    } as never)

    const result = await cascadeOnTeamDelete('t1')
    expect(result).toEqual({ removed: 0, affectedWorkspaceIds: [] })
    expect(WorkspaceMembership.deleteMany).not.toHaveBeenCalled()
  })
})
