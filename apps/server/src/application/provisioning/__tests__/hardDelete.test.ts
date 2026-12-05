/**
 * hardDeleteOrg / hardDeleteWorkspace — files first, records second, then
 * files again for any run that uploaded while the delete was going.
 *
 * Mocks the domain cascades and the two file stores at the module
 * boundary so the order of calls can be checked. The real-disk, real-
 * database version lives in `runFileCleanup.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => {
  const calls: string[] = []
  return {
    calls,
    hardDeleteOrgCascade: vi.fn(async (orgId: string) => {
      calls.push(`orgCascade:${orgId}`)
      return { workspaces: 0, members: 0, scopedDocs: 0 }
    }),
    hardDeleteWorkspaceCascade: vi.fn(async (wsId: string) => {
      calls.push(`wsCascade:${wsId}`)
      return { scopedDocs: 0, workspaceDeleted: true }
    }),
    getOrgIdForWorkspace: vi.fn(async (_wsId: string) => 'org-1' as string | null),
    listSetIdsForWorkspace: vi.fn(async (_wsId: string) => ['set-1', 'set-2']),
    runDeleteOrg: vi.fn(async (orgId: string) => {
      calls.push(`runFiles:org:${orgId}`)
    }),
    runDeleteWorkspace: vi.fn(async (orgId: string, wsId: string) => {
      calls.push(`runFiles:ws:${orgId}/${wsId}`)
    }),
    setDeleteOrg: vi.fn(async (orgId: string) => {
      calls.push(`setFiles:org:${orgId}`)
    }),
    setDeleteSet: vi.fn(async (orgId: string, setId: string) => {
      calls.push(`setFiles:set:${orgId}/${setId}`)
    }),
  }
})

vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  hardDeleteOrgCascade: (orgId: string) => hoisted.hardDeleteOrgCascade(orgId),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getOrgIdForWorkspace: (wsId: string) => hoisted.getOrgIdForWorkspace(wsId),
  hardDeleteWorkspaceCascade: (wsId: string) => hoisted.hardDeleteWorkspaceCascade(wsId),
}))
vi.mock('@server/domain/testDataSets/index.js', () => ({
  listSetIdsForWorkspace: (wsId: string) => hoisted.listSetIdsForWorkspace(wsId),
}))
vi.mock('@server/infrastructure/runArtifacts/index.js', () => ({
  getRunArtifactStore: () => ({
    deleteOrg: hoisted.runDeleteOrg,
    deleteWorkspace: hoisted.runDeleteWorkspace,
  }),
  getSharedSetFileStore: () => ({
    deleteOrg: hoisted.setDeleteOrg,
    deleteSet: hoisted.setDeleteSet,
  }),
}))

import { hardDeleteOrg, hardDeleteWorkspace } from '../hardDelete.js'

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.calls.length = 0
  hoisted.getOrgIdForWorkspace.mockResolvedValue('org-1')
  hoisted.listSetIdsForWorkspace.mockResolvedValue(['set-1', 'set-2'])
})

describe('hardDeleteOrg', () => {
  it('deletes the files before the records, then again after them', async () => {
    await hardDeleteOrg('org-1')
    expect(hoisted.calls).toEqual([
      'runFiles:org:org-1',
      'setFiles:org:org-1',
      'orgCascade:org-1',
      'runFiles:org:org-1',
      'setFiles:org:org-1',
    ])
  })

  it('logs a failed second pass instead of failing the delete', async () => {
    hoisted.runDeleteOrg
      .mockImplementationOnce(async (orgId: string) => {
        hoisted.calls.push(`runFiles:org:${orgId}`)
      })
      .mockRejectedValueOnce(new Error('SlowDown'))
    const log = vi.fn()
    await expect(hardDeleteOrg('org-1', log)).resolves.toBeDefined()
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('second pass for org org-1 failed: SlowDown'))
  })

  it('leaves the records in place when a file delete fails, so a retry knows what to delete', async () => {
    hoisted.setDeleteOrg.mockRejectedValueOnce(new Error('AccessDenied'))
    await expect(hardDeleteOrg('org-1')).rejects.toThrow(/AccessDenied/)
    expect(hoisted.hardDeleteOrgCascade).not.toHaveBeenCalled()
  })
})

describe('hardDeleteWorkspace', () => {
  it('deletes its run files and each data set\'s files before the records, then again after', async () => {
    await hardDeleteWorkspace('ws-1')
    const filePass = ['runFiles:ws:org-1/ws-1', 'setFiles:set:org-1/set-1', 'setFiles:set:org-1/set-2']
    expect(hoisted.calls).toEqual([...filePass, 'wsCascade:ws-1', ...filePass])
    // The data set ids are read once, before the records go.
    expect(hoisted.listSetIdsForWorkspace).toHaveBeenCalledTimes(1)
  })

  it('leaves the records in place when a file delete fails', async () => {
    hoisted.runDeleteWorkspace.mockRejectedValueOnce(new Error('EACCES'))
    await expect(hardDeleteWorkspace('ws-1')).rejects.toThrow(/EACCES/)
    expect(hoisted.hardDeleteWorkspaceCascade).not.toHaveBeenCalled()
  })

  it('still runs the record cascade for a workspace with no organization', async () => {
    hoisted.getOrgIdForWorkspace.mockResolvedValueOnce(null)
    await hardDeleteWorkspace('ws-1')
    expect(hoisted.calls).toEqual(['wsCascade:ws-1'])
  })
})
