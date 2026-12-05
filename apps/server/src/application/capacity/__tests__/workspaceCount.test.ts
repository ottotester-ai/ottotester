/**
 * `countWorkspacesForOrg` tests.
 *
 * Mirrors `applicationCount.test.ts` — mock the underlying repo
 * helper, exercise the composer's contract. The composer just
 * counts the result of `listWorkspaceIdsInOrgs` (which already
 * filters out soft-deleted), so the test pins that delegation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspaceIdsInOrgs: vi.fn(),
}))

import { countWorkspacesForOrg } from '@server/application/capacity/workspaceCount.js'
import { listWorkspaceIdsInOrgs } from '@server/domain/workspaces/workspaceRepository.js'

beforeEach(() => {
  vi.mocked(listWorkspaceIdsInOrgs).mockReset()
})

describe('countWorkspacesForOrg', () => {
  it('returns the length of the workspace-ids list for the org', async () => {
    vi.mocked(listWorkspaceIdsInOrgs).mockResolvedValueOnce(['ws-1', 'ws-2', 'ws-3'])

    const count = await countWorkspacesForOrg('org-1')

    expect(count).toBe(3)
    expect(listWorkspaceIdsInOrgs).toHaveBeenCalledWith(['org-1'])
  })

  it('returns 0 for an org with no workspaces', async () => {
    vi.mocked(listWorkspaceIdsInOrgs).mockResolvedValueOnce([])

    const count = await countWorkspacesForOrg('org-empty')

    expect(count).toBe(0)
  })
})
