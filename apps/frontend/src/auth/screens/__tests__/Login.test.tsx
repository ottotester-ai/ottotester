/**
 * Login screen — Phase 3b smoke tests.
 *
 * Mocks `@/auth/authClient` so we can assert the right methods are
 * called with the right shape, without any network. The actual SDK
 * round-trip is covered by the Phase 2 integration test against a
 * live backend; this file proves the *bindings*.
 */
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockSignInEmail = vi.fn().mockResolvedValue({ data: {}, error: null })
const mockSignInSocial = vi.fn().mockResolvedValue({ data: {}, error: null })
const mockRefreshIdentity = vi.fn().mockResolvedValue(undefined)
const mockSignInSso = vi.fn().mockResolvedValue({ data: {}, error: null })
/** The sign-in lookup is exercised through `fetch` rather than by
 * mocking `@/lib/api`. Replacing that module leaks: another suite's
 * component leaves a debounce timer running, and when it fires against
 * the swapped registry it throws on an unrelated helper. Stubbing the
 * transport keeps the real `lookupSso` in the test, which is the more
 * honest thing to exercise anyway. */
const mockLookupSso = vi.fn().mockResolvedValue({ ssoEnabled: false })

vi.mock('@/auth/authClient', () => ({
  authClient: {
    signIn: {
      email: mockSignInEmail,
      social: mockSignInSocial,
      sso: mockSignInSso,
    },
  },
}))


vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({
    state: { status: 'unauthenticated' as const },
    refreshIdentity: mockRefreshIdentity,
  }),
}))

const { Login } = await import('../Login.js')
const { invalidatePublicSettings } = await import('@/hooks/usePublicSettings')

/** How the server answers /api/public-settings, through `fetch` for the
 * same reason as the sign-in lookup. All three providers unless a test
 * says otherwise. */
let publicSettingsAnswer: () => Promise<Response>
const ALL_THREE = () =>
  Promise.resolve(
    new Response(JSON.stringify({ email: { enabled: false }, signInProviders: ['google', 'github', 'microsoft'] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  )
const fetchBeforeTests = globalThis.fetch
beforeEach(() => {
  invalidatePublicSettings()
  publicSettingsAnswer = ALL_THREE
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/public-settings')) return publicSettingsAnswer()
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = fetchBeforeTests
  mockSignInEmail.mockClear()
  mockSignInSocial.mockClear()
  mockRefreshIdentity.mockClear()
  mockSignInEmail.mockResolvedValue({ data: {}, error: null })
  mockSignInSocial.mockResolvedValue({ data: {}, error: null })
  mockSignInSso.mockClear()
  mockSignInSso.mockResolvedValue({ data: {}, error: null })
  mockLookupSso.mockClear()
  mockLookupSso.mockResolvedValue({ ssoEnabled: false })
})

function renderLogin(options?: { state?: unknown }) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/auth/login', state: options?.state }]}>
      <Login />
    </MemoryRouter>,
  )
}

describe('Login', () => {
  it('renders email + password fields, OAuth buttons, and links', async () => {
    renderLogin()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /google/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /github/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /microsoft/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /create an account/i })).toHaveAttribute('href', '/auth/signup')
    expect(screen.getByRole('link', { name: /forgot/i })).toHaveAttribute('href', '/auth/reset')
  })

  it('defaults rememberMe to false (privacy-conscious default)', () => {
    renderLogin()
    expect(screen.getByLabelText(/keep me signed in/i)).not.toBeChecked()
  })

  it('submits email + password to authClient.signIn.email with rememberMe=false by default', async () => {
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'test@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: 'Sign in with email' }))

    await waitFor(() => {
      expect(mockSignInEmail).toHaveBeenCalledOnce()
    })
    expect(mockSignInEmail).toHaveBeenCalledWith({
      email: 'test@example.com',
      password: 'p@ssw0rd123',
      rememberMe: false,
    })
  })

  it('shows the error message when sign-in fails', async () => {
    mockSignInEmail.mockResolvedValueOnce({ data: null, error: { message: 'Invalid credentials' } })
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'test@example.com')
    await user.type(screen.getByLabelText('Password'), 'wrong')
    await user.click(screen.getByRole('button', { name: 'Sign in with email' }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid credentials')
    })
  })

  it('disables the submit button while the email sign-in is in flight', async () => {
    // Hold the resolution so the button stays disabled mid-test.
    let resolveCall!: (v: { data: object; error: null }) => void
    mockSignInEmail.mockReturnValueOnce(new Promise((res) => { resolveCall = res }))

    const user = userEvent.setup()
    renderLogin()
    await user.type(screen.getByLabelText('Email'), 'test@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')

    const submitBtn = screen.getByRole('button', { name: 'Sign in with email' })
    await user.click(submitBtn)

    // Mid-flight: button is disabled and shows the in-flight label.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /signing in/i })).toBeDisabled()
    })

    // Resolve and wait for the post-resolution state to settle —
    // submit clears, button label flips back. Without this, React's
    // async state update lands after test cleanup → act warnings.
    resolveCall({ data: {}, error: null })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /signing in/i })).not.toBeInTheDocument()
    })
  })

  it('triggers OAuth signIn.social on provider button click', async () => {
    const user = userEvent.setup()
    renderLogin()
    await user.click(await screen.findByRole('button', { name: /google/i }))
    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: 'google',
        callbackURL: '/',
        // `errorCallbackURL` added in the OAuth-friendly-error work
        // (better-auth#1580 forward-compat — the actual error
        // redirect is wired server-side via onAPIError.errorURL).
        errorCallbackURL: '/auth/error',
      })
    })
  })

  it('routes the Microsoft button through signIn.social with provider="microsoft"', async () => {
    // The Microsoft provider was added alongside Google + GitHub on
    // the OAuthRow; the call shape is identical (better-auth's
    // socialProviders.microsoft on the server reads the env vars
    // and handles the rest). Pin the dispatch separately so a future
    // OAuthRow refactor that drops the third button is caught.
    const user = userEvent.setup()
    renderLogin()
    await user.click(await screen.findByRole('button', { name: /microsoft/i }))
    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: 'microsoft',
        callbackURL: '/',
        errorCallbackURL: '/auth/error',
      })
    })
  })

  it('disables BOTH OAuth buttons during a redirect (no double-click race)', async () => {
    let resolveCall!: (v: { data: object; error: null }) => void
    mockSignInSocial.mockReturnValueOnce(new Promise((res) => { resolveCall = res }))

    const user = userEvent.setup()
    renderLogin()
    await user.click(await screen.findByRole('button', { name: /google/i }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /google/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /github/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /microsoft/i })).toBeDisabled()
    })

    // On OAuth success the buttons stay disabled (page is about to
    // window.location-redirect), so we can't assert a UI transition.
    // Wrap resolution in act so React processes the .then() chain
    // before the test ends.
    await act(async () => {
      resolveCall({ data: {}, error: null })
    })
  })

  it('renders the password-updated banner when navigation state has the flag', () => {
    renderLogin({ state: { passwordUpdated: true } })
    expect(screen.getByRole('status')).toHaveTextContent(/password updated/i)
  })

  it('does NOT render the banner without the flag', () => {
    renderLogin()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

/**
 * Resuming a pending authorization.
 *
 * A customer the account service sent here to sign in for a handoff: the
 * server resumes the authorization on a successful sign-in and returns where
 * to go next. The screen must follow that, and an ordinary sign-in must be
 * untouched.
 */
describe('Login — resume a pending authorization', () => {
  const RESUME_URL =
    'https://account.example/account/api/auth/callback/ottotester?code=abc'
  const originalLocation = window.location
  beforeEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign: vi.fn() },
    })
  })
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
  })

  it('follows the server redirect and does not fall through to the app', async () => {
    mockSignInEmail.mockResolvedValueOnce({
      data: { redirect: true, url: RESUME_URL },
      error: null,
    })
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'dana@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: 'Sign in with email' }))

    await waitFor(() => {
      expect(window.location.assign).toHaveBeenCalledWith(RESUME_URL)
    })
    // We left for the account service, so no in-app identity refresh.
    expect(mockRefreshIdentity).not.toHaveBeenCalled()
  })

  it('an ordinary sign-in lands in the app, not a redirect', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/auth/login']}>
        <Routes>
          <Route path="/auth/login" element={<Login />} />
          <Route path="/" element={<div>app-home</div>} />
        </Routes>
      </MemoryRouter>,
    )

    await user.type(screen.getByLabelText('Email'), 'dana@example.com')
    await user.type(screen.getByLabelText('Password'), 'p@ssw0rd123')
    await user.click(screen.getByRole('button', { name: 'Sign in with email' }))

    // Lands on the app home via navigate('/'), and never a full-page redirect.
    expect(await screen.findByText('app-home')).toBeInTheDocument()
    expect(mockRefreshIdentity).toHaveBeenCalled()
    expect(window.location.assign).not.toHaveBeenCalled()
  })
})

/**
 * The company sign-in block.
 *
 * The screen asks, as an address is typed, whether that domain belongs
 * to a customer who has connected their own sign-in. The block appears
 * only on a match, so the two tests that matter are "appears when it
 * should" and "stays away when it should not" — a block that shows for
 * everyone is a dead-end button on every sign-in in the product.
 */
describe('Login — company sign-in', () => {
  const SSO_BUTTON = 'Sign in with your organization'

  const realFetch = globalThis.fetch
  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/sso/lookup')) {
        return new Response(JSON.stringify(await mockLookupSso()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('offers the company button once a connected address is typed', async () => {
    mockLookupSso.mockResolvedValue({ ssoEnabled: true, organizationName: 'Acme Corp' })
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'dana@acme.com')

    expect(await screen.findByRole('button', { name: SSO_BUTTON }, { timeout: 3000 })).toBeInTheDocument()
    // Branded, so the person recognizes whose sign-in they are about to
    // be sent to.
    expect(screen.getByText(/Acme Corp/)).toBeInTheDocument()
  })

  it('leaves the password form in place, because this slice blocks nothing', async () => {
    mockLookupSso.mockResolvedValue({ ssoEnabled: true, organizationName: 'Acme Corp' })
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'dana@acme.com')
    await screen.findByRole('button', { name: SSO_BUTTON }, { timeout: 3000 })

    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sign in with email/ })).toBeInTheDocument()
  })

  it('shows nothing for an address with no company sign-in', async () => {
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'someone@gmail.com')
    await waitFor(() => expect(mockLookupSso).toHaveBeenCalled(), { timeout: 3000 })

    expect(screen.queryByRole('button', { name: SSO_BUTTON })).not.toBeInTheDocument()
  })

  it('does not ask about a value that is not an address yet', async () => {
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'dana')
    await act(async () => { await new Promise((r) => setTimeout(r, 600)) })

    expect(mockLookupSso).not.toHaveBeenCalled()
  })

  it('sends the person to their company when the button is used', async () => {
    mockLookupSso.mockResolvedValue({ ssoEnabled: true, organizationName: 'Acme Corp' })
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'dana@acme.com')
    await user.click(await screen.findByRole('button', { name: SSO_BUTTON }, { timeout: 3000 }))

    await waitFor(() =>
      expect(mockSignInSso).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'dana@acme.com' }),
      ),
    )
  })

  it('falls back to a plain message when the redirect cannot start', async () => {
    mockLookupSso.mockResolvedValue({ ssoEnabled: true, organizationName: 'Acme Corp' })
    mockSignInSso.mockResolvedValue({ data: null, error: { message: 'boom' } })
    const user = userEvent.setup()
    renderLogin()

    await user.type(screen.getByLabelText('Email'), 'dana@acme.com')
    await user.click(await screen.findByRole('button', { name: SSO_BUTTON }, { timeout: 3000 }))

    // The provider's own words are not shown: the person can act on
    // "use your password instead", not on "boom".
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't start sign-in/i)
  })
})

/**
 * The Google, GitHub and Microsoft buttons follow what the server turned
 * on. An installed copy turns none on, and a button without keys would
 * fail when clicked, so the row shows only what works.
 */
describe('Login — sign-in providers', () => {
  function answerWith(body: unknown, status = 200) {
    publicSettingsAnswer = () =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  }

  it('shows no provider button and no "or" line when none are on, and says email and password', async () => {
    answerWith({ email: { enabled: false }, signInProviders: [] })
    renderLogin()
    expect(await screen.findByText('Use your email and password.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /google|github|microsoft/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/^or$/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Sign in with email/ })).toBeInTheDocument()
  })

  it('shows only the providers that are on, and keeps the provider wording', async () => {
    answerWith({ email: { enabled: false }, signInProviders: ['google', 'github'] })
    renderLogin()
    expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue with GitHub' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue with Microsoft' })).not.toBeInTheDocument()
    expect(screen.getByText('Use your email and password, or continue with a provider.')).toBeInTheDocument()
    expect(screen.getByText(/^or$/i)).toBeInTheDocument()
  })

  it('shows no provider button while the settings are loading', async () => {
    publicSettingsAnswer = () => new Promise<Response>(() => {})
    renderLogin()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /google|github|microsoft/i })).not.toBeInTheDocument()
  })

  it('shows no provider button when the settings fail to load, and email sign-in still works', async () => {
    answerWith({ error: 'down' }, 500)
    const user = userEvent.setup()
    renderLogin()
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
    await user.type(screen.getByLabelText('Email'), 'alice@example.com')
    await user.type(screen.getByLabelText('Password'), 'correct-horse')
    await user.click(screen.getByRole('button', { name: /Sign in with email/ }))
    await waitFor(() => expect(mockSignInEmail).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /google|github|microsoft/i })).not.toBeInTheDocument()
  })
})
