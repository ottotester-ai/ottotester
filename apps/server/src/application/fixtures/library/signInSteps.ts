/**
 * Shared source for the two sign-in steps every curated provider needs to
 * get right the same way: deciding whether we are signed in, and
 * deciding what happened after the password was submitted.
 *
 * Why this file exists. Both steps were written twice — once in each
 * provider's `specTemplate`, once in each provider's in-place builder in
 * `sign_in_resolver` — and the copies disagreed. Login.gov waited for a
 * one-time-code field unconditionally, so a browser the provider already
 * trusted (no code asked for) was reported as a failed sign-in even though
 * the session was established; the planner then retried, spending real
 * attempts against a ~5-attempt lockout. Okta, twenty lines away, already
 * treated the code step as optional. Same behaviour, two implementations,
 * one of them wrong — the same kind of drift that once left Okta saving a
 * logged-out session.
 *
 * Why an emitter and not a runtime helper. These functions are emitted as
 * TEXT into each provider's script rather than imported by it. We
 * deliberately undid the opposite arrangement: a shared `signInGov` engine
 * that the specs called into, which left the curated recipe unreadable in
 * the Global Admin → System Fixtures viewer where an operator is meant to
 * read and edit it. Emitted specs stay self-contained; only their SOURCE is
 * shared. That is also why the provider builders themselves are not merged
 * — one body for both flows was rejected when Okta was added, because Okta's
 * identifier-first layout and optional code step turn a shared builder into
 * a switch statement. This shares one step, not the builder.
 *
 * Layer note: `application/`, alongside the provider entries that compose
 * it. It is not a provider itself, so it carries no catalog entry — it is
 * the construction kit `loginGov.ts` and `okta.ts` build from, the same way
 * `types.ts` is.
 */

/**
 * How long the post-password step waits before deciding nothing is going to
 * happen. Generous because it is only ever paid in full on a genuine
 * failure: a code prompt, a provider error, and a completed sign-in all
 * resolve the race as soon as they occur.
 */
export const POST_PASSWORD_TIMEOUT_MS = 30000

/** How long a sign-in route waits for the provider's identifier field to
 * appear before deciding the route did not reach the form. One route giving
 * up here is not the end — the chain falls through to the next route. */
export const REACH_SIGN_IN_FORM_TIMEOUT_MS = 15000

/** How long we wait for the app to finish its OAuth callback once the
 * provider's part is done. Short — by this point the redirect is in
 * flight. */
export const REACHED_APP_TIMEOUT_MS = 15000

/** How long the post-password race waits before trusting that a matching
 * error really is an error rather than text that rendered just ahead of a
 * one-time-code field. Paid once, and only on a genuine rejection. */
export const PROVIDER_ERROR_SETTLE_MS = 500

/**
 * An OAuth callback still in flight. The app's own callback URL
 * (`/auth/callback?code=…&state=…`) is already off the provider's host, but
 * the session cookie is not set until the app exchanges the code and
 * redirects away — so "left the provider" alone is a logged-out page.
 */
export const CALLBACK_PARAM_PATTERN = /[?&](?:code|state)=/

/**
 * Quote a selector for the emitted script. Prefers a single-quoted literal
 * because that is what the hand-written lines around it use, and our
 * selectors quote their attribute values with double quotes — JSON.stringify
 * would render `input[name="code"]` as a thicket of backslashes in the
 * script an operator reads. Falls back to JSON.stringify for anything a
 * single-quoted literal cannot hold.
 */
export function jsString(value: string): string {
  return /['\\\n\r]/.test(value) ? JSON.stringify(value) : `'${value}'`
}

/**
 * Shift an emitted block to a nesting level. The emitters produce code at
 * column zero; a caller splicing one into a function body indents it so the
 * script an operator reads in the System Fixtures viewer is not ragged.
 * Blank lines stay blank rather than becoming trailing whitespace.
 */
export function indent(source: string, prefix: string): string {
  return source
    .split('\n')
    .map((line) => (line.length > 0 ? prefix + line : line))
    .join('\n')
}

/**
 * Emit the signed-in oracle: `isSignedIn`, `waitForSignedIn`, `safeUrl`,
 * and `signInFailureDetail`.
 *
 * These are emitted as function declarations taking `page`, rather than
 * closures over it, so the same text works at a spec's module scope (where
 * `tryReuseSavedSession` needs the oracle and only has `page` as an
 * argument) and inside the resolver's `async (page) => …` block.
 *
 * `idpPatternExpr` is an EXPRESSION, not a pattern — the spec templates
 * pass the name of the `IDP_HOST_PATTERN` const they already declare, and
 * the in-place builders pass a regex literal. Passing the name avoids
 * declaring the provider's pattern twice in one file.
 */
export function emitSignedInOracle(opts: {
  idpPatternExpr: string
  /** Named elements worth reporting as still-visible when sign-in fails.
   * Whether the password field is still on screen is the difference between
   * "the form never submitted" and "it submitted and nothing came back" —
   * the single most useful fact when a sign-in stops and we do not know
   * why. Optional; when omitted the failure simply says nothing about
   * fields — the address, page title and any recognised message are
   * reported either way. */
  landmarks?: Array<{ label: string; selector: string }>
}): string {
  const landmarks = opts.landmarks ?? []
  return `// --- signed-in oracle (shared source: library/signInSteps.ts) ---
const CALLBACK_PARAM_PATTERN = ${CALLBACK_PARAM_PATTERN}

/**
 * Signed in means BOTH: we left the identity provider, AND the app finished
 * its OAuth callback. The second half is not optional — the app's own
 * callback URL is already off the provider's host while the session cookie
 * is still unset, so checking only the first half accepts a logged-out page
 * mid-redirect.
 */
function isSignedIn(page) {
  const url = page.url()
  return !${opts.idpPatternExpr}.test(url) && !CALLBACK_PARAM_PATTERN.test(url)
}

/**
 * Poll until signed in, or give up at the deadline. Polling the URL rather
 * than waiting on something in the page is deliberate: a redirect destroys
 * the page's execution context, so anything evaluated inside it would
 * reject mid-navigation. page.url() is read from the driver and never
 * throws.
 */
async function waitForSignedIn(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (isSignedIn(page)) return true
    if (Date.now() >= deadline) return false
    await page.waitForTimeout(250)
  }
}

/** Where we are, with the query and fragment dropped — an auth URL's query
 * carries one-time codes and state.
 *
 * Deliberately string surgery rather than the URL constructor. The planner
 * runs this same recipe through the MCP server's code sandbox, and that
 * sandbox is not full Node: it offers Promise, Date, JSON, RegExp, Math,
 * String, Array and console, but no URL and no timer functions. Anything
 * outside that set throws — and because this function is the one that
 * explains failures, it would take the explanation down with it. */
function safeUrl(page) {
  try {
    return page.url().split('?')[0].split('#')[0]
  } catch {
    return '(unknown page)'
  }
}

/** True when two URLs point at the same page, ignoring query, fragment and a
 * trailing slash. The positive-evidence check for session reuse: after
 * navigating to the recorded landing page, a live session stays on it while a
 * stale one is bounced elsewhere. String surgery, not the URL constructor — the
 * planner runs this recipe in a sandbox without URL. */
function samePageUrl(a, b) {
  function norm(u) {
    let s = String(u || '').split('?')[0].split('#')[0]
    while (s.length > 1 && s[s.length - 1] === '/') s = s.slice(0, -1)
    return s
  }
  return norm(a) === norm(b)
}

/** The provider's known elements, by the name an operator would use. */
const LANDMARKS = ${JSON.stringify(landmarks)}

/** Which of them are on screen right now. Whether the password field is
 * still showing separates "the form never submitted" from "it submitted and
 * nothing came back" — the fact that matters most when a sign-in stops for a
 * reason the error patterns do not name. */
async function visibleLandmarks(page) {
  const seen = []
  for (const item of LANDMARKS) {
    try {
      if (await page.locator(item.selector).first().isVisible()) seen.push(item.label)
    } catch {
      // Element gone or context torn down — just leave it out.
    }
  }
  return seen
}

/**
 * What an operator needs when sign-in fails: where we ended up, what the
 * page calls itself, what the provider said, and what is still on screen.
 * The message is read from the provider's own error element and the title,
 * never the page body — a whole-page dump can contain personal data.
 */
async function signInFailureDetail(page, errorSelector) {
  let said = ''
  try {
    const banner = page.locator(errorSelector).first()
    if (await banner.count()) {
      said = (await banner.innerText()).replace(/\\s+/g, ' ').trim().slice(0, 200)
    }
  } catch {
    // The page may be gone or mid-navigation; the address alone still helps.
  }
  let title = ''
  try {
    title = (await page.title()).replace(/\\s+/g, ' ').trim().slice(0, 120)
  } catch {
    // Same.
  }
  const landmarks = LANDMARKS
  const seen = await visibleLandmarks(page)
  // "no message we recognise" rather than "no message": we only looked at
  // the provider's known error element, and a wording it does not cover
  // (a wrong password often reads "…is wrong", which no rejection pattern
  // here matches) would otherwise be reported as a silent page.
  return 'stopped at ' + safeUrl(page)
    + (title ? ' (page titled "' + title + '")' : '')
    + (said ? ' — the page said: "' + said + '"' : ' — no message we recognise')
    + (landmarks.length === 0 ? '' : seen.length ? ' — still showing: ' + seen.join(', ') : ' — none of the sign-in fields were showing')
}`
}

/**
 * Emit the post-password race. Defines `mfaInput` and awaits into
 * `afterPassword`, one of:
 *
 *   - `'code-requested'` — the provider is asking for a one-time code
 *   - `'signed-in'`      — we are back at the app; no code was asked for
 *   - `'provider-error'` — the provider rejected what we submitted
 *   - `'nothing-happened'` — none of the above within the timeout
 *
 * Waiting for the code field ALONE is the bug this replaces: a provider
 * that trusts the browser signs straight in and never renders that field,
 * so the wait timed out on a sign-in that had already succeeded. Making the
 * wait merely optional is not the fix either — a provider page that neither
 * prompts nor redirects would then be treated as success, turning a wrong
 * failure into a silent pass. Success has to be observed, so it is a branch
 * of the race rather than the absence of one.
 *
 * Requires the oracle above in scope.
 */
export function emitPostPasswordRace(opts: {
  /** What the provider showing a second-factor step looks like. May union
   * several selectors — Okta interposes a factor chooser BEFORE the code
   * field, and that chooser is equally a "code requested" signal. */
  mfaSelector: string
  /** The provider's own error/rejection element. Doubles as the diagnostic
   * source in `signInFailureDetail`. */
  errorSelector: string
  timeoutMs?: number
  /** Override the settle window before an error is believed. Tests use a
   * short one; providers take the default. */
  settleMs?: number
}): string {
  const timeout = opts.timeoutMs ?? POST_PASSWORD_TIMEOUT_MS
  const settleMs = opts.settleMs ?? PROVIDER_ERROR_SETTLE_MS
  return `// --- post-password race (shared source: library/signInSteps.ts) ---
/**
 * A losing branch is not an error. Promise.race does not cancel the losers,
 * and the redirect that wins the race destroys their execution context — so
 * a loser's wait rejects AFTER the winner is chosen. Returning a promise
 * that never settles drops the branch out of the race quietly, instead of
 * surfacing as a sign-in failure or an unhandled rejection.
 *
 * Note what this is NOT: it is not a swallowed timeout standing in for
 * success. Losing quietly only removes a branch from the race; the race
 * still has to be won outright, and only 'signed-in' means we are through.
 */
const loseQuietly = () => new Promise(() => {})
const mfaInput = page.locator(${jsString(opts.mfaSelector)}).first()
const providerError = page.locator(${jsString(opts.errorSelector)}).first()

const codePromptBranch = async () => {
  try {
    await mfaInput.waitFor({ state: 'visible', timeout: ${timeout} })
    // Being back at the app outranks everything. The signed-in branch only
    // samples the address every quarter second, so on a fast redirect this
    // branch can win on something the app's own page happens to match. It
    // defers rather than reporting a code prompt we are past needing.
    if (isSignedIn(page)) return loseQuietly()
    return 'code-requested'
  } catch {
    return loseQuietly()
  }
}
const providerErrorBranch = async () => {
  try {
    await providerError.waitFor({ state: 'visible', timeout: ${timeout} })
    if (isSignedIn(page)) return loseQuietly()
    // An error is only an error if there is no code prompt. Matching text
    // can appear ALONGSIDE one, and — worse — slightly BEFORE it: a
    // one-time-code field can live inside a component that upgrades via
    // script, while the surrounding text is plain HTML that is on screen
    // immediately. Sampling once would let a working MFA page lose the
    // race, so this settles first and re-checks. A real rejection pays the
    // wait once; a sign-in that was going fine does not get aborted.
    if (await mfaInput.isVisible()) return loseQuietly()
    await page.waitForTimeout(${settleMs})
    if (isSignedIn(page)) return loseQuietly()
    if (await mfaInput.isVisible()) return loseQuietly()
    return 'provider-error'
  } catch {
    // Timed out, or the winning redirect tore this branch's context down
    // mid-check. Either way it lost.
    return loseQuietly()
  }
}

const afterPassword = await Promise.race([
  codePromptBranch(),
  providerErrorBranch(),
  // The only branch guaranteed to settle, so the race always ends.
  waitForSignedIn(page, ${timeout}).then((yes) => (yes ? 'signed-in' : 'nothing-happened')),
])`
}

/**
 * Emit the sign-in route reader + replay interpreter.
 *
 * The server decides HOW sign-in might be reached and serializes the ordered
 * routes into `AUTH_<ROLE>_SIGNIN_PLAN`. This emits the spec-side code that
 * reads that plan and walks the routes in order:
 *   - an address route navigates straight to it,
 *   - a recorded route replays the allowlisted click steps (`getByRole` /
 *     `getByText` only — never stored code), then checks the form appeared.
 *
 * A route "reached the form" when the provider's identifier field is visible
 * (`identifierSelector`, the email/username input the recipe fills next). A
 * recorded route that runs but never reaches the form attaches a per-route
 * disposition to the run result so the server can mark that recording stale,
 * then the chain falls through to the next route. A transient failure (the
 * start page never loaded) reports `operational` and marks nothing. A
 * browser/context crash rethrows — the chain aborts and marks nothing.
 *
 * Emitted as TEXT into each provider spec, not called as a shared helper, so
 * the recipe stays whole in the System Fixtures viewer. Requires the
 * signed-in oracle above in scope only for the reuse short-circuit; this
 * routine itself needs `page` and Playwright's `test`.
 */
export function emitReachSignInForm(opts: {
  /** The provider's identifier field — the email/username input the recipe
   * fills first. Its appearance is what "reached the form" means. */
  identifierSelector: string
}): string {
  return `// --- reach the sign-in form (shared source: library/signInSteps.ts) ---
const SIGN_IN_IDENTIFIER_SELECTOR = ${jsString(opts.identifierSelector)}
const REACH_SIGN_IN_FORM_TIMEOUT_MS = ${REACH_SIGN_IN_FORM_TIMEOUT_MS}

/** Parse the ordered route plan the server prepared for this role. A missing
 * or malformed plan yields no routes rather than throwing — the caller then
 * fails with a clear "every route failed" message. */
function parseSignInPlan(planJson) {
  if (!planJson) return { routes: [], skipped: [] }
  try {
    const p = JSON.parse(planJson)
    return { routes: Array.isArray(p.routes) ? p.routes : [], skipped: Array.isArray(p.skipped) ? p.skipped : [] }
  } catch {
    return { routes: [], skipped: [] }
  }
}

/** The app page a successful sign-in landed on once authenticated (origin+path),
 * from the first recording route that captured it. Present only when a
 * recording carries a landing page; the reuse probe treats its absence as "no
 * positive evidence" and does a fresh sign-in. */
function signInPlanLandingUrl(planJson) {
  const routes = parseSignInPlan(planJson).routes
  for (const route of routes) {
    if (route.type === 'recording' && route.recording && route.recording.landingUrl) {
      return route.recording.landingUrl
    }
  }
  return undefined
}

/** True when an error means the browser/context/page was lost (a crash),
 * as opposed to a page that simply did not match. A crash aborts the whole
 * chain and marks nothing stale, because it says nothing about the recording.
 * Deliberately narrow: a destroyed execution context from an ordinary
 * navigation is NOT a crash and must not abort. */
function isSignInEnvironmentLost(err) {
  const m = (err && err.message) ? String(err.message) : String(err)
  return /(target|page|browser|context)[^]{0,40}(has been closed|been closed|closed|crashed)/i.test(m)
    && !/execution context was destroyed/i.test(m)
}

/**
 * Reach the provider's sign-in form by trying each planned route in order.
 * Returns once the identifier field is visible; throws only when every route
 * failed (or the environment was lost). A failed recorded route reports its
 * disposition and the loop continues to the next route.
 */
async function reachSignInForm(page, role, planJson) {
  const routes = parseSignInPlan(planJson).routes
  let lastError
  for (const route of routes) {
    let startedRoute = false
    let failedStepIndex
    try {
      if (route.type === 'address') {
        await page.goto(route.url)
        startedRoute = true
      } else {
        await page.goto(route.recording.startUrl)
        startedRoute = true
        const steps = (route.recording && route.recording.steps) || []
        for (let i = 0; i < steps.length; i++) {
          failedStepIndex = i
          const loc = steps[i].locator
          if (loc.type === 'role') {
            await page.getByRole(loc.role, { name: loc.name, exact: loc.exact }).click()
          } else {
            await page.getByText(loc.text, { exact: loc.exact }).click()
          }
        }
        failedStepIndex = undefined
      }
      // Reached the form? The identifier field is the recipe's next fill.
      await page.locator(SIGN_IN_IDENTIFIER_SELECTOR).first().waitFor({ state: 'visible', timeout: REACH_SIGN_IN_FORM_TIMEOUT_MS })
      return
    } catch (err) {
      if (isSignInEnvironmentLost(err)) throw err
      lastError = err
      if (route.type === 'recording') {
        // The start page never loaded → transient (operational); mark nothing.
        // The page loaded but a step failed, or every step ran and the form
        // never appeared → the recording no longer matches the page, so it is
        // wrong (recording-invalid) and gets marked stale.
        const disposition = startedRoute ? 'recording-invalid' : 'operational'
        const payload = { role: role, recordingId: route.recordingId, disposition: disposition }
        if (failedStepIndex !== undefined) payload.failedStepIndex = failedStepIndex
        try {
          await test.info().attach('signInRouteDisposition', {
            body: JSON.stringify(payload),
            contentType: 'application/json',
          })
        } catch {
          // Attaching is best-effort; never let it mask the route error.
        }
      }
      // Fall through to the next route. Each route re-navigates from scratch,
      // so a failed route leaves nothing that changes the next one's outcome.
    }
  }
  throw new Error('Could not reach the "' + role + '" sign-in form — every sign-in route failed.' + (lastError ? ' Last error: ' + (lastError.message || String(lastError)) : ''))
}`
}

/**
 * Emit the once-per-run session-reuse short-circuit (this replaced the copy
 * that lived inline in each provider spec).
 *
 * If a saved session from earlier in this run is still valid, the spec returns
 * without a fresh sign-in — the lockout-safety that keeps total sign-ins at
 * one across planner + generator + execute. Loads the saved cookies and
 * navigates to the page a successful sign-in LANDED on (as recorded): a live
 * session stays there → reused; a stale or empty one is bounced to sign-in →
 * fall through to a fresh sign-in. No recorded landing page → fresh sign-in
 * (never the old off-the-provider guess, which could accept a public page).
 *
 * Requires `parseSignInPlan` / `signInPlanLandingUrl` (from `emitReachSignInForm`)
 * and `isSignedIn` / `samePageUrl` (from `emitSignedInOracle`) in scope.
 */
export function emitReuseSavedSession(): string {
  return `// --- once-per-run session reuse (shared source: library/signInSteps.ts) ---
/**
 * Try to skip the sign-in by reusing a saved session from earlier in this run.
 * Loads the saved cookies, navigates to the page a successful sign-in landed
 * on, and reuses only if the session STAYS there — positive evidence it is
 * live, not merely that we are off the provider. A stale or empty session is
 * bounced to sign-in and we fall through to a fresh one; so does a recording
 * with no landing page. The "are we signed in" bar is the SAME oracle the fresh
 * sign-in uses, plus the landed-on-the-right-page check.
 */
async function tryReuseSavedSession(page, statePath, planJson) {
  if (!fs.existsSync(statePath)) return false
  try {
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (Array.isArray(saved.cookies) && saved.cookies.length > 0) {
      await page.context().addCookies(saved.cookies)
    }
    // Positive evidence, not absence of a rejection. Probe the page a
    // successful sign-in actually LANDED on; a live session stays there, a
    // stale or empty one is bounced to sign-in. No recorded landing page means
    // we cannot prove a live session, so fall through to a fresh sign-in.
    const landingUrl = signInPlanLandingUrl(planJson)
    if (!landingUrl) return false
    await page.goto(landingUrl)
    if (isSignedIn(page) && samePageUrl(page.url(), landingUrl)) {
      // Refresh the saved session (idempotent) so it doesn't drift across
      // long runs, then tell the caller to skip the sign-in.
      await page.context().storageState({ path: statePath })
      return true
    }
  } catch {
    // Corrupt file, cookie load failure, network glitch — fall through.
  }
  return false
}`
}
