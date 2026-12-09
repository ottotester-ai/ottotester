/**
 * sign_in_resolver — server-side handler for the `sign_in_resolver` MCP
 * tool. The planner calls it when it lands on a sign-in wall for which a
 * curated system fixture (Login.gov today; Okta, Microsoft, etc. when they
 * land) is installed. The handler runs the SAME curated form-fill recipe
 * the setup spec uses, in place on the page the planner is currently on,
 * and the planner inherits the signed-in session.
 *
 * Why this exists and not `setup_page`: `setup_page` resets the browser
 * context, which means the planner loses where it was. The recipe also
 * starts with `goto(loginUrl)` — and on a click-redirect to a federated
 * provider, we never captured an app-owned `loginUrl`. So the setup-page
 * re-seed path can't help mid-exploration in the general case. This tool
 * runs the recipe IN PLACE: the planner is already standing on the IdP
 * page; we just fill it.
 *
 * Selector source of truth: the catalog entry (`library/<provider>.ts`).
 * The same selectors are interpolated into the catalog's `specTemplate`
 * (visible in Global Admin → System Fixtures) AND read here through the
 * structured export. Editing the catalog file updates both consumers; no
 * duplication.
 *
 * Hard gate: refuses to run for a role with no installed curated helper.
 * The other side of the same defense-in-depth seam from `fill_login_step`
 * (which refuses when a helper IS installed): together they ensure the
 * planner can only sign in via a curated recipe when one exists, and only
 * by hand when one doesn't.
 *
 * Provider routing is by `sourceLibraryId` on the fixture plan, through the
 * `SIGN_IN_PROVIDERS` registry below. Each entry pins the three
 * provider-specific seams the routing needs — the IdP host pattern (used by
 * BOTH the on-host precondition AND the post-success discovery pass), the
 * per-provider credential requirements, and the in-place form-fill code
 * builder. Adding a curated provider is a registry entry plus its
 * `library/<provider>.ts` template; the handler/precondition/discovery code
 * below stays untouched.
 */
import { tool } from 'ai'
import { z } from 'zod'
import { listInWords } from '@ottotester/shared-types'

import type { ICredential } from '@server/db/models/TestData.js'
import { Variant } from '@server/db/models/Variant.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import * as fixtureRepo from '@server/domain/systemFixtures/fixtureRepository.js'
import { persistDiscoveredCredentialLoginUrl, findCredentialByRole } from '@server/domain/credentials/credentialsRepository.js'
import { LOGIN_GOV_SELECTORS, LOGIN_GOV_IDP_PATTERN, LOGIN_GOV_LANDMARKS } from '@server/application/fixtures/library/loginGov.js'
import { OKTA_SELECTORS, OKTA_IDP_PATTERN, OKTA_LANDMARKS } from '@server/application/fixtures/library/okta.js'
import {
  emitSignedInOracle,
  emitPostPasswordRace,
  indent,
  jsString,
  REACHED_APP_TIMEOUT_MS,
} from '@server/application/fixtures/library/signInSteps.js'
import { discoverSignInEntryUrl } from '@server/application/fixtures/discoverSignInEntry.js'
import { claimTotpCodeWhenFree } from '@server/application/fixtures/runtime.js'
import { urlHostPathEquals } from '@server/application/fixtures/urlMatcher.js'
import { safeUrl } from '@server/application/fixtures/signInRoutePlan.js'
import { fillLoginStep } from '@server/infrastructure/auth/index.js'
import { loginRefusedToolError } from './fillLoginStep.js'
import type { ISignInWalk } from '@server/db/models/TestCase.js'
import type { PlaywrightMcpClient } from '@server/infrastructure/playwright/index.js'
import { logRunLine, pathOnly, type RunLog } from '@server/application/pipeline/runLogLines.js'

const SIGN_IN_RESOLVER_DESCRIPTION =
  'Sign in to the application as the named credential role using the curated system fixture installed for that role. ' +
  'Call this when you have landed on a sign-in page and a curated helper has been installed for the role you need ' +
  '(you will see a note in the result of whichever step landed you there — a navigation OR a click — naming the ' +
  'role and the system fixture). The server ' +
  'runs the same curated form-fill recipe the runtime setup spec uses (selectors, lockout-aware one-time-code ' +
  'retries when a code is asked for, reached-the-app check), so you never type into the sign-in form by hand and never see ' +
  'credential values. On success, the result is { ok: true, url: <post-auth url> } and the live browsing context is ' +
  'now signed in — keep exploring authenticated. On failure, the result names the problem (no helper installed, no ' +
  'credential configured, sign-in did not reach the app) — emit only what you actually saw in the plan; never ' +
  'fabricate post-sign-in steps you could not walk.'

export const signInResolverInputSchema = z.object({
  role: z
    .string()
    .describe(
      'The credential role to sign in as (e.g. "applicant", "admin"). Must match a credential `role` in Test Data for the current variant, and a curated system fixture must already be installed for it.',
    ),
})

export type SignInResolverInput = z.infer<typeof signInResolverInputSchema>

export const signInResolverTool = tool({
  description: SIGN_IN_RESOLVER_DESCRIPTION,
  inputSchema: signInResolverInputSchema,
})

/** Legacy factory returning the OpenAI `ChatCompletionTool` shape for the
 * agents still on `chat.completions.create` via `AgentRunner`. Drop when
 * the planner + generator migrate. */
export function getSignInResolverTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'sign_in_resolver',
      description: SIGN_IN_RESOLVER_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: 'The credential role to sign in as (e.g. "applicant", "admin"). Must match a credential `role` in Test Data for the current variant, and a curated system fixture must already be installed for it.',
          },
        },
        required: ['role'],
      },
    },
  }
}

export interface SignInResolverParams {
  args: Record<string, unknown>
  variantId: string
  /** The run's workspace, which one-time codes are claimed in. Looked up
   * from the variant when the caller doesn't have it. */
  workspaceId?: string
  mcpClient: PlaywrightMcpClient
  /** Optional run-scoped logger. When supplied, the handler emits a single
   * info line on entry naming the role and a result line on completion, so
   * that an operator inspecting the run log can confirm sign_in_resolver
   * was actually called (the summary log otherwise does not capture per-
   * tool dispatches). */
  log?: RunLog
  /** Called when replaying a saved login reaches the app's sign-in form and
   * the app turns the login down. Same sink and meaning as
   * `fill_login_step`'s: the planner stops rather than retry a wrong
   * password. Optional: only the planner supplies it. */
  onLoginRefused?: (role: string, refusalText: string) => void
}

export interface SignInResolverResult {
  ok: boolean
  /** Page URL after the resolver returns — the app's post-auth landing on
   * success, the current page on failure. */
  url: string
  /** Plain-language failure reason (operator-readable). Absent on success. */
  error?: string
}

/** Plain-language refusal when neither a curated helper NOR a saved sign-in
 * is available for the role. The planner should fall through to
 * `fill_login_step` for a first-time / non-catalog provider, or surface the
 * situation rather than guessing. */
export const NO_CURATED_HELPER_REJECTION =
  'No curated sign-in helper and no saved sign-in are available for this role. ' +
  'Either you have not reached this role\'s sign-in page yet (navigate to it ' +
  'first), or this is the first time signing in here with no curated helper — ' +
  'in which case sign in by walking the form with fill_login_step.'

export async function handleSignInResolver(p: SignInResolverParams): Promise<string> {
  const role = typeof p.args.role === 'string' ? p.args.role.trim() : ''
  if (!role) {
    p.log?.('debug', `sign_in_resolver: refused — role argument missing.`)
    return jsonResult({ ok: false, url: '', error: 'sign_in_resolver requires a role argument.' })
  }
  p.log?.('debug', `sign_in_resolver: invoked for role '${role}'.`)

  // Look up the role's fixture plan. The hard gate: refuse unless the
  // role has EITHER a curated helper (`sourceLibraryId`, stamped at
  // materialize time) OR a saved login walk (`signInWalk`, captured by a
  // prior run). With neither there's nothing to run in place.
  const plan = await testCaseRepo.findFixturePlanByRole(p.variantId, role)
  if (!plan?.sourceLibraryId && !plan?.signInWalk) {
    p.log?.('debug', `sign_in_resolver: refused for role '${role}' — no curated helper or saved sign-in.`)
    return jsonResult({ ok: false, url: '', error: NO_CURATED_HELPER_REJECTION })
  }

  // Resolve credentials from Test Data. Same shape as fill_login_step's
  // server-side credential lookup — values stay server-side and are
  // interpolated into the Playwright code the MCP server runs.
  const cred = await findCredentialByRole(p.variantId, role)
  if (!cred) {
    if (p.log) logRunLine(p.log, 'warn', { stage: 'setup', result: 'error', said: [`no sign-in is saved for ${role}`, 'add one in Test Data'] })
    return jsonResult({
      ok: false, url: '',
      error: `No credential is configured for role "${role}" in Test Data. Add one and run the planner again.`,
    })
  }

  // Resolve the curated provider (if any) from the registry. A plan whose
  // `sourceLibraryId` the registry doesn't know is an installed-but-unwired
  // fixture — handled explicitly below, distinct from the saved-walk (no
  // `sourceLibraryId`) fall-through.
  const provider = plan.sourceLibraryId ? SIGN_IN_PROVIDERS[plan.sourceLibraryId] : undefined

  // Precondition: only run the in-place recipe when the planner's current
  // page is actually on the matched IdP's host. If the planner called this
  // tool too early (before navigating to the sign-in wall) or after having
  // navigated away, the recipe's selectors would time out against an
  // unrelated page — return a clear instruction instead, so the planner
  // re-navigates rather than misinterpreting a generic locator timeout.
  const currentUrl = await currentPageUrl(p.mcpClient)
  if (provider && currentUrl && !provider.idpPattern.test(currentUrl)) {
    p.log?.('debug', `sign_in_resolver: refused for role '${role}' — current page is not ${provider.displayName} (${pathOnly(currentUrl)}).`)
    return jsonResult({
      ok: false, url: currentUrl,
      error:
        `Not on ${indefiniteArticle(provider.displayName)} ${provider.displayName} page (currently on ${currentUrl}). ` +
        `Call sign_in_resolver only once the browser is on the ${provider.displayName} sign-in page — however you ` +
        `get there (navigating directly, or clicking the app's sign-in link and following the redirect). ` +
        `If you have already signed in earlier in this run, you do not need to sign in again — keep exploring.`,
    })
  }

  // Provider route. The registry carries the per-provider credential
  // requirements + in-place form-fill builder; the run/parse/redact/discovery
  // scaffolding around it is generic, so a new provider adds a registry
  // entry, not a branch here.
  if (provider) {
    const result = await runProviderInPlace(provider, p.mcpClient, cred, async () =>
      p.workspaceId ??
      (await Variant.findById(p.variantId).select('workspaceId').lean<{ workspaceId?: string } | null>())?.workspaceId ??
      null)
    p.log?.('debug', `sign_in_resolver: ${provider.displayName} result for role '${role}' — ok=${result.ok} page=${pathOnly(result.url)}`)
    if (p.log) logRunLine(p.log, result.ok ? 'info' : 'warn', result.ok
      ? { stage: 'setup', result: 'done', said: [`signed in as ${role} with ${provider.displayName}, reaching ${pathOnly(result.url)}`] }
      : { stage: 'setup', result: 'failed', said: [`signing in as ${role} with ${provider.displayName} didn't work`, `check the ${role} sign-in in Test Data`] })
    // Fire-and-track auto-discovery only on a green sign-in. The
    // discovery never blocks the planner — its result is persisted out-of-
    // band so the NEXT run (and replay) reads it from the credential.
    // Failures are logged but swallowed; a failed probe just means the
    // operator may need to type the URL.
    if (result.ok) {
      // Stamp the app page this curated sign-in landed on (origin+path)
      // onto the role's recording, so the generated helper's session-reuse
      // check has positive evidence: a live session STAYS on it, a stale one is
      // bounced to sign-in. Best-effort — a failure just leaves the reuse check
      // to fall back to a fresh sign-in, never a false "still signed in".
      if (result.url) {
        try {
          await testCaseRepo.setSignInNavigationLandingUrlByRole(p.variantId, role, safeUrl(result.url))
        } catch (err) {
          p.log?.('debug', `sign_in_resolver: could not save the sign-in landing page for role '${role}'`, String((err as Error)?.message ?? String(err)))
        }
      }
      try {
        await maybeDiscoverAndPersistLoginUrl(
          p.variantId,
          role,
          plan.sourceLibraryId!,
          p.log,
        )
      } catch (err) {
        p.log?.('debug', `sign_in_resolver: discovery pass failed for role '${role}'`, String((err as Error)?.message ?? String(err)))
      }
    }
    return jsonResult(result)
  }
  if (plan.sourceLibraryId) {
    p.log?.('debug', `sign_in_resolver: no route wired for system fixture '${plan.sourceLibraryId}'.`)
    return jsonResult({
      ok: false, url: '',
      error: `No in-place sign-in resolver is wired for system fixture '${plan.sourceLibraryId}'. This is a code change — add a route in sign_in_resolver.`,
    })
  }

  // Saved-walk replay. No curated helper for this role, but a prior
  // run captured the login (`signInWalk`). Replay it in place,
  // step by step, using the same credential-filling path the planner used
  // to capture it. The gate above guarantees `signInWalk` is present here.
  return runSavedWalkReplay(p, role, plan.signInWalk!, currentUrl)
}

/**
 * Replay a saved login (`signInWalk`) in place during planning.
 *
 * Mirrors `runProviderInPlace`'s contract (in-place, returns `{ ok, url,
 * error }`) but is generic: the field locators come from the saved walk
 * rather than a curated library file. Each saved wall is filled + submitted
 * via the same `fillLoginStep` primitive the planner used to capture it, so
 * credential VALUES stay server-side (resolved by role) and never cross the
 * MCP boundary. Multi-page logins replay step by step in order; each
 * `fillLoginStep` waits for its wall to render before filling.
 *
 * Success oracle: the post-replay page reached the saved `reachedUrl`
 * (host+path). For a legacy walk with no `reachedUrl`, success degrades to
 * "left the login page." A probe that can't read the URL fails closed —
 * better to report not-reached than to claim a sign-in we can't confirm.
 */
async function runSavedWalkReplay(
  p: SignInResolverParams,
  role: string,
  walk: ISignInWalk,
  currentUrl: string | undefined,
): Promise<string> {
  // Precondition: be on the saved login page before replaying. `undefined`
  // means "couldn't check" (transient probe failure) — treat as "couldn't
  // verify," not a mismatch, so we don't wrongly refuse (same posture as
  // the curated precondition).
  if (currentUrl && !urlHostPathEquals(currentUrl, walk.loginUrl)) {
    p.log?.('debug', `sign_in_resolver: replay refused for role '${role}' — not on the saved sign-in page (${pathOnly(currentUrl)}).`)
    return jsonResult({
      ok: false, url: currentUrl,
      error:
        `Not on the saved sign-in page for "${role}" (currently ${currentUrl}, expected ${walk.loginUrl}). ` +
        `Navigate to the sign-in page first, then call sign_in_resolver again. ` +
        `If you already signed in earlier in this run, you do not need to sign in again — keep exploring.`,
    })
  }

  for (let i = 0; i < walk.steps.length; i++) {
    const step = walk.steps[i]
    const r = await fillLoginStep({
      mcp: p.mcpClient, variantId: p.variantId, role,
      selectors: step.selectors, submit: step.submit,
      findLogin: findCredentialByRole,
    })
    if (r.refused) {
      if (p.log) logRunLine(p.log, 'warn', { stage: 'setup', result: 'refused', said: [`the app refused the saved sign-in for ${role}, at step ${i + 1} of ${walk.steps.length}`] })
      p.onLoginRefused?.(role, r.refusalText ?? '')
      return jsonResult({ ok: false, url: r.url || '', error: loginRefusedToolError(role, r.refusalText) })
    }
    if (!r.ok) {
      p.log?.('debug', `sign_in_resolver: replay step ${i + 1}/${walk.steps.length} failed for role '${role}'`)
      if (p.log) logRunLine(p.log, 'warn', { stage: 'setup', result: 'failed', said: [`signing in again as ${role} stopped at step ${i + 1} of ${walk.steps.length}`] })
      return jsonResult({
        ok: false, url: r.url || '',
        error: `Replaying the saved sign-in for "${role}" failed at step ${i + 1} of ${walk.steps.length}: ${r.error ?? 'the saved field locators no longer match the page.'}`,
      })
    }
  }

  const landedUrl = await currentPageUrl(p.mcpClient)
  const reached = walk.reachedUrl
    ? !!landedUrl && urlHostPathEquals(landedUrl, walk.reachedUrl)
    : !!landedUrl && !urlHostPathEquals(landedUrl, walk.loginUrl)
  if (!reached) {
    if (p.log) logRunLine(p.log, 'warn', { stage: 'setup', result: 'failed', said: [`signing in again as ${role} didn't reach the app: it ended on ${pathOnly(landedUrl)}`] })
    return jsonResult({
      ok: false, url: landedUrl ?? '',
      error: `Replaying the saved sign-in for "${role}" did not reach the app (now at ${landedUrl ?? 'an unexpected page'}). The saved login may be stale.`,
    })
  }
  if (p.log) logRunLine(p.log, 'info', { stage: 'setup', result: 'done', said: [`signed in again as ${role} with the saved sign-in, reaching ${pathOnly(landedUrl)}`] })
  return jsonResult({ ok: true, url: landedUrl ?? '' })
}

/** Read the planner's current page URL via `browser_run_code_unsafe`. Returns
 * `undefined` if the call fails for any reason — the caller treats absence
 * as "couldn't check," not "URL doesn't match," so a transient probe
 * failure never wrongly refuses a sign-in attempt. */
async function currentPageUrl(mcp: PlaywrightMcpClient): Promise<string | undefined> {
  try {
    const r = await mcp.callTool('browser_run_code_unsafe', {
      intent: 'sign_in_resolver: probe current url',
      code: `async (page) => ({ url: page.url() })`,
    })
    if (r.isError) return undefined
    const m = r.content.match(/### Result\s*([\s\S]*?)(?=\n###|$)/)
    if (!m) return undefined
    try {
      const parsed = JSON.parse(m[1].trim()) as { url?: string }
      return typeof parsed.url === 'string' ? parsed.url : undefined
    } catch {
      return undefined
    }
  } catch {
    return undefined
  }
}

/** Credentials a curated provider's in-place recipe fills. `totpSecret` is
 * optional at the type level — Login.gov requires it, Okta doesn't (a
 * password-only account is valid) — and each provider's `requireCreds`
 * enforces its own rule before the builder runs. */
interface ProviderCreds {
  username: string
  password: string
  totpSecret?: string
}

/** One curated sign-in provider, keyed by `sourceLibraryId` in the registry.
 * Pins the three seams the resolver routing needs: the IdP host pattern
 * (precondition + post-success discovery), the per-provider credential
 * requirement, and the in-place form-fill code builder. Everything else
 * (probe, run, parse, redact, discovery) is generic. */
interface SignInProvider {
  /** Operator-facing name used in log + error messages. */
  displayName: string
  /** IdP host pattern from `library/<provider>.ts`. */
  idpPattern: RegExp
  /** Validate + extract the fields this provider needs from the credential,
   * or return a plain-language error naming what's missing. */
  requireCreds: (cred: ICredential) => { ok: true; creds: ProviderCreds } | { ok: false; error: string }
  /** Build the in-place Playwright form-fill for this provider, up to the
   * one-time-code prompt: it returns `{ codeRequested: true }` there, and
   * each code is then sent by its own step (`buildCodeAttemptCode`). */
  buildInPlaceCode: (creds: ProviderCreds) => string
  /** What the code step fills, presses and watches. */
  codeStep: { codeField: string; submit: string; rejection: string; landmarks: Parameters<typeof emitSignedInOracle>[0]['landmarks'] }
}

/** Registry of curated providers. Adding one is an entry here plus its
 * `library/<provider>.ts` template — the handler, precondition, and
 * discovery code all read from this map, so they never grow a per-provider
 * branch. */
const SIGN_IN_PROVIDERS: Record<string, SignInProvider> = {
  loginGov: {
    displayName: 'Login.gov',
    idpPattern: LOGIN_GOV_IDP_PATTERN,
    requireCreds: requireLoginGovCreds,
    buildInPlaceCode: buildLoginGovInPlaceCode,
    codeStep: {
      codeField: LOGIN_GOV_SELECTORS.mfa,
      submit: LOGIN_GOV_SELECTORS.submit,
      rejection: LOGIN_GOV_SELECTORS.rejection,
      landmarks: LOGIN_GOV_LANDMARKS,
    },
  },
  okta: {
    displayName: 'Okta',
    idpPattern: OKTA_IDP_PATTERN,
    requireCreds: requireOktaCreds,
    buildInPlaceCode: buildOktaInPlaceCode,
    codeStep: {
      codeField: OKTA_SELECTORS.mfa,
      submit: OKTA_SELECTORS.submit,
      rejection: OKTA_SELECTORS.rejection,
      landmarks: OKTA_LANDMARKS,
    },
  },
}

/** Pull username/password/totpSecret off a credential (single step or the
 * legacy flat shape) — the field source both providers extract from. Fields
 * are optional here; each provider's `requireCreds` narrows them. */
function extractStepCreds(cred: ICredential): { username?: string; password?: string; totpSecret?: string } {
  const step = cred.steps?.[0] ?? (cred as any)
  return { username: step.username, password: step.password, totpSecret: step.totpSecret }
}

/** Login.gov: username + password + one-time-code secret, all required. */
function requireLoginGovCreds(cred: ICredential): { ok: true; creds: ProviderCreds } | { ok: false; error: string } {
  const c = extractStepCreds(cred)
  if (!c.username || !c.password || !c.totpSecret) {
    return {
      ok: false,
      error: 'The Login.gov system fixture needs a username, password, and one-time-code secret in Test Data for this role. One or more are missing.',
    }
  }
  return { ok: true, creds: { username: c.username, password: c.password, totpSecret: c.totpSecret } }
}

/** Okta: username + password required; one-time-code secret OPTIONAL (a
 * password-only Okta account is valid — the recipe runs the code step only
 * when a secret is present). */
function requireOktaCreds(cred: ICredential): { ok: true; creds: ProviderCreds } | { ok: false; error: string } {
  const c = extractStepCreds(cred)
  if (!c.username || !c.password) {
    return {
      ok: false,
      error: 'The Okta system fixture needs a username and password in Test Data for this role. One or both are missing.',
    }
  }
  return { ok: true, creds: { username: c.username, password: c.password, totpSecret: c.totpSecret } }
}

/**
 * Generic in-place sign-in driver: validate the credential through the
 * provider's `requireCreds`, build the provider's recipe, run it once via
 * `browser_run_code_unsafe`, and normalize the result. The recipe runs IN
 * PLACE (no goto, no storageState save) — the planner is already standing on
 * the IdP page and doesn't persist a session; the setup spec at replay does.
 *
 * Credential values are interpolated into the Playwright code server-side and
 * never appear in tool args or the agent-visible result; any that leak into
 * an MCP error string are redacted.
 */
async function runProviderInPlace(
  provider: SignInProvider,
  mcp: PlaywrightMcpClient,
  cred: ICredential,
  workspaceIdOf: () => Promise<string | null>,
): Promise<SignInResolverResult> {
  const reqd = provider.requireCreds(cred)
  if (!reqd.ok) return { ok: false, url: '', error: reqd.error }
  const secrets = [reqd.creds.username, reqd.creds.password]

  const first = await runSignInStep(provider, mcp, provider.buildInPlaceCode(reqd.creds), 'in place', secrets, reqd.creds)
  if ('rejected' in first) return { ok: false, url: first.url, error: `${provider.displayName} turned the sign-in down before asking for a code.` }
  if (!('codeRequested' in first)) return first

  // The provider asked for a code. Each attempt claims its own from the
  // server's allocator, when the browser asks, so no window this run or
  // another has used is sent again, and a code is never made ahead of its
  // window. Capped at 3: each rejection counts toward the lockout.
  const secret = reqd.creds.totpSecret
  const workspaceId = secret ? await workspaceIdOf() : null
  if (!secret || !workspaceId) {
    return { ok: false, url: first.url, error: `${provider.displayName} asked for a one-time code, but no one-time-code secret is saved for this role. Add one in Test Data, then run again.` }
  }
  let url = first.url
  for (let attempt = 1; attempt <= 3; attempt++) {
    let code: string
    try {
      code = await claimTotpCodeWhenFree(workspaceId, secret)
    } catch (err) {
      return { ok: false, url, error: (err as Error)?.message ?? String(err) }
    }
    const step = await runSignInStep(
      provider, mcp, buildCodeAttemptCode(provider, code), `one-time code, attempt ${attempt}`, [...secrets, code], reqd.creds,
    )
    if ('rejected' in step) {
      url = step.url
      continue
    }
    if ('codeRequested' in step) return { ok: false, url: step.url, error: `${provider.displayName} asked for a code again without saying the last one was wrong.` }
    return step
  }
  return {
    ok: false,
    url,
    error: `${provider.displayName} turned down 3 one-time codes in a row. Check the one-time-code secret saved for this role, and that this computer's clock is right.` + whitespaceWarning(reqd.creds),
  }
}

/** What one step of the in-place sign-in reports. */
type SignInStepResult =
  | SignInResolverResult
  | { codeRequested: true; url: string }
  | { rejected: true; url: string }

/**
 * Run one step of an in-place sign-in through `browser_run_code_unsafe` and
 * read its result. `secrets` are masked out of any error text the browser
 * tool sends back.
 */
async function runSignInStep(
  provider: SignInProvider,
  mcp: PlaywrightMcpClient,
  code: string,
  stage: string,
  secrets: string[],
  creds: ProviderCreds,
): Promise<SignInStepResult> {
  const r = await mcp.callTool('browser_run_code_unsafe', {
    intent: `sign_in_resolver (${provider.displayName}, ${stage})`,
    code,
  })
  if (r.isError) {
    return { ok: false, url: '', error: redactSecrets(r.content.slice(0, 600), secrets) }
  }
  const parsed = extractRunCodeJson(r.content)
  // extractRunCodeJson returns: null (no Result block), a parsed object,
  // or the raw trimmed payload as a string (parse failure — preserved as
  // a diagnostic per Copilot review).
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as { url?: string; ok?: boolean; error?: string; codeRequested?: boolean; rejected?: boolean }
    if (obj.codeRequested) return { codeRequested: true, url: obj.url ?? '' }
    if (obj.rejected) return { rejected: true, url: obj.url ?? '' }
    if (!obj.ok) {
      return {
        ok: false,
        url: obj.url ?? '',
        error: (obj.error ?? `${provider.displayName} sign-in did not reach the app — the planner is still on the identity provider.`)
          + whitespaceWarning(creds),
      }
    }
    return { ok: true, url: obj.url ?? '' }
  }
  return {
    ok: false,
    url: '',
    error: typeof parsed === 'string' && parsed
      ? `${provider.displayName} sign-in returned a non-JSON result: ${redactSecrets(parsed.slice(0, 300), secrets)}`
      : `${provider.displayName} sign-in returned no result. browser_run_code_unsafe may have failed silently.`,
  }
}

/**
 * One code attempt, on the provider's code prompt: fill `code`, press
 * submit, and report `{ rejected: true }` if the provider's rejection
 * shows, else whether the app was reached. Shared by every provider, so
 * the attempt can't drift between them.
 */
function buildCodeAttemptCode(provider: SignInProvider, code: string): string {
  const step = provider.codeStep
  return `async (page) => {
${indent(emitSignedInOracle({ idpPatternExpr: String(provider.idpPattern), landmarks: step.landmarks }), '  ')}
  try {
    await page.locator(${jsString(step.codeField)}).first().fill(${JSON.stringify(code)})
    await page.locator(${jsString(step.submit)}).first().click()
    try {
      await page.locator(${jsString(step.rejection)}).first().waitFor({ state: 'visible', timeout: 5000 })
      return { rejected: true, url: safeUrl(page) }
    } catch {
      // No rejection: the code was taken.
    }
    if (!(await waitForSignedIn(page, ${REACHED_APP_TIMEOUT_MS}))) {
      return { ok: false, url: safeUrl(page), error: ${jsString(provider.displayName + ' sign-in did not reach the app — ')} + (await signInFailureDetail(page, ${jsString(step.rejection)})) }
    }
    return { ok: true, url: page.url() }
  } catch (err) {
    return { ok: false, url: safeUrl(page), error: ${jsString(provider.displayName + ' sign-in failed — ')} + (await signInFailureDetail(page, ${jsString(step.rejection)})) + ' (' + (err && err.message ? err.message : String(err)) + ')' }
  }
}`
}

/**
 * A saved credential value with a space or line break at its start or end is
 * a paste accident, it is invisible in every screen that shows it, and it is
 * enough on its own to make a sign-in fail. Named at the moment of failure
 * because that is when it is actionable — and because the provider's own
 * message ("the email or password you've entered is wrong") gives the
 * operator no reason to suspect it.
 *
 * A trailing space on a Login.gov password once took a whole
 * investigation to find. Values are never echoed, only named.
 */
function whitespaceWarning(creds: ProviderCreds): string {
  const affected = ([
    ['username', creds.username],
    ['password', creds.password],
    ['one-time-code secret', creds.totpSecret],
  ] as const)
    .filter(([, value]) => typeof value === 'string' && value !== value.trim())
    .map(([name]) => name)
  if (affected.length === 0) return ''
  const list = listInWords(affected)
  return ` Worth checking first: the saved ${list} for this role ${affected.length > 1 ? 'have' : 'has'} a space or line break at the start or end, which is usually a copy-and-paste mistake and is enough on its own to make the sign-in fail.`
}

/** "a" / "an" for a provider display name, so the off-host refusal reads as
 * English ("a Login.gov page", "an Okta page"). */
function indefiniteArticle(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a'
}

function buildLoginGovInPlaceCode(creds: ProviderCreds): string {
  const sel = LOGIN_GOV_SELECTORS
  // JSON.stringify guards against quote/backslash issues in interpolation.
  const u = JSON.stringify(creds.username)
  // The one-time codes are not made here. This step stops at the code
  // prompt, and each code is claimed from the server's allocator and sent
  // by its own step, so the secret never crosses the MCP boundary.
  const p = JSON.stringify(creds.password)
  return `async (page) => {
${indent(emitSignedInOracle({ idpPatternExpr: String(LOGIN_GOV_IDP_PATTERN), landmarks: LOGIN_GOV_LANDMARKS }), '  ')}
  try {
    // Email + password
    await page.locator(${jsString(sel.email)}).first().fill(${u})
    await page.locator(${jsString(sel.password)}).first().fill(${p})
    await page.locator(${jsString(sel.submit)}).first().click()

    // What happens after the password is not fixed. Login.gov does not
    // always ask for a code — a browser it already trusts is signed
    // straight in — so waiting for that field unconditionally reported a
    // successful sign-in as a failure, and the planner then retried and
    // spent real attempts against the ~5-attempt lockout.
${indent(emitPostPasswordRace({ mfaSelector: sel.mfa, errorSelector: sel.rejection }), '    ')}

    if (afterPassword === 'code-requested') {
      // Each code is sent by its own step (\`buildCodeAttemptCode\`).
      return { codeRequested: true, url: safeUrl(page) }
    } else if (afterPassword !== 'signed-in') {
      const why = afterPassword === 'provider-error'
        ? 'Login.gov rejected the sign-in'
        : 'Login.gov neither asked for a one-time code nor returned to the app'
      return { ok: false, url: safeUrl(page), error: why + ' — ' + (await signInFailureDetail(page, ${jsString(sel.rejection)})) }
    }

    // Reached the app? Both paths answer to the same bar: off the provider
    // AND the app's OAuth callback finished. The callback URL is already
    // off the provider's host while the session is still unset, so the
    // weaker check would call a logged-out page a success.
    if (!(await waitForSignedIn(page, ${REACHED_APP_TIMEOUT_MS}))) {
      return { ok: false, url: safeUrl(page), error: 'Login.gov sign-in did not reach the app — ' + (await signInFailureDetail(page, ${jsString(sel.rejection)})) }
    }
    return { ok: true, url: page.url() }
  } catch (err) {
    // Report what the page showed, not just the locator's message — a bare
    // timeout string tells the operator nothing they can act on.
    return { ok: false, url: safeUrl(page), error: 'Login.gov sign-in failed — ' + (await signInFailureDetail(page, ${jsString(sel.rejection)})) + ' (' + (err && err.message ? err.message : String(err)) + ')' }
  }
}`
}

/**
 * Okta in-place recipe. Mirrors `buildLoginGovInPlaceCode` (no goto, no
 * storageState save — the planner is already on the page) but adds the two
 * Okta-specific shapes the curated spec also carries:
 *
 *   - **Adaptive Classic/OIE layout.** After filling the identifier we wait
 *     briefly for a same-screen password field. Present → Classic (fill,
 *     one submit). Absent → OIE identifier-first (submit, wait for the
 *     password screen, fill, submit).
 *   - **Optional one-time code.** The post-password race decides; a
 *     password-only account is signed straight in and the code branch never
 *     runs. What that branch CONTAINS still depends on the credential: with
 *     a secret it stops at the code field for the code steps, without one it is a plain
 *     message saying no code is saved, because a password-only account that
 *     Okta nonetheless challenges can only stall otherwise.
 *
 * The flow differs enough from Login.gov (two-step identifier-first, optional
 * MFA) that sharing one body would be a switch statement, not reuse — so Okta
 * keeps its own builder. What IS shared: the code step
 * (`buildCodeAttemptCode`), and the post-password race and signed-in oracle,
 * emitted from `signInSteps.ts` so the two providers cannot drift apart on
 * them again.
 */
function buildOktaInPlaceCode(creds: ProviderCreds): string {
  const sel = OKTA_SELECTORS
  const u = JSON.stringify(creds.username)
  const p = JSON.stringify(creds.password)
  const hasTotp = !!creds.totpSecret

  // What to do when Okta DOES ask for a code. A TOTP-enrolled account
  // stops at the code field for the code steps; a password-only one says plainly that it has
  // nothing to answer with, rather than stalling on a field it can never
  // fill.
  const codeRequestedBlock = hasTotp
    ? `
      // OIE interposes a "which factor" chooser BEFORE the code field, so the
      // chooser counts as a code request too. Pick the authenticator if that
      // is what we are looking at, then wait for the field itself.
      await chooseAuthenticatorIfPresent(${jsString(sel.chooseGoogleAuth)})
      const codeField = page.locator(${jsString(sel.mfa)}).first()
      await codeField.waitFor({ state: 'visible', timeout: 15000 })
      // Each code is sent by its own step (buildCodeAttemptCode), claimed
      // from the server when it is needed. The secret never crosses the
      // MCP boundary.
      return { codeRequested: true, url: safeUrl(page) }`
    : `
      return { ok: false, url: safeUrl(page), error: 'Okta asked for a one-time code, but no one-time-code secret is saved for this role. Add one in Test Data, then run again.' }`

  const body = `async (page) => {
${indent(emitSignedInOracle({ idpPatternExpr: String(OKTA_IDP_PATTERN), landmarks: OKTA_LANDMARKS }), '  ')}
  // OIE interposes a "select an authenticator" chooser in a fresh context
  // (no remembered method). If the named option is showing, click it to reach
  // its field; no-op otherwise. Brief wait so a slow-rendering chooser is
  // still caught; the timeout is swallowed when no chooser appears.
  const chooseAuthenticatorIfPresent = async (optionSelector) => {
    const option = page.locator(optionSelector).first()
    let present = false
    try {
      await option.waitFor({ state: 'visible', timeout: 5000 })
      present = true
    } catch {
      return // no chooser this step — proceed to the field directly
    }
    // Chooser IS showing — let a click failure surface as the real error
    // instead of masking it as a later field timeout.
    await option.click()
  }
  try {
    // Identifier (username) — same on both widget generations.
    await page.locator(${jsString(sel.username)}).first().fill(${u})

    // Classic shows the password on the same screen; OIE reveals it only
    // after submitting the identifier. Wait briefly for a same-screen
    // password field to decide which layout we're on.
    const passwordField = page.locator(${jsString(sel.password)}).first()
    let passwordOnThisScreen = false
    try {
      await passwordField.waitFor({ state: 'visible', timeout: 2000 })
      passwordOnThisScreen = true
    } catch {}
    if (passwordOnThisScreen) {
      await passwordField.fill(${p})
      await page.locator(${jsString(sel.submit)}).first().click()
    } else {
      await page.locator(${jsString(sel.submit)}).first().click()
      // OIE may interpose an authenticator chooser before the password — pick
      // "Password". No-op when it goes straight to the field (returning user).
      await chooseAuthenticatorIfPresent(${jsString(sel.choosePassword)})
      await passwordField.waitFor({ state: 'visible', timeout: 30000 })
      await passwordField.fill(${p})
      await page.locator(${jsString(sel.submit)}).first().click()
    }

    // What happens after the password is not fixed: an Okta account may be
    // password-only, and even an enrolled one is signed straight in when
    // Okta already trusts the browser. Wait for whichever comes first.
${indent(emitPostPasswordRace({ mfaSelector: `${sel.mfa}, ${sel.chooseGoogleAuth}`, errorSelector: sel.rejection }), '    ')}

    if (afterPassword === 'code-requested') {${codeRequestedBlock}
    } else if (afterPassword !== 'signed-in') {
      const why = afterPassword === 'provider-error'
        ? 'Okta rejected the sign-in'
        : 'Okta neither asked for a one-time code nor returned to the app'
      return { ok: false, url: safeUrl(page), error: why + ' — ' + (await signInFailureDetail(page, ${jsString(sel.rejection)})) }
    }

    // Reached the app? Both paths answer to the same bar: off the provider
    // AND the app's OAuth callback finished. The callback URL is already
    // off the provider's host while the session is still unset, so the
    // weaker check would call a logged-out page a success.
    if (!(await waitForSignedIn(page, ${REACHED_APP_TIMEOUT_MS}))) {
      return { ok: false, url: safeUrl(page), error: 'Okta sign-in did not reach the app — ' + (await signInFailureDetail(page, ${jsString(sel.rejection)})) }
    }
    return { ok: true, url: page.url() }
  } catch (err) {
    // Report what the page showed, not just the locator's message — a bare
    // timeout string tells the operator nothing they can act on.
    return { ok: false, url: safeUrl(page), error: 'Okta sign-in failed — ' + (await signInFailureDetail(page, ${jsString(sel.rejection)})) + ' (' + (err && err.message ? err.message : String(err)) + ')' }
  }
}`
  return body
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) {
    if (!s) continue
    out = out.split(s).join('[REDACTED]')
  }
  return out
}

function extractRunCodeJson(content: string): unknown {
  const match = content.match(/### Result\s*([\s\S]*?)(?=\n###|$)/)
  if (!match) return null
  const raw = match[1].trim()
  // On a JSON parse failure preserve the raw payload as a diagnostic
  // string — browser_run_code_unsafe can return a non-JSON error message and
  // discarding it makes failure analysis harder (Copilot review, mirroring
  // fillLoginStep's fallback).
  try { return JSON.parse(raw) }
  catch { return raw }
}

function jsonResult(r: SignInResolverResult): string {
  return JSON.stringify(r)
}

/**
 * Best-effort discovery of the app-owned sign-in entry URL after a
 * successful `sign_in_resolver` call.
 *
 * What this does:
 *   1. Loads the variant's `baseUrl` and the matched system fixture's
 *      `authEntryPathHints` (provider-keyed candidate paths).
 *   2. Routes by `sourceLibraryId` to the matching IdP host pattern
 *      (Login.gov today; Okta / Microsoft / Auth0 add cases here when their
 *      catalog entries land).
 *   3. Probes each candidate path against `baseUrl` with
 *      `discoverSignInEntryUrl`. The first candidate whose redirect chain
 *      reaches the IdP wins — at any hop, not just the first.
 *   4. Writes the discovered URL back to the role's credential via
 *      `persistDiscoveredCredentialLoginUrl`, which never overwrites a value
 *      it cannot prove it wrote. When such a value is in place and DIFFERS
 *      from what we found, the discovery is recorded as a suggestion and the
 *      disagreement is logged with both addresses, so an operator is never
 *      left holding a broken address while we quietly knew a working one.
 *
 * Why it is best-effort:
 *   - The probe is unauthenticated and bounded (per-probe 5s timeout).
 *   - Absent hints, missing variant, or no matching candidate all return
 *     silently — the operator may still need to type the URL by hand, as
 *     they did before this discovery existed.
 *   - Failures here never affect the sign-in result the planner sees; the
 *     caller already swallows thrown errors and logs them.
 *
 * The discovered value is then read at fixture-spec generation time and
 * baked into `AUTH_<ROLE>_LOGIN_URL` in env, so replay's runtime fixture
 * project can `page.goto(...)` and trigger the federated redirect.
 */
async function maybeDiscoverAndPersistLoginUrl(
  variantId: string,
  role: string,
  sourceLibraryId: string,
  log?: RunLog,
): Promise<void> {
  // Provider routing through the same registry the sign-in path uses — the
  // IdP host pattern is the one seam discovery needs, and it lives on the
  // provider entry, so a new curated provider is covered here for free.
  const idpPattern = SIGN_IN_PROVIDERS[sourceLibraryId]?.idpPattern ?? null
  if (!idpPattern) {
    log?.('debug', `sign_in_resolver: no discovery pattern wired for system fixture '${sourceLibraryId}'; skipping.`)
    return
  }

  const [variant, fixture] = await Promise.all([
    Variant.findById(variantId).select('_id baseUrl').lean<{ _id: string; baseUrl: string } | null>(),
    fixtureRepo.findById(sourceLibraryId),
  ])
  if (!variant?.baseUrl) {
    log?.('debug', `sign_in_resolver: discovery skipped for role '${role}' — variant has no baseUrl.`)
    return
  }
  const hints = fixture?.authEntryPathHints ?? []
  if (hints.length === 0) {
    log?.('debug', `sign_in_resolver: discovery skipped for role '${role}' — no authEntryPathHints on system fixture '${sourceLibraryId}'.`)
    return
  }

  const discovered = await discoverSignInEntryUrl(variant.baseUrl, hints, idpPattern)
  if (!discovered) {
    log?.('debug', `sign_in_resolver: discovery for role '${role}' found no matching sign-in entry (${hints.length} candidate(s) tried).`)
    return
  }

  // Read the saved value first so a disagreement can name BOTH addresses.
  // "We found X, you have Y, Y is being used" is actionable; "kept the
  // operator value" leaves the operator to guess what we found.
  const savedBefore = (await findCredentialByRole(variantId, role))?.steps?.[0]?.loginUrl
  const outcome = await persistDiscoveredCredentialLoginUrl(variantId, role, discovered)
  switch (outcome) {
    case 'written':
      if (log) logRunLine(log, 'info', { stage: 'setup', result: 'done', said: [`found where sign-in starts for ${role}, ${pathOnly(discovered)}, and saved it to Test Data`] })
      return
    case 'suggested':
      if (log) logRunLine(log, 'warn', { stage: 'setup', result: 'done', said: [`the saved sign-in address for ${role} is ${pathOnly(savedBefore)}, but sign-in starts at ${pathOnly(discovered)}`, 'the saved one is used; accept the found address in Test Data to switch'] })
      return
    case 'skipped-operator':
      log?.('debug', `sign_in_resolver: discovered sign-in entry for role '${role}' at ${pathOnly(discovered)}; matches the saved value.`)
      return
    case 'skipped-no-credential':
      log?.('debug', `sign_in_resolver: discovered sign-in entry for role '${role}' at ${pathOnly(discovered)}, but no credential row exists to save it on.`)
      return
  }
}
