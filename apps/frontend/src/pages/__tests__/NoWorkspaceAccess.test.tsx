/**
 * NoWorkspaceAccess — the landing for an org member with no workspace
 * grant (the post-invitation-accept state). Pins the org name surface,
 * the Refresh → refreshIdentity wiring, and the sign-out path.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const refreshIdentity = vi.fn().mockResolvedValue(undefined)
let identityState: unknown = {
  status: 'ready',
  identity: {
    user: { id: 'u-1', email: 'u@x.io' },
    orgs: [{ _id: 'org-1', name: 'Acme Corp', slug: 'acme', role: 'tester' }],
    workspaceRoles: {},
    needsOnboarding: false,
  },
}

vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({ state: identityState, refreshIdentity }),
}))

const signOut = vi.fn().mockResolvedValue(undefined)
vi.mock('@/auth/authClient', () => ({
  authClient: { signOut: (...a: unknown[]) => signOut(...a) },
}))

const { NoWorkspaceAccess } = await import('../NoWorkspaceAccess')

function renderScreen() {
  return render(
    <MemoryRouter>
      <NoWorkspaceAccess />
    </MemoryRouter>,
  )
}

afterEach(() => {
  refreshIdentity.mockClear()
  signOut.mockClear()
})

describe('NoWorkspaceAccess', () => {
  it('names the org the user has joined', () => {
    renderScreen()
    // Org name appears in the subtitle and the body copy.
    expect(screen.getAllByText(/Acme Corp/).length).toBeGreaterThan(0)
    expect(screen.getByText(/no workspace yet/i)).toBeInTheDocument()
    expect(screen.getByText(/an admin needs to grant you access/i)).toBeInTheDocument()
  })

  it('Refresh re-fetches identity', async () => {
    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }))
    await waitFor(() => expect(refreshIdentity).toHaveBeenCalledTimes(1))
  })

  it('Sign out calls authClient.signOut', async () => {
    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: /sign out/i }))
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1))
  })

  it('falls back to a generic noun when the org name is unavailable', () => {
    identityState = { status: 'loading' }
    renderScreen()
    expect(screen.getAllByText(/your organization/i).length).toBeGreaterThan(0)
    // Restore for any later test ordering.
    identityState = {
      status: 'ready',
      identity: {
        user: { id: 'u-1', email: 'u@x.io' },
        orgs: [{ _id: 'org-1', name: 'Acme Corp', slug: 'acme', role: 'tester' }],
        workspaceRoles: {},
        needsOnboarding: false,
      },
    }
  })
})
