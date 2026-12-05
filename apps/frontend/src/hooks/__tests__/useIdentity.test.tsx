/**
 * IdentityProvider — Phase 5b unit tests.
 *
 * Covers the three terminal states: ready (200 + orgs), unauthenticated
 * (401 → null from identityAPI.me), and error (network failure).
 * The actual gate logic (which redirects on each state) lives in
 * App.tsx and is verified separately via integration tests.
 */
import { render, screen, waitFor, act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockIdentityMe = vi.fn()
const mockClearSuperadminMode = vi.fn()

vi.mock('@/lib/api', () => ({
  identityAPI: { me: mockIdentityMe },
}))

vi.mock('@/auth/superadminMode', () => ({
  clearSuperadminMode: () => mockClearSuperadminMode(),
}))

const { IdentityProvider, useIdentity } = await import('../useIdentity.js')

beforeEach(() => {
  mockClearSuperadminMode.mockReset()
})

afterEach(() => {
  mockIdentityMe.mockReset()
})

function Probe() {
  const { state, refreshIdentity } = useIdentity()
  return (
    <>
      <div data-testid="status">{state.status}</div>
      {state.status === 'ready' && (
        <div data-testid="orgs">{state.identity.orgs.length}</div>
      )}
      {state.status === 'error' && (
        <div data-testid="error">{state.message}</div>
      )}
      <button onClick={() => void refreshIdentity()}>refresh</button>
    </>
  )
}

describe('IdentityProvider', () => {
  it('exposes ready state with user + orgs when /api/me returns 200', async () => {
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'a@b.c' },
      orgs: [
        { _id: 'o1', name: 'A', slug: 'a', role: 'owner', createdAt: '' },
        { _id: 'o2', name: 'B', slug: 'b', role: 'tester', createdAt: '' },
      ],
      needsOnboarding: false,
    })

    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('ready')
    })
    expect(screen.getByTestId('orgs')).toHaveTextContent('2')
  })

  it('reports unauthenticated when /api/me returns 401 (identityAPI.me → null)', async () => {
    mockIdentityMe.mockResolvedValueOnce(null)

    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('unauthenticated')
    })
  })

  it('reports error when /api/me throws', async () => {
    mockIdentityMe.mockRejectedValueOnce(new Error('Network down'))

    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('error')
    })
    expect(screen.getByTestId('error')).toHaveTextContent('Network down')
  })

  it('re-fetches when refreshIdentity is called', async () => {
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'a@b.c' },
      orgs: [],
      needsOnboarding: true,
    })

    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('ready')
    })
    expect(screen.getByTestId('orgs')).toHaveTextContent('0')

    // Caller mutates (e.g. createOrg) and asks the provider to refetch.
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'a@b.c' },
      orgs: [{ _id: 'o1', name: 'New', slug: 'new', role: 'owner', createdAt: '' }],
      needsOnboarding: false,
    })
    await act(async () => {
      screen.getByText('refresh').click()
    })

    await waitFor(() => {
      expect(screen.getByTestId('orgs')).toHaveTextContent('1')
    })
  })
})

describe('IdentityProvider — superadmin-mode clear on auth transition', () => {
  it('clears the superadmin toggle when state transitions from ready → unauthenticated', async () => {
    // First load: ready (signed in)
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'sa@x.io', isSuperadmin: true },
      orgs: [{ _id: 'o1', name: 'A', slug: 'a', role: 'owner', createdAt: '' }],
      needsOnboarding: false,
    })

    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('ready')
    })
    // Initial ready state must NOT fire the clear — only the
    // transition OUT of ready does.
    expect(mockClearSuperadminMode).not.toHaveBeenCalled()

    // Session expiry / server-side termination — /api/me 401s on refresh.
    mockIdentityMe.mockResolvedValueOnce(null)
    await act(async () => {
      screen.getByText('refresh').click()
    })

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('unauthenticated')
    })
    expect(mockClearSuperadminMode).toHaveBeenCalledTimes(1)
  })

  it('clears on ready → error transition too (network down mid-session)', async () => {
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'sa@x.io', isSuperadmin: true },
      orgs: [{ _id: 'o1', name: 'A', slug: 'a', role: 'owner', createdAt: '' }],
      needsOnboarding: false,
    })
    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('ready')
    })

    mockIdentityMe.mockRejectedValueOnce(new Error('boom'))
    await act(async () => {
      screen.getByText('refresh').click()
    })

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('error')
    })
    expect(mockClearSuperadminMode).toHaveBeenCalledTimes(1)
  })

  it('does NOT clear on loading → ready (first sign-in arrival)', async () => {
    // Per the design, we only clear on transitions OUT of ready,
    // not on arrival. A fresh sign-in must not stomp the toggle
    // (although in practice it'd already be off because the
    // previous Header.signOut cleared it — this is belt + suspenders).
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'sa@x.io', isSuperadmin: true },
      orgs: [{ _id: 'o1', name: 'A', slug: 'a', role: 'owner', createdAt: '' }],
      needsOnboarding: false,
    })
    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('ready')
    })
    expect(mockClearSuperadminMode).not.toHaveBeenCalled()
  })

  it('does NOT clear on ready → ready (re-fetch after a mutation)', async () => {
    // refreshIdentity() called by createOrg / accept-invite / etc.
    // is the steady-state path — same identity, different data. The
    // toggle must survive these.
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'sa@x.io', isSuperadmin: true },
      orgs: [{ _id: 'o1', name: 'A', slug: 'a', role: 'owner', createdAt: '' }],
      needsOnboarding: false,
    })
    render(
      <IdentityProvider>
        <Probe />
      </IdentityProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('ready')
    })

    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'sa@x.io', isSuperadmin: true },
      orgs: [
        { _id: 'o1', name: 'A', slug: 'a', role: 'owner', createdAt: '' },
        { _id: 'o2', name: 'B', slug: 'b', role: 'tester', createdAt: '' },
      ],
      needsOnboarding: false,
    })
    await act(async () => {
      screen.getByText('refresh').click()
    })

    await waitFor(() => {
      expect(screen.getByTestId('orgs')).toHaveTextContent('2')
    })
    // Still 'ready' — no transition — no clear.
    expect(mockClearSuperadminMode).not.toHaveBeenCalled()
  })
})
