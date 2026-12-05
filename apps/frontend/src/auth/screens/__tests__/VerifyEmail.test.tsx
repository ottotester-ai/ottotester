/**
 * VerifyEmail screen — Phase 3b smoke tests + Phase 5b auto-forward.
 *
 * Three states: pending → success/error. On mount the screen calls
 * `authClient.verifyEmail({ query: { token } })`. On success it fetches
 * `/api/me` and routes to a saved return address if there is one, else
 * /onboarding (no orgs), else the workspace's Tests page (existing orgs).
 */
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useParams } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockVerifyEmail = vi.fn().mockResolvedValue({ data: {}, error: null })
const mockIdentityMe = vi.fn()
const mockWorkspacesGetMe = vi.fn()

vi.mock('@/auth/authClient', () => ({
  authClient: { verifyEmail: mockVerifyEmail },
}))

vi.mock('@/lib/api', () => ({
  identityAPI: { me: mockIdentityMe },
  workspacesAPI: { getMe: mockWorkspacesGetMe },
}))

const { VerifyEmail } = await import('../VerifyEmail.js')

afterEach(() => {
  mockVerifyEmail.mockClear()
  mockVerifyEmail.mockResolvedValue({ data: {}, error: null })
  mockIdentityMe.mockReset()
  mockWorkspacesGetMe.mockReset()
  sessionStorage.clear()
})

/** The Tests page stand-in, naming the workspace it opened for. */
function WorkspaceTestsProbe() {
  const { wid } = useParams<{ wid: string }>()
  return <div>workspace-tests-page {wid}</div>
}

/** Renders VerifyEmail at the given URL inside a router that knows
 * about the auto-forward destinations, so we can assert which one the
 * user lands on by reading the rendered probe text. Runs is there too,
 * so a forward that still went to Runs would show, not just time out. */
function renderWithToken(token?: string) {
  const url = token == null ? '/auth/verify-email' : `/auth/verify-email?token=${token}`
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/auth/verify-email" element={<VerifyEmail />} />
        <Route path="/onboarding" element={<div>onboarding-page</div>} />
        <Route path="/workspaces/:wid/results" element={<div>workspace-runs-page</div>} />
        <Route path="/workspaces/:wid/tests" element={<WorkspaceTestsProbe />} />
        <Route path="/accept-invitation/:id" element={<div>accept-invitation-page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('VerifyEmail', () => {
  it('shows an error when no token is provided (and never calls the SDK)', () => {
    renderWithToken()
    expect(screen.getByText(/verification failed/i)).toBeInTheDocument()
    expect(screen.getByText(/missing its token/i)).toBeInTheDocument()
    expect(mockVerifyEmail).not.toHaveBeenCalled()
  })

  it('shows the spinner during the in-flight verification', async () => {
    // Hold the resolution so the pending state stays visible.
    let resolveCall!: (v: { data: object; error: null }) => void
    mockVerifyEmail.mockReturnValueOnce(new Promise((res) => { resolveCall = res }))

    renderWithToken('abc.def.ghi')

    expect(screen.getByText(/verifying your email/i)).toBeInTheDocument()
    expect(screen.getByRole('status')).toBeInTheDocument()

    // Resolve and wait for the success state to mount — the pending →
    // success transition is the whole point of this lifecycle. Without
    // awaiting it, React's setState lands after cleanup → act warnings.
    resolveCall({ data: {}, error: null })
    await waitFor(() => {
      expect(screen.getByText(/email verified/i)).toBeInTheDocument()
    })
  })

  it('calls verifyEmail with the URL token and shows the success card', async () => {
    // Hold the identity fetch open so the success card stays visible
    // long enough to assert on (otherwise the auto-forward redirects
    // before we can find the heading).
    mockIdentityMe.mockReturnValueOnce(new Promise(() => {}))

    renderWithToken('abc.def.ghi')

    await waitFor(() => {
      expect(mockVerifyEmail).toHaveBeenCalledWith({ query: { token: 'abc.def.ghi' } })
    })
    expect(await screen.findByText(/email verified/i)).toBeInTheDocument()
    // Manual fallback link in case auto-forward fails — should always
    // be present on the success card.
    expect(screen.getByRole('link', { name: /continue manually/i })).toHaveAttribute('href', '/auth/login')
  })

  it('auto-forwards to /onboarding when the user has no orgs (Phase 5b)', async () => {
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'new@example.test' },
      orgs: [],
      needsOnboarding: true,
    })

    renderWithToken('abc.def.ghi')

    expect(await screen.findByText('onboarding-page')).toBeInTheDocument()
    // Critically, /api/workspaces/me is NOT called — needsOnboarding
    // short-circuits before the workspace probe.
    expect(mockWorkspacesGetMe).not.toHaveBeenCalled()
  })

  it('auto-forwards to the Tests page for returning users (Phase 5b)', async () => {
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'returning@example.test' },
      orgs: [{ _id: 'org1', name: 'Acme', slug: 'acme', role: 'owner', createdAt: '' }],
      needsOnboarding: false,
    })
    mockWorkspacesGetMe.mockResolvedValueOnce({
      _id: 'ws-abc',
      orgId: 'org1',
      name: 'Marketing',
      createdAt: '',
      updatedAt: '',
    })

    renderWithToken('abc.def.ghi')

    expect(await screen.findByText('workspace-tests-page ws-abc')).toBeInTheDocument()
  })

  it('still sends a user with a saved return address there, not to the Tests page', async () => {
    // Signup saves this for the invitation flow. It wins over every
    // default, so the change of default page must not reach it.
    sessionStorage.setItem('ottotester.postVerifyReturnTo', '/accept-invitation/inv-1')
    mockIdentityMe.mockResolvedValueOnce({
      user: { id: 'u1', email: 'invited@example.test' },
      orgs: [{ _id: 'org1', name: 'Acme', slug: 'acme', role: 'owner', createdAt: '' }],
      needsOnboarding: false,
    })

    renderWithToken('abc.def.ghi')

    expect(await screen.findByText('accept-invitation-page')).toBeInTheDocument()
    expect(mockWorkspacesGetMe).not.toHaveBeenCalled()
  })

  it('shows the error and points to /auth/login (not /auth/signup) on failure', async () => {
    mockVerifyEmail.mockResolvedValueOnce({ data: null, error: { message: 'Token expired' } })
    renderWithToken('abc.def.ghi')

    await waitFor(() => {
      expect(screen.getByText(/verification failed/i)).toBeInTheDocument()
    })
    expect(screen.getByText(/token expired/i)).toBeInTheDocument()
    // Recovery CTA goes to sign-in (correct) not sign-up (would create a
    // new account).
    expect(screen.getByRole('link', { name: /go to sign in/i })).toHaveAttribute('href', '/auth/login')
  })
})
