/**
 * useCanI — frontend permission hook unit tests.
 *
 * Covers the three failure modes (loading, no membership, role
 * not allowed) and the success path. Mocks `useIdentity` directly
 * because the hook is a thin combinator over identity + the matrix
 * — no need to spin up the IdentityProvider for these tests.
 *
 * Now the org-tier matrix is governance-only — credentials,
 * testData, applications, etc. moved to the workspace tier and the
 * test cases here use the surviving org-tier actions instead.
 * Workspace-tier coverage for `useCanIWorkspace` is intentionally
 * minimal in PR 3 — the hook is a stub until PR 5 wires real
 * workspace role resolution into the identity model.
 */
import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Role } from '@ottotester/permissions'
import type { OrgWithRole } from '@/lib/api'

const mockUseIdentity = vi.fn()

vi.mock('../useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const { useCanI, useCanIWorkspace } = await import('../useCanI.js')

afterEach(() => {
  mockUseIdentity.mockReset()
})

function readyWithOrgs(
  orgs: OrgWithRole[],
  workspaceRoles?: Record<string, 'admin' | 'tester' | 'reviewer'>,
) {
  return {
    state: {
      status: 'ready' as const,
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs,
        workspaceRoles,
        needsOnboarding: false,
      },
    },
    refreshIdentity: vi.fn(),
  }
}

describe('useCanI', () => {
  it('returns false when identity is still loading', () => {
    mockUseIdentity.mockReturnValue({ state: { status: 'loading' }, refreshIdentity: vi.fn() })
    const { result } = renderHook(() => useCanI('members.invite', 'org-1'))
    expect(result.current).toBe(false)
  })

  it('returns false when orgId is null/undefined', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'owner', createdAt: '' },
    ]))
    expect(renderHook(() => useCanI('members.invite', null)).result.current).toBe(false)
    expect(renderHook(() => useCanI('members.invite', undefined)).result.current).toBe(false)
  })

  it('returns false when user has no membership in the requested org', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'owner', createdAt: '' },
    ]))
    const { result } = renderHook(() => useCanI('members.invite', 'org-OTHER'))
    expect(result.current).toBe(false)
  })

  it('returns true when role is in the matrix entry', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'admin', createdAt: '' },
    ]))
    expect(renderHook(() => useCanI('members.invite', 'org-1')).result.current).toBe(true)
  })

  it('returns false when role is NOT in the matrix entry', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'member', createdAt: '' },
    ]))
    expect(renderHook(() => useCanI('members.invite', 'org-1')).result.current).toBe(false)
  })

  it('honors per-org role for users in multiple orgs', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'owner', createdAt: '' },
      { _id: 'org-2', name: 'B', slug: 'b', role: 'member', createdAt: '' },
    ]))
    // Owner in org-1, member in org-2 — same hook, different orgIds, different answers.
    expect(renderHook(() => useCanI('org.delete', 'org-1')).result.current).toBe(true)
    expect(renderHook(() => useCanI('org.delete', 'org-2')).result.current).toBe(false)
  })

  it('billing role can read+write billing but cannot invite members', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'billing', createdAt: '' },
    ]))
    expect(renderHook(() => useCanI('billing.read', 'org-1')).result.current).toBe(true)
    expect(renderHook(() => useCanI('billing.write', 'org-1')).result.current).toBe(true)
    expect(renderHook(() => useCanI('members.invite', 'org-1')).result.current).toBe(false)
    expect(renderHook(() => useCanI('workspaces.create', 'org-1')).result.current).toBe(false)
  })

  it('member role can create workspaces (GitHub-style) but cannot manage members', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'member', createdAt: '' },
    ]))
    expect(renderHook(() => useCanI('workspaces.create', 'org-1')).result.current).toBe(true)
    expect(renderHook(() => useCanI('members.invite', 'org-1')).result.current).toBe(false)
    expect(renderHook(() => useCanI('billing.read', 'org-1')).result.current).toBe(false)
  })

  it('blocks admin from org.transferOwnership (owner-only tightening)', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'admin', createdAt: '' },
    ]))
    expect(renderHook(() => useCanI('org.transferOwnership', 'org-1')).result.current).toBe(false)
  })

  it('Role.<name> resolves to the literal at runtime (typed handle)', () => {
    // The const-object handle is pure renaming — same string at runtime,
    // interchangeable with the literal everywhere. Locks that contract
    // so a future change can't accidentally introduce a mapping layer.
    expect(Role.owner).toBe('owner')
    expect(Role.admin).toBe('admin')
    expect(Role.billing).toBe('billing')
    expect(Role.member).toBe('member')

    // Used interchangeably with literals in the matrix lookup.
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: Role.admin, createdAt: '' },
    ]))
    expect(renderHook(() => useCanI('members.invite', 'org-1')).result.current).toBe(true)
  })
})

describe('useCanIWorkspace (PR 5a hardened — real matrix dispatch)', () => {
  it('returns false when identity is still loading', () => {
    mockUseIdentity.mockReturnValue({ state: { status: 'loading' }, refreshIdentity: vi.fn() })
    expect(renderHook(() => useCanIWorkspace('credentials.write', 'ws-1')).result.current).toBe(false)
  })

  it('returns false when workspaceId is null/undefined', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'owner', createdAt: '' },
    ]))
    expect(renderHook(() => useCanIWorkspace('credentials.write', null)).result.current).toBe(false)
    expect(renderHook(() => useCanIWorkspace('credentials.write', undefined)).result.current).toBe(false)
  })

  it('returns false when identity has no workspaceRoles map at all (pre-PR-5a server)', () => {
    // Older server build returning the pre-PR-5a payload — no
    // workspaceRoles field. Hook treats missing == empty == 0 reach.
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'owner', createdAt: '' },
    ], undefined))
    expect(renderHook(() => useCanIWorkspace('credentials.write', 'ws-1')).result.current).toBe(false)
  })

  it('returns false when this workspace is absent from the map (no grant + not Owner)', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs([
      { _id: 'org-1', name: 'A', slug: 'a', role: 'member', createdAt: '' },
    ], { 'ws-OTHER': 'admin' }))
    expect(renderHook(() => useCanIWorkspace('credentials.write', 'ws-1')).result.current).toBe(false)
  })

  it('admin reaches every workspace-tier action', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs(
      [{ _id: 'org-1', name: 'A', slug: 'a', role: 'owner', createdAt: '' }],
      { 'ws-1': 'admin' },
    ))
    expect(renderHook(() => useCanIWorkspace('credentials.write', 'ws-1')).result.current).toBe(true)
    expect(renderHook(() => useCanIWorkspace('credentials.readPlaintext', 'ws-1')).result.current).toBe(true)
    expect(renderHook(() => useCanIWorkspace('workspaces.update', 'ws-1')).result.current).toBe(true)
    expect(renderHook(() => useCanIWorkspace('workspaceMembers.grant', 'ws-1')).result.current).toBe(true)
  })

  it('tester can write tests but cannot manage workspace members or update settings', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs(
      [{ _id: 'org-1', name: 'A', slug: 'a', role: 'member', createdAt: '' }],
      { 'ws-1': 'tester' },
    ))
    expect(renderHook(() => useCanIWorkspace('testCases.write', 'ws-1')).result.current).toBe(true)
    expect(renderHook(() => useCanIWorkspace('credentials.write', 'ws-1')).result.current).toBe(true)
    expect(renderHook(() => useCanIWorkspace('workspaces.update', 'ws-1')).result.current).toBe(false)
    expect(renderHook(() => useCanIWorkspace('workspaceMembers.grant', 'ws-1')).result.current).toBe(false)
  })

  it('reviewer is read-only — can read but cannot write credentials or test artifacts', () => {
    mockUseIdentity.mockReturnValue(readyWithOrgs(
      [{ _id: 'org-1', name: 'A', slug: 'a', role: 'member', createdAt: '' }],
      { 'ws-1': 'reviewer' },
    ))
    expect(renderHook(() => useCanIWorkspace('credentials.read', 'ws-1')).result.current).toBe(true)
    expect(renderHook(() => useCanIWorkspace('credentials.readPlaintext', 'ws-1')).result.current).toBe(false)
    expect(renderHook(() => useCanIWorkspace('credentials.write', 'ws-1')).result.current).toBe(false)
    expect(renderHook(() => useCanIWorkspace('testCases.write', 'ws-1')).result.current).toBe(false)
  })
})
