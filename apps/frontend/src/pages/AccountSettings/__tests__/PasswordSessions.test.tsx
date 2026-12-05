/**
 * AccountSettings → Password & sessions — change-password form.
 *
 *   - Rules text is visible (NIST SP 800-63B alignment: 8-char min,
 *     no composition rules, no expiry, breach-list screening).
 *   - Every password field — current AND new — has a reveal toggle.
 *     There is NO "confirm password" field; the reveal toggle is the
 *     typo-protection mechanism, consistent app-wide.
 *   - A successful change re-masks the revealed fields.
 *   - Valid current + new password posts the expected payload.
 *   - Server error-code mapping (PASSWORD_COMPROMISED + fallthrough).
 *
 * Sessions section + 2FA placeholder are not exercised here.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockChangePassword = vi.fn()
const mockListSessions = vi.fn().mockResolvedValue({ data: [], error: null })
const mockGetSession = vi.fn().mockResolvedValue({ data: null })
const mockRevokeSession = vi.fn()
const mockRevokeOtherSessions = vi.fn()

vi.mock('@/auth/authClient', () => ({
  authClient: {
    changePassword: (...args: unknown[]) => mockChangePassword(...args),
    listSessions: (...args: unknown[]) => mockListSessions(...args),
    getSession: (...args: unknown[]) => mockGetSession(...args),
    revokeSession: (...args: unknown[]) => mockRevokeSession(...args),
    revokeOtherSessions: (...args: unknown[]) => mockRevokeOtherSessions(...args),
  },
}))

const { AccountPasswordSessions } = await import('../PasswordSessions')
// The page's sessions section now uses `useConfirm` for revoke
// gating, which mandates a `ConfirmProvider` in the tree.
const { ConfirmProvider } = await import('@/hooks/useConfirm')

function renderPage() {
  return render(
    <ConfirmProvider>
      <AccountPasswordSessions />
    </ConfirmProvider>,
  )
}

beforeEach(() => {
  mockChangePassword.mockReset()
  mockListSessions.mockReset()
  mockListSessions.mockResolvedValue({ data: [], error: null })
  mockGetSession.mockReset()
  mockGetSession.mockResolvedValue({ data: null })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AccountPasswordSessions — change-password form', () => {
  it('renders the rules helper text (8–64 chars, no composition, no expiry, breach-list screening) under the New password field', () => {
    renderPage()
    expect(screen.getByText(/8.{1,3}64 characters/i)).toBeInTheDocument()
    expect(screen.getByText(/no composition rules/i)).toBeInTheDocument()
    expect(screen.getByText(/don't expire/i)).toBeInTheDocument()
    expect(screen.getByText(/known-breach lists/i)).toBeInTheDocument()
    expect(screen.getByText(/k-anonymity/i)).toBeInTheDocument()
  })

  it('renders Current + New password fields and NO confirm field', () => {
    renderPage()
    expect(screen.getByLabelText(/^current password$/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/^new password$/i)).toBeInTheDocument()
    // The confirm field was removed — the reveal toggle replaces it.
    expect(screen.queryByLabelText(/confirm/i)).not.toBeInTheDocument()
  })

  it('offers a reveal toggle on BOTH the Current and New password fields', () => {
    // Reveal toggle is consistent on every password field app-wide
    // (NIST/GitHub style). The earlier asymmetry — current-password
    // masked-only — was dropped for consistency.
    renderPage()
    expect(
      screen.getByRole('button', { name: /show current password/i }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /show new password/i }),
    ).toBeInTheDocument()
  })

  it('toggles New password visibility independently of the Current field', () => {
    renderPage()
    const currentPwd = screen.getByLabelText(/^current password$/i) as HTMLInputElement
    const newPwd = screen.getByLabelText(/^new password$/i) as HTMLInputElement

    expect(currentPwd.type).toBe('password')
    expect(newPwd.type).toBe('password')

    // Reveal New only — Current stays masked (independent toggles).
    fireEvent.click(screen.getByRole('button', { name: /^show new password$/i }))
    expect(newPwd.type).toBe('text')
    expect(currentPwd.type).toBe('password')

    // The same button now offers to hide; pressed state flipped.
    const hideBtn = screen.getByRole('button', { name: /^hide new password$/i })
    expect(hideBtn.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(hideBtn)
    expect(newPwd.type).toBe('password')
  })

  it('re-masks the New password field after a successful change-password submit', async () => {
    // The fields are cleared on success; remounting them (via the
    // changedAt key) also resets the reveal state so the NEXT change
    // attempt doesn't start revealed.
    mockChangePassword.mockResolvedValueOnce({ data: {}, error: null })
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: /^show new password$/i }))
    expect((screen.getByLabelText(/^new password$/i) as HTMLInputElement).type).toBe('text')

    fireEvent.change(screen.getByLabelText(/^current password$/i), {
      target: { value: 'old-password' },
    })
    fireEvent.change(screen.getByLabelText(/^new password$/i), {
      target: { value: 'brand-new-secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: /change password/i }))

    // After success the field is re-queried (it remounted) and is
    // masked again, with the "Show" affordance back.
    await waitFor(() => {
      expect((screen.getByLabelText(/^new password$/i) as HTMLInputElement).type).toBe('password')
    })
    expect(
      screen.getByRole('button', { name: /^show new password$/i }),
    ).toBeInTheDocument()
  })

  it('submits when current + new password are both filled', async () => {
    mockChangePassword.mockResolvedValueOnce({ data: {}, error: null })
    renderPage()

    fireEvent.change(screen.getByLabelText(/^current password$/i), {
      target: { value: 'old-password' },
    })
    fireEvent.change(screen.getByLabelText(/^new password$/i), {
      target: { value: 'brand-new-secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: /change password/i }))

    await waitFor(() => {
      expect(mockChangePassword).toHaveBeenCalledWith({
        currentPassword: 'old-password',
        newPassword: 'brand-new-secret',
        revokeOtherSessions: true,
      })
    })
  })

  it('keeps the submit button disabled until both fields are filled', () => {
    renderPage()
    const submit = screen.getByRole('button', { name: /change password/i })
    expect(submit).toBeDisabled()

    fireEvent.change(screen.getByLabelText(/^current password$/i), {
      target: { value: 'old-password' },
    })
    expect(submit).toBeDisabled() // new password still empty

    fireEvent.change(screen.getByLabelText(/^new password$/i), {
      target: { value: 'brand-new-secret' },
    })
    expect(submit).not.toBeDisabled()
  })

  it('renders the friendly PASSWORD_COMPROMISED message when the server returns that error code', async () => {
    // Defense-in-depth: even if the server-side message ever drifts,
    // the UI keys off the stable `code` and renders our hardcoded
    // friendly copy.
    mockChangePassword.mockResolvedValueOnce({
      data: null,
      error: {
        code: 'PASSWORD_COMPROMISED',
        message: 'totally different server-side wording',
        status: 400,
      },
    })
    renderPage()

    fireEvent.change(screen.getByLabelText(/^current password$/i), {
      target: { value: 'old-password' },
    })
    fireEvent.change(screen.getByLabelText(/^new password$/i), {
      target: { value: 'password2' },
    })
    fireEvent.click(screen.getByRole('button', { name: /change password/i }))

    expect(
      await screen.findByText(/appears on known-breach lists\. try a different one\./i),
    ).toBeInTheDocument()
    expect(screen.queryByText(/totally different server-side wording/)).not.toBeInTheDocument()
  })

  it('falls back to the server error message for non-mapped error codes', async () => {
    mockChangePassword.mockResolvedValueOnce({
      data: null,
      error: {
        code: 'INVALID_PASSWORD',
        message: 'Current password is incorrect.',
        status: 400,
      },
    })
    renderPage()

    fireEvent.change(screen.getByLabelText(/^current password$/i), {
      target: { value: 'wrong' },
    })
    fireEvent.change(screen.getByLabelText(/^new password$/i), {
      target: { value: 'brand-new-secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: /change password/i }))

    expect(await screen.findByText(/current password is incorrect\./i)).toBeInTheDocument()
  })
})
