/**
 * Account Settings → Danger — the deletion confirmation.
 *
 * The confirm step exists to make deletion deliberate, so the tests that
 * matter are the ones proving the screen doesn't hand over the answer.
 * The account's email address must appear nowhere: not as a value, not
 * as a placeholder, not in the mismatch hint. It previously sat in the
 * placeholder, which meant typing it proved nothing (it was right there
 * to copy) and the field looked pre-filled, so a disabled button read as
 * a broken one.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockUseIdentity = vi.fn()
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

// Mirrors the real surface: the component calls `accountAPI.remove`.
// A mock with a different method name would still satisfy every
// assertion that never triggers the call, so the click test below
// exists to keep this honest.
const accountAPIMock = { remove: vi.fn() }
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, accountAPI: accountAPIMock }
})

const navigateMock = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('react-router-dom')
  return { ...actual, useNavigate: () => navigateMock }
})

const { AccountDanger } = await import('../Danger')

const EMAIL = 'delete-me@example.com'

beforeEach(() => {
  vi.clearAllMocks()
  accountAPIMock.remove.mockResolvedValue({ ok: true })
  mockUseIdentity.mockReturnValue({
    state: { status: 'ready', identity: { user: { email: EMAIL, name: 'Tester' } } },
  })
})

function openDialog() {
  render(<AccountDanger />)
  fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }))
}

function confirmButton() {
  return screen.getByRole('button', { name: 'Delete account' })
}

function emailField() {
  return screen.getByLabelText('Type your email to confirm') as HTMLInputElement
}

describe('AccountDanger — the confirmation never reveals the email', () => {
  it('starts with an empty confirm field and no placeholder hint', () => {
    openDialog()
    const field = emailField()
    expect(field.value).toBe('')
    // The regression this file exists for: the address used to be the
    // placeholder, so the box looked filled in and was copyable.
    expect(field.placeholder).toBe('')
  })

  it('does not print the account email anywhere on the screen', () => {
    openDialog()
    // Whole document, not just the dialog: the address must not be
    // recoverable from the page behind it either, nor from an attribute
    // such as a placeholder that textContent would miss.
    expect(document.body.textContent).not.toContain(EMAIL)
    expect(document.body.innerHTML).not.toContain(EMAIL)
  })

  it('keeps the email out of the mismatch hint too', () => {
    openDialog()
    fireEvent.change(emailField(), { target: { value: 'wrong@example.com' } })
    const hint = screen.getByText(/doesn't match the email address on this account/)
    expect(hint.textContent).not.toContain(EMAIL)
    expect(document.body.innerHTML).not.toContain(EMAIL)
  })
})

describe('AccountDanger — when the confirm button enables', () => {
  it('stays disabled on open', () => {
    openDialog()
    expect(confirmButton()).toBeDisabled()
  })

  it('stays disabled with the right email but no password', () => {
    openDialog()
    fireEvent.change(emailField(), { target: { value: EMAIL } })
    expect(confirmButton()).toBeDisabled()
  })

  it('stays disabled with a password but the wrong email', () => {
    openDialog()
    fireEvent.change(emailField(), { target: { value: 'someone@else.com' } })
    fireEvent.change(screen.getByLabelText('Confirm your password'), {
      target: { value: 'hunter2' },
    })
    expect(confirmButton()).toBeDisabled()
  })

  it('enables once the email matches and a password is present', () => {
    openDialog()
    fireEvent.change(emailField(), { target: { value: EMAIL } })
    fireEvent.change(screen.getByLabelText('Confirm your password'), {
      target: { value: 'hunter2' },
    })
    expect(confirmButton()).toBeEnabled()
  })

  it('accepts the email with different capitalization and stray spaces', () => {
    openDialog()
    fireEvent.change(emailField(), { target: { value: `  ${EMAIL.toUpperCase()}  ` } })
    fireEvent.change(screen.getByLabelText('Confirm your password'), {
      target: { value: 'hunter2' },
    })
    expect(confirmButton()).toBeEnabled()
  })

  it('shows no mismatch hint while the field is still empty', () => {
    openDialog()
    // An untouched field isn't a mistake yet.
    expect(
      screen.queryByText(/doesn't match the email address on this account/),
    ).not.toBeInTheDocument()
  })
})

describe('AccountDanger — confirming', () => {
  it('sends the password to the real accountAPI method and leaves for login', async () => {
    // Also pins the mock to the actual API surface: if the component
    // ever calls something other than `remove`, this fails rather than
    // quietly passing on a stale mock.
    openDialog()
    fireEvent.change(emailField(), { target: { value: EMAIL } })
    fireEvent.change(screen.getByLabelText('Confirm your password'), {
      target: { value: 'hunter2' },
    })
    fireEvent.click(confirmButton())

    await waitFor(() => expect(accountAPIMock.remove).toHaveBeenCalledWith('hunter2'))
    await waitFor(() =>
      expect(navigateMock).toHaveBeenCalledWith('/auth/login', { replace: true }),
    )
  })

  it('keeps the dialog up and explains when re-authentication fails', async () => {
    accountAPIMock.remove.mockResolvedValueOnce({
      ok: false,
      reason: 'reauth',
      message: 'That password is incorrect.',
    })
    openDialog()
    fireEvent.change(emailField(), { target: { value: EMAIL } })
    fireEvent.change(screen.getByLabelText('Confirm your password'), {
      target: { value: 'wrong' },
    })
    fireEvent.click(confirmButton())

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('That password is incorrect.'),
    )
    expect(navigateMock).not.toHaveBeenCalled()
  })
})
