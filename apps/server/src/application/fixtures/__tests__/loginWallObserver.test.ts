/**
 * Login-wall observer. These lock the deterministic match-at-the-
 * login-wall behavior: a settled navigation onto a catalog-matched
 * identity provider installs the curated sign-in helper for every role
 * lacking one (role attribution option 1), gates login-form typing while
 * on that provider, and never fires on a non-matching URL.
 *
 * The matcher (`pickMatchingFixture` / `matchUrlPattern`) runs FOR REAL —
 * it's pure and its contract is the crux of the slice. The DB-touching
 * collaborators (`getCredentials`, `testCaseRepo.findFixturePlanByRole`)
 * and the materializer (`copyLibraryFixtureByUrl`) are mocked so the test
 * stands up no Mongo and no filesystem.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { FixtureMatchInput } from '@server/application/fixtures/urlMatcher.js'

// vi.hoisted so the fns exist before the hoisted vi.mock factories run.
const {
  getCredentials, findFixturePlanByRole, copyLibraryFixtureByUrl, getFixturePlans,
  setSignInNavigationByRole,
} = vi.hoisted(() => ({
  getCredentials: vi.fn(),
  findFixturePlanByRole: vi.fn(),
  copyLibraryFixtureByUrl: vi.fn(),
  getFixturePlans: vi.fn(),
  setSignInNavigationByRole: vi.fn(),
}))

vi.mock('@server/domain/credentials/credentialsRepository.js', async (importActual) => {
  const actual = await importActual<typeof import('@server/domain/credentials/credentialsRepository.js')>()
  return { ...actual, getCredentials }
})
vi.mock('@server/domain/testCases/caseRepository.js', async (importActual) => {
  const actual = await importActual<typeof import('@server/domain/testCases/caseRepository.js')>()
  return { ...actual, testCaseRepo: { ...actual.testCaseRepo, findFixturePlanByRole, setSignInNavigationByRole } }
})
vi.mock('@server/application/fixtures/librarySelector.js', async (importActual) => {
  const actual = await importActual<typeof import('@server/application/fixtures/librarySelector.js')>()
  return { ...actual, copyLibraryFixtureByUrl }
})
vi.mock('@server/application/fixtures/service.js', async (importActual) => {
  const actual = await importActual<typeof import('@server/application/fixtures/service.js')>()
  return { ...actual, getFixturePlans }
})

import {
  createLoginWallObserver,
  LOGIN_FILL_TOOLS,
  LOGIN_FILL_REJECTION,
} from '@server/application/fixtures/loginWallObserver.js'
import { PLANNER_MCP_ALLOWLIST } from '@server/application/agents/planner.js'

/** A Login.gov-shaped catalog entry — the canonical redirect IdP this
 * slice exists to resolve. */
const CATALOG: FixtureMatchInput[] = [
  {
    id: 'loginGov',
    urlPatterns: ['login.gov', 'identitysandbox.gov'],
    negativePatterns: ['logout', 'signup'],
  },
]

const IDP_URL = 'https://idp.int.identitysandbox.gov/'
const APP_URL = 'https://simpler.grants.gov/dashboard'
// The app's sign-in ENTRY (the requested, pre-redirect url the
// planner navigated to that initiated the sign-in and redirected into the
// IdP). The observer threads this into `copyLibraryFixtureByUrl`'s
// `entryUrl` so it lands on the fixture plan as `signInEntryUrl`.
const ENTRY_URL = 'https://staging.simpler.grants.gov/api/auth/login'

const noopLog = () => {}

function makeObserver(catalog: FixtureMatchInput[] = CATALOG) {
  return createLoginWallObserver({
    workspaceId: 'ws1',
    applicationId: 'app1',
    variantId: 'v1',
    runId: 'run1',
    runDir: '/tmp/run1',
    log: noopLog,
    catalog,
  })
}

beforeEach(() => {
  getCredentials.mockReset()
  findFixturePlanByRole.mockReset()
  copyLibraryFixtureByUrl.mockReset()
  getFixturePlans.mockReset()
  getFixturePlans.mockResolvedValue([]) // default: no saved walks
  setSignInNavigationByRole.mockReset()
  setSignInNavigationByRole.mockResolvedValue(true)
})

describe('createLoginWallObserver — match + materialize', () => {
  it('materializes the curated helper for a role lacking a fixture on a matching IdP URL', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null) // role has no fixture yet
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', libraryId: 'loginGov', role: 'applicant' })

    const obs = makeObserver()
    const result = await obs.onNavigation(IDP_URL, ENTRY_URL)

    expect(copyLibraryFixtureByUrl).toHaveBeenCalledTimes(1)
    const callArg = copyLibraryFixtureByUrl.mock.calls[0][0]
    expect(callArg).toMatchObject({
      variantId: 'v1',
      role: 'applicant',
      url: IDP_URL,
      // The requested (pre-redirect) url is captured as the entry
      // and threaded through for the AUTH_<ROLE>_LOGIN_URL stamp.
      entryUrl: ENTRY_URL,
      via: 'planner.landedUrl', // reuses the existing success-gated write-back
    })
    // The catalog is threaded through so no per-attempt SystemFixture query fires.
    expect(callArg.catalog).toBe(CATALOG)

    expect(result).toBeTruthy()
    expect((result as { fact?: string }).fact).toContain('applicant')
    expect((result as { fact?: string }).fact).toContain('do not record login steps')
    expect(obs.isOnInstalledIdp()).toBe(true)
  })

  it('tells the planner to call sign_in_resolver and explicitly forbids planner_setup_page + seedFile (ADR 0022)', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })

    const obs = makeObserver()
    const result = await obs.onNavigation(IDP_URL, ENTRY_URL)
    const fact = (result as { fact?: string }).fact ?? ''

    // Positive: the fact names sign_in_resolver and the role, and tells the
    // planner the recipe runs in place on the current page.
    expect(fact).toContain('sign_in_resolver({ role: "applicant" })')
    expect(fact).toMatch(/curated form-fill recipe on the page you are/i)

    // The fact explicitly FORBIDS the pre-ADR-0022 obsolete instructions —
    // mentioning them here is deliberate (suppressing the LLM's training-
    // data bias toward setup_page+seedFile), so we assert the prohibition
    // wording is present, not that the words are absent.
    expect(fact).toMatch(/Do NOT call planner_setup_page again/i)
    expect(fact).toMatch(/do NOT pass a seedFile argument anywhere/i)

    // Anti-fabrication guardrail in the same fact.
    expect(fact).toMatch(/emit only what you actually walked anonymously/i)

    // The gate's instruction survives — never record/type the login.
    expect(fact).toContain('do not record login steps')
  })

  it('emits the same sign_in_resolver instruction regardless of whether an entry url was captured', async () => {
    // The fact is independent of the captured entry URL under ADR 0022 —
    // the planner stays on the current page and calls the resolver; it
    // does not navigate back anywhere.
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })

    const obs = makeObserver()
    const result = await obs.onNavigation(IDP_URL, undefined)
    const fact = (result as { fact?: string }).fact ?? ''

    expect(fact).toContain('sign_in_resolver({ role: "applicant" })')
    expect(fact).toMatch(/Do NOT call planner_setup_page again/i)
    expect(fact).toMatch(/do NOT pass a seedFile argument anywhere/i)
  })

  it('threads an undefined entry url through unchanged (no requested url on the navigate)', async () => {
    // A browser_navigate with no string url arg yields
    // requestedUrl=undefined. The match still fires (on the resolved url)
    // and the helper still materializes; the entry url is simply absent,
    // so no AUTH_<ROLE>_LOGIN_URL is stamped from this navigation.
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })

    const obs = makeObserver()
    await obs.onNavigation(IDP_URL, undefined)

    expect(copyLibraryFixtureByUrl).toHaveBeenCalledTimes(1)
    expect(copyLibraryFixtureByUrl.mock.calls[0][0].entryUrl).toBeUndefined()
  })

  it('is a no-op on a non-matching URL (no copy, no gating, no fact)', async () => {
    const obs = makeObserver()
    const result = await obs.onNavigation(APP_URL, APP_URL)

    expect(result).toBeFalsy()
    expect(getCredentials).not.toHaveBeenCalled()
    expect(copyLibraryFixtureByUrl).not.toHaveBeenCalled()
    expect(obs.isOnInstalledIdp()).toBe(false)
  })

  it('skips the copy for a role that already has a fixture, but still gates the provider', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue({ _id: 'existing-fx' }) // already materialized

    const obs = makeObserver()
    const result = await obs.onNavigation(IDP_URL, ENTRY_URL)

    expect(copyLibraryFixtureByUrl).not.toHaveBeenCalled()
    expect(obs.isOnInstalledIdp()).toBe(true) // covered role → gate still fires
    expect((result as { fact?: string }).fact).toContain('applicant')
  })

  it('covers every role that lacks a fixture (option 1), listing them all in the fact', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }, { roles: ['reviewer'] }])
    findFixturePlanByRole.mockResolvedValue(null) // neither has a fixture
    copyLibraryFixtureByUrl.mockImplementation(async (a: { role: string }) => ({ testCaseId: `tc-${a.role}`, role: a.role }))

    const obs = makeObserver()
    const result = await obs.onNavigation(IDP_URL, ENTRY_URL)

    expect(copyLibraryFixtureByUrl).toHaveBeenCalledTimes(2)
    const fact = (result as { fact?: string }).fact ?? ''
    expect(fact).toContain('applicant')
    expect(fact).toContain('reviewer')
  })

  it('does not gate when no role ends up covered (no credentials)', async () => {
    getCredentials.mockResolvedValue([])

    const obs = makeObserver()
    const result = await obs.onNavigation(IDP_URL, ENTRY_URL)

    expect(copyLibraryFixtureByUrl).not.toHaveBeenCalled()
    expect(obs.isOnInstalledIdp()).toBe(false)
    expect(result).toBeFalsy()
  })

  it('materializes once across repeated navigations to the same provider', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })

    const obs = makeObserver()
    await obs.onNavigation(IDP_URL, ENTRY_URL)
    const second = await obs.onNavigation('https://idp.int.identitysandbox.gov/account', ENTRY_URL)

    expect(copyLibraryFixtureByUrl).toHaveBeenCalledTimes(1) // not re-materialized
    expect(second).toBeFalsy() // no duplicate fact
    expect(obs.isOnInstalledIdp()).toBe(true) // still gated (current URL refreshed)
  })

  // The observer fires on any settled url, so a click that
  // redirects into the IdP must install the helper exactly like an
  // explicit navigate. A click names no destination, so the requested
  // (entry) url is undefined — the entry then comes from the operator's
  // credential instead.
  it('installs the curated helper when the IdP is reached with no requested url (click redirect)', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })

    const obs = makeObserver()
    const result = await obs.onNavigation(IDP_URL, undefined) // click → redirect

    expect(copyLibraryFixtureByUrl).toHaveBeenCalledTimes(1)
    expect(copyLibraryFixtureByUrl.mock.calls[0]![0]).toMatchObject({ entryUrl: undefined })
    expect(obs.isOnInstalledIdp()).toBe(true)
    expect(result).toBeTruthy() // planner is told sign-in is delegated
  })

  // A single sign-in flow surfaces several settled urls (app → redirect →
  // IdP). Matching continues across them, and the install happens once.
  it('installs once across a multi-hop redirect that surfaces several settled urls', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })

    const obs = makeObserver()
    await obs.onNavigation(ENTRY_URL, undefined) // hop 1: app-owned, no match
    expect(copyLibraryFixtureByUrl).not.toHaveBeenCalled()
    await obs.onNavigation(IDP_URL, undefined) // hop 2: lands on the IdP
    await obs.onNavigation('https://idp.int.identitysandbox.gov/authorize', undefined) // hop 3

    expect(copyLibraryFixtureByUrl).toHaveBeenCalledTimes(1)
    expect(obs.isOnInstalledIdp()).toBe(true)
  })

  // The changed-url guard lives in the observer so every caller inherits
  // it: the same url arriving repeatedly (the planner clicking around one
  // page) must not re-run the catalog/credential reads.
  it('skips the work entirely when the settled url is unchanged', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })

    const obs = makeObserver()
    await obs.onNavigation(IDP_URL, undefined)
    getCredentials.mockClear()
    const repeat = await obs.onNavigation(IDP_URL, undefined) // same page

    expect(getCredentials).not.toHaveBeenCalled() // no re-read
    expect(repeat).toBeFalsy() // no duplicate fact
    expect(obs.isOnInstalledIdp()).toBe(true) // still gated
  })

  it('does not match a vetoed path on the IdP host (logout)', async () => {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    const obs = makeObserver()
    const result = await obs.onNavigation('https://idp.int.identitysandbox.gov/logout', ENTRY_URL)

    expect(copyLibraryFixtureByUrl).not.toHaveBeenCalled()
    expect(obs.isOnInstalledIdp()).toBe(false)
    expect(result).toBeFalsy()
  })
})

describe('createLoginWallObserver — login-form tool gating', () => {
  async function installedObserver() {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', role: 'applicant' })
    const obs = makeObserver()
    await obs.onNavigation(IDP_URL, ENTRY_URL)
    return obs
  }

  it('rejects a login-form fill while on an installed IdP', async () => {
    const obs = await installedObserver()
    expect(obs.loginFillPrecondition({})).toBe(LOGIN_FILL_REJECTION)
  })

  it('allows fills again after navigating off the installed IdP', async () => {
    const obs = await installedObserver()
    await obs.onNavigation(APP_URL, APP_URL) // back on the app, not the IdP
    expect(obs.loginFillPrecondition({})).toBeNull()
  })

  it('allows fills when no IdP has been installed', () => {
    const obs = makeObserver()
    expect(obs.loginFillPrecondition({})).toBeNull()
  })

  it('builds a precondition entry for each login-form-fill tool', async () => {
    const obs = await installedObserver()
    const preconds = obs.buildToolPreconditions()
    for (const tool of LOGIN_FILL_TOOLS) {
      expect(typeof preconds[tool]).toBe('function')
      expect(preconds[tool]({})).toBe(LOGIN_FILL_REJECTION)
    }
    expect(LOGIN_FILL_TOOLS).toEqual(['browser_type', 'browser_press_key', 'browser_evaluate', 'browser_run_code_unsafe'])
  })

  it('refuses running code in the page on an installed provider, and allows it again elsewhere', async () => {
    // Code run in the page can fill and submit the form as well as typing
    // can, so on the provider's page only the curated recipe signs in.
    const obs = await installedObserver()
    const onProvider = obs.buildToolPreconditions()
    for (const tool of ['browser_evaluate', 'browser_run_code_unsafe']) {
      expect(onProvider[tool]({ code: 'async (page) => page.url()' }), tool).toBe(LOGIN_FILL_REJECTION)
    }
    await obs.onNavigation(APP_URL, APP_URL)
    const offProvider = obs.buildToolPreconditions()
    for (const tool of ['browser_evaluate', 'browser_run_code_unsafe']) {
      expect(offProvider[tool]({ code: 'async (page) => page.url()' }), tool).toBeNull()
    }
  })

  it('blocks only tools the planner has, and blocks browser_fill_form whenever the planner has it', () => {
    // Each name must be a tool the planner is offered, or it blocks nothing.
    // loginFillTools.realRun.test.ts checks the same names against the real
    // browser server's tool list.
    for (const tool of LOGIN_FILL_TOOLS) expect(PLANNER_MCP_ALLOWLIST.has(tool), tool).toBe(true)
    // The planner isn't offered the form tool today. If it ever is, the
    // guard must block it too.
    if (PLANNER_MCP_ALLOWLIST.has('browser_fill_form')) expect(LOGIN_FILL_TOOLS).toContain('browser_fill_form')
  })
})

describe('createLoginWallObserver — saved-login replay trigger', () => {
  // A plain app login URL — NOT a catalog (Login.gov) match, so the
  // saved-walk branch is what fires.
  const APP_LOGIN = 'https://myapp.example/login'

  function savedWalkPlans() {
    return [{ role: 'admin', signInWalk: { loginUrl: APP_LOGIN, steps: [] } }]
  }

  it('emits a replay fact when the current page matches a saved login (no catalog match)', async () => {
    getFixturePlans.mockResolvedValue(savedWalkPlans())
    const obs = makeObserver()
    const result = await obs.onNavigation(APP_LOGIN, APP_LOGIN)
    const fact = (result as { fact?: string })?.fact ?? ''
    expect(fact).toContain('saved sign-in')
    expect(fact).toContain('sign_in_resolver({ role: "admin" })')
    // No curated install happened — this is the saved-walk path.
    expect(copyLibraryFixtureByUrl).not.toHaveBeenCalled()
    expect(obs.isOnInstalledIdp()).toBe(false)
  })

  it('matches the saved login by host+path, ignoring query params', async () => {
    getFixturePlans.mockResolvedValue(savedWalkPlans())
    const obs = makeObserver()
    const result = await obs.onNavigation('https://myapp.example/login?redirect=%2Fhome', undefined)
    expect((result as { fact?: string })?.fact ?? '').toContain('saved sign-in')
  })

  it('does not fire on a different host', async () => {
    getFixturePlans.mockResolvedValue(savedWalkPlans())
    const obs = makeObserver()
    const result = await obs.onNavigation('https://other.example/login', undefined)
    expect(result).toBeFalsy()
  })

  it('announces a saved login at most once per role', async () => {
    getFixturePlans.mockResolvedValue(savedWalkPlans())
    const obs = makeObserver()
    const first = await obs.onNavigation(APP_LOGIN, APP_LOGIN)
    expect((first as { fact?: string })?.fact).toContain('saved sign-in')
    const second = await obs.onNavigation(APP_LOGIN, APP_LOGIN)
    expect(second).toBeFalsy()
  })

  it('ignores a saved walk on a fixture that is curated (sourceLibraryId set)', async () => {
    // Defense-in-depth: a curated fixture uses the curated path; its row
    // should carry no signInWalk, but if one lingers we still skip it here.
    getFixturePlans.mockResolvedValue([
      { role: 'admin', sourceLibraryId: 'loginGov', signInWalk: { loginUrl: APP_LOGIN, steps: [] } },
    ])
    const obs = makeObserver()
    const result = await obs.onNavigation(APP_LOGIN, APP_LOGIN)
    expect(result).toBeFalsy()
  })
})

/**
 * Recording HOW sign-in was reached.
 *
 * The observer buffers each navigational action with the page it ran on, and
 * on a curated match walks back over app-origin actions to save the path. The
 * pure pieces are covered in `signInNavigationCapture.test.ts`; these lock the
 * WIRING — that the buffer pairs the action with the correct prior page, and
 * that what reaches the repository is the shape a later replay can use.
 */
describe('createLoginWallObserver — recording how sign-in was reached', () => {
  const CLICK = {
    action: 'click' as const,
    locator: { type: 'role' as const, role: 'link', name: 'Sign in' },
  }

  function readyToInstall() {
    getCredentials.mockResolvedValue([{ roles: ['applicant'] }])
    findFixturePlanByRole.mockResolvedValue(null)
    copyLibraryFixtureByUrl.mockResolvedValue({ testCaseId: 'tc1', libraryId: 'loginGov', role: 'applicant' })
  }

  it('saves the click that reached the provider, starting from the app page', async () => {
    readyToInstall()
    const obs = makeObserver()

    // The planner opens the app, then clicks its way to the provider.
    await obs.onNavigation(APP_URL, APP_URL, null)
    await obs.onNavigation(IDP_URL, undefined, CLICK)

    expect(setSignInNavigationByRole).toHaveBeenCalledTimes(1)
    const [variantId, role, navigation] = setSignInNavigationByRole.mock.calls[0]
    expect(variantId).toBe('v1')
    expect(role).toBe('applicant')
    expect(navigation).toMatchObject({
      startUrl: APP_URL,      // the page the click ran ON, not where it landed
      steps: [CLICK],
      providerKey: 'loginGov',
      schemaVersion: 1,
    })
    expect(navigation.capturedAt).toBeInstanceOf(Date)
  })

  it('records nothing when the provider was reached by navigating directly', async () => {
    // No click to replay — the existing entry-url stamp already covers this,
    // and a recording with a gap in it is worse than none.
    readyToInstall()
    const obs = makeObserver()

    await obs.onNavigation(APP_URL, APP_URL, null)
    await obs.onNavigation(IDP_URL, ENTRY_URL, null)

    expect(copyLibraryFixtureByUrl).toHaveBeenCalledTimes(1) // still installs
    expect(setSignInNavigationByRole).not.toHaveBeenCalled()
  })

  it('treats a vetoed provider page as the provider, not as an app page', async () => {
    // `negativePatterns` (logout/signup) exist to stop a helper being
    // INSTALLED off the wrong page. They must not make a provider page look
    // app-owned here, or the walk-back would sweep an action taken INSIDE the
    // provider into the recorded path and replay would start in the wrong
    // place. The host is what decides "are we on the provider".
    readyToInstall()
    const obs = makeObserver()

    await obs.onNavigation('https://idp.int.identitysandbox.gov/logout', undefined, null)
    await obs.onNavigation(IDP_URL, undefined, CLICK)

    expect(setSignInNavigationByRole).not.toHaveBeenCalled()
  })

  it('does not re-record once the provider is already installed', async () => {
    readyToInstall()
    const obs = makeObserver()

    await obs.onNavigation(APP_URL, APP_URL, null)
    await obs.onNavigation(IDP_URL, undefined, CLICK)
    await obs.onNavigation(APP_URL, undefined, CLICK)
    await obs.onNavigation(IDP_URL, undefined, CLICK)

    expect(setSignInNavigationByRole).toHaveBeenCalledTimes(1)
  })

  it('a failure to save never breaks the run', async () => {
    readyToInstall()
    setSignInNavigationByRole.mockRejectedValue(new Error('mongo down'))
    const obs = makeObserver()

    await obs.onNavigation(APP_URL, APP_URL, null)
    await expect(obs.onNavigation(IDP_URL, undefined, CLICK)).resolves.toBeDefined()
  })
})
