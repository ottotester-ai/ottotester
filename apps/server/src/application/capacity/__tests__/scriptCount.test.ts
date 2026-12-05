/**
 * Tests for `countTestScriptsForOrg` — the
 * org test-script count, the customer-facing limit dimension.
 *
 * `TestScript` is workspace-scoped, so an org-level count fans out:
 * resolve the org's workspaces, then count scripts across them. Both
 * domain repositories are mocked — the test pins the fan-out
 * composition, not the Mongo `countDocuments` call.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const workspaceState = vi.hoisted(() => ({
  listWorkspaceIdsInOrgs: vi.fn(),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspaceIdsInOrgs: workspaceState.listWorkspaceIdsInOrgs,
}))

const scriptState = vi.hoisted(() => ({
  countByWorkspaces: vi.fn(),
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  countByWorkspaces: scriptState.countByWorkspaces,
}))

import { countTestScriptsForOrg } from '../scriptCount.js'

beforeEach(() => {
  workspaceState.listWorkspaceIdsInOrgs.mockReset()
  scriptState.countByWorkspaces.mockReset()
})

describe('countTestScriptsForOrg', () => {
  it('resolves the org workspaces, then counts scripts across them', async () => {
    workspaceState.listWorkspaceIdsInOrgs.mockResolvedValue(['ws-1', 'ws-2'])
    scriptState.countByWorkspaces.mockResolvedValue(37)

    const count = await countTestScriptsForOrg('org-1')

    expect(workspaceState.listWorkspaceIdsInOrgs).toHaveBeenCalledWith(['org-1'])
    expect(scriptState.countByWorkspaces).toHaveBeenCalledWith(['ws-1', 'ws-2'])
    expect(count).toBe(37)
  })

  it('returns 0 for an org with no workspaces', async () => {
    workspaceState.listWorkspaceIdsInOrgs.mockResolvedValue([])
    scriptState.countByWorkspaces.mockResolvedValue(0)

    const count = await countTestScriptsForOrg('org-empty')

    expect(count).toBe(0)
    // The empty workspace list still flows through — countByWorkspaces
    // short-circuits an empty list to 0 without a Mongo round-trip.
    expect(scriptState.countByWorkspaces).toHaveBeenCalledWith([])
  })
})
