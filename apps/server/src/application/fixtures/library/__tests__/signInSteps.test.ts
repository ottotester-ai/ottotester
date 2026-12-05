/**
 * The shared sign-in steps both curated providers emit.
 *
 * These tests RUN the emitted JavaScript against a stub page rather than
 * only grepping it for substrings. The defect being fixed was a control-flow
 * one — a wait that could only ever end in a code being typed — and a string
 * contract cannot tell you which branch actually wins. Building the emitted
 * source with `new Function` and driving it with a fake page proves the
 * outcomes without a live identity provider, which is what acceptance
 * criterion 5 asks for.
 *
 * The string-shape assertions further down still earn their place: they lock
 * the two properties that are invisible from the outside — that a losing
 * branch cannot surface as a failure, and that failure text never comes from
 * the page body.
 */
import { describe, it, expect } from 'vitest'
import {
  emitSignedInOracle,
  emitPostPasswordRace,
  emitReachSignInForm,
  emitReuseSavedSession,
  indent,
  jsString,
} from '@server/application/fixtures/library/signInSteps.js'

const IDP = '/idp\\.example\\.test/'
const CODE_SELECTOR = '#one-time-code'
const ERROR_SELECTOR = '#error-banner'

/** How the stub behaves for one selector. */
interface LocatorBehavior {
  /** Becomes visible this many ms in. Absent → never becomes visible. */
  visibleAfterMs?: number
  /** Rejects this many ms in, imitating a navigation destroying the
   * locator's execution context. Wins over `visibleAfterMs`. */
  rejectAfterMs?: number
  /** What `innerText()` returns once visible. */
  text?: string
  /** `isVisible()` throws, imitating a navigation tearing the context down
   * mid-check rather than mid-wait. */
  throwOnIsVisible?: boolean
}

/**
 * A page whose URL changes on a timeline and whose locators appear (or blow
 * up) on their own schedules. Only the four surfaces the emitted code uses
 * are implemented: `url`, `waitForTimeout`, `locator`, and the locator's
 * `waitFor` / `isVisible` / `count` / `innerText`.
 */
function makeStubPage(opts: {
  urlAt: (elapsedMs: number) => string
  locators?: Record<string, LocatorBehavior>
  title?: string
}) {
  const start = Date.now()
  const elapsed = () => Date.now() - start
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  return {
    url: () => opts.urlAt(elapsed()),
    title: async () => opts.title ?? '',
    // The oracle's 250ms poll is not what these tests are about, so it is
    // short-circuited. Shorter waits ARE honored: the race's settle window
    // is deliberately brief, and collapsing it would silently disable the
    // very ordering this file checks.
    waitForTimeout: (ms: number) => sleep(ms >= 250 ? 2 : ms),
    locator(selector: string) {
      const behavior = opts.locators?.[selector] ?? {}
      const handle = {
        first: () => handle,
        async waitFor({ timeout }: { state: string; timeout: number }) {
          if (behavior.rejectAfterMs !== undefined) {
            await sleep(behavior.rejectAfterMs)
            throw new Error('Execution context was destroyed, most likely because of a navigation.')
          }
          if (behavior.visibleAfterMs === undefined) {
            await sleep(timeout)
            throw new Error(`Timeout ${timeout}ms exceeded waiting for ${selector}`)
          }
          await sleep(behavior.visibleAfterMs)
        },
        async isVisible() {
          if (behavior.throwOnIsVisible) {
            throw new Error('Execution context was destroyed, most likely because of a navigation.')
          }
          return behavior.visibleAfterMs !== undefined && elapsed() >= behavior.visibleAfterMs
        },
        async count() {
          return (await handle.isVisible()) ? 1 : 0
        },
        async innerText() {
          return behavior.text ?? ''
        },
      }
      return handle
    },
  }
}

/** Build and run the emitted oracle + race, returning `afterPassword`. */
async function runRace(
  page: ReturnType<typeof makeStubPage>,
  timeoutMs = 300,
): Promise<string> {
  const source = [
    emitSignedInOracle({ idpPatternExpr: IDP }),
    emitPostPasswordRace({ mfaSelector: CODE_SELECTOR, errorSelector: ERROR_SELECTOR, timeoutMs, settleMs: 80 }),
    'return afterPassword',
  ].join('\n')
  const run = new Function('page', `return (async () => {\n${source}\n})()`)
  return run(page) as Promise<string>
}

/** Build and run just the oracle, returning the named helper's answer. */
async function runOracle(
  page: ReturnType<typeof makeStubPage>,
  expression: string,
  landmarks?: Array<{ label: string; selector: string }>,
): Promise<unknown> {
  const source = `${emitSignedInOracle({ idpPatternExpr: IDP, landmarks })}\nreturn ${expression}`
  const run = new Function('page', `return (async () => {\n${source}\n})()`)
  return run(page)
}

const AT_IDP = 'https://idp.example.test/sign_in'
const MID_CALLBACK = 'https://app.example.test/auth/callback?code=abc123&state=xyz789'
const AT_APP = 'https://app.example.test/dashboard'

describe('emitted post-password race', () => {
  it('reports a sign-in that never asked for a code as signed in', async () => {
    // The reported defect: Login.gov signs a browser it already trusts
    // straight in, so the code field never renders. The old shape waited for
    // that field and called a working sign-in a failure.
    const page = makeStubPage({ urlAt: (ms) => (ms < 40 ? AT_IDP : AT_APP) })
    expect(await runRace(page)).toBe('signed-in')
  })

  it('still detects a code prompt when one appears', async () => {
    const page = makeStubPage({
      urlAt: () => AT_IDP,
      locators: { [CODE_SELECTOR]: { visibleAfterMs: 30 } },
    })
    expect(await runRace(page)).toBe('code-requested')
  })

  it('does NOT call it signed in while the app is still exchanging the code', async () => {
    // Leaving the provider is reached mid-redirect. The app's own callback
    // URL is off the provider's host with the session cookie still unset, so
    // treating that as success saves a logged-out page.
    const page = makeStubPage({ urlAt: (ms) => (ms < 40 ? AT_IDP : MID_CALLBACK) })
    expect(await runRace(page)).toBe('nothing-happened')
  })

  it('reports nothing-happened rather than passing when the provider just stalls', async () => {
    // Making the code wait merely optional would have turned this into a
    // silent pass — the recipe would skip the code step and carry on having
    // established nothing.
    const page = makeStubPage({ urlAt: () => AT_IDP })
    expect(await runRace(page)).toBe('nothing-happened')
  })

  it('reports a provider error as soon as it shows, instead of waiting out the clock', async () => {
    const page = makeStubPage({
      urlAt: () => AT_IDP,
      locators: { [ERROR_SELECTOR]: { visibleAfterMs: 20, text: 'The password you entered is wrong' } },
    })
    expect(await runRace(page)).toBe('provider-error')
  })

  it('prefers the code prompt when the provider error wording shows alongside it', async () => {
    // The one-time-code page carries a "get a new code" link, which matches
    // the same words the rejection banner does. Without the guard, that
    // reads as a failure on a sign-in that is going fine.
    const page = makeStubPage({
      urlAt: () => AT_IDP,
      locators: {
        [CODE_SELECTOR]: { visibleAfterMs: 20 },
        [ERROR_SELECTOR]: { visibleAfterMs: 20, text: 'Get a new code' },
      },
    })
    expect(await runRace(page)).toBe('code-requested')
  })

  it('treats being back at the app as beating a late code prompt', async () => {
    // The signed-in branch only samples the address every quarter second,
    // so on a fast redirect another branch can win on something the APP's
    // own page happens to match. Arriving back at the app outranks both.
    const page = makeStubPage({
      urlAt: (ms) => (ms < 20 ? AT_IDP : AT_APP),
      locators: { [CODE_SELECTOR]: { visibleAfterMs: 25 } },
    })
    expect(await runRace(page)).toBe('signed-in')
  })

  it('treats being back at the app as beating a late provider error', async () => {
    const page = makeStubPage({
      urlAt: (ms) => (ms < 20 ? AT_IDP : AT_APP),
      locators: { [ERROR_SELECTOR]: { visibleAfterMs: 25, text: 'try again' } },
    })
    expect(await runRace(page)).toBe('signed-in')
  })

  it('lets a code prompt that renders just AFTER the error text still win', async () => {
    // The lifecycle case, not the simultaneous one: Login.gov's code field
    // lives in a component that upgrades via script, while the surrounding
    // troubleshooting text is plain HTML that is on screen immediately. A
    // single visibility sample at the moment the error branch fires would
    // let a perfectly good MFA page lose the race.
    const page = makeStubPage({
      urlAt: () => AT_IDP,
      locators: {
        [ERROR_SELECTOR]: { visibleAfterMs: 5, text: 'Get a new code' },
        [CODE_SELECTOR]: { visibleAfterMs: 40 },
      },
    })
    expect(await runRace(page)).toBe('code-requested')
  })

  it('lets a branch lose quietly when the redirect destroys its context mid-CHECK', async () => {
    // Not the same as losing mid-wait: the error branch wins its wait, then
    // asks whether a code field is showing before deciding. A navigation
    // between those two steps makes that question throw. It must still just
    // lose.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const page = makeStubPage({
        urlAt: (ms) => (ms < 40 ? AT_IDP : AT_APP),
        locators: {
          [CODE_SELECTOR]: { throwOnIsVisible: true },
          [ERROR_SELECTOR]: { visibleAfterMs: 10, text: 'Get a new code' },
        },
      })
      expect(await runRace(page)).toBe('signed-in')
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('lets the code-field wait lose quietly when a redirect destroys its context', async () => {
    // Promise.race does not cancel losers. The winning redirect tears down
    // the code field's execution context, so its wait rejects AFTER the
    // winner is chosen. That rejection is the branch losing — never a
    // sign-in failure, and never an unhandled rejection.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const page = makeStubPage({
        urlAt: (ms) => (ms < 30 ? AT_IDP : AT_APP),
        locators: { [CODE_SELECTOR]: { rejectAfterMs: 60 } },
      })
      expect(await runRace(page)).toBe('signed-in')
      // Give the losing branch time to reject after the race has settled.
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('emitted signed-in oracle', () => {
  it('requires both halves: off the provider AND past the callback', async () => {
    const at = (url: string) => makeStubPage({ urlAt: () => url })
    expect(await runOracle(at(AT_IDP), 'isSignedIn(page)')).toBe(false)
    expect(await runOracle(at(MID_CALLBACK), 'isSignedIn(page)')).toBe(false)
    expect(await runOracle(at(AT_APP), 'isSignedIn(page)')).toBe(true)
  })

  it('drops the query string from the address it reports', async () => {
    // An auth URL's query carries one-time codes and state; those must not
    // reach a log line or an agent-visible error.
    const where = await runOracle(at(MID_CALLBACK), 'safeUrl(page)')
    expect(where).toBe('https://app.example.test/auth/callback')
    expect(String(where)).not.toContain('abc123')
    expect(String(where)).not.toContain('xyz789')

    function at(url: string) {
      return makeStubPage({ urlAt: () => url })
    }
  })

  it('names where we stopped and what the provider said', async () => {
    const page = makeStubPage({
      urlAt: () => AT_IDP,
      title: 'Sign in | Example IdP',
      locators: { [ERROR_SELECTOR]: { visibleAfterMs: 0, text: '  Your account is\n  temporarily locked  ' } },
    })
    const detail = await runOracle(page, `signInFailureDetail(page, ${jsString(ERROR_SELECTOR)})`)
    expect(detail).toBe(
      'stopped at https://idp.example.test/sign_in (page titled "Sign in | Example IdP")'
      + ' — the page said: "Your account is temporarily locked"',
    )
  })

  it('still reports the address when it recognizes no message, without claiming there was none', async () => {
    // We only look at the provider's known error element. A wording it does
    // not cover — a wrong password often reads "...is wrong", which no
    // rejection pattern matches — must not be reported as a silent page.
    const page = makeStubPage({ urlAt: () => AT_IDP })
    const detail = await runOracle(page, `signInFailureDetail(page, ${jsString(ERROR_SELECTOR)})`)
    expect(detail).toBe(
      'stopped at https://idp.example.test/sign_in — no message we recognise',
    )
  })

  it('names which known fields are still on screen', async () => {
    // The single most useful fact when a sign-in stops for a reason no error
    // pattern covers: is the form still sitting there (never submitted), or
    // is it gone (submitted, and nothing came back)?
    const page = makeStubPage({
      urlAt: () => AT_IDP,
      locators: { [CODE_SELECTOR]: { visibleAfterMs: 0 } },
    })
    const detail = await runOracle(
      page,
      `signInFailureDetail(page, ${jsString(ERROR_SELECTOR)})`,
      [
        { label: 'one-time-code field', selector: CODE_SELECTOR },
        { label: 'email field', selector: '#not-on-this-page' },
      ],
    )
    expect(detail).toContain('still showing: one-time-code field')
    expect(detail).not.toContain('email field')
  })

  it('says nothing about fields when the provider named none to look for', async () => {
    // Claiming "none were showing" when we never looked is the same false
    // statement as calling a page silent because we recognized no message.
    const page = makeStubPage({ urlAt: () => AT_IDP })
    const detail = String(await runOracle(page, `signInFailureDetail(page, ${jsString(ERROR_SELECTOR)})`))
    expect(detail).not.toContain('showing')
  })

  it('uses only globals the MCP code sandbox actually provides', async () => {
    // The planner runs this same recipe through the MCP server's code
    // sandbox, and that sandbox is NOT full Node. Probed against the real
    // server: Promise, Date, JSON, RegExp, Math, String, Array and console
    // are there; URL and setTimeout are NOT. `new URL()` threw there, so
    // every in-place sign-in failure reported "(unknown page)" and the
    // diagnostic explained nothing — which is how a real failure went
    // undiagnosed after the shared sign-in steps shipped.
    const source = emitSignedInOracle({ idpPatternExpr: IDP })
      + emitPostPasswordRace({ mfaSelector: CODE_SELECTOR, errorSelector: ERROR_SELECTOR })
    // Plain substring checks on purpose: these are literal call forms, and
    // a regex here is one escaping slip away from silently matching nothing.
    for (const missing of ['URL(', 'setTimeout(', 'setInterval(', 'fetch(', 'TextEncoder(', 'Buffer.', 'require(']) {
      expect(source, `emitted code must not use ${missing}`).not.toContain(missing)
    }
  })

  it('drops the query and fragment from the address without parsing it', async () => {
    const page = makeStubPage({ urlAt: () => 'https://app.example.test/auth/callback?code=abc123&state=xyz#frag' })
    expect(await runOracle(page, 'safeUrl(page)')).toBe('https://app.example.test/auth/callback')
  })

  it('reads the message from the provider error element, never the page body', async () => {
    // A whole-page dump can contain personal data. The emitted helper only
    // ever touches the selector it is handed.
    const source = emitSignedInOracle({ idpPatternExpr: IDP })
    expect(source).toContain('page.locator(errorSelector)')
    expect(source).not.toContain('page.content()')
    expect(source).not.toContain("locator('body')")
    expect(source).not.toContain('innerText()\n')
    // Bounded, so a huge element cannot flood a log line.
    expect(source).toContain('.slice(0, 200)')
  })
})

describe('emitted source shape', () => {
  it('never lets a losing branch settle as a failure', () => {
    const race = emitPostPasswordRace({ mfaSelector: CODE_SELECTOR, errorSelector: ERROR_SELECTOR })
    // A rejection is converted to a promise that never settles, so the
    // branch drops out of the race instead of deciding it. Every await in a
    // branch sits inside that branch's try, so a context torn down mid-check
    // loses the same way one torn down mid-wait does.
    expect(race).toContain('const loseQuietly = () => new Promise(() => {})')
    expect(race).toMatch(/const codePromptBranch = async \(\) => \{\s*try \{/)
    expect(race).toMatch(/const providerErrorBranch = async \(\) => \{\s*try \{/)
    // Assert the property, not a count of occurrences — the number changes
    // whenever a branch gains a check, which says nothing about safety.
    expect(race).not.toContain('throw')
    for (const branch of ['codePromptBranch', 'providerErrorBranch']) {
      const body = race.slice(race.indexOf(`const ${branch} = async`))
      expect(body, `${branch} must swallow its own failure`).toMatch(/catch \{[\s\S]*?return loseQuietly\(\)/)
    }
    // Exactly one branch is guaranteed to settle, so the race always ends.
    expect(race).toMatch(/waitForSignedIn\(page, \d+\)\.then\(\(yes\) => \(yes \? 'signed-in' : 'nothing-happened'\)\)/)
  })

  it('quotes selectors so the emitted script stays readable', () => {
    // Our selectors quote attribute values with double quotes; escaping them
    // would leave the operator reading a thicket of backslashes in the
    // System Fixtures viewer.
    expect(jsString('input[name="code"]')).toBe(`'input[name="code"]'`)
    // Falls back where a single-quoted literal cannot hold the value.
    expect(jsString("a[aria-label='x']")).toBe(`"a[aria-label='x']"`)
    expect(JSON.parse(jsString('line\nbreak'))).toBe('line\nbreak')
  })

  it('indents a block without leaving trailing whitespace on blank lines', () => {
    expect(indent('a\n\nb', '  ')).toBe('  a\n\n  b')
  })
})

// ── The replay interpreter + reuse short-circuit ──────────────────────────
//
// Same discipline as the race tests above: build the emitted source with
// `new Function` and drive it with a stub page/test, so we prove the actual
// control flow (which route wins, what disposition is attached) rather than
// grepping for substrings.

const APP = 'https://app.example.gov/'
const ENTRY = 'https://app.example.gov/api/auth/login'
const IDENTIFIER = 'input#email'

function addressRoute(source = 'operator', url = ENTRY) {
  return { type: 'address', source, url }
}
function recordingRoute(over: Record<string, unknown> = {}) {
  return {
    type: 'recording',
    recordingId: 'rec-1',
    recording: {
      startUrl: APP,
      steps: [{ locator: { type: 'role', role: 'link', name: 'Sign in' } }],
      ...over,
    },
  }
}

/** A stub page for the reach-form routine. `reached` decides, at each
 * identifier `waitFor`, whether the form has appeared — evaluated against how
 * many gotos/clicks have happened so a test can say "only the second route
 * reaches it". `onGoto` / `onClick` may throw to fail a step. */
function makeReachPage(opts: {
  reached?: (ctx: { gotos: string[]; clicks: string[] }) => boolean
  onGoto?: (url: string) => void
  onClick?: (key: string) => void
} = {}) {
  const gotos: string[] = []
  const clicks: string[] = []
  const page = {
    async goto(url: string) {
      gotos.push(url)
      if (opts.onGoto) opts.onGoto(url)
    },
    getByRole(_role: string, o: { name: string }) {
      return { async click() { clicks.push('role:' + o.name); if (opts.onClick) opts.onClick('role:' + o.name) } }
    },
    getByText(text: string) {
      return { async click() { clicks.push('text:' + text); if (opts.onClick) opts.onClick('text:' + text) } }
    },
    locator() {
      return {
        first() {
          return {
            async waitFor() {
              const ok = opts.reached ? opts.reached({ gotos, clicks }) : true
              if (!ok) throw new Error('Timeout: the sign-in identifier field never appeared')
            },
          }
        },
      }
    },
  }
  return { page, gotos, clicks }
}

/** A stub `test` whose `info().attach` records the disposition payloads. */
function makeTestStub() {
  const attached: Array<{ name: string; payload: unknown }> = []
  const test = {
    info() {
      return {
        async attach(name: string, o: { body: string }) {
          attached.push({ name, payload: JSON.parse(o.body) })
        },
      }
    },
  }
  return { test, attached }
}

async function runReach(
  plan: unknown,
  page: unknown,
  test: unknown,
  role = 'Applicant',
): Promise<void> {
  const src = `${emitReachSignInForm({ identifierSelector: IDENTIFIER })}\nreturn reachSignInForm(page, role, planJson)`
  const fn = new Function('page', 'test', 'role', 'planJson', `return (async () => {\n${src}\n})()`)
  await fn(page, test, role, JSON.stringify(plan))
}

describe('emitted reach-the-sign-in-form', () => {
  it('navigates straight to an address route and returns when the form appears', async () => {
    const { page, gotos } = makeReachPage({ reached: () => true })
    const { test, attached } = makeTestStub()
    await runReach({ routes: [addressRoute()] }, page, test)
    expect(gotos).toEqual([ENTRY])
    expect(attached).toEqual([])
  })

  it('replays a recording route from its recorded steps and reaches the form (AC 1, 2)', async () => {
    const { page, gotos, clicks } = makeReachPage({ reached: ({ clicks }) => clicks.length >= 1 })
    const { test, attached } = makeTestStub()
    await runReach({ routes: [recordingRoute()] }, page, test)
    expect(gotos).toEqual([APP]) // navigated to the recording's start page
    expect(clicks).toEqual(['role:Sign in']) // replayed the recorded click
    expect(attached).toEqual([])
  })

  it('falls through to the next route when a recording never reaches the form, and reports it stale (AC 5, 9)', async () => {
    // The form appears only after the SECOND goto (the address route), so the
    // recording route runs its steps but never reaches it.
    const { page, gotos } = makeReachPage({ reached: ({ gotos }) => gotos.length >= 2 })
    const { test, attached } = makeTestStub()
    await runReach({ routes: [recordingRoute(), addressRoute()] }, page, test)
    expect(gotos).toEqual([APP, ENTRY]) // each route re-navigates fresh (AC 13)
    expect(attached).toEqual([
      { name: 'signInRouteDisposition', payload: { role: 'Applicant', recordingId: 'rec-1', disposition: 'recording-invalid' } },
    ])
  })

  it('reports recording-invalid with the failed step index when a recorded step no longer matches (AC 9)', async () => {
    const { test, attached } = makeTestStub()
    const { page } = makeReachPage({
      onClick: () => { throw new Error('locator.click: element not found') },
      reached: () => true,
    })
    await expect(runReach({ routes: [recordingRoute()] }, page, test)).rejects.toThrow('every sign-in route failed')
    expect(attached[0].payload).toMatchObject({ disposition: 'recording-invalid', failedStepIndex: 0 })
  })

  it('reports operational (not stale) when the recording start page never loads (AC 9)', async () => {
    const { test, attached } = makeTestStub()
    const { page } = makeReachPage({
      onGoto: (url) => { if (url === APP) throw new Error('net::ERR_CONNECTION_REFUSED') },
      reached: () => true,
    })
    await expect(runReach({ routes: [recordingRoute()] }, page, test)).rejects.toThrow('every sign-in route failed')
    expect(attached[0].payload).toMatchObject({ disposition: 'operational' })
    expect(attached[0].payload).not.toHaveProperty('failedStepIndex')
  })

  it('aborts the chain and marks nothing when the browser is lost (AC 9)', async () => {
    const { test, attached } = makeTestStub()
    const { page } = makeReachPage({
      onGoto: () => { throw new Error('Target page, context or browser has been closed') },
      reached: () => true,
    })
    await expect(runReach({ routes: [recordingRoute(), addressRoute()] }, page, test))
      .rejects.toThrow('Target page, context or browser has been closed')
    expect(attached).toEqual([]) // no disposition stamped on a crash
  })

  it('does not treat an ordinary navigation-destroyed context as a crash', async () => {
    // "Execution context was destroyed" is normal navigation, not a lost
    // browser — it must fall through as recording-invalid, not abort.
    const { test, attached } = makeTestStub()
    const { page } = makeReachPage({
      onClick: () => { throw new Error('Execution context was destroyed, most likely because of a navigation.') },
      reached: () => true,
    })
    await expect(runReach({ routes: [recordingRoute()] }, page, test)).rejects.toThrow('every sign-in route failed')
    expect(attached[0].payload).toMatchObject({ disposition: 'recording-invalid' })
  })
})

// ── The once-per-run session reuse ────────────────────────────────────────

const REUSE_AT_APP = 'https://app.example.gov/dashboard'
const REUSE_AT_SIGNIN = 'https://app.example.gov/login'
const REUSE_AT_IDP = 'https://idp.example.test/sign_in'

/** A recording route carrying (or not) a landing URL. */
function landingRecordingRoute(landingUrl?: string) {
  return {
    type: 'recording',
    recordingId: 'rec-1',
    recording: {
      startUrl: 'https://app.example.gov/sign-in-start',
      steps: [],
      ...(landingUrl ? { landingUrl } : {}),
    },
  }
}

async function runReuse(opts: {
  planJson: string
  savedStateExists: boolean
  urlAfterProbe: string
}): Promise<boolean> {
  const src = [
    'const IDP_HOST_PATTERN = /idp\\.example\\.test/',
    emitSignedInOracle({ idpPatternExpr: 'IDP_HOST_PATTERN' }),
    emitReachSignInForm({ identifierSelector: IDENTIFIER }),
    emitReuseSavedSession(),
    'return tryReuseSavedSession(page, statePath, planJson)',
  ].join('\n')
  let currentUrl = REUSE_AT_IDP
  const page = {
    async goto() { currentUrl = opts.urlAfterProbe },
    url: () => currentUrl,
    context: () => ({ async addCookies() {}, async storageState() {} }),
  }
  const fs = {
    existsSync: () => opts.savedStateExists,
    readFileSync: () => JSON.stringify({ cookies: [{ name: 'session', value: 'x' }] }),
  }
  const fn = new Function('page', 'fs', 'statePath', 'planJson', `return (async () => {\n${src}\n})()`)
  return fn(page, fs, '.auth/applicant.json', opts.planJson) as Promise<boolean>
}

describe('emitted session reuse — positive evidence', () => {
  it('reuses when the saved session STAYS on the recorded landing page', async () => {
    const reused = await runReuse({
      planJson: JSON.stringify({ routes: [landingRecordingRoute(REUSE_AT_APP)] }),
      savedStateExists: true,
      urlAfterProbe: REUSE_AT_APP, // a live session stays on the landing page
    })
    expect(reused).toBe(true)
  })

  it('does NOT reuse when bounced to the app sign-in page — off the IdP but not the landing (the original bug)', async () => {
    const reused = await runReuse({
      planJson: JSON.stringify({ routes: [landingRecordingRoute(REUSE_AT_APP)] }),
      savedStateExists: true,
      urlAfterProbe: REUSE_AT_SIGNIN, // the old check accepted this; the landing check does not
    })
    expect(reused).toBe(false)
  })

  it('does NOT reuse when bounced back to the provider', async () => {
    const reused = await runReuse({
      planJson: JSON.stringify({ routes: [landingRecordingRoute(REUSE_AT_APP)] }),
      savedStateExists: true,
      urlAfterProbe: REUSE_AT_IDP,
    })
    expect(reused).toBe(false)
  })

  it('does NOT reuse when the plan has no recorded landing page — a fresh sign-in instead', async () => {
    const reused = await runReuse({
      planJson: JSON.stringify({ routes: [landingRecordingRoute(undefined)] }),
      savedStateExists: true,
      urlAfterProbe: REUSE_AT_APP,
    })
    expect(reused).toBe(false)
  })

  it('does not reuse when there is no saved session', async () => {
    const reused = await runReuse({
      planJson: JSON.stringify({ routes: [landingRecordingRoute(REUSE_AT_APP)] }),
      savedStateExists: false,
      urlAfterProbe: REUSE_AT_APP,
    })
    expect(reused).toBe(false)
  })
})
