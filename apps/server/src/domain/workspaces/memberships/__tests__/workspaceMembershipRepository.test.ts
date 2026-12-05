import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock the Mongoose model before importing the repo. Vitest hoists
// vi.mock above the imports, so the repo sees the mocked model from
// the first call site.
vi.mock('@server/db/models/WorkspaceMembership.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/db/models/WorkspaceMembership.js')>()
  return {
    ...actual,
    WorkspaceMembership: {
      create: vi.fn(),
      findOne: vi.fn(),
      find: vi.fn(),
      findById: vi.fn(),
      findOneAndUpdate: vi.fn(),
      updateOne: vi.fn(),
      countDocuments: vi.fn(),
      deleteOne: vi.fn(),
      deleteMany: vi.fn(),
    },
  }
})

import {
  grantMembership,
  updateMembershipRole,
  revokeMembership,
  maxRole,
  LastWorkspaceAdminError,
  WorkspaceMembershipAlreadyExistsError,
  WorkspaceMembershipNotFoundError,
} from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import { WorkspaceMembership } from '@server/db/models/WorkspaceMembership.js'

beforeEach(() => {
  vi.mocked(WorkspaceMembership.create).mockReset()
  vi.mocked(WorkspaceMembership.findOne).mockReset()
  vi.mocked(WorkspaceMembership.find).mockReset()
  vi.mocked(WorkspaceMembership.countDocuments).mockReset()
  vi.mocked(WorkspaceMembership.deleteOne).mockReset()
  vi.mocked(WorkspaceMembership.deleteMany).mockReset()
  vi.mocked(WorkspaceMembership.findOneAndUpdate).mockReset()
  vi.mocked(WorkspaceMembership.findById).mockReset()
  vi.mocked(WorkspaceMembership.updateOne).mockReset()
})

describe('grantMembership', () => {
  it('creates a fresh row with grantedOrigin defaulting to direct', async () => {
    const created = { _id: 'm-1', workspaceId: 'w1', subjectType: 'user', subjectId: 'u1', role: 'tester' }
    vi.mocked(WorkspaceMembership.create).mockResolvedValueOnce(created as never)

    const result = await grantMembership({
      workspaceId: 'w1',
      subjectType: 'user',
      subjectId: 'u1',
      role: 'tester',
      grantedBy: 'u2',
    })

    expect(WorkspaceMembership.create).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'w1',
        subjectType: 'user',
        subjectId: 'u1',
        role: 'tester',
        grantedBy: 'u2',
        grantedOrigin: 'direct',
      }),
    )
    expect(result).toBe(created)
  })

  it('translates a Mongo duplicate-key (E11000) error to WorkspaceMembershipAlreadyExistsError', async () => {
    const dupErr = Object.assign(new Error('E11000 duplicate'), { code: 11000 })
    vi.mocked(WorkspaceMembership.create).mockRejectedValueOnce(dupErr)

    await expect(
      grantMembership({
        workspaceId: 'w1',
        subjectType: 'user',
        subjectId: 'u1',
        role: 'tester',
        grantedBy: 'u2',
      }),
    ).rejects.toBeInstanceOf(WorkspaceMembershipAlreadyExistsError)
  })

  it('passes through non-duplicate errors verbatim', async () => {
    const other = new Error('unrelated mongo failure')
    vi.mocked(WorkspaceMembership.create).mockRejectedValueOnce(other)

    await expect(
      grantMembership({
        workspaceId: 'w1',
        subjectType: 'user',
        subjectId: 'u1',
        role: 'tester',
        grantedBy: 'u2',
      }),
    ).rejects.toBe(other)
  })

  it('honors an explicitly provided grantedOrigin (e.g. workspace-creator-auto)', async () => {
    vi.mocked(WorkspaceMembership.create).mockResolvedValueOnce({} as never)

    await grantMembership({
      workspaceId: 'w1',
      subjectType: 'user',
      subjectId: 'u1',
      role: 'admin',
      grantedBy: 'u1',
      grantedOrigin: 'workspace-creator-auto',
    })

    expect(WorkspaceMembership.create).toHaveBeenCalledWith(
      expect.objectContaining({ grantedOrigin: 'workspace-creator-auto' }),
    )
  })
})

describe('updateMembershipRole', () => {
  it('throws WorkspaceMembershipNotFoundError when no row matches', async () => {
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(null) } as never)

    await expect(updateMembershipRole('w1', 'user', 'u1', 'tester')).rejects.toBeInstanceOf(
      WorkspaceMembershipNotFoundError,
    )
  })

  it('rejects demoting the last user-admin and reverts the atomic update', async () => {
    const existing = { _id: 'm-1', workspaceId: 'w1', subjectType: 'user', subjectId: 'u1', role: 'admin' }
    const afterUpdate = { ...existing, role: 'tester' }
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)
    // The compensating-revert flow: atomic update applies, post-count finds 0 admins,
    // updateOne reverts the row, throw fires.
    vi.mocked(WorkspaceMembership.findOneAndUpdate).mockReturnValueOnce({
      exec: () => Promise.resolve(afterUpdate),
    } as never)
    vi.mocked(WorkspaceMembership.countDocuments).mockReturnValueOnce({ exec: () => Promise.resolve(0) } as never)
    vi.mocked(WorkspaceMembership.updateOne).mockReturnValueOnce({ exec: () => Promise.resolve({}) } as never)

    await expect(updateMembershipRole('w1', 'user', 'u1', 'tester')).rejects.toBeInstanceOf(
      LastWorkspaceAdminError,
    )
    // Revert was called with the admin role
    expect(WorkspaceMembership.updateOne).toHaveBeenCalledWith(
      { _id: 'm-1' },
      { $set: { role: 'admin' } },
    )
  })

  it('allows demoting an admin when other admins remain', async () => {
    const existing = { _id: 'm-1', workspaceId: 'w1', subjectType: 'user', subjectId: 'u1', role: 'admin' }
    const afterUpdate = { ...existing, role: 'tester' }
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)
    vi.mocked(WorkspaceMembership.findOneAndUpdate).mockReturnValueOnce({
      exec: () => Promise.resolve(afterUpdate),
    } as never)
    vi.mocked(WorkspaceMembership.countDocuments).mockReturnValueOnce({ exec: () => Promise.resolve(2) } as never)

    const result = await updateMembershipRole('w1', 'user', 'u1', 'tester')
    expect(result).toBe(afterUpdate)
    // No revert
    expect(WorkspaceMembership.updateOne).not.toHaveBeenCalled()
  })

  it('handles the concurrent-demote race by returning the current row instead of reverting', async () => {
    // Setup: findOne sees admin, but findOneAndUpdate returns null
    // because a racing demote already changed the role. The helper
    // should NOT revert — it should just return the current state.
    const existing = { _id: 'm-1', workspaceId: 'w1', subjectType: 'user', subjectId: 'u1', role: 'admin' }
    const current = { ...existing, role: 'reviewer' } // whatever the racing demote set
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)
    vi.mocked(WorkspaceMembership.findOneAndUpdate).mockReturnValueOnce({
      exec: () => Promise.resolve(null),
    } as never)
    vi.mocked(WorkspaceMembership.findById).mockReturnValueOnce({ exec: () => Promise.resolve(current) } as never)

    const result = await updateMembershipRole('w1', 'user', 'u1', 'tester')
    expect(result).toBe(current)
    expect(WorkspaceMembership.countDocuments).not.toHaveBeenCalled()
    expect(WorkspaceMembership.updateOne).not.toHaveBeenCalled()
  })

  it('allows promoting tester → admin without consulting admin count or going through the compensating path', async () => {
    const existing = {
      _id: 'm-1',
      workspaceId: 'w1',
      subjectType: 'user',
      subjectId: 'u1',
      role: 'tester',
      save: vi.fn(),
    }
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)

    const result = await updateMembershipRole('w1', 'user', 'u1', 'admin')
    expect(existing.role).toBe('admin')
    expect(existing.save).toHaveBeenCalled()
    expect(result).toBe(existing)
    // No atomic-update / count / revert path for promotions.
    expect(WorkspaceMembership.findOneAndUpdate).not.toHaveBeenCalled()
    expect(WorkspaceMembership.countDocuments).not.toHaveBeenCalled()
    expect(WorkspaceMembership.updateOne).not.toHaveBeenCalled()
  })
})

describe('revokeMembership', () => {
  it('throws WorkspaceMembershipNotFoundError when no row matches (user)', async () => {
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(null) } as never)

    await expect(revokeMembership('w1', 'user', 'u1')).rejects.toBeInstanceOf(
      WorkspaceMembershipNotFoundError,
    )
  })

  it('rejects revoking the last user-admin and re-inserts the row preserving identity', async () => {
    const existing = {
      _id: 'm-1',
      workspaceId: 'w1',
      subjectType: 'user',
      subjectId: 'u1',
      role: 'admin',
      grantedBy: 'u2',
      grantedOrigin: 'direct',
      deleteOne: vi.fn().mockResolvedValueOnce(undefined),
    }
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)
    vi.mocked(WorkspaceMembership.countDocuments).mockReturnValueOnce({ exec: () => Promise.resolve(0) } as never)
    vi.mocked(WorkspaceMembership.create).mockResolvedValueOnce({} as never)

    await expect(revokeMembership('w1', 'user', 'u1')).rejects.toBeInstanceOf(LastWorkspaceAdminError)
    // Delete fired first, then revert re-inserted with original identity.
    expect(existing.deleteOne).toHaveBeenCalled()
    expect(WorkspaceMembership.create).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: 'm-1',
        workspaceId: 'w1',
        subjectType: 'user',
        subjectId: 'u1',
        role: 'admin',
        grantedBy: 'u2',
        grantedOrigin: 'direct',
      }),
    )
  })

  it('allows revoking an admin when other admins remain', async () => {
    const existing = {
      _id: 'm-1',
      role: 'admin',
      deleteOne: vi.fn().mockResolvedValueOnce(undefined),
    }
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)
    vi.mocked(WorkspaceMembership.countDocuments).mockReturnValueOnce({ exec: () => Promise.resolve(1) } as never)

    await expect(revokeMembership('w1', 'user', 'u1')).resolves.toBeUndefined()
    expect(existing.deleteOne).toHaveBeenCalled()
    expect(WorkspaceMembership.create).not.toHaveBeenCalled()
  })

  it('allows revoking a non-admin without consulting admin count', async () => {
    const existing = { role: 'tester', deleteOne: vi.fn().mockResolvedValueOnce(undefined) }
    vi.mocked(WorkspaceMembership.findOne).mockReturnValueOnce({ exec: () => Promise.resolve(existing) } as never)

    await expect(revokeMembership('w1', 'user', 'u1')).resolves.toBeUndefined()
    expect(existing.deleteOne).toHaveBeenCalled()
    expect(WorkspaceMembership.countDocuments).not.toHaveBeenCalled()
  })

  it('team revocation does not check the user-admin invariant', async () => {
    vi.mocked(WorkspaceMembership.deleteOne).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 1 }),
    } as never)

    await expect(revokeMembership('w1', 'team', 't1')).resolves.toBeUndefined()
    expect(WorkspaceMembership.deleteOne).toHaveBeenCalledWith({
      workspaceId: 'w1',
      subjectType: 'team',
      subjectId: 't1',
    })
    expect(WorkspaceMembership.findOne).not.toHaveBeenCalled()
    expect(WorkspaceMembership.countDocuments).not.toHaveBeenCalled()
  })

  it('team revocation throws WorkspaceMembershipNotFoundError when nothing was deleted', async () => {
    vi.mocked(WorkspaceMembership.deleteOne).mockReturnValueOnce({
      exec: () => Promise.resolve({ deletedCount: 0 }),
    } as never)

    await expect(revokeMembership('w1', 'team', 't1')).rejects.toBeInstanceOf(
      WorkspaceMembershipNotFoundError,
    )
  })
})

describe('maxRole', () => {
  it('returns null for an empty list', () => {
    expect(maxRole([])).toBeNull()
  })

  it('returns the single role when only one is given', () => {
    expect(maxRole(['reviewer'])).toBe('reviewer')
  })

  it('picks admin over tester over reviewer (union/max)', () => {
    expect(maxRole(['reviewer', 'tester', 'admin'])).toBe('admin')
    expect(maxRole(['tester', 'reviewer'])).toBe('tester')
    expect(maxRole(['reviewer', 'reviewer', 'reviewer'])).toBe('reviewer')
  })
})
