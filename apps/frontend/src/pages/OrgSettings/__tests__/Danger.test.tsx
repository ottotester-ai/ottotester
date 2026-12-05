/**
 * Org Settings → Danger — delete scope and copy.
 *
 * The load-bearing behavior: deleting your ONLY org signs you out (there's
 * nowhere to land), while deleting a secondary org keeps you signed in and
 * drops you into a remaining one. The confirm copy must match — it only
 * promises a sign-out in the last-org case — and it must say "permanent"
 * when there is no recovery hold (window 0) vs "held N days" otherwise.
 */
import type { ReactNode } from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockUseIdentity = vi.fn()
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const orgsAPIMock = {
  softDelete: vi.fn(),
  listMembers: vi.fn(),
}
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, orgsAPI: orgsAPIMock }
})

const signOutMock = vi.fn()
vi.mock('@/auth/authClient', () => ({
  authClient: { signOut: signOutMock },
}))

// Delete is allowed; transfer is not — keeps the transfer UI (and its member
// fetch) out of the way so the test targets the delete path.
vi.mock('@/hooks/useCanI', () => ({
  useCanI: (action: string) => action === 'org.delete',
}))

const navigateMock = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('react-router-dom')
  return {
    ...actual,
    useNavigate: () => navigateMock,
    // Plain anchor so the "Recover" link renders without a Router context.
    Link: ({ to, children }: { to: string; children: ReactNode }) => (
      <a href={to}>{children}</a>
    ),
  }
})

const { OrgDanger } = await import('../Danger')

const ORG = {
  _id: 'org-1',
  name: 'Acme QA',
  slug: 'acme-qa',
  role: 'owner' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
}
const OTHER_ORG = {
  _id: 'org-2',
  name: 'Other',
  slug: 'other',
  role: 'member' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
}

function setIdentity(orgs: unknown[], recoveryWindowDays: number) {
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: { user: { id: 'u1', email: 'a@b.c' }, orgs, recoveryWindowDays },
    },
    refreshIdentity: vi.fn().mockResolvedValue(undefined),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  orgsAPIMock.softDelete.mockResolvedValue({ ok: true })
  orgsAPIMock.listMembers.mockResolvedValue({ members: [] })
})

async function openConfirm() {
  fireEvent.click(screen.getByRole('button', { name: 'Delete this organization' }))
}

describe('OrgDanger — sign-out scope + copy', () => {
  it('last org, held window: confirm promises sign-out and N days; delete signs out to login', async () => {
    setIdentity([ORG], 30)
    render(<OrgDanger org={ORG} onDeleted={vi.fn()} />)
    await openConfirm()

    // Copy: held for 30 days (card + dialog) + you'll be signed out (dialog).
    expect(screen.getAllByText(/30 days/).length).toBeGreaterThan(0)
    expect(screen.getByText(/you'll be signed out/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete organization' }))

    await waitFor(() => {
      expect(orgsAPIMock.softDelete).toHaveBeenCalledWith('org-1')
    })
    expect(signOutMock).toHaveBeenCalled()
    expect(navigateMock).toHaveBeenCalledWith('/auth/login', { replace: true })
  })

  it('secondary org: delete keeps the session and navigates home, no sign-out', async () => {
    setIdentity([ORG, OTHER_ORG], 30)
    const onDeleted = vi.fn().mockResolvedValue(undefined)
    render(<OrgDanger org={ORG} onDeleted={onDeleted} />)
    await openConfirm()

    // Not the last org, so the confirm must NOT promise a sign-out.
    expect(screen.queryByText(/you'll be signed out/i)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete organization' }))

    await waitFor(() => {
      expect(orgsAPIMock.softDelete).toHaveBeenCalledWith('org-1')
    })
    expect(onDeleted).toHaveBeenCalled()
    expect(navigateMock).toHaveBeenCalledWith('/', { replace: true })
    expect(signOutMock).not.toHaveBeenCalled()
  })

  it('window 0: copy says permanent and the confirm button reads "Delete permanently"', async () => {
    setIdentity([ORG], 0)
    render(<OrgDanger org={ORG} onDeleted={vi.fn()} />)
    await openConfirm()

    expect(screen.getAllByText(/can't be undone/i).length).toBeGreaterThan(0)
    expect(screen.queryAllByText(/30 days/)).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Delete permanently' })).toBeInTheDocument()
  })
})
