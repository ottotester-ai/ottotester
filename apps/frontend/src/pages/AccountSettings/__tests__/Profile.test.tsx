/**
 * AccountSettings → Profile tests.
 *
 * Focus on the parts that are new vs. the legacy `/account` page:
 *   - Timezone select renders + persists via updateUser
 *   - Email change form calls authClient.changeEmail with the
 *     verification callback URL set to the Profile tab
 *   - Email change refuses an unchanged value
 *
 * Existing name-edit + initial-render coverage is intentionally
 * minimal here since the lifted behavior is unchanged from the
 * old page; the round-trip is exercised at the Better Auth
 * integration layer.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { waitForLayerFocus } from '@/__tests__/popupLayer'

const mockUpdateUser = vi.fn()
const mockChangeEmail = vi.fn()

vi.mock('@/auth/authClient', () => ({
  authClient: {
    updateUser: (...args: unknown[]) => mockUpdateUser(...args),
    changeEmail: (...args: unknown[]) => mockChangeEmail(...args),
  },
}))

const mockUseIdentity = vi.fn()
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const { AccountProfile } = await import('../Profile')

function setIdentity(
  user: { name?: string; email: string; timezone?: string } = {
    name: 'Tester',
    email: 'tester@example.com',
  },
) {
  mockUseIdentity.mockReturnValue({
    state: { status: 'ready', identity: { user } },
    refreshIdentity: vi.fn().mockResolvedValue(undefined),
  })
}

beforeEach(() => {
  mockUpdateUser.mockReset()
  mockChangeEmail.mockReset()
  mockUseIdentity.mockReset()
  setIdentity()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AccountProfile', () => {
  it('renders name + timezone + email fields', () => {
    render(<AccountProfile />)
    expect(screen.getByLabelText(/name/i)).toHaveValue('Tester')
    expect(screen.getByLabelText(/timezone/i)).toBeInTheDocument()
    // The current email shows in the read-only display, plus there's
    // a "New email" input below.
    expect(screen.getByText('tester@example.com')).toBeInTheDocument()
    expect(screen.getByLabelText(/new email/i)).toBeInTheDocument()
  })

  it('persists name + timezone via authClient.updateUser when changed', async () => {
    mockUpdateUser.mockResolvedValueOnce({ data: {}, error: null })
    setIdentity({ name: 'Tester', email: 'tester@example.com', timezone: 'UTC' })
    render(<AccountProfile />)

    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'New Name' } })
    // About 400 timezones: search, then pick.
    const user = userEvent.setup()
    await user.click(screen.getByLabelText(/timezone/i))
    await waitForLayerFocus(() => screen.queryByRole('dialog'))
    await user.keyboard('New_York{Enter}')
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

    await waitFor(() => {
      expect(mockUpdateUser).toHaveBeenCalledWith({
        name: 'New Name',
        timezone: 'America/New_York',
      })
    })
  })

  it('Save button is disabled until something changes', () => {
    setIdentity({ name: 'Tester', email: 'tester@example.com', timezone: 'UTC' })
    render(<AccountProfile />)
    const save = screen.getByRole('button', { name: /save changes/i })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: 'X' } })
    expect(save).toBeEnabled()
  })

  it('email change form calls changeEmail with the Profile tab as callbackURL', async () => {
    mockChangeEmail.mockResolvedValueOnce({ data: {}, error: null })
    render(<AccountProfile />)

    fireEvent.change(screen.getByLabelText(/new email/i), {
      target: { value: 'new@example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: /send verification/i }))

    await waitFor(() => {
      expect(mockChangeEmail).toHaveBeenCalledWith({
        newEmail: 'new@example.com',
        callbackURL: '/settings?tab=account.profile',
      })
    })
    // Verification-pending banner mentions the new address.
    expect(await screen.findByText(/new@example\.com/)).toBeInTheDocument()
  })

  it('email change refuses an unchanged address', async () => {
    render(<AccountProfile />)

    fireEvent.change(screen.getByLabelText(/new email/i), {
      target: { value: 'tester@example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: /send verification/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/already your current email/i)
    expect(mockChangeEmail).not.toHaveBeenCalled()
  })
})
