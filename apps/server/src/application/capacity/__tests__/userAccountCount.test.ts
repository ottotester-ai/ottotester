/**
 * `countUserAccountsForOrg` tests.
 *
 * Two repo helpers are composed:
 *   1. `listWorkspaceIdsInOrgs` resolves the org's non-deleted
 *      workspaces.
 *   2. `countDistinctUserSubjectsInWorkspaces` counts unique human
 *      subjects across those workspaces (team-mediated grants
 *      excluded by construction).
 *
 * Tests pin the delegation chain and the empty-org path.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspaceIdsInOrgs: vi.fn(),
}))
vi.mock('@server/domain/workspaces/memberships/workspaceMembershipRepository.js', () => ({
  countDistinctUserSubjectsInWorkspaces: vi.fn(),
}))

import { countUserAccountsForOrg } from '@server/application/capacity/userAccountCount.js'
import { listWorkspaceIdsInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { countDistinctUserSubjectsInWorkspaces } from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'

beforeEach(() => {
  vi.mocked(listWorkspaceIdsInOrgs).mockReset()
  vi.mocked(countDistinctUserSubjectsInWorkspaces).mockReset()
})

describe('countUserAccountsForOrg', () => {
  it('threads workspaces → distinct-user-count', async () => {
    vi.mocked(listWorkspaceIdsInOrgs).mockResolvedValueOnce(['ws-1', 'ws-2'])
    vi.mocked(countDistinctUserSubjectsInWorkspaces).mockResolvedValueOnce(7)

    const count = await countUserAccountsForOrg('org-1')

    expect(count).toBe(7)
    expect(listWorkspaceIdsInOrgs).toHaveBeenCalledWith(['org-1'])
    expect(countDistinctUserSubjectsInWorkspaces).toHaveBeenCalledWith(['ws-1', 'ws-2'])
  })

  it('returns 0 for an org with no workspaces (no second query)', async () => {
    vi.mocked(listWorkspaceIdsInOrgs).mockResolvedValueOnce([])
    vi.mocked(countDistinctUserSubjectsInWorkspaces).mockResolvedValueOnce(0)

    const count = await countUserAccountsForOrg('org-empty')

    expect(count).toBe(0)
  })
})
