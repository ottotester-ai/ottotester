/**
 * Login-wall observer.
 *
 * ## Why this exists
 *
 * A verified Login.gov run hand-recorded a login the planner KNEW was
 * Login.gov — zero catalog-match attempts at any layer — because the
 * match was delegated to the planner LLM's initiative (the
 * `match_library_fixture` tool) and the LLM simply never called it. This
 * module removes that dependency: it watches the planner's browser and,
 * the moment a settled navigation lands on a catalog-matched identity
 * provider, deterministically installs the curated sign-in helper and
 * blocks the planner from typing into the login form — outside the LLM's
 * reasoning loop entirely.
 *
 * ## Layer placement (the load-bearing constraint)
 *
 * This is `application/` — it orchestrates a domain concern (curated
 * helper materialization) in response to a runtime signal. The signal
 * itself is produced by `infrastructure/playwright/mcpClient.ts`, which
 * is FORBIDDEN from importing `application/` (one-directional layering,
 * see CLAUDE.md). So the seam is two-part: the infrastructure client
 * exposes a generic injected `onNavigation(resolvedUrl)` hook that knows
 * nothing about fixtures; THIS module provides the actual callback. The
 * observer is handed to the client at construction time
 * (`createAgentMcpClient` overrides) and its login-form precondition is
 * wired into the planner's `AgentRunner.toolPreconditions`.
 *
 * ## What it does on a settled navigation
 *
 *   1. Records the resolved URL as the planner's current page (drives
 *      the tool-gating precondition below).
 *   2. Runs the resolved URL through the hardened matcher
 *      (`pickMatchingFixture` — subdomain-boundary + negative
 *      vetoes). No match → no-op.
 *   3. On a catalog hit, materializes the curated helper for EVERY
 *      credential-role on the variant that lacks a fixture (role
 *      attribution "option 1", a settled decision — keeps the LLM out of
 *      the critical path). Materialization reuses `copyLibraryFixtureByUrl`
 *      with `via: 'planner.landedUrl'`, so the EXISTING success-gated
 *      write-back (`writeBackConfirmedSignIns`) memoizes the URL
 *      after a green auth — this module writes NO new write-back code.
 *   4. Marks the matched URL-pattern as an "installed identity provider"
 *      so the precondition can reject login-form typing while the planner
 *      sits on that provider's pages.
 *   5. Returns a hard instruction (the `fact`) appended to whichever tool
 *      result carried the settled URL, which the planner reads.
 *
 * ## What triggers it
 *
 * Any tool result that reports a settled page URL — not just
 * `browser_navigate`. The original shape observed only explicit
 * navigations, so a federated sign-in reached by CLICKING a "Sign in"
 * link that redirects (the common app → IdP hop) installed no helper and
 * the planner hand-recorded the login anyway. Keying on the settled URL
 * closes that hole for every catalog provider at once. Repeated results
 * for the same URL are skipped (see the guard in `onNavigation`).
 *
 * The matcher is conservative by construction (top-level navigation only,
 * negatives veto docs/logout/signup), so the false-positive tail is
 * narrow; the design accepts it as low-harm versus the cost of LLM-gated
 * confirmation (which would reintroduce the exact dependency this slice
 * removes).
 */
import { randomUUID } from 'node:crypto'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { getCredentials } from '@server/domain/credentials/credentialsRepository.js'
import { loginKeyFor } from '@server/db/normalizeRole.js'
import {
  copyLibraryFixtureByUrl,
  listCatalogForMatch,
} from './librarySelector.js'
import { getFixturePlans } from './service.js'
import { pickMatchingFixture, matchUrlPattern, urlHostPathEquals, type FixtureMatchInput } from './urlMatcher.js'
import {
  selectSignInNavigation,
  MAX_CAPTURED_STEPS,
  type BufferedAction,
} from './signInNavigationCapture.js'
import type { RecordedSignInStep, RecordedSignInNavigation } from '@server/types/index.js'
import { pathOnly } from '@server/application/pipeline/runLogLines.js'

/** Bumped when the recorded-navigation shape changes, so an older recording
 * can be ignored rather than misread by a newer replay. */
const SIGN_IN_NAVIGATION_SCHEMA_VERSION = 1

export interface LoginWallObserverArgs {
  workspaceId: string
  applicationId: string
  variantId: string
  runId: string
  runDir: string
  log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
  /** Pre-fetched catalog to match against. When omitted it's lazily
   * fetched once on the first navigation and memoized for the run. Tests
   * pass it directly so the SystemFixture query never fires. */
  catalog?: readonly FixtureMatchInput[]
}

/** Tools the planner must NOT call while sitting on an installed identity
 * provider. A curated helper signs that role in deterministically, run in
 * place by `sign_in_resolver` (ADR 0022); filling the form by hand would
 * re-create the hand-recorded login this exists to prevent.
 *
 * Two kinds. `browser_type` and `browser_press_key` type into the form.
 * `browser_evaluate` and `browser_run_code_unsafe` run code in the page,
 * which can fill and submit it just as well. `sign_in_resolver`,
 * `fill_login_step` and `logout` still work: they call
 * `browser_run_code_unsafe` from inside their own handlers, and this
 * guard only checks the tools the model calls by name.
 * `fill_login_step` is not listed here: it has its own gate that refuses
 * it when a curated helper is installed for the role.
 *
 * Every name here must be a tool the planner really has: one on its
 * allowlist that the browser server reports. A name that matches no tool
 * blocks nothing, which is how a non-existent `browser_fill` sat here
 * unnoticed. A test starts the real browser server to check each name,
 * and fails if `browser_fill_form` joins the planner's tools without
 * joining this list. */
export const LOGIN_FILL_TOOLS: readonly string[] = [
  'browser_type',
  'browser_press_key',
  'browser_evaluate',
  'browser_run_code_unsafe',
]

/** The structured rejection the planner sees when it tries to type into a
 * login form on an installed identity provider. Names the consequence and
 * the right next move so the LLM redirects rather than retrying. This is
 * an agent-facing tool result, not an operator-visible string. */
export const LOGIN_FILL_REJECTION =
  'This sign-in is handled by a curated sign-in helper that is already installed for this ' +
  'page. Do not type into the login form or record any login steps — the helper authenticates ' +
  'this role automatically before your tests run. Continue exploring from the assumption that ' +
  'sign-in succeeds, or navigate elsewhere.'

export interface LoginWallObserver {
  /** Injected into the MCP client as `onNavigation`. Pure side-effect +
   * optional `fact` to append to whichever tool result carried the
   * settled url. Receives the RESOLVED post-redirect url (the
   * catalog-match input) and the REQUESTED pre-redirect url (the
   * app's sign-in ENTRY, stamped as `signInEntryUrl` for the
   * AUTH_<ROLE>_LOGIN_URL thread; `undefined` when the call named no
   * destination, e.g. a click). Returns early without work when
   * the url is unchanged since the last observation. */
  onNavigation: (
    resolvedUrl: string,
    requestedUrl: string | undefined,
    /** The action that produced this navigation, parsed into an
     * allowlisted shape, or null when it matched nothing. Buffered so a
     * curated match can look back and record how sign-in was reached. */
    ranStep?: RecordedSignInStep | null,
  ) => Promise<{ fact?: string } | void>
  /** True when the planner's current page sits on an identity provider
   * whose curated helper this observer has installed. Drives the
   * login-form tool gate. */
  isOnInstalledIdp: () => boolean
  /** Precondition (for `AgentRunner.toolPreconditions`) that rejects a
   * login-form-fill tool call while on an installed identity provider,
   * and lets it through otherwise (so legitimate non-login fills —
   * search, filters — still work). */
  loginFillPrecondition: (args: Record<string, unknown>) => string | null
  /** Build the `{ [tool]: precondition }` map to spread into the
   * planner's `toolPreconditions`. */
  buildToolPreconditions: () => Record<string, (args: Record<string, unknown>) => string | null>
}

/** Build the planner fact appended to the settling tool result on a
 * fresh install. Names the role(s) and tells the planner to call
 * `sign_in_resolver({ role })` to sign in IN PLACE on the page it is
 * already on — the curated form-fill recipe runs against the live page,
 * and the live context becomes authenticated. ADR 0022.
 *
 * This is a prompt-driven instruction by design — the observer cannot call
 * the agent's tools itself (that would invert layering). The deterministic
 * login-form gate (`loginFillPrecondition`) stays the safety net: if the
 * planner ignores this instruction and tries to type the form, it fails
 * blocked-and-loud rather than silently re-recording a login.
 *
 * NEVER mention `setup_page` or `seedFile` here. The pre-ADR-0022 wording
 * told the planner to call `planner_setup_page` with a seedFile — a path
 * that no longer exists. Because this fact is injected into the browser_
 * navigate tool result (i.e. appears LATER in the planner's context than
 * the system prompt), the wording here is what the planner actually
 * follows when the two conflict. The verified failure was the planner
 * obediently chasing the obsolete setup_page+seedFile instruction the
 * observer was still emitting — the prompt said "use sign_in_resolver"
 * but the observer note said "call setup_page" and the later wins. */
function buildInstalledFact(roles: readonly string[]): string {
  const roleList = roles.join(', ')
  // Spell out the exact tool call for each role so the planner has nothing
  // to interpret. Single-role is the dominant case; multi-role lists each.
  const callHints = roles
    .map(r => `sign_in_resolver({ role: ${JSON.stringify(r)} })`)
    .join(' (or, for additional roles, ')
    + (roles.length > 1 ? ')' : '')
  return (
    `A curated sign-in helper is installed for role(s) ${roleList}; ` +
    `do not record login steps and do not type into the sign-in form. ` +
    `To continue as an authenticated user, call ${callHints} now. ` +
    `The server runs the curated form-fill recipe on the page you are ` +
    `currently on; the live browsing context becomes signed in and you ` +
    `keep exploring authenticated. Do NOT call planner_setup_page again ` +
    `(it was used once at the very start and is not how you sign in) and ` +
    `do NOT pass a seedFile argument anywhere. If sign_in_resolver returns ` +
    `ok:false, read its error, note it in the plan overview, and emit only ` +
    `what you actually walked anonymously — do not try alternative ways to ` +
    `sign in and do not fabricate post-sign-in steps.`
  )
}

/** Build the planner fact appended to the settling tool result when
 * the current page matches a SAVED login from a previous run — no
 * curated library helper, but a `signInWalk` the planner can replay in
 * place via `sign_in_resolver`. Parallel to `buildInstalledFact`, but for
 * the per-app saved-walk case: it invites replay AND, unlike the curated
 * gate, permits walking the form by hand if replay fails (the saved login
 * may be stale — Slice 3 formalizes the fallback; for now the planner is
 * never stranded). Like the curated fact, this is what the planner follows
 * because it lands later in context than the system prompt. */
function buildReplayFact(roles: readonly string[]): string {
  const roleList = roles.join(', ')
  const callHints = roles
    .map(r => `sign_in_resolver({ role: ${JSON.stringify(r)} })`)
    .join(' (or, for additional roles, ')
    + (roles.length > 1 ? ')' : '')
  return (
    `A saved sign-in from a previous run is available for role(s) ${roleList}. ` +
    `Prefer replaying it over walking the form: call ${callHints} now. The server ` +
    `replays the saved login on the page you are currently on; the live browsing ` +
    `context becomes signed in and you keep exploring authenticated. Do NOT call ` +
    `planner_setup_page and do NOT pass a seedFile. If sign_in_resolver returns ` +
    `ok:false the saved login may be stale — only then walk the sign-in form by ` +
    `hand to sign in. On success, emit only what you actually explored.`
  )
}

/**
 * Construct a login-wall observer bound to one planner run. Stateful: it
 * tracks the planner's current URL and the set of identity-provider
 * URL-patterns whose curated helper it has installed, both of which the
 * login-form gate reads. One instance per planner run (one browser, one
 * variant).
 */
export function createLoginWallObserver(args: LoginWallObserverArgs): LoginWallObserver {
  const { workspaceId, applicationId, variantId, runId, runDir, log } = args

  /** The planner's current resolved page URL (updated on every settled
   * navigation, whichever tool caused it). Null until the first one. */
  let currentUrl: string | null = null
  /** Positive URL-patterns of identity providers whose curated helper is
   * now installed for this variant — the gate matches the current URL
   * against these (subdomain-boundary, via `matchUrlPattern`). A pattern
   * is added at most once; re-navigating to the same provider skips the
   * materialization work but keeps gating. */
  const installedIdpPatterns = new Set<string>()
  /** Every role covered by an installed curated helper this run (newly
   * materialized or already present). Surfaced in the planner fact. */
  const coveredRoles = new Set<string>()
  /** The last app-owned pre-IdP entry url observed (the requested,
   * pre-redirect url of a navigation that landed on a catalog-matching
   * IdP). Held so the OTHER materialization trigger — the planner's
   * `match_library_fixture` tool, which only has the resolved IdP url in
   * hand — can stamp the same `signInEntryUrl`. Updated only when the
   * navigation carries a non-empty string url (an undefined/blank requested
   * url is no entry we can name, so it never clobbers a good remembered
   * value). `undefined` until the first such navigation. */
  let lastSignInEntryUrl: string | undefined = undefined

  /** Catalog memo — fetched once per run unless caller pre-supplied it. */
  let catalog: readonly FixtureMatchInput[] | null = args.catalog ?? null
  async function getCatalog(): Promise<readonly FixtureMatchInput[]> {
    if (catalog === null) catalog = await listCatalogForMatch()
    return catalog
  }

  /** Saved-login memo. The variant's fixture plans that carry a
   * replayable `signInWalk` (and no curated `sourceLibraryId`, which would
   * take the curated path instead). Fetched once on first use. */
  let savedWalks: Array<{ role: string; loginUrl: string }> | null = null
  async function getSavedWalks(): Promise<Array<{ role: string; loginUrl: string }>> {
    if (savedWalks === null) {
      const plans = await getFixturePlans(variantId)
      savedWalks = plans
        .filter(p => !!p.signInWalk?.loginUrl && !!p.role && !p.sourceLibraryId)
        .map(p => ({ role: p.role!, loginUrl: p.signInWalk!.loginUrl }))
    }
    return savedWalks
  }
  /** Roles whose saved-login replay we've already announced this run — the
   * fact fires at most once per role (mirrors `installedIdpPatterns`). */
  const announcedReplayRoles = new Set<string>()

  /** Recent browser actions, newest last, each paired with the page
   * it ran ON (the previous settled url). Bounded to a few more entries than
   * the capture window can use, since anything older can never be selected.
   * Unparseable actions are buffered as `step: null` on purpose — dropping
   * them would let the window close over a gap and record a sequence that
   * replays fewer clicks than actually happened. */
  const actionBuffer: BufferedAction[] = []
  const ACTION_BUFFER_LIMIT = MAX_CAPTURED_STEPS + 2

  async function onNavigation(
    resolvedUrl: string,
    requestedUrl: string | undefined,
    ranStep?: RecordedSignInStep | null,
  ): Promise<{ fact?: string } | void> {
    // The browser is still on the page we last observed, so
    // nothing new settled: skip the catalog + credential reads entirely.
    // Since the observer now fires on ANY tool result carrying a page url
    // (not just `browser_navigate`), the same url arrives repeatedly as
    // the planner clicks around one page; this keeps that cheap. The guard
    // lives HERE, not at the call site, so every caller inherits it. The
    // gating state (`currentUrl`, `installedIdpPatterns`) is unchanged by
    // a same-page result, so returning early cannot un-gate anything.
    if (resolvedUrl === currentUrl) return

    // Record the action that moved us, paired with the page it ran on
    // (the url we are leaving). Buffered BEFORE `currentUrl` advances, since
    // afterwards the previous page is gone. Only navigational actions are
    // buffered: a sign-in path is navigational by definition, and same-page
    // activity is exploration we do not want in the recording.
    if (currentUrl !== null) {
      actionBuffer.push({ step: ranStep ?? null, pageUrlBefore: currentUrl })
      if (actionBuffer.length > ACTION_BUFFER_LIMIT) actionBuffer.shift()
    }

    currentUrl = resolvedUrl

    const fixtures = await getCatalog()
    // Match on the RESOLVED post-redirect url — a redirect IdP like
    // Login.gov is invisible in the requested (pre-redirect) url, so the
    // catalog match must run against where the browser actually landed.
    const match = pickMatchingFixture(fixtures, resolvedUrl)
    if (!match) {
      // No curated catalog match. Maybe a SAVED login from a prior
      // run covers this page. Match the resolved URL (host+path) against the
      // variant's saved walks and tell the planner to replay rather than
      // re-walk. Announce once per role. Curated matches take precedence
      // (handled above), so this only runs for non-catalog providers.
      const walks = await getSavedWalks()
      if (walks.length === 0) return
      const roles = [...new Set(
        walks.filter(w => urlHostPathEquals(resolvedUrl, w.loginUrl)).map(w => w.role),
      )]
      const fresh = roles.filter(r => !announcedReplayRoles.has(r))
      if (fresh.length === 0) return
      for (const r of fresh) announcedReplayRoles.add(r)
      log(
        'debug',
        `Saved sign-in match: '${pathOnly(resolvedUrl)}' matches a saved login for role(s): ${fresh.join(', ')}. ` +
          `Planner will be told to replay rather than re-walk the form.`,
      )
      return { fact: buildReplayFact(fresh) }
    }

    // The REQUESTED url is the app's sign-in ENTRY: the address
    // the planner navigated to that INITIATED the sign-in (e.g.
    // `https://staging.app.example/api/auth/login`), which redirected to
    // the IdP we just matched. We stamp the entry (not `resolvedUrl`) as
    // `signInEntryUrl` because the orchestrator threads it into
    // AUTH_<ROLE>_LOGIN_URL and the curated helper navigates there at run
    // time: the entry re-mints a fresh OIDC transaction each run and
    // returns to the app, whereas the resolved IdP authorize url carries
    // one-time state that won't replay.
    //
    // The entry is only the requested url when that url is itself APP-OWNED —
    // i.e. it does NOT match a catalog IdP pattern. An intra-IdP navigation
    // (the planner clicking around inside the provider after the redirect)
    // has a requested url that IS the IdP, which is one-time authorize state,
    // not a replayable app entry; capturing it would defeat the purpose and
    // clobber a good app entry under the newest-wins remember below. Guard on
    // the matcher so we keep the app→IdP redirect entry and reject IdP→IdP
    // hops.
    //
    // TODO: requestedUrl is the entry only for the common
    // single-hop `goto(login-route) → redirect → IdP` case. Multi-hop SSO
    // (app → broker → tenant → IdP across several navigations) puts the
    // true entry several hops back; reconstructing it is the deferred
    // navigation-chain work and is NOT attempted here.
    const entryUrl =
      requestedUrl && !pickMatchingFixture(fixtures, requestedUrl) ? requestedUrl : undefined

    // Remember the last app-owned entry so the OTHER materialization
    // trigger, the planner's `match_library_fixture` tool, can stamp the same
    // `signInEntryUrl` with no url plumbing of its own (the tool sees only
    // the resolved IdP url). This is the single capture site feeding both
    // triggers (ADR 0021). Only overwrite with a real app-owned entry: a
    // navigate with no url arg, or an intra-IdP hop, names no entry and must
    // not erase a previously-remembered good value.
    if (entryUrl) lastSignInEntryUrl = entryUrl

    // Already handled this provider this run — keep the current URL fresh
    // for the gate, but don't re-materialize or re-announce.
    if (installedIdpPatterns.has(match.matchedPattern)) return

    // Role attribution, option 1 (a settled decision): materialize the curated
    // helper for every credential-role on the variant that lacks a
    // fixture. Roles that already have one (run-start L2 match, prior run)
    // are left untouched but still count as covered, so the gate fires.
    const credentials = await getCredentials(variantId)
    const newlyInstalledRoles: string[] = []
    const rolesCoveredHere: string[] = []
    for (const cred of credentials) {
      // The login's fixed key: its sign-in step is stored under it.
      const role = loginKeyFor(cred)
      if (!role) continue
      const existing = await testCaseRepo.findFixturePlanByRole(variantId, role)
      if (existing) {
        rolesCoveredHere.push(role)
        continue
      }
      const hit = await copyLibraryFixtureByUrl({
        workspaceId,
        applicationId,
        variantId,
        runId,
        runDir,
        role,
        url: resolvedUrl,
        // The pre-redirect entry url, stamped as signInEntryUrl
        // and threaded into AUTH_<ROLE>_LOGIN_URL by the orchestrator.
        entryUrl,
        // 'planner.landedUrl' is a DISCOVERY via — the existing
        // success-gated write-back memoizes the URL after a green
        // auth. This module writes no write-back of its own.
        via: 'planner.landedUrl',
        catalog: fixtures,
        log,
      })
      if (hit) {
        newlyInstalledRoles.push(role)
        rolesCoveredHere.push(role)
      }
    }

    // No role ended up covered (e.g. variant has no credentials, or every
    // copy failed) — don't gate, or we'd strand the planner on a login it
    // has no helper for. Leave the provider un-installed.
    if (rolesCoveredHere.length === 0) return

    installedIdpPatterns.add(match.matchedPattern)
    for (const r of rolesCoveredHere) coveredRoles.add(r)

    // Record HOW we got here, so a later run can repeat it instead of
    // navigating to an address someone had to work out by hand. Best-effort by
    // construction: `selectSignInNavigation` returns null for anything
    // ambiguous, and a null simply leaves the run behaving as it did before.
    // Provider pages are excluded via the same catalog matcher used above, so
    // walking back stops at the app→provider hop rather than collecting the
    // planner's clicks inside the provider.
    // "Is this page ON a provider?" is a HOST question, so it uses
    // `matchUrlPattern` rather than `pickMatchingFixture`. The full matcher
    // also applies `negativePatterns` vetoes (a provider's /logout, /help and
    // similar), which are there to stop a helper being INSTALLED off the
    // wrong page — a different question. Reusing it here would report a
    // vetoed provider page as "not a provider", and the walk-back would
    // sweep an action taken inside the provider into the recorded path.
    const captured = selectSignInNavigation(
      actionBuffer,
      (url) => fixtures.some(f => matchUrlPattern(url, f.urlPatterns) !== null),
    )
    if (captured) {
      const navigation: RecordedSignInNavigation = {
        ...captured,
        // Fresh per capture, so a stale report from a run still holding an
        // earlier recording cannot land on this one.
        recordingId: randomUUID(),
        providerKey: match.fixtureKey,
        capturedAt: new Date(),
        schemaVersion: SIGN_IN_NAVIGATION_SCHEMA_VERSION,
      }
      for (const role of rolesCoveredHere) {
        try {
          await testCaseRepo.setSignInNavigationByRole(variantId, role, navigation)
        } catch (err) {
          log('debug', `Could not save the recorded sign-in path for role '${role}'`, String(err instanceof Error ? err.message : String(err)))
        }
      }
      log(
        'debug',
        `Recorded how sign-in was reached for role(s) ${rolesCoveredHere.join(', ')}: `
          + `${captured.steps.length} step(s) from ${pathOnly(captured.startUrl)}.`,
      )
    }

    log(
      'debug',
      `Login-wall match: '${match.fixtureKey}' covers '${pathOnly(resolvedUrl)}' (pattern '${match.matchedPattern}'). ` +
        `Curated sign-in helper installed for role(s): ${rolesCoveredHere.join(', ')}` +
        (newlyInstalledRoles.length > 0
          ? ` (newly materialized: ${newlyInstalledRoles.join(', ')}).`
          : ` (already present).`) +
        ` Login-form typing is now blocked on this provider.`,
    )

    // The fact tells the planner to call sign_in_resolver on the page it
    // is already on — no entry URL needed (ADR 0022). The lastSignInEntryUrl
    // state is still tracked for the existing applyFixtureLoginUrls overlay
    // path at execute-phase but is no longer carried into the planner fact.
    return { fact: buildInstalledFact([...coveredRoles]) }
  }

  function isOnInstalledIdp(): boolean {
    if (!currentUrl || installedIdpPatterns.size === 0) return false
    return matchUrlPattern(currentUrl, [...installedIdpPatterns]) !== null
  }

  function loginFillPrecondition(): string | null {
    return isOnInstalledIdp() ? LOGIN_FILL_REJECTION : null
  }

  function buildToolPreconditions(): Record<string, (args: Record<string, unknown>) => string | null> {
    const map: Record<string, (args: Record<string, unknown>) => string | null> = {}
    for (const tool of LOGIN_FILL_TOOLS) map[tool] = loginFillPrecondition
    return map
  }

  return { onNavigation, isOnInstalledIdp, loginFillPrecondition, buildToolPreconditions }
}
