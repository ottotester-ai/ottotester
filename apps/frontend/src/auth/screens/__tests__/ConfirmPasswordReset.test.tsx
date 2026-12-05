/**
 * ConfirmPasswordReset screen — Phase 3b smoke tests.
 *
 * Uses MemoryRouter with `initialEntries` to seed the URL search params
 * (?token=...). Asserts the recovery branch when the token is missing,
 * the reveal toggle on the single password field, and the success path
 * that navigates to /auth/login with the passwordUpdated state flag.
 *
 * There is no "confirm password" field — the reveal toggle is the
 * typo-protection mechanism (NIST SP 800-63B), consistent with every
 * other password field in the app.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockResetPassword = vi.fn().mockResolvedValue({ data: {}, error: null })

vi.mock('@/auth/authClient', () => ({
  authClient: { resetPassword: mockResetPassword },
}))

const { ConfirmPasswordReset } = await import('../ConfirmPasswordReset.js')

afterEach(() => {
  mockResetPassword.mockClear()
  mockResetPassword.mockResolvedValue({ data: {}, error: null })
})

function renderWithToken(token?: string) {
  const url = token == null ? '/auth/reset-confirm' : `/auth/reset-confirm?token=${token}`
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ConfirmPasswordReset />
    </MemoryRouter>,
  )
}

/** Probe component used by the success-path test to expose the
 * `useLocation()` payload after a navigate. */
function LocationProbe() {
  const loc = useLocation()
  return (
    <div data-testid="location">
      {loc.pathname}|{JSON.stringify(loc.state)}
    </div>
  )
}

function renderWithProbe(token: string) {
  return render(
    <MemoryRouter initialEntries={[`/auth/reset-confirm?token=${token}`]}>
      <Routes>
        <Route path="/auth/reset-confirm" element={<ConfirmPasswordReset />} />
        <Route path="/auth/login" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ConfirmPasswordReset', () => {
  it('shows the "link invalid" view when no token is provided', () => {
    renderWithToken()
    expect(screen.getByText(/reset link invalid/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /request a new reset link/i })).toHaveAttribute('href', '/auth/reset')
    expect(screen.queryByLabelText('New password')).not.toBeInTheDocument()
  })

  it('renders a single password field with a reveal toggle (no confirm field)', () => {
    renderWithToken('abc.def.ghi')
    expect(screen.getByLabelText('New password')).toBeInTheDocument()
    // No "confirm password" field — the reveal toggle replaces it.
    // (Exact-string match: the <form> itself is named "Confirm
    // password reset form", which a loose regex would falsely hit.)
    expect(screen.queryByLabelText('Confirm password')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /show new password/i }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Update password' })).toBeInTheDocument()
  })

  it('reveal toggle flips the field between masked and visible', async () => {
    const user = userEvent.setup()
    renderWithToken('abc.def.ghi')
    const field = screen.getByLabelText('New password') as HTMLInputElement
    expect(field.type).toBe('password')

    await user.click(screen.getByRole('button', { name: /show new password/i }))
    expect(field.type).toBe('text')

    await user.click(screen.getByRole('button', { name: /hide new password/i }))
    expect(field.type).toBe('password')
  })

  it('calls resetPassword + navigates to /auth/login with passwordUpdated state on success', async () => {
    const user = userEvent.setup()
    renderWithProbe('abc.def.ghi')

    await user.type(screen.getByLabelText('New password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: 'Update password' }))

    await waitFor(() => {
      expect(mockResetPassword).toHaveBeenCalledWith({
        newPassword: 'p@ssw0rd123',
        token: 'abc.def.ghi',
      })
    })

    // Probe confirms we landed on /auth/login with the success flag.
    const probe = await screen.findByTestId('location')
    expect(probe).toHaveTextContent('/auth/login')
    expect(probe).toHaveTextContent(/"passwordUpdated":true/)
  })

  it('surfaces an inline error when resetPassword fails', async () => {
    const user = userEvent.setup()
    mockResetPassword.mockResolvedValueOnce({
      data: null,
      error: { message: 'This reset link has expired.' },
    })
    renderWithToken('abc.def.ghi')

    await user.type(screen.getByLabelText('New password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: 'Update password' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/i)
  })
})
