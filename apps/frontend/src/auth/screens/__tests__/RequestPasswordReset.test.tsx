/**
 * RequestPasswordReset screen — Phase 3b smoke tests.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockRequestReset = vi.fn().mockResolvedValue({ data: {}, error: null })

vi.mock('@/auth/authClient', () => ({
  authClient: { requestPasswordReset: mockRequestReset },
}))
const emailStatus = vi.hoisted(() => ({ value: 'on' as 'loading' | 'on' | 'off' }))
vi.mock('@/hooks/usePublicSettings', () => ({ useEmailStatus: () => emailStatus.value }))

const { RequestPasswordReset } = await import('../RequestPasswordReset.js')

afterEach(() => {
  emailStatus.value = 'on'
  mockRequestReset.mockClear()
  mockRequestReset.mockResolvedValue({ data: {}, error: null })
})

function renderScreen() {
  return render(
    <MemoryRouter>
      <RequestPasswordReset />
    </MemoryRouter>,
  )
}

describe('RequestPasswordReset', () => {
  it('renders the email field and submit button', () => {
    renderScreen()
    expect(screen.getByLabelText(/email/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /send reset link/i })).toBeInTheDocument()
  })

  it('calls authClient.requestPasswordReset and shows the inbox confirmation', async () => {
    const user = userEvent.setup()
    renderScreen()

    await user.type(screen.getByLabelText(/email/i), 'reset@example.com')
    await user.click(screen.getByRole('button', { name: /send reset link/i }))

    await waitFor(() => {
      expect(mockRequestReset).toHaveBeenCalledWith({
        email: 'reset@example.com',
        redirectTo: '/auth/reset-confirm',
      })
    })

    // Replaced with the inbox view after success.
    expect(await screen.findByText(/check your inbox/i)).toBeInTheDocument()
    // Generic phrasing — doesn't reveal whether the address is registered.
    expect(screen.getByText(/if an account exists/i)).toBeInTheDocument()
  })

  it('with email off, shows who to ask, offers no form and sends no request', () => {
    emailStatus.value = 'off'
    renderScreen()

    expect(screen.getByText(/can't send you a reset link/i)).toBeInTheDocument()
    expect(screen.getByText(/Ask whoever runs OttoTester here/)).toBeInTheDocument()
    expect(screen.queryByLabelText(/email/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /send reset link/i })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /back to sign in/i })).toBeInTheDocument()
    expect(mockRequestReset).not.toHaveBeenCalled()
  })
})
