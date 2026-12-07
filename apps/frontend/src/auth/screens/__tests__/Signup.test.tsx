/**
 * Signup screen — smoke tests + resend-verification block.
 *
 * The consent checkbox gates the email submit AND the OAuth row, so every
 * flow here accepts terms first (`acceptTerms`). Billing/plans moved to
 * OttoCloud, so the form is a plain name/email/password + ToS form
 * with no plan chip, pricing redirect, or plan stash.
 */
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockSignUpEmail = vi.fn().mockResolvedValue({ data: {}, error: null })
const mockSignInSocial = vi.fn().mockResolvedValue({ data: {}, error: null })
const mockSendVerificationEmail = vi.fn().mockResolvedValue({ data: {}, error: null })

vi.mock('@/auth/authClient', () => ({
  authClient: {
    signUp: { email: mockSignUpEmail },
    signIn: { social: mockSignInSocial },
    sendVerificationEmail: mockSendVerificationEmail,
  },
}))

// The terms and privacy pages come from the server. Most tests here run
// with both set, the hosted setup; the "agreement pages" block varies it.
const EMAIL_ON = {
  enabled: true,
  sender: { name: 'Acme QA', address: 'qa-noreply@acme.test' },
}
const BOTH_PAGES = {
  termsUrl: 'https://example.com/terms',
  privacyUrl: 'https://example.com/privacy',
  email: EMAIL_ON,
  signInProviders: ['google', 'github', 'microsoft'],
}
const mockPublicSettingsGet = vi.fn().mockResolvedValue(BOTH_PAGES)
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  publicSettingsAPI: { get: mockPublicSettingsGet },
}))

const mockRefreshIdentity = vi.fn().mockResolvedValue(undefined)
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({ refreshIdentity: mockRefreshIdentity }),
}))

const { Signup } = await import('../Signup.js')
const { invalidatePublicSettings } = await import('@/hooks/usePublicSettings')

afterEach(() => {
  // Restore real timers FIRST — afterEach runs even on test failure,
  // so a test that switched to fake timers and then threw before its
  // own `vi.useRealTimers()` won't leak fake-timer state into the
  // next test file.
  vi.useRealTimers()
  // The returnTo redirect target lives in sessionStorage; clear it so no
  // value bleeds across tests.
  sessionStorage.clear()
  mockSignUpEmail.mockClear()
  mockSignInSocial.mockClear()
  mockSendVerificationEmail.mockClear()
  mockRefreshIdentity.mockClear()
  mockSignUpEmail.mockResolvedValue({ data: {}, error: null })
  mockSignInSocial.mockResolvedValue({ data: {}, error: null })
  mockSendVerificationEmail.mockResolvedValue({ data: {}, error: null })
  mockPublicSettingsGet.mockReset()
  mockPublicSettingsGet.mockResolvedValue(BOTH_PAGES)
  invalidatePublicSettings()
})

function renderSignup(entry = '/auth/signup') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/auth/signup" element={<Signup />} />
        <Route path="/onboarding" element={<p>First-time setup</p>} />
        <Route path="/accept-invitation/:id" element={<p>Invitation page</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

/** The ToS/Privacy checkbox gates both the submit button and the OAuth
 * row. Every signup flow has to tick it first. */
async function acceptTerms(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('checkbox'))
}

const SUBMIT = /create account/i

/** Drive the post-signup flow to the "Check your inbox" card without
 * the cooldown-tests having to retype the form every time. Uses real
 * timers (the caller switches to fake timers AFTER the inbox card is
 * rendered, when the cooldown matters). */
async function submitSignupAndLandOnInbox() {
  const user = userEvent.setup()
  renderSignup()

  await acceptTerms(user)
  await user.type(screen.getByLabelText('Name'), 'Casey')
  await user.type(screen.getByLabelText('Email'), 'casey@example.com')
  await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
  await user.click(screen.getByRole('button', { name: SUBMIT }))

  await screen.findByText(/check your inbox/i)
}

describe('Signup', () => {
  it('renders name, email, password fields and OAuth buttons', async () => {
    renderSignup()
    expect(await screen.findByLabelText('Name')).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /google/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /github/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /microsoft/i })).toBeInTheDocument()
  })

  it('keeps submit and OAuth disabled until the ToS box is checked', async () => {
    const user = userEvent.setup()
    renderSignup()
    await screen.findByLabelText('Name')

    expect(screen.getByRole('button', { name: SUBMIT })).toBeDisabled()
    expect(await screen.findByRole('button', { name: /google/i })).toBeDisabled()

    await acceptTerms(user)

    expect(screen.getByRole('button', { name: SUBMIT })).toBeEnabled()
    expect(screen.getByRole('button', { name: /google/i })).toBeEnabled()
  })

  it('submits name, email, password to authClient.signUp.email', async () => {
    const user = userEvent.setup()
    renderSignup()

    await acceptTerms(user)
    await user.type(screen.getByLabelText('Name'), 'Casey')
    await user.type(screen.getByLabelText('Email'), 'casey@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: SUBMIT }))

    await waitFor(() => {
      expect(mockSignUpEmail).toHaveBeenCalledWith({
        email: 'casey@example.com',
        password: 'p@ssw0rd123',
        name: 'Casey',
      })
    })

    // After success, the form is replaced by the "check your inbox" view.
    expect(await screen.findByText(/check your inbox/i)).toBeInTheDocument()
    expect(screen.getByText(/casey@example.com/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /resend verification email/i })).toBeEnabled()
  })

  it('an invitation (?returnTo) shows the form', () => {
    renderSignup('/auth/signup?returnTo=/accept-invitation/abc123')
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  it('surfaces errors and keeps the form visible', async () => {
    mockSignUpEmail.mockResolvedValueOnce({ data: null, error: { message: 'Email already taken' } })
    const user = userEvent.setup()
    renderSignup()

    await acceptTerms(user)
    await user.type(screen.getByLabelText('Name'), 'Casey')
    await user.type(screen.getByLabelText('Email'), 'casey@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: SUBMIT }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Email already taken')
    })
    // Form still visible (didn't transition to inbox view).
    expect(screen.queryByText(/check your inbox/i)).not.toBeInTheDocument()
  })

  it('says the email already has an account, in place of the inbox card', async () => {
    mockSignUpEmail.mockResolvedValueOnce({
      data: null,
      error: {
        code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL',
        message: 'User already exists. Use another email.',
        status: 422,
      },
    })
    const user = userEvent.setup()
    renderSignup()

    await acceptTerms(user)
    await user.type(screen.getByLabelText('Name'), 'Casey')
    await user.type(screen.getByLabelText('Email'), 'casey@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: SUBMIT }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('This email already has an account.')
    })
    expect(screen.queryByText(/user already exists/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/check your inbox/i)).not.toBeInTheDocument()
  })

  it('disables the submit button while the request is in flight', async () => {
    let resolveCall!: (v: { data: object; error: null }) => void
    mockSignUpEmail.mockReturnValueOnce(new Promise((res) => { resolveCall = res }))

    const user = userEvent.setup()
    renderSignup()
    await acceptTerms(user)
    await user.type(screen.getByLabelText('Name'), 'Casey')
    await user.type(screen.getByLabelText('Email'), 'casey@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: SUBMIT }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /creating account/i })).toBeDisabled()
    })

    // Resolve and wait for the post-resolution transition to the
    // "check your inbox" view — without this, React's async state
    // update lands after test cleanup → act warnings + flakiness.
    resolveCall({ data: {}, error: null })
    await waitFor(() => {
      expect(screen.getByText(/check your inbox/i)).toBeInTheDocument()
    })
  })

  it('disables OAuth buttons during a redirect (no double-click race)', async () => {
    let resolveCall!: (v: { data: object; error: null }) => void
    mockSignInSocial.mockReturnValueOnce(new Promise((res) => { resolveCall = res }))

    const user = userEvent.setup()
    renderSignup()
    await acceptTerms(user)
    await user.click(screen.getByRole('button', { name: /github/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /google/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /github/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /microsoft/i })).toBeDisabled()
    })

    // OAuth success keeps buttons disabled (about to redirect), so no
    // visible transition to assert. Wrap resolve in act() so React
    // processes the .then() chain before the test ends.
    await act(async () => {
      resolveCall({ data: {}, error: null })
    })
  })
})

describe('Signup — resend verification', () => {
  it('calls sendVerificationEmail with the submitted email when the resend button is clicked', async () => {
    await submitSignupAndLandOnInbox()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /resend verification email/i }))

    await waitFor(() => {
      expect(mockSendVerificationEmail).toHaveBeenCalledWith({ email: 'casey@example.com' })
    })
  })

  it('disables the button and shows "Sending…" while the request is in flight', async () => {
    let resolveCall!: (v: { data: object; error: null }) => void
    mockSendVerificationEmail.mockReturnValueOnce(new Promise((res) => { resolveCall = res }))

    await submitSignupAndLandOnInbox()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /resend verification email/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /sending/i })).toBeDisabled()
    })

    // Flush the in-flight promise so the post-resolution success path
    // (cooldown + status copy) lands cleanly before the test ends.
    await act(async () => {
      resolveCall({ data: {}, error: null })
    })

    await waitFor(() => {
      expect(screen.getByText(/sent — check your inbox/i)).toBeInTheDocument()
    })
  })

  it('on success: shows status copy, starts cooldown, decrements countdown, clears copy at 5s, re-enables at 30s', async () => {
    await submitSignupAndLandOnInbox()

    // After landing, switch to fake timers so we can fast-forward the
    // cooldown without waiting 30 real seconds. Pin a Date origin so
    // userEvent's internal clock doesn't drift weirdly.
    vi.useFakeTimers({ shouldAdvanceTime: true })

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    await user.click(screen.getByRole('button', { name: /resend verification email/i }))

    // Success status appears immediately on resolution.
    await waitFor(() => {
      expect(screen.getByText(/sent — check your inbox/i)).toBeInTheDocument()
    })

    // Cooldown button shows the initial countdown.
    expect(screen.getByRole('button', { name: /resend in 30s/i })).toBeDisabled()

    // Tick 5s → success copy clears, cooldown still active and
    // counting (now ~25s left).
    await act(async () => {
      vi.advanceTimersByTime(5000)
    })
    expect(screen.queryByText(/sent — check your inbox/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /resend in 25s/i })).toBeDisabled()

    // Tick the remaining 25s → button re-enables back to idle label.
    await act(async () => {
      vi.advanceTimersByTime(25_000)
    })
    expect(screen.getByRole('button', { name: /resend verification email/i })).toBeEnabled()

    vi.useRealTimers()
  })

  it('on error: leaves the button enabled and shows the error copy', async () => {
    mockSendVerificationEmail.mockResolvedValueOnce({
      data: null,
      error: { message: 'Could not deliver' },
    })

    await submitSignupAndLandOnInbox()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /resend verification email/i }))

    await waitFor(() => {
      expect(screen.getByText(/couldn't send\. try again\./i)).toBeInTheDocument()
    })
    // Button is back to idle — no cooldown lock on the error path.
    expect(screen.getByRole('button', { name: /resend verification email/i })).toBeEnabled()
  })

  it('on error followed by retry: error copy clears the moment a fresh request kicks off', async () => {
    mockSendVerificationEmail
      .mockResolvedValueOnce({ data: null, error: { message: 'Could not deliver' } })
      .mockResolvedValueOnce({ data: {}, error: null })

    await submitSignupAndLandOnInbox()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /resend verification email/i }))

    await waitFor(() => {
      expect(screen.getByText(/couldn't send\. try again\./i)).toBeInTheDocument()
    })

    // Second click resets status before the new request resolves; the
    // success copy then replaces it on resolution.
    await user.click(screen.getByRole('button', { name: /resend verification email/i }))

    await waitFor(() => {
      expect(screen.getByText(/sent — check your inbox/i)).toBeInTheDocument()
    })
    expect(screen.queryByText(/couldn't send\. try again\./i)).not.toBeInTheDocument()
  })
})

describe('Signup agreement pages', () => {
  async function fillForm(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText('Name'), 'Casey')
    await user.type(screen.getByLabelText('Email'), 'casey@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
  }

  it('shows no agreement box and lets the person sign up when no pages are set', async () => {
    mockPublicSettingsGet.mockResolvedValue({ email: EMAIL_ON })
    const user = userEvent.setup()
    renderSignup()

    await waitFor(() => expect(screen.getByRole('button', { name: SUBMIT })).toBeEnabled())
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /terms of service|privacy policy/i })).not.toBeInTheDocument()

    await fillForm(user)
    await user.click(screen.getByRole('button', { name: SUBMIT }))
    expect(mockSignUpEmail).toHaveBeenCalledTimes(1)
  })

  it('links only the page that is set and requires the box', async () => {
    mockPublicSettingsGet.mockResolvedValue({ privacyUrl: 'https://example.com/privacy', email: EMAIL_ON })
    const user = userEvent.setup()
    renderSignup()

    const box = await screen.findByRole('checkbox', { name: 'I agree to the Privacy Policy' })
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', 'https://example.com/privacy')
    expect(screen.queryByRole('link', { name: 'Terms of Service' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: SUBMIT })).toBeDisabled()

    await user.click(box)
    expect(screen.getByRole('button', { name: SUBMIT })).toBeEnabled()
  })

  it('opens a policy without ticking the box', async () => {
    const user = userEvent.setup()
    renderSignup()
    const link = await screen.findByRole('link', { name: 'Terms of Service' })
    // Keep the click from leaving the page, so the box can be read after.
    link.addEventListener('click', (e) => e.preventDefault())
    await user.click(link)
    expect(screen.getByRole('checkbox', { name: 'I agree to the Terms of Service and Privacy Policy' })).not.toBeChecked()
  })

  it('links the pages the server names, not ours', async () => {
    renderSignup()
    expect(await screen.findByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', 'https://example.com/terms')
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', 'https://example.com/privacy')
  })

  it('blocks signup with a retry when the pages cannot be loaded', async () => {
    mockPublicSettingsGet.mockRejectedValueOnce(new Error('offline'))
    const user = userEvent.setup()
    renderSignup()

    expect(await screen.findByText(/couldn't load this sign-up page/i)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: SUBMIT })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('checkbox')).toBeInTheDocument()
    expect(screen.queryByText(/couldn't load this sign-up page/i)).not.toBeInTheDocument()
  })
})

describe('Signup and email', () => {
  async function signUp(entry?: string) {
    const user = userEvent.setup()
    renderSignup(entry)
    await waitFor(() => expect(screen.getByRole('button', { name: SUBMIT })).toBeEnabled())
    await user.type(screen.getByLabelText('Name'), 'Casey')
    await user.type(screen.getByLabelText('Email'), 'casey@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: SUBMIT }))
  }

  it('names the sender the server really uses', async () => {
    mockPublicSettingsGet.mockResolvedValue({ email: EMAIL_ON })
    await signUp()

    expect(await screen.findByText(/check your inbox/i)).toBeInTheDocument()
    expect(screen.getByText('Acme QA (qa-noreply@acme.test)')).toBeInTheDocument()
    expect(screen.queryByText(/noreply@ottotester\.ai/)).not.toBeInTheDocument()
  })

  it('leaves the sender note out when the server names no sender', async () => {
    mockPublicSettingsGet.mockResolvedValue({ email: { enabled: true } })
    await signUp()

    expect(await screen.findByText(/check your inbox/i)).toBeInTheDocument()
    expect(screen.queryByText(/it comes from/)).not.toBeInTheDocument()
  })

  it('with email off, goes straight to first-time setup with no inbox card', async () => {
    mockPublicSettingsGet.mockResolvedValue({ email: { enabled: false } })
    await signUp()

    expect(await screen.findByText('First-time setup')).toBeInTheDocument()
    expect(screen.queryByText(/check your inbox/i)).not.toBeInTheDocument()
    expect(mockRefreshIdentity).toHaveBeenCalledTimes(1)
  })

  it('with email off, goes straight to the invitation the person came from', async () => {
    mockPublicSettingsGet.mockResolvedValue({ email: { enabled: false } })
    await signUp('/auth/signup?returnTo=/accept-invitation/abc123')

    expect(await screen.findByText('Invitation page')).toBeInTheDocument()
    expect(screen.queryByText(/check your inbox/i)).not.toBeInTheDocument()
  })
})

describe('Signup on a new install with no accounts', () => {
  const NOTE = /new account for OttoTester itself/i

  it('names the AI company and says the account becomes the admin', async () => {
    mockPublicSettingsGet.mockResolvedValue({
      ...BOTH_PAGES,
      firstAccount: { becomesAdmin: true, supplierName: 'OpenAI' },
    })
    renderSignup()
    expect(await screen.findByRole('status')).toHaveTextContent(
      "This is a new account for OttoTester itself, separate from your OpenAI account. It's the first one here, so it becomes the admin for this install.",
    )
  })

  it('keeps only the first sentence when someone else is named the admin', async () => {
    mockPublicSettingsGet.mockResolvedValue({
      ...BOTH_PAGES,
      firstAccount: { becomesAdmin: false, supplierName: 'OttoCloud' },
    })
    renderSignup()
    expect(await screen.findByRole('status')).toHaveTextContent(
      /^This is a new account for OttoTester itself, separate from your OttoCloud account.$/,
    )
  })

  it('says "AI models" when the company cannot be named', async () => {
    mockPublicSettingsGet.mockResolvedValue({ ...BOTH_PAGES, firstAccount: { becomesAdmin: true } })
    renderSignup()
    expect(await screen.findByRole('status')).toHaveTextContent(
      /separate from the account you set up for AI models. It's the first one here/,
    )
  })

  it('shows no note once the install has an account', async () => {
    renderSignup()
    await screen.findByRole('checkbox')
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument()
  })

  it('asks again each time it opens, so an account made since drops the note', async () => {
    // The saved answer is kept between the two visits, as it is when someone
    // goes Create account, then Sign in, then back.
    mockPublicSettingsGet.mockResolvedValue({
      ...BOTH_PAGES,
      firstAccount: { becomesAdmin: true, supplierName: 'OpenAI' },
    })
    const first = renderSignup()
    expect(await screen.findByText(NOTE)).toBeInTheDocument()
    first.unmount()

    // Another tab makes the first account.
    mockPublicSettingsGet.mockResolvedValue(BOTH_PAGES)
    renderSignup()
    await waitFor(() => expect(mockPublicSettingsGet).toHaveBeenCalledTimes(2))
    await screen.findByRole('checkbox')
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument()
  })
})

/**
 * The Google, GitHub and Microsoft buttons follow what the server turned
 * on, as on Sign in. Create account keeps its own rule while the settings
 * load or fail: nothing can be submitted, and a failure offers a retry.
 */
describe('Signup — sign-in providers', () => {
  it('shows no provider button and no "or" line on an install with none on', async () => {
    mockPublicSettingsGet.mockResolvedValue({ email: { enabled: false }, signInProviders: [], firstAccount: { becomesAdmin: true } })
    renderSignup()
    expect(await screen.findByText(/new account for OttoTester itself/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /google|github|microsoft/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/^or$/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: SUBMIT })).toBeEnabled()
  })

  it('shows only the providers that are on', async () => {
    mockPublicSettingsGet.mockResolvedValue({ email: EMAIL_ON, signInProviders: ['microsoft'] })
    renderSignup()
    expect(await screen.findByRole('button', { name: 'Continue with Microsoft' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /google|github/i })).not.toBeInTheDocument()
  })

  it('shows no provider button when the settings fail, and keeps its retry', async () => {
    mockPublicSettingsGet.mockRejectedValueOnce(new Error('offline'))
    renderSignup()
    expect(await screen.findByText(/couldn't load this sign-up page/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /google|github|microsoft/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: SUBMIT })).toBeDisabled()
  })
})
