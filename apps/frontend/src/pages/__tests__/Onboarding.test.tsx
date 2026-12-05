/**
 * Onboarding interstitial — resolve behavior.
 *
 * Two states (invite-wins precedence):
 *   - Pending invitations → user accepts to join an existing org.
 *   - No invitations → call `onboardingAPI.resolve()`, which provisions the
 *     personal org and switches on the returned `action`:
 *       · `workspace` → refresh identity (bounce to the workspace),
 *       · `recover`   → show the soft-deleted-org recovery message,
 *       · `invite`    → re-fetch invitations.
 *     A failure surfaces a retry.
 *
 * The bounce-already-onboarded-users effect also checks the no-plan hold:
 * a hosted customer with an org but no working plan must stay on the
 * plan screen, not get bounced to their workspace and straight back.
 */
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockListInvitations = vi.fn().mockResolvedValue({ invitations: [] })
const mockAcceptInvitation = vi.fn()
const mockGetMeWorkspace = vi.fn()
const mockRefreshIdentity = vi.fn().mockResolvedValue(undefined)
const mockResolve = vi.fn().mockResolvedValue({ action: 'workspace', orgId: 'org-1' })
const mockRecoverOrg = vi.fn().mockResolvedValue(undefined)

// Real-shaped RecoverError so `instanceof` in the restore handler works.
class MockRecoverError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'RecoverError'
  }
}

vi.mock('@/lib/api', () => ({
  // Provisioning goes through onboardingAPI.resolve — the single onboarding
  // entry point; the old identityAPI.provision is retired.
  onboardingAPI: { resolve: mockResolve },
  workspacesAPI: { getMe: mockGetMeWorkspace },
  invitationsAPI: {
    listMine: mockListInvitations,
    accept: mockAcceptInvitation,
  },
  recoveryAPI: { recoverOrg: mockRecoverOrg },
  RecoverError: MockRecoverError,
}))

// Mutable identity so a test can put the user in the held-for-billing state
// (has an org, no plan). Defaults to the needs-onboarding user the other tests
// rely on; reset before each test.
let mockIdentityState: {
  status: string
  identity: {
    user: { id: string; email: string }
    orgs: unknown[]
    needsOnboarding: boolean
    billing?: string
    billingHandoffUrl?: string | null
  }
}
function resetIdentity() {
  mockIdentityState = {
    status: 'ready',
    identity: { user: { id: 'u1', email: 'a@b.c' }, orgs: [], needsOnboarding: true },
  }
}
resetIdentity()

vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({ state: mockIdentityState, refreshIdentity: mockRefreshIdentity }),
}))

// Onboarding pulls in the auth client for its own sign out. Stub it so the
// import is quiet.
vi.mock('@/auth/authClient', () => ({
  authClient: { signOut: vi.fn().mockResolvedValue(undefined) },
}))

const { Onboarding } = await import('../Onboarding.js')

beforeEach(() => {
  resetIdentity()
})

afterEach(() => {
  mockListInvitations.mockReset()
  mockListInvitations.mockResolvedValue({ invitations: [] })
  mockAcceptInvitation.mockReset()
  mockGetMeWorkspace.mockReset()
  mockRefreshIdentity.mockClear()
  mockResolve.mockReset()
  mockResolve.mockResolvedValue({ action: 'workspace', orgId: 'org-1' })
})

function renderOnboarding() {
  return render(
    <MemoryRouter initialEntries={['/onboarding']}>
      <Routes>
        <Route path="/onboarding" element={<Onboarding />} />
        <Route path="/workspaces/:wid/results" element={<div>workspace-runs-page</div>} />
        <Route path="/workspaces/:wid/tests" element={<div>workspace-tests-page</div>} />
        <Route path="/account" element={<div>account-page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Onboarding (resolve)', () => {
  it('resolves to the workspace when there are no invitations', async () => {
    renderOnboarding()

    await waitFor(() => {
      expect(mockListInvitations).toHaveBeenCalled()
    })

    // No invitations → resolve provisions the org and returns
    // action=workspace, so we refresh identity (which flips
    // needsOnboarding and bounces the user to their workspace).
    await waitFor(() => {
      expect(mockResolve).toHaveBeenCalled()
    })
    expect(mockRefreshIdentity).toHaveBeenCalled()

    // The "setting up your workspace" spinner shows, NOT the old
    // contact-an-administrator dead-end.
    expect(await screen.findByTestId('provisioning-body')).toBeInTheDocument()
  })

  it('surfaces a retry when resolve fails, and retries on click', async () => {
    mockResolve.mockRejectedValueOnce(new Error('network blip'))

    renderOnboarding()

    // The first attempt fails → error body + Try again button.
    const retry = await screen.findByRole('button', { name: /try again/i })
    expect(screen.getByTestId('provision-error-body')).toBeInTheDocument()
    expect(mockResolve).toHaveBeenCalledTimes(1)

    // Second attempt (the reset default mock resolves) succeeds.
    fireEvent.click(retry)
    await waitFor(() => {
      expect(mockResolve).toHaveBeenCalledTimes(2)
    })
    expect(mockRefreshIdentity).toHaveBeenCalled()
  })

  it('offers Restore + Log out (not a forever-spinner) when the org is soft-deleted', async () => {
    // resolve returns action=recover when the personal org exists only as a
    // soft-deleted (recoverable) row within its window — the server won't mint
    // a duplicate. The gate must offer a real choice, not spin.
    mockResolve.mockResolvedValueOnce({
      action: 'recover',
      orgId: 'org-1',
      recoverableUntil: Date.now() + 20 * 24 * 60 * 60 * 1000,
      orgName: 'Acme QA',
    })

    renderOnboarding()

    await waitFor(() => {
      expect(mockResolve).toHaveBeenCalled()
    })
    expect(await screen.findByTestId('recover-panel')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /restore acme qa/i }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /log out/i })).toBeInTheDocument()
    // Logging in must NOT auto-restore — recovery is an explicit click.
    expect(mockRecoverOrg).not.toHaveBeenCalled()
    expect(mockRefreshIdentity).not.toHaveBeenCalled()
    expect(screen.queryByTestId('provisioning-body')).not.toBeInTheDocument()
  })

  it('restores the org on click, then refreshes identity to route onward', async () => {
    mockResolve.mockResolvedValueOnce({
      action: 'recover',
      orgId: 'org-1',
      recoverableUntil: Date.now() + 20 * 24 * 60 * 60 * 1000,
      orgName: 'Acme QA',
    })

    renderOnboarding()

    const restore = await screen.findByRole('button', { name: /restore acme qa/i })
    fireEvent.click(restore)

    await waitFor(() => {
      expect(mockRecoverOrg).toHaveBeenCalledWith('org-1')
    })
    expect(mockRefreshIdentity).toHaveBeenCalled()
  })

  it('does NOT resolve when the user has a pending invitation (invite-wins)', async () => {
    mockListInvitations.mockResolvedValueOnce({
      invitations: [
        { id: 'inv-1', organizationId: 'org-1', organizationName: 'Acme Corp', role: 'member', email: 'a@b.c' },
      ],
    })
    mockAcceptInvitation.mockResolvedValueOnce(undefined)
    mockGetMeWorkspace.mockResolvedValueOnce({ _id: 'ws-1' })

    renderOnboarding()

    const acceptButton = await screen.findByRole('button', { name: /accept/i })
    expect(screen.getByText(/Acme Corp/)).toBeInTheDocument()

    fireEvent.click(acceptButton)

    await waitFor(() => {
      expect(mockAcceptInvitation).toHaveBeenCalledWith('inv-1')
    })
    expect(mockRefreshIdentity).toHaveBeenCalled()
    expect(await screen.findByText('workspace-tests-page')).toBeInTheDocument()
    // Invite-wins: no personal-org resolve when an invite exists.
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('surfaces an error if the invitation accept fails', async () => {
    mockListInvitations.mockResolvedValueOnce({
      invitations: [
        { id: 'inv-1', organizationId: 'org-1', organizationName: 'Acme Corp', role: 'member', email: 'a@b.c' },
      ],
    })
    mockAcceptInvitation.mockRejectedValueOnce(new Error('Invitation expired'))

    renderOnboarding()

    fireEvent.click(await screen.findByRole('button', { name: /accept/i }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/expired/i)
    })
  })
})

describe('Onboarding — held-for-billing routing', () => {
  it('keeps a customer with an org and no plan on the plan screen, with no workspace bounce', async () => {
    mockIdentityState = {
      status: 'ready',
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs: [{ _id: 'org-1' }],
        needsOnboarding: false,
        billing: 'none',
      },
    }

    renderOnboarding()

    // The plan screen renders and stays put.
    expect(await screen.findByTestId('billing-gate-body')).toBeInTheDocument()
    // The "bounce to your workspace" effect never fires, so the loop can't form.
    expect(mockGetMeWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByText('workspace-tests-page')).not.toBeInTheDocument()
    expect(screen.queryByText('workspace-runs-page')).not.toBeInTheDocument()
  })

  it('still bounces a customer with an org and a working plan to their workspace', async () => {
    mockIdentityState = {
      status: 'ready',
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs: [{ _id: 'org-1' }],
        needsOnboarding: false,
        billing: 'fine',
      },
    }
    mockGetMeWorkspace.mockResolvedValueOnce({ _id: 'ws-1' })

    renderOnboarding()

    expect(await screen.findByText('workspace-tests-page')).toBeInTheDocument()
  })
})
