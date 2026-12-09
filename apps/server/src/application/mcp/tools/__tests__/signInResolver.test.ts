/**
 * Locks the `sign_in_resolver` tool's load-bearing contracts:
 *   - hard gate: refuses when no curated helper is installed for the role,
 *   - credential requirement: refuses when required fields are missing,
 *   - provider routing: refuses for an unknown system fixture,
 *   - selectors come from the curated catalog's structured export (one source
 *     of truth shared with the spec template).
 *
 * The actual MCP browser drive (`browser_run_code_unsafe`) is mocked — the same
 * pattern used for `fill_login_step`'s tests. Anything past the recipe-
 * execution layer is end-to-end-tested against the real Login.gov flow at
 * runtime, not here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  findFixturePlanByRole: vi.fn(),
  setSignInNavigationLandingUrlByRole: vi.fn(),
  findById: vi.fn(),
  variantFindById: vi.fn(),
  fixtureFindById: vi.fn(),
  persistDiscoveredCredentialLoginUrl: vi.fn(),
  findCredentialByRole: vi.fn(),
  fillLoginStep: vi.fn(),
}))

vi.mock('@server/domain/testCases/caseRepository.js', () => ({
  testCaseRepo: {
    findFixturePlanByRole: hoisted.findFixturePlanByRole,
    setSignInNavigationLandingUrlByRole: hoisted.setSignInNavigationLandingUrlByRole,
  },
}))

// The saved-walk replay calls the auth infra's fillLoginStep per
// step. Full-replace mock: signInResolver only uses fillLoginStep from this
// module, so we don't need importActual (and avoid loading the Playwright
// client the real module pulls in).
vi.mock('@server/infrastructure/auth/index.js', () => ({
  fillLoginStep: (...args: unknown[]) => hoisted.fillLoginStep(...args),
}))

vi.mock('@server/db/models/TestData.js', async () => {
  const actual: any = await vi.importActual('@server/db/models/TestData.js')
  return {
    ...actual,
    TestData: { findById: (id: string) => ({ lean: () => hoisted.findById(id) }) },
  }
})

// Mocked so the discovery pass doesn't try to open a real Mongo
// connection during unit tests. The chained .select(...).lean<T>() shape
// matches the production call in `maybeDiscoverAndPersistLoginUrl`.
vi.mock('@server/db/models/Variant.js', async () => {
  const actual: any = await vi.importActual('@server/db/models/Variant.js')
  return {
    ...actual,
    Variant: {
      findById: (id: string) => ({
        select: () => ({ lean: () => hoisted.variantFindById(id) }),
      }),
    },
  }
})

vi.mock('@server/domain/systemFixtures/fixtureRepository.js', () => ({
  findById: (id: string) => hoisted.fixtureFindById(id),
}))

vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({
  persistDiscoveredCredentialLoginUrl: (...args: unknown[]) =>
    hoisted.persistDiscoveredCredentialLoginUrl(...args),
  // The discovery pass reads the saved address so a disagreement can
  // name both it and what was found.
  findCredentialByRole: (...args: unknown[]) => hoisted.findCredentialByRole(...args),
}))

const {
  findFixturePlanByRole,
  setSignInNavigationLandingUrlByRole,
  findById,
  variantFindById,
  fixtureFindById,
  persistDiscoveredCredentialLoginUrl,
  findCredentialByRole,
  fillLoginStep,
} = hoisted

import { handleSignInResolver, NO_CURATED_HELPER_REJECTION } from '@server/application/mcp/tools/signInResolver.js'
import { normalizeCredential } from '@server/db/models/TestData.js'
import { findCredentialForRole } from '@server/db/normalizeRole.js'
import { LOGIN_GOV_SELECTORS } from '@server/application/fixtures/library/loginGov.js'
import { OKTA_SELECTORS } from '@server/application/fixtures/library/okta.js'
import { __resetTotpAllocator } from '@server/application/fixtures/runtime.js'
import { TOTP } from 'otpauth'

/**
 * Smart default MCP-client mock. The handler now makes TWO browser_run_code_unsafe
 * calls in the happy path: (1) a URL probe to verify the planner is on the
 * Login.gov page, and (2) the actual sign-in recipe. The mock dispatches
 * by the `intent` arg so each call sees a sensible response by default.
 *
 * Callers that need to override either response pass their own `callToolImpl`.
 * `lastIdpUrl` is configurable so individual tests can pretend the planner
 * is OR isn't on Login.gov when sign_in_resolver is invoked.
 */
const DEFAULT_IDP_URL_FOR_PROBE = 'https://idp.int.identitysandbox.gov/sign_in'
function makeSmartCallTool(opts: { probeUrl?: string; recipeResult?: { ok: boolean; url?: string; error?: string } } = {}) {
  const probeUrl = opts.probeUrl ?? DEFAULT_IDP_URL_FOR_PROBE
  const recipe = opts.recipeResult ?? { ok: true, url: 'https://app.example.com/dashboard' }
  return vi.fn().mockImplementation(async (_name: string, args: { intent?: string }) => {
    if (typeof args?.intent === 'string' && args.intent.includes('probe current url')) {
      return { isError: false, content: `### Result\n${JSON.stringify({ url: probeUrl })}` }
    }
    return { isError: false, content: `### Result\n${JSON.stringify(recipe)}` }
  })
}
function makeMcpClient(callToolImpl: any = makeSmartCallTool()) {
  return { callTool: callToolImpl } as any
}

beforeEach(() => {
  findFixturePlanByRole.mockReset()
  setSignInNavigationLandingUrlByRole.mockReset()
  setSignInNavigationLandingUrlByRole.mockResolvedValue(true)
  findById.mockReset()
  // Default the discovery-pass mocks so the existing happy-path tests
  // don't try to hit Mongo. Tests that exercise discovery override.
  variantFindById.mockReset()
  variantFindById.mockResolvedValue(null) // no baseUrl ⇒ discovery is a no-op
  fixtureFindById.mockReset()
  fixtureFindById.mockResolvedValue(null) // no hints  ⇒ discovery is a no-op
  persistDiscoveredCredentialLoginUrl.mockReset()
  findCredentialByRole.mockReset()
  // Like the real repository: the login for the role among the saved logins
  // the test put in place through `findById`.
  findCredentialByRole.mockImplementation(async (variantId: string, role: string) => {
    const doc = await findById(variantId)
    return findCredentialForRole((doc?.credentials ?? []).map(normalizeCredential), role) ?? null
  })
  persistDiscoveredCredentialLoginUrl.mockResolvedValue('written')
  fillLoginStep.mockReset()
})

/** Probe-only MCP client for the saved-walk replay path: the replay's
 * browser drive goes through the mocked `fillLoginStep`, so `callTool` is
 * only ever the `currentPageUrl` probe. Returns each URL in `urls` on
 * successive probes (precondition probe first, then the success-oracle
 * probe), holding the last value. */
function makeProbeSequence(urls: string[]) {
  let i = 0
  return vi.fn().mockImplementation(async (_name: string, args: { intent?: string }) => {
    if (typeof args?.intent === 'string' && args.intent.includes('probe current url')) {
      const u = urls[Math.min(i, urls.length - 1)]
      i += 1
      return { isError: false, content: `### Result\n${JSON.stringify({ url: u })}` }
    }
    return { isError: false, content: '### Result\n{}' }
  })
}

const SAVED_WALK = {
  loginUrl: 'https://app.example/login',
  reachedUrl: 'https://app.example/dashboard',
  steps: [
    { selectors: { username: '#u', password: '#p' }, submit: '#go' },
    { selectors: { totp: '#code' }, submit: '#verify' },
  ],
}
function savedWalkPlan(over: Record<string, unknown> = {}) {
  return { _id: 'tc1', role: 'admin', signInWalk: SAVED_WALK, ...over }
}
const ADMIN_CRED = { credentials: [{ role: 'admin', steps: [{ username: 'u', password: 'p', totpSecret: 'JBSWY3DPEHPK3PXP' }] }] }

describe('handleSignInResolver — saved-walk replay', () => {
  it('replays a multi-step saved login and succeeds when it reaches reachedUrl', async () => {
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan())
    findById.mockResolvedValue(ADMIN_CRED)
    fillLoginStep.mockResolvedValue({ ok: true, url: '', pageTitle: '' })
    const mcp = { callTool: makeProbeSequence([SAVED_WALK.loginUrl, SAVED_WALK.reachedUrl]) } as any
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp }))
    expect(r.ok).toBe(true)
    expect(r.url).toBe(SAVED_WALK.reachedUrl)
    expect(fillLoginStep).toHaveBeenCalledTimes(2) // one per saved step
  })

  it('fails when a replay step fails (stale locator)', async () => {
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan())
    findById.mockResolvedValue(ADMIN_CRED)
    fillLoginStep.mockResolvedValueOnce({ ok: false, url: SAVED_WALK.loginUrl, pageTitle: '', error: 'selector not found' })
    const mcp = { callTool: makeProbeSequence([SAVED_WALK.loginUrl]) } as any
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/failed at step 1 of 2/i)
    expect(fillLoginStep).toHaveBeenCalledTimes(1) // stops at the failing step
  })

  it('reports a login the app refused during replay, and tells the planner so it can stop', async () => {
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan())
    findById.mockResolvedValue(ADMIN_CRED)
    fillLoginStep.mockResolvedValueOnce({
      ok: false, url: SAVED_WALK.loginUrl, pageTitle: '',
      refused: true, refusalText: 'Invalid email or password.', error: 'the app refused the login',
    })
    const onLoginRefused = vi.fn()
    const mcp = { callTool: makeProbeSequence([SAVED_WALK.loginUrl]) } as any
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp, onLoginRefused }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/^The app refused the saved login for role "admin"\. The page said: "Invalid email or password\."/)
    expect(r.error).toMatch(/Do not try other locators/)
    expect(onLoginRefused).toHaveBeenCalledWith('admin', 'Invalid email or password.')
    expect(fillLoginStep).toHaveBeenCalledTimes(1) // the second saved step is never tried
  })

  it('does not report a refusal for a step that failed for another reason', async () => {
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan())
    findById.mockResolvedValue(ADMIN_CRED)
    fillLoginStep.mockResolvedValueOnce({ ok: false, url: SAVED_WALK.loginUrl, pageTitle: '', error: 'selector not found' })
    const onLoginRefused = vi.fn()
    const mcp = { callTool: makeProbeSequence([SAVED_WALK.loginUrl]) } as any
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp, onLoginRefused })
    expect(onLoginRefused).not.toHaveBeenCalled()
  })

  it('fails when replay completes but does not reach reachedUrl (stale login)', async () => {
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan())
    findById.mockResolvedValue(ADMIN_CRED)
    fillLoginStep.mockResolvedValue({ ok: true, url: '', pageTitle: '' })
    const mcp = { callTool: makeProbeSequence([SAVED_WALK.loginUrl, 'https://app.example/login?error=bad']) } as any
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/did not reach the app/i)
  })

  it('refuses to replay when the planner is not on the saved login page', async () => {
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan())
    findById.mockResolvedValue(ADMIN_CRED)
    const mcp = { callTool: makeProbeSequence(['https://app.example/some-other-page']) } as any
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/Not on the saved sign-in page/i)
    expect(fillLoginStep).not.toHaveBeenCalled()
  })

  it('matches the saved login by host+path, ignoring query params (precondition passes)', async () => {
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan())
    findById.mockResolvedValue(ADMIN_CRED)
    fillLoginStep.mockResolvedValue({ ok: true, url: '', pageTitle: '' })
    // Current page is the login path but with a transient redirect query.
    const mcp = { callTool: makeProbeSequence(['https://app.example/login?redirect=%2Fhome', SAVED_WALK.reachedUrl]) } as any
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp }))
    expect(r.ok).toBe(true)
  })

  it('curated helper takes precedence over a saved walk when both are present', async () => {
    // A plan with sourceLibraryId routes to the curated path, not replay.
    findFixturePlanByRole.mockResolvedValue(savedWalkPlan({ sourceLibraryId: 'loginGov' }))
    findById.mockResolvedValue(ADMIN_CRED)
    const mcp = { callTool: makeSmartCallTool() } as any
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: mcp }))
    expect(r.ok).toBe(true)
    expect(fillLoginStep).not.toHaveBeenCalled() // curated recipe ran, not the saved-walk replay
  })
})

describe('handleSignInResolver — hard gates', () => {
  it('refuses without a role argument', async () => {
    const r = JSON.parse(await handleSignInResolver({ args: {}, variantId: 'v1', mcpClient: makeMcpClient() }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/requires a role/i)
  })

  it('refuses when no curated helper is installed for the role', async () => {
    findFixturePlanByRole.mockResolvedValue(null)
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient() }))
    expect(r.ok).toBe(false)
    expect(r.error).toBe(NO_CURATED_HELPER_REJECTION)
  })

  it('refuses for a fixture plan with no sourceLibraryId (planner-composed, not curated)', async () => {
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant' /* no sourceLibraryId */ })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient() }))
    expect(r.ok).toBe(false)
    expect(r.error).toBe(NO_CURATED_HELPER_REJECTION)
  })

  it('refuses for an unknown system fixture (no provider route)', async () => {
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant', sourceLibraryId: 'oktaWhenever' })
    findById.mockResolvedValue({ credentials: [{ role: 'applicant', steps: [{ username: 'u', password: 'p', totpSecret: 'JBSWY3DPEHPK3PXP' }] }] })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient() }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/No in-place sign-in resolver is wired for system fixture 'oktaWhenever'/)
  })

  it('refuses when the role has no credential', async () => {
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant', sourceLibraryId: 'loginGov' })
    findById.mockResolvedValue({ credentials: [] })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient() }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/No credential is configured/)
  })

  it('refuses when the credential is missing username / password / totp', async () => {
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant', sourceLibraryId: 'loginGov' })
    findById.mockResolvedValue({ credentials: [{ role: 'applicant', steps: [{ username: 'u' /* no password / totp */ }] }] })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient() }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/needs a username, password, and one-time-code secret/)
  })
})

describe('handleSignInResolver — Login.gov in-place recipe', () => {
  function makeReadyFixture() {
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant', sourceLibraryId: 'loginGov' })
    findById.mockResolvedValue({
      credentials: [{
        role: 'applicant',
        steps: [{ username: 'applicant@example.gov', password: 'p@ss', totpSecret: 'JBSWY3DPEHPK3PXP' }],
      }],
    })
  }

  /**
   * The handler now makes TWO browser_run_code_unsafe calls in the happy path:
   *   1. URL probe (intent contains "probe current url") — verifies we are
   *      on the Login.gov page before running the recipe.
   *   2. The recipe (intent contains "Login.gov").
   * Tests that inspect the recipe code therefore look at `calls[1]`.
   */

  it('drives the live MCP browser via browser_run_code_unsafe and returns the post-auth url on success', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool()
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(true)
    expect(r.url).toBe('https://app.example.com/dashboard')

    // First call is the URL probe; second call is the recipe.
    expect(callTool).toHaveBeenCalledTimes(2)
    expect(callTool).toHaveBeenNthCalledWith(1, 'browser_run_code_unsafe', expect.objectContaining({ intent: expect.stringMatching(/probe current url/i) }))
    expect(callTool).toHaveBeenNthCalledWith(2, 'browser_run_code_unsafe', expect.objectContaining({ intent: expect.stringMatching(/Login\.gov/i) }))
  })

  it('runs the recipe using selectors from the curated catalog export (single source of truth)', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })

    const code: string = callTool.mock.calls[1][1].code
    // The selectors in the generated code come from the structured export
    // — same source of truth the spec template interpolates. They are
    // emitted as single-quoted literals (our selectors quote their attribute
    // values with double quotes, so escaping them would make the generated
    // script unreadable), which means the raw value appears verbatim.
    expect(code).toContain(LOGIN_GOV_SELECTORS.email)
    expect(code).toContain(LOGIN_GOV_SELECTORS.password)
    expect(code).toContain(LOGIN_GOV_SELECTORS.submit)
    expect(code).toContain(LOGIN_GOV_SELECTORS.mfa)
    expect(code).toContain(LOGIN_GOV_SELECTORS.rejection)
  })

  it('runs the recipe in place — never navigates to a hard-coded login URL', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })

    const code: string = callTool.mock.calls[1][1].code
    expect(code).not.toContain('page.goto')
    expect(code).not.toMatch(/secure\.login\.gov/)
  })

  it('stops at the code prompt; each attempt gets its own code from the allocator, in its own window, capped at 3', async () => {
    makeReadyFixture()
    // Mid-window, with the allocator past its start wait.
    const start = Date.UTC(2026, 0, 5, 12, 0, 10)
    vi.useFakeTimers({ now: start, toFake: ['Date', 'setTimeout'] })
    __resetTotpAllocator(0)
    try {
      const callTool = vi.fn().mockImplementation(async (_name: string, args: { intent?: string; code?: string }) => {
        if (args.intent?.includes('probe current url')) return { isError: false, content: `### Result\n${JSON.stringify({ url: DEFAULT_IDP_URL_FOR_PROBE })}` }
        if (args.intent?.includes('in place')) return { isError: false, content: `### Result\n${JSON.stringify({ codeRequested: true, url: DEFAULT_IDP_URL_FOR_PROBE })}` }
        return { isError: false, content: `### Result\n${JSON.stringify({ rejected: true, url: DEFAULT_IDP_URL_FOR_PROBE })}` }
      })
      const pending = handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', workspaceId: 'ws-1', mcpClient: makeMcpClient(callTool) })
      await vi.advanceTimersByTimeAsync(120_000)
      const r = JSON.parse(await pending)

      expect(r.ok).toBe(false)
      expect(r.error).toContain('turned down 3 one-time codes')
      const steps = callTool.mock.calls.map(c => c[1] as { intent: string; code: string }).filter(a => a.intent.includes('Login.gov'))
      expect(steps.map(a => a.intent)).toEqual([
        'sign_in_resolver (Login.gov, in place)',
        'sign_in_resolver (Login.gov, one-time code, attempt 1)',
        'sign_in_resolver (Login.gov, one-time code, attempt 2)',
        'sign_in_resolver (Login.gov, one-time code, attempt 3)',
      ])
      // The first step makes no code.
      expect(steps[0]!.code).toContain("return { codeRequested: true")
      expect(steps[0]!.code).not.toMatch(/\.fill\("\d{6}"\)/)
      // Attempt N fills the code for window N, so none repeats.
      const totp = new TOTP({ secret: 'JBSWY3DPEHPK3PXP' })
      const w0 = Math.floor(start / 30_000)
      for (let i = 1; i <= 3; i++) {
        expect(steps[i]!.code).toContain(`.fill(${JSON.stringify(totp.generate({ timestamp: (w0 + i - 1) * 30_000 }))})`)
        expect(steps[i]!.code).toContain(LOGIN_GOV_SELECTORS.mfa)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('a code step the provider accepts ends the sign-in', async () => {
    makeReadyFixture()
    __resetTotpAllocator(0)
    const callTool = vi.fn().mockImplementation(async (_name: string, args: { intent?: string }) => {
      if (args.intent?.includes('probe current url')) return { isError: false, content: `### Result\n${JSON.stringify({ url: DEFAULT_IDP_URL_FOR_PROBE })}` }
      if (args.intent?.includes('in place')) return { isError: false, content: `### Result\n${JSON.stringify({ codeRequested: true, url: DEFAULT_IDP_URL_FOR_PROBE })}` }
      return { isError: false, content: `### Result\n${JSON.stringify({ ok: true, url: 'https://app.example.com/home' })}` }
    })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', workspaceId: 'ws-1', mcpClient: makeMcpClient(callTool) }))
    expect(r).toEqual({ ok: true, url: 'https://app.example.com/home' })
    expect(callTool.mock.calls.filter(c => String(c[1]?.intent).includes('one-time code'))).toHaveLength(1)
  })

  it('does not require a one-time code — it races for one', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })

    const code: string = callTool.mock.calls[1][1].code
    // The reported failure: Login.gov signs a browser it already trusts
    // straight in, so the code field never renders. Waiting for it
    // unconditionally reported that sign-in as broken, and the planner then
    // retried and spent real attempts against the ~5-attempt lockout.
    // The only wait for the code field is the raced one — there is exactly
    // one, and it sits inside the race's own branch rather than blocking the
    // flow ahead of it.
    expect(code.match(/await mfaInput\.waitFor\(\{/g) ?? []).toHaveLength(1)
    expect(code.indexOf('await mfaInput.waitFor({')).toBeGreaterThan(code.indexOf('const codePromptBranch = async'))
    expect(code).toContain('const afterPassword = await Promise.race([')
    expect(code).toContain("if (afterPassword === 'code-requested')")
    expect(code).toContain("} else if (afterPassword !== 'signed-in') {")
  })

  it('decides success by arriving back at the app, not by having filled a code', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })

    const code: string = callTool.mock.calls[1][1].code
    // Off the provider AND past the app's OAuth callback — the callback URL
    // is already off the provider's host while the session is still unset.
    expect(code).toContain('function isSignedIn(page)')
    expect(code).toContain('!CALLBACK_PARAM_PATTERN.test(url)')
    expect(code).toMatch(/if \(!\(await waitForSignedIn\(page, \d+\)\)\) \{/)
  })

  it('emits code that actually parses as JavaScript', async () => {
    // Every other assertion here checks the generated code's CONTENT. None
    // of them would notice an unbalanced brace, and a syntax error would
    // only surface as a browser_run_code_unsafe failure at planning time against a
    // real provider — the slowest possible place to find it.
    makeReadyFixture()
    const callTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })

    const code: string = callTool.mock.calls[1][1].code
    expect(() => new Function('return ' + code)).not.toThrow()
    expect(typeof new Function('return ' + code)()).toBe('function')
  })

  it('reports what the page showed on a failure, with the query string dropped', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })

    const code: string = callTool.mock.calls[1][1].code
    // A bare locator timeout told the operator nothing they could act on.
    // The detail is gathered in the generated code — where the page still
    // exists — rather than by wrapping the thrown error's message.
    expect(code).toContain('signInFailureDetail(page,')
    // Auth URLs carry codes and state, so failure paths report origin + path.
    expect(code).toContain('url: safeUrl(page)')
    expect(code).not.toContain('url: page.url(), error:')
  })

  it('reports the planner is still on the IdP when the recipe says so', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool({
      recipeResult: { ok: false, url: 'https://idp.int.identitysandbox.gov/sign_in', error: 'Login.gov sign-in did not reach the app — still on the provider after 3 attempts.' },
    })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(false)
    expect(r.url).toMatch(/identitysandbox\.gov/)
    expect(r.error).toMatch(/did not reach the app/)
  })

  it('names a stray space in a saved credential when the sign-in is rejected', async () => {
    // A space at the end of a password is invisible in every screen that
    // shows it, and the provider only says "the email or password you've
    // entered is wrong" — which gives the operator no reason to suspect it.
    // This is what a long investigation once turned out to be.
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant', sourceLibraryId: 'loginGov' })
    findById.mockResolvedValue({
      credentials: [{
        role: 'applicant',
        steps: [{ username: 'applicant@example.gov', password: 'p@ss ', totpSecret: 'JBSWY3DPEHPK3PXP' }],
      }],
    })
    const callTool = makeSmartCallTool({
      recipeResult: { ok: false, url: 'https://idp.int.identitysandbox.gov/', error: 'Login.gov rejected the sign-in — stopped at https://idp.int.identitysandbox.gov/' },
    })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(false)
    expect(r.error).toContain('password')
    expect(r.error).toMatch(/space or line break at the start or end/)
    // Never echo the value itself.
    expect(r.error).not.toContain('p@ss')
  })

  it('says nothing about spaces when the credential is clean', async () => {
    makeReadyFixture()
    const callTool = makeSmartCallTool({
      recipeResult: { ok: false, url: 'https://idp.int.identitysandbox.gov/', error: 'Login.gov rejected the sign-in' },
    })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.error).not.toMatch(/space or line break at the start or end/)
  })

  it('redacts the credential values if they appear in an MCP error message', async () => {
    makeReadyFixture()
    // Custom callTool: probe succeeds (Login.gov url) so we reach the
    // recipe stage; recipe call then surfaces an MCP error that contains
    // credential values, which must be redacted.
    const callTool = vi.fn().mockImplementation(async (_name: string, args: { intent?: string }) => {
      if (typeof args?.intent === 'string' && args.intent.includes('probe current url')) {
        return { isError: false, content: `### Result\n${JSON.stringify({ url: DEFAULT_IDP_URL_FOR_PROBE })}` }
      }
      return { isError: true, content: 'browser_run_code_unsafe failed; saw value applicant@example.gov and p@ss in error' }
    })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(false)
    expect(r.error).not.toContain('applicant@example.gov')
    expect(r.error).not.toContain('p@ss')
    expect(r.error).toContain('[REDACTED]')
  })

  it('refuses when the planner is NOT on a Login.gov page (URL precondition)', async () => {
    makeReadyFixture()
    // Probe returns an app URL — the planner is not on Login.gov, so the
    // handler must refuse with a clear "navigate first" message rather
    // than run the recipe and time out on a missing email selector.
    const callTool = makeSmartCallTool({ probeUrl: 'https://staging.simpler.grants.gov/search' })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/Not on a Login\.gov page/)
    expect(r.error).toMatch(/staging\.simpler\.grants\.gov/)
    // Only the probe call happened — the recipe never ran.
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it('still attempts the recipe when the URL probe fails (does not refuse on a transient probe error)', async () => {
    makeReadyFixture()
    // Probe returns isError — the handler treats this as "could not check"
    // and still attempts the recipe. This avoids a buggy probe wrongly
    // blocking sign-in.
    const callTool = vi.fn().mockImplementation(async (_name: string, args: { intent?: string }) => {
      if (typeof args?.intent === 'string' && args.intent.includes('probe current url')) {
        return { isError: true, content: 'probe blew up' }
      }
      return { isError: false, content: '### Result\n{"ok": true, "url": "https://app.example.com/dashboard"}' }
    })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(true)
    expect(callTool).toHaveBeenCalledTimes(2)
  })

  it('emits a server-side log line on invocation and result (so operators can see the tool was called)', async () => {
    makeReadyFixture()
    const log = vi.fn()
    const callTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool), log })
    expect(log).toHaveBeenCalledWith('debug', expect.stringMatching(/invoked for role 'applicant'/))
    expect(log).toHaveBeenCalledWith('debug', expect.stringMatching(/Login\.gov result for role 'applicant'.*ok=true page=\/dashboard$/))
    // The tester's line: fixed words, and the page as a path only.
    expect(log).toHaveBeenCalledWith(
      'info',
      'setup · done · signed in as applicant with Login.gov, reaching /dashboard',
      undefined, undefined, undefined,
      { stage: 'setup', result: 'done' },
    )
  })
})

describe('handleSignInResolver — auto-discovery of sign-in entry URL', () => {
  // The discovery pass runs on `ok: true` after Login.gov reaches the app:
  // it probes `baseUrl` against the fixture's `authEntryPathHints`, and on
  // a match writes the discovered URL back to the role's credential.
  //
  // What we lock here:
  //   - discovery runs ONLY on a green sign-in
  //   - the variant's baseUrl + the fixture's hints flow through to the probe
  //   - on a successful write, the operator-readable log line names it
  //   - on `skipped-operator`, the operator-typed value is preserved (no overwrite)
  //   - failures in the probe / write never break the sign-in result the planner sees
  function makeReady() {
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant', sourceLibraryId: 'loginGov' })
    findById.mockResolvedValue({
      credentials: [{
        role: 'applicant',
        steps: [{ username: 'applicant@example.gov', password: 'p@ss', totpSecret: 'JBSWY3DPEHPK3PXP' }],
      }],
    })
  }

  it('does NOT run discovery when the recipe fails (ok: false short-circuits the pass)', async () => {
    makeReady()
    variantFindById.mockResolvedValue({ _id: 'v1', baseUrl: 'https://staging.example.com' })
    fixtureFindById.mockResolvedValue({ _id: 'loginGov', authEntryPathHints: ['/auth/login'] })
    const callTool = makeSmartCallTool({ recipeResult: { ok: false, url: 'https://idp.int.identitysandbox.gov/sign_in', error: 'still on IdP' } })
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })
    expect(variantFindById).not.toHaveBeenCalled()
    expect(fixtureFindById).not.toHaveBeenCalled()
    expect(persistDiscoveredCredentialLoginUrl).not.toHaveBeenCalled()
  })

  it('persists the discovered URL when the probe matches and writes a plain-language log line', async () => {
    makeReady()
    variantFindById.mockResolvedValue({ _id: 'v1', baseUrl: 'https://staging.example.com' })
    fixtureFindById.mockResolvedValue({ _id: 'loginGov', authEntryPathHints: ['/api/auth/login'] })
    // Force the standalone probe helper to "find" a URL by stubbing global
    // fetch — the probe walks `/api/auth/login` and a 302→IdP wins.
    const fetchSpy = vi.spyOn(globalThis, 'fetch' as any).mockResolvedValue({
      status: 302,
      headers: new Headers({ location: 'https://idp.int.identitysandbox.gov/openid_connect/authorize' }),
    } as any)
    persistDiscoveredCredentialLoginUrl.mockResolvedValue('written')

    const log = vi.fn()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(), log })

    expect(persistDiscoveredCredentialLoginUrl).toHaveBeenCalledWith(
      'v1', 'applicant', 'https://staging.example.com/api/auth/login',
    )
    expect(log).toHaveBeenCalledWith(
      'info',
      'setup · done · found where sign-in starts for applicant, /api/auth/login, and saved it to Test Data',
      undefined, undefined, undefined,
      { stage: 'setup', result: 'done' },
    )
    fetchSpy.mockRestore()
  })

  it('says nothing noteworthy when the discovered entry matches what is already saved', async () => {
    makeReady()
    variantFindById.mockResolvedValue({ _id: 'v1', baseUrl: 'https://staging.example.com' })
    fixtureFindById.mockResolvedValue({ _id: 'loginGov', authEntryPathHints: ['/api/auth/login'] })
    const fetchSpy = vi.spyOn(globalThis, 'fetch' as any).mockResolvedValue({
      status: 302,
      headers: new Headers({ location: 'https://idp.int.identitysandbox.gov/openid_connect/authorize' }),
    } as any)
    persistDiscoveredCredentialLoginUrl.mockResolvedValue('skipped-operator')

    const log = vi.fn()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(), log })

    expect(persistDiscoveredCredentialLoginUrl).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('debug', expect.stringMatching(/matches the saved value/))
    fetchSpy.mockRestore()
  })

  // The case that cost a real debugging session: a saved address that
  // does not start a sign-in, while discovery knew a working one and said
  // nothing an operator could act on.
  it('names BOTH addresses when the discovered entry disagrees with the saved one', async () => {
    makeReady()
    variantFindById.mockResolvedValue({ _id: 'v1', baseUrl: 'https://staging.example.com' })
    fixtureFindById.mockResolvedValue({ _id: 'loginGov', authEntryPathHints: ['/api/auth/login'] })
    const fetchSpy = vi.spyOn(globalThis, 'fetch' as any).mockResolvedValue({
      status: 302,
      headers: new Headers({ location: 'https://idp.int.identitysandbox.gov/openid_connect/authorize' }),
    } as any)
    // The saved login's sign-in address, which the tool reads before discovery.
    findById.mockResolvedValue({
      credentials: [{
        role: 'applicant',
        steps: [{ username: 'applicant@example.gov', password: 'p@ss', totpSecret: 'JBSWY3DPEHPK3PXP', loginUrl: 'https://staging.example.com/' }],
      }],
    })
    persistDiscoveredCredentialLoginUrl.mockResolvedValue('suggested')

    const log = vi.fn()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(), log })

    const warn = log.mock.calls.find(([level]) => level === 'warn')?.[1] as string | undefined
    expect(warn).toBeDefined()
    // Both addresses, as paths only: the host stays off the line.
    expect(warn).toContain('address for applicant is /,')   // what is saved
    expect(warn).toContain('sign-in starts at /api/auth/login')   // what we found
    expect(warn).not.toContain('staging.example.com')
    fetchSpy.mockRestore()
  })

  it('stamps the post-sign-in landing page onto the role recording on a green curated sign-in', async () => {
    makeReady()
    const log = vi.fn()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(), log })
    // The default recipe result lands on the app dashboard (origin+path already).
    expect(setSignInNavigationLandingUrlByRole).toHaveBeenCalledWith('v1', 'applicant', 'https://app.example.com/dashboard')
  })

  it('skips discovery silently when the fixture has no authEntryPathHints (older catalog rows)', async () => {
    makeReady()
    variantFindById.mockResolvedValue({ _id: 'v1', baseUrl: 'https://staging.example.com' })
    fixtureFindById.mockResolvedValue({ _id: 'loginGov' /* no authEntryPathHints */ })
    const log = vi.fn()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(), log })
    expect(persistDiscoveredCredentialLoginUrl).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('debug', expect.stringMatching(/no authEntryPathHints/))
  })

  it('does not break the sign-in result if the discovery pass throws', async () => {
    makeReady()
    variantFindById.mockRejectedValue(new Error('mongo blew up'))
    fixtureFindById.mockResolvedValue({ _id: 'loginGov', authEntryPathHints: ['/auth/login'] })
    const log = vi.fn()
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(), log }))
    expect(r.ok).toBe(true)
    expect(log).toHaveBeenCalledWith('debug', expect.stringMatching(/discovery pass failed/), expect.stringContaining('mongo blew up'))
  })
})

describe('handleSignInResolver — Okta in-place recipe + provider registry', () => {
  const OKTA_PROBE_URL = 'https://dev-12345.okta.com/oauth2/v1/authorize?client_id=x'

  function oktaPlan() {
    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'admin', sourceLibraryId: 'okta' })
  }
  function totpCred() {
    findById.mockResolvedValue({
      credentials: [{ role: 'admin', steps: [{ username: 'admin@acme.test', password: 'p@ss', totpSecret: 'JBSWY3DPEHPK3PXP' }] }],
    })
  }
  function passwordOnlyCred() {
    findById.mockResolvedValue({
      credentials: [{ role: 'admin', steps: [{ username: 'admin@acme.test', password: 'p@ss' /* no totpSecret */ }] }],
    })
  }
  // The Okta route reuses the same two-call shape as Login.gov: a URL probe
  // then the recipe. The probe must report an Okta host so the precondition
  // passes; calls[1] is the recipe.
  const oktaSmartCallTool = () => makeSmartCallTool({ probeUrl: OKTA_PROBE_URL })

  it('routes an okta fixture to the Okta recipe and returns the post-auth url', async () => {
    oktaPlan()
    totpCred()
    const callTool = oktaSmartCallTool()
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(true)
    expect(r.url).toBe('https://app.example.com/dashboard')
    // Two calls: probe then recipe; the recipe intent names Okta.
    expect(callTool).toHaveBeenNthCalledWith(2, 'browser_run_code_unsafe', expect.objectContaining({ intent: expect.stringMatching(/Okta/i) }))
  })

  it('runs the recipe using selectors from the Okta catalog export (single source of truth)', async () => {
    oktaPlan()
    totpCred()
    const callTool = oktaSmartCallTool()
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })
    const code: string = callTool.mock.calls[1][1].code
    expect(code).toContain(OKTA_SELECTORS.username)
    expect(code).toContain(OKTA_SELECTORS.password)
    expect(code).toContain(OKTA_SELECTORS.submit)
    expect(code).toContain(OKTA_SELECTORS.mfa)
  })

  it('handles the adaptive Classic/OIE layout (probes for a same-screen password)', async () => {
    oktaPlan()
    totpCred()
    const callTool = oktaSmartCallTool()
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })
    const code: string = callTool.mock.calls[1][1].code
    expect(code).toContain('passwordOnThisScreen')
  })

  it('clicks through the OIE authenticator chooser when present (v2)', async () => {
    oktaPlan()
    totpCred()
    const callTool = oktaSmartCallTool()
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) })
    const code: string = callTool.mock.calls[1][1].code
    // Picks Password before the password field and Google Authenticator before
    // the code field, using the catalog's chooser selectors (single source).
    expect(code).toContain('chooseAuthenticatorIfPresent')
    expect(code).toContain(OKTA_SELECTORS.choosePassword)
    expect(code).toContain(OKTA_SELECTORS.chooseGoogleAuth)
  })

  it('emits code that actually parses as JavaScript, with and without a code secret', async () => {
    // The password-only variant emits a different code branch, so both
    // shapes need checking — an unbalanced brace in either only shows up
    // against a live tenant otherwise.
    oktaPlan()
    totpCred()
    const withTotp = oktaSmartCallTool()
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(withTotp) })
    expect(typeof new Function('return ' + withTotp.mock.calls[1][1].code)()).toBe('function')

    passwordOnlyCred()
    const withoutTotp = oktaSmartCallTool()
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(withoutTotp) })
    expect(typeof new Function('return ' + withoutTotp.mock.calls[1][1].code)()).toBe('function')
  })

  it('gets the post-password race from the same source as Login.gov', async () => {
    // A third curated provider must not have to write this a third time, and
    // the two that exist must not be able to drift apart on it again — which
    // is exactly what happened here (Login.gov demanded a code, Okta treated
    // it as optional, twenty lines apart).
    oktaPlan()
    totpCred()
    const oktaCallTool = oktaSmartCallTool()
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(oktaCallTool) })
    const oktaCode: string = oktaCallTool.mock.calls[1][1].code

    findFixturePlanByRole.mockResolvedValue({ _id: 'tc1', role: 'applicant', sourceLibraryId: 'loginGov' })
    findById.mockResolvedValue({
      credentials: [{
        role: 'applicant',
        steps: [{ username: 'applicant@example.gov', password: 'p@ss', totpSecret: 'JBSWY3DPEHPK3PXP' }],
      }],
    })
    const govCallTool = makeSmartCallTool()
    await handleSignInResolver({ args: { role: 'applicant' }, variantId: 'v1', mcpClient: makeMcpClient(govCallTool) })
    const govCode: string = govCallTool.mock.calls[1][1].code

    // Same emitted race, character for character apart from the selectors
    // and the provider's own IdP pattern.
    const race = (code: string) =>
      code.slice(code.indexOf('const loseQuietly ='), code.indexOf('const afterPassword = await Promise.race(['))
    expect(race(oktaCode).replace(/page\.locator\('[^']*'\)/g, "page.locator('SEL')"))
      .toBe(race(govCode).replace(/page\.locator\('[^']*'\)/g, "page.locator('SEL')"))
    for (const both of [oktaCode, govCode]) {
      expect(both).toContain('function isSignedIn(page)')
      expect(both).toContain('const afterPassword = await Promise.race([')
    }
  })

  it('stops at the code field for a TOTP-enrolled account, then fills one code from the allocator', async () => {
    oktaPlan()
    totpCred()
    __resetTotpAllocator(0)
    const callTool = vi.fn().mockImplementation(async (_name: string, args: { intent?: string }) => {
      if (args.intent?.includes('probe current url')) return { isError: false, content: `### Result\n${JSON.stringify({ url: OKTA_PROBE_URL })}` }
      if (args.intent?.includes('in place')) return { isError: false, content: `### Result\n${JSON.stringify({ codeRequested: true, url: OKTA_PROBE_URL })}` }
      return { isError: false, content: `### Result\n${JSON.stringify({ ok: true, url: 'https://app.acme.test/' })}` }
    })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', workspaceId: 'ws-1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(true)
    const recipe: string = callTool.mock.calls[1][1].code
    expect(recipe).toContain('mfaInput')
    expect(recipe).toContain('return { codeRequested: true')
    const attempt: string = callTool.mock.calls[2][1].code
    expect(attempt).toContain(OKTA_SELECTORS.mfa)
    expect(attempt).toMatch(/\.fill\("\d{6}"\)/)
  })

  it('emits no codes, and says why, for a password-only account (no secret)', async () => {
    oktaPlan()
    passwordOnlyCred()
    const callTool = oktaSmartCallTool()
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(true)
    const code: string = callTool.mock.calls[1][1].code
    // No codes-token substitution for a password-only account. The race
    // itself still runs — whether a code is needed comes from what
    // Okta does, not from whether a secret happens to be configured — and if
    // Okta does ask, the recipe says it has nothing to answer with rather
    // than stalling on a field it can never fill.
    expect(code).not.toContain('codeRequested: true')
    expect(code).toContain('no one-time-code secret is saved for this role')
  })

  it('accepts a password-only credential (TOTP secret is optional for Okta)', async () => {
    oktaPlan()
    passwordOnlyCred()
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(oktaSmartCallTool()) }))
    // Login.gov would refuse this credential; Okta must not.
    expect(r.ok).toBe(true)
  })

  it('still requires a username and password', async () => {
    oktaPlan()
    findById.mockResolvedValue({ credentials: [{ role: 'admin', steps: [{ username: 'admin@acme.test' /* no password */ }] }] })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(oktaSmartCallTool()) }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/needs a username and password/i)
  })

  it('refuses when the planner is NOT on an Okta page (URL precondition, registry-driven)', async () => {
    oktaPlan()
    totpCred()
    const callTool = makeSmartCallTool({ probeUrl: 'https://app.example.com/home' })
    const r = JSON.parse(await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(callTool) }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/Not on an Okta page/)
    expect(r.error).toMatch(/app\.example\.com/)
    // Only the probe ran — the recipe never fired.
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it('logs the result line with the Okta provider name', async () => {
    oktaPlan()
    totpCred()
    const log = vi.fn()
    await handleSignInResolver({ args: { role: 'admin' }, variantId: 'v1', mcpClient: makeMcpClient(oktaSmartCallTool()), log })
    expect(log).toHaveBeenCalledWith('debug', expect.stringMatching(/Okta result for role 'admin'.*ok=true/))
    expect(log).toHaveBeenCalledWith(
      'info',
      expect.stringMatching(/^setup · done · signed in as admin with Okta, reaching \//),
      undefined, undefined, undefined,
      { stage: 'setup', result: 'done' },
    )
  })
})
