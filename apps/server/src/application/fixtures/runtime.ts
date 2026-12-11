/**
 * Fixture runtime helpers — pure functions and constants that bridge
 * the data model (credentials, fixtures) and the emitted test specs.
 *
 * Lives here so both the orchestrator (composing env vars) and the
 * generator prompt (telling the LLM what env-var names and storageState
 * paths to use) reference the same canonical formulas. No runtime DOM
 * interaction; no MCP coupling.
 */
import { PARSED_FILE_LIMIT_BYTES, readFileUnder } from '@server/infrastructure/pathSafety.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { Secret, TOTP } from 'otpauth'
import type { ICredential, ICredentialStep } from '@server/db/models/TestData.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'
import { normalizeRole, isNoLoginRole, loginKeyFor, loginSettingStem } from '@server/db/normalizeRole.js'
import { buildSignInRoutePlan, describeRoute, isUsableRecording } from './signInRoutePlan.js'
import { isValidStateId, parseStateId } from '@server/domain/testCases/stateId.js'
import { rebaseAppAddress } from '@server/domain/testCases/appAddress.js'
import { cleanupEvidenceFileSource, cleanupListFileSource, CLEANUP_TIME_LIMIT_MS } from '@server/infrastructure/playwright/cleanupOutcome.js'
import { FIRST_PASS_NAME, RUN_OR_COPY_ID, RUN_PASS_NAME, runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import { EMAIL_CLOCK_ALLOWANCE_MS, EMAIL_WAIT_MARGIN_MS, EMAIL_WAIT_MAX_MS } from '@server/infrastructure/playwright/emailWait.js'

/** The credential fields a curated sign-in fixture can require, and the
 * fields `composeCredentialEnv` maps onto `AUTH_<ROLE>_<FIELD>` keys. One
 * named union so `getEnvKey`, `assertCredentialEnv`, and the save-time
 * requirement validator all speak the same vocabulary. Matches
 * `SystemFixture.requiredFields`'s element type. */
export type AuthCredentialField = 'USERNAME' | 'PASSWORD' | 'TOKEN' | 'TOTP_SECRET' | 'LOGIN_URL'

/** Canonical env-var key for a credential field. The orchestrator sets
 * these on the Playwright subprocess; the emitted fixture spec reads
 * them. Keep both sides in lockstep by using this helper.
 *
 * `'SIGNIN_PLAN'` is not a credential field — it is the JSON sign-in route
 * plan the server builds per role, carried under the same
 * `AUTH_<ROLE>_*` namespace so one key formula owns every value the fixture
 * subprocess reads. It is deliberately outside `AuthCredentialField` (which
 * `composeCredentialEnv` and the requirement validators enumerate) so it
 * never reads as a credential the operator must supply. */
export function getEnvKey(role: string, field: AuthCredentialField | 'SIGNIN_PLAN'): string {
  return `AUTH_${loginSettingStem(role)}_${field}`
}

/** Which credential-step property carries each `AUTH_<ROLE>_<FIELD>` value.
 * `composeCredentialEnv` below reads the same step properties when it emits
 * the env keys, so this table is the server's single source for the
 * field → step-property relationship. The credential editor mirrors it
 * client-side (`REQUIRED_FIELD_TO_STEP_PROP` in `VariantCredentialsPanel`);
 * the two sides can't share a module across the client/server boundary, so
 * both are driven by the fixture's `requiredFields` — never a per-provider
 * list. */
const CREDENTIAL_FIELD_TO_STEP_PROP: Record<AuthCredentialField, keyof ICredentialStep> = {
  USERNAME: 'username',
  PASSWORD: 'password',
  TOKEN: 'token',
  TOTP_SECRET: 'totpSecret',
  LOGIN_URL: 'loginUrl',
}

/** The `requiredFields` a credential's first step leaves blank. Presence is
 * a plain "is this step property a non-empty string" check — it works on
 * both plaintext and already-encrypted bearer values (an encrypted secret
 * is a non-empty string, so "has a value" survives encryption), so the
 * save route can validate the post-encryption payload without decrypting.
 * A missing step means every required field is missing. Pure; exported so
 * the requirement rule is locked down without a live catalog. */
export function findMissingRequiredCredentialFields(
  step: ICredentialStep | undefined,
  requiredFields: readonly AuthCredentialField[],
): AuthCredentialField[] {
  return requiredFields.filter((field) => {
    const value = step?.[CREDENTIAL_FIELD_TO_STEP_PROP[field]]
    return !value || (typeof value === 'string' && value.trim() === '')
  })
}

/** One credential whose bound library fixture requires a field the
 * credential's first step leaves blank. `role` is echoed so a save-
 * rejection message can name the affected role. */
export interface FixtureRequirementViolation {
  role?: string
  fixtureName: string
  missing: AuthCredentialField[]
}

/** Save-time guard: every `mode='library'` credential must supply
 * the fields its bound fixture declares in `requiredFields`, so a credential
 * can't be saved missing a field its curated sign-in helper needs at run
 * time (the emitted setup spec asserts on `AUTH_<ROLE>_<FIELD>` with no
 * fallback). Metadata-driven and provider-agnostic — the only inputs are the
 * binding's mode/libraryId and the fixture's own `requiredFields`.
 *
 * Validates against the fixture's CURRENT catalog `requiredFields` (the map
 * the caller passes), NOT the binding's stamped `libraryVersion`: a fresh
 * run-time copy of the fixture uses today's template + today's
 * `requiredFields`, so the edit-time check must match what a run will
 * actually demand. A binding whose fixture is absent from the map (deleted
 * or never-seeded) is skipped — there is nothing to validate against, and
 * the run-time preflight (`findFixturesWithUnresolvableEntry`) still guards
 * the sign-in URL. Pure; the route builds the plain-language message. */
/**
 * The fields the OPERATOR must actually type, which is not the same as the
 * fields the fixture requires at runtime.
 *
 * `LOGIN_URL` is the difference. A curated fixture genuinely needs it to run —
 * that is why it sits in `requiredFields` — but when the fixture ships
 * `authEntryPathHints`, OttoTester discovers the address itself on the first
 * successful sign-in and saves it. Demanding it up front then asks the tester
 * for something no tester can know: the sign-in path is often an internal
 * route like `/api/auth/login`, which is precisely the thing testers were
 * promised they would never have to find.
 *
 * Worse, the demand is now self-defeating. Discovery only fills an address it
 * is allowed to write, so a required field forces a value in, and that value
 * then outranks the correct one discovery would have found. The requirement
 * blocks the mechanism that would satisfy it.
 *
 * A fixture with no hints keeps requiring the address — nothing can work it
 * out, so asking is the only option. Metadata-driven, never provider-specific.
 */
function requiredFieldsOperatorMustSupply(
  fixture: {
    requiredFields: readonly AuthCredentialField[]
    authEntryPathHints?: readonly string[]
  },
  /** A usable recording reaches the sign-in form on its own, so the
   * operator no longer has to supply a sign-in address for this role even
   * when the fixture itself can't discover one from `authEntryPathHints`. */
  hasUsableRecording = false,
): readonly AuthCredentialField[] {
  if (!fixture.authEntryPathHints?.length && !hasUsableRecording) return fixture.requiredFields
  return fixture.requiredFields.filter(f => f !== 'LOGIN_URL')
}

export function findFixtureRequirementViolations(
  credentials: ReadonlyArray<Pick<ICredential, 'roles' | 'key' | 'steps' | 'loginFixtureBinding'>>,
  fixturesById: ReadonlyMap<string, {
    name: string
    requiredFields: readonly AuthCredentialField[]
    /** Candidate sign-in paths discovery probes. When a fixture has these,
     * OttoTester can work the address out itself — see below. */
    authEntryPathHints?: readonly string[]
  }>,
  installedLibraryIdByRole: ReadonlyMap<string, string> = new Map(),
  /** Roles (folded via `normalizeRole`) whose installed fixture plan
   * carries a usable recording. For those, the sign-in address is not
   * something the operator must supply, so it is dropped from the required
   * set exactly as a fixture with discovery hints already is. */
  rolesWithUsableRecording: ReadonlySet<string> = new Set(),
): FixtureRequirementViolation[] {
  const violations: FixtureRequirementViolation[] = []
  for (const cred of credentials) {
    // The sign-in step is stored under the login's fixed key, which stays
    // the same when its role is renamed.
    const fixtureId = resolveEffectiveFixtureId(cred.loginFixtureBinding, loginKeyFor(cred), installedLibraryIdByRole)
    if (!fixtureId) continue
    const fixture = fixturesById.get(fixtureId)
    if (!fixture) continue
    const hasUsableRecording = rolesWithUsableRecording.has(normalizeRole(loginKeyFor(cred)))
    const missing = findMissingRequiredCredentialFields(
      cred.steps?.[0],
      requiredFieldsOperatorMustSupply(fixture, hasUsableRecording),
    )
    if (missing.length > 0) {
      // Named by every role on the login, since they share this one sign-in.
      violations.push({ role: cred.roles.length ? cred.roles.join(', ') : undefined, fixtureName: fixture.name, missing })
    }
  }
  return violations
}

/**
 * The curated sign-in fixture that will ACTUALLY run for a credential —
 * the thing whose `requiredFields` the operator must satisfy.
 *
 * Requirements were once keyed off an explicit `mode: 'library'` binding
 * only, reasoning that in `auto` mode the form can't know which fixture will
 * match. That left the common case wrong: once a curated helper has been
 * installed for a role (the login-wall observer materializes one, stamping
 * `sourceLibraryId`), the system DOES know exactly which recipe will run —
 * yet the sign-in address still read as "optional" and the run then died on
 * `assertCredentialEnv: missing AUTH_<ROLE>_LOGIN_URL`. That is the failure
 * this resolver removes.
 *
 * Resolution:
 *   - `mode: 'none'`  → none (the operator opted out).
 *   - `mode: 'library'` → the explicitly chosen fixture (unchanged).
 *   - otherwise (`auto` / unset) → the curated fixture already installed
 *     for this role, when there is one.
 *
 * `installedLibraryIdByRole` is keyed by `normalizeRole` so a case
 * difference between the credential and its fixture still resolves.
 */
export function resolveEffectiveFixtureId(
  binding: { mode?: string; libraryId?: string } | undefined,
  role: string | undefined,
  installedLibraryIdByRole: ReadonlyMap<string, string>,
): string | undefined {
  if (binding?.mode === 'none') return undefined
  if (binding?.mode === 'library') return binding.libraryId || undefined
  const key = normalizeRole(role)
  return key ? installedLibraryIdByRole.get(key) : undefined
}

/** Canonical storageState file path for a role. Fixture specs write
 * here at the end of their login flow; dependent specs declare
 * `test.use({ storageState })` against the same path. */
export function getStorageStatePath(role: string): string {
  return `.auth/${role}.json`
}

/**
 * The variant's saved address and the address this run opens. A CI run on
 * a deployment has two different ones; any other run has the same address
 * twice, and then nothing moves.
 */
export interface RunAddresses {
  variant?: string
  run?: string
}

/**
 * The one rule for a sign-in address on a run (`rebaseAppAddress`): an
 * address under the variant's address opens under the run's, and one on
 * another site, such as an outside sign-in provider, opens as saved. Used
 * by every builder below that reads a saved sign-in address: the sign-in
 * page in `composeCredentialEnv` and `applyFixtureLoginUrls`, and the
 * addresses and recorded pages in `applySignInRoutePlans`. Which address
 * wins is decided by those builders and does not change here.
 */
function onRunAddress(url: string, addresses: RunAddresses | undefined): string {
  return addresses ? rebaseAppAddress(url, addresses.variant, addresses.run) : url
}

/** Compose the env var map the Playwright subprocess needs so emitted
 * fixture specs can fill in credential values. Returns an empty object
 * when the variant has no credentials with values.
 *
 * Reads only the canonical shape (values in `cred.steps[0]`) — any
 * legacy top-level values were merged into step[0] by
 * `normalizeCredential` upstream. Single source of truth for the
 * shape transform. A typed sign-in page under the variant's address opens
 * under the run's (`onRunAddress`). */
export function composeCredentialEnv(credentials: ICredential[], addresses?: RunAddresses): Record<string, string> {
  const env: Record<string, string> = {}
  for (const cred of credentials) {
    // Named from the login's fixed key, not its current role, so a renamed
    // role keeps every script that reads these settings working.
    const role = loginKeyFor(cred)
    if (!role) continue
    const step = cred.steps?.[0]
    if (!step) continue
    if (step.username) env[getEnvKey(role, 'USERNAME')] = step.username
    if (step.password) env[getEnvKey(role, 'PASSWORD')] = step.password
    if (step.token) env[getEnvKey(role, 'TOKEN')] = step.token
    if (step.totpSecret) env[getEnvKey(role, 'TOTP_SECRET')] = step.totpSecret
    if (step.loginUrl) env[getEnvKey(role, 'LOGIN_URL')] = onRunAddress(step.loginUrl, addresses)
  }
  return env
}

/** Overlay each matched curated sign-in helper's discovered sign-in ENTRY
 * url onto the auth env as `AUTH_<ROLE>_LOGIN_URL`. The login-wall
 * observer stamps `signInEntryUrl` on a fixture plan when it matches a
 * curated helper during planning — the app's sign-in entry, which re-mints
 * a fresh OIDC transaction each run and returns to the app (NOT the
 * one-time IdP authorize url). The orchestrator calls this AFTER
 * `composeCredentialEnv`, which already placed any operator-typed
 * `credential.loginUrl` under the same key.
 *
 * Invariant: an existing key is NEVER overwritten — the operator's
 * explicit login url always wins over a discovered entry. A plan with no
 * `role` or no `signInEntryUrl` contributes nothing. Mutates `authEnv` in
 * place (and returns it) so the call site reads as a post-composition
 * overlay; the function is otherwise pure. Lives here beside
 * `composeCredentialEnv` so the `AUTH_<ROLE>_<FIELD>` key formula has one
 * owner and the merge is unit-testable without the orchestrator. */
export function applyFixtureLoginUrls(
  authEnv: Record<string, string>,
  fixturePlans: ReadonlyArray<{ role?: string; signInEntryUrl?: string }>,
  addresses?: RunAddresses,
): Record<string, string> {
  for (const fp of fixturePlans) {
    const role = fp.role?.trim()
    if (!role || !fp.signInEntryUrl) continue
    const key = getEnvKey(role, 'LOGIN_URL')
    // Absence is tested with `=== undefined`, not truthiness: the invariant
    // is "never overwrite an existing key," and an intentionally-set value
    // (even an empty string) counts as present and must win.
    // composeCredentialEnv only ever sets a non-empty loginUrl, so in
    // practice this is undefined-or-real-url anyway.
    if (authEnv[key] === undefined) authEnv[key] = onRunAddress(fp.signInEntryUrl, addresses)
  }
  return authEnv
}

/** One fixture plan's inputs to the sign-in route plan. A subset of
 * `TestCaseRow` so the plan-threading is unit-testable without building a
 * whole row. */
export interface SignInFixturePlanInput {
  role?: string
  /** The curated provider installed for this role. Compared against the
   * recording's `providerKey` so a recording captured for a different
   * provider is skipped. */
  sourceLibraryId?: string
  /** Present only on hand-walked (non-curated) plans; a state fixture carries
   * a `stateId` and is never a sign-in helper. */
  stateId?: string
  signInNavigation?: RecordedSignInNavigation
  /** The discovered sign-in ENTRY url, used as the address route when the
   * credential itself carries no typed address. */
  signInEntryUrl?: string
}

/**
 * Serialize each role's sign-in route plan into `AUTH_<ROLE>_SIGNIN_PLAN` for
 * the fixture subprocess.
 *
 * The plan is decided HERE, server-side, before any browser — which routes
 * exist and in what order — because that decision needs the credential's
 * address provenance and the fixture plan's recording, neither of which the
 * spec can see. The spec then just walks the routes. Building it in the
 * orchestrator means nothing here is stamped into the operator-readable
 * spec.
 *
 * For each curated sign-in fixture (has a `sourceLibraryId`, is not a state
 * fixture), the saved address comes from the matching credential's first
 * step — its typed `loginUrl` and `loginUrlSource` — falling back to the
 * plan's discovered `signInEntryUrl` when the credential carries none. That
 * mirrors how `composeCredentialEnv` + `applyFixtureLoginUrls` resolve
 * `AUTH_<ROLE>_LOGIN_URL` (typed wins, else discovered), so the plan's
 * address routes and that env var never disagree.
 *
 * Mutates `authEnv` in place and returns it, matching `applyFixtureLoginUrls`.
 * `log` (optional) receives one line per role naming the routes and skips by
 * type + source, never a full URL — the run-log surface for AC 8.
 */
export function applySignInRoutePlans(
  authEnv: Record<string, string>,
  credentials: ReadonlyArray<Pick<ICredential, 'roles' | 'key' | 'steps'>>,
  fixturePlans: ReadonlyArray<SignInFixturePlanInput>,
  log?: (msg: string) => void,
  addresses?: RunAddresses,
): Record<string, string> {
  const credByRole = new Map<string, Pick<ICredential, 'roles' | 'key' | 'steps'>>()
  for (const cred of credentials) {
    // Keyed by the login's fixed key, which is what its sign-in step holds.
    const key = normalizeRole(loginKeyFor(cred))
    if (key && !credByRole.has(key)) credByRole.set(key, cred)
  }

  for (const fp of fixturePlans) {
    const role = fp.role?.trim()
    // Curated sign-in helpers only. A state fixture (has `stateId`) carries a
    // role but is not a sign-in recipe; a plan with no `sourceLibraryId` is a
    // hand-walked fixture the replay plan does not drive.
    if (!role || !fp.sourceLibraryId || fp.stateId) continue

    const step = credByRole.get(normalizeRole(role))?.steps?.[0]
    const typedUrl = step?.loginUrl?.trim()
    // Typed address wins and keeps its provenance (operator / discovered /
    // legacy-undefined). With no typed address, the discovered entry the
    // observer stamped is the address, and it is discovered by definition.
    const savedAddress = typedUrl
      ? { url: onRunAddress(typedUrl, addresses), source: step?.loginUrlSource }
      : fp.signInEntryUrl?.trim()
        ? { url: onRunAddress(fp.signInEntryUrl.trim(), addresses), source: 'discovered' as const }
        : undefined
    // A recording replays from the page it started on and checks the page
    // it landed on, so both open under the run's address too. Its id is
    // untouched, so a failure report still marks the right recording.
    const recorded = fp.signInNavigation
    const recording = recorded && addresses
      ? {
          ...recorded,
          startUrl: typeof recorded.startUrl === 'string' ? onRunAddress(recorded.startUrl, addresses) : recorded.startUrl,
          ...(recorded.landingUrl ? { landingUrl: onRunAddress(recorded.landingUrl, addresses) } : {}),
        }
      : recorded

    const plan = buildSignInRoutePlan({
      savedAddress,
      recording,
      providerKey: fp.sourceLibraryId,
    })
    authEnv[getEnvKey(role, 'SIGNIN_PLAN')] = JSON.stringify(plan)

    if (log) {
      const routes = plan.routes.length ? plan.routes.map(describeRoute).join(' → ') : '(no routes)'
      const skips = plan.skipped.length
        ? '; skipped ' + plan.skipped.map(s => (s.detail ? `${s.reason} (${s.detail})` : s.reason)).join(', ')
        : ''
      log(`Sign-in plan for "${role}": ${routes}${skips}`)
    }
  }
  return authEnv
}

// Note: the once-per-run session-reuse helper
// (`REUSE_SAVED_SESSION_FN_SOURCE`) was inlined directly into the curated
// sign-in template at `library/loginGov.ts` so the operator sees the
// reuse logic alongside the rest of the sign-in script in the admin
// viewer. The standalone export here was removed with the shared-engine
// extraction (`SIGN_IN_GOV_FN_SOURCE`, `LOGIN_GOV_AUTH_CONTEXT_FN_SOURCE`)
// — that extraction hid the curated recipe behind an opaque function
// call. Future curated providers should keep their script self-contained
// in their own `library/<provider>.ts` for the same reason.

// Note: the shared `signInGov` engine and its
// `AuthContext` shape are gone. The Login.gov form-fill (selectors, MFA
// gate, TOTP retry loop, reached-the-app assertion) lives where it
// belongs — inline in the curated sign-in template at
// `library/loginGov.ts`, visible end-to-end in the
// `SystemFixture.specTemplate` viewer under Global Admin → System
// Fixtures. The "shared engine" extraction optimized for not-duplicating-
// selectors between two consumers and broke the operator's ability to
// see and edit the curated source of truth. New curated providers
// (Okta, Microsoft, …) each keep their own self-contained spec in
// `library/<provider>.ts` for the same reason.

// Note: the Login.gov `authContext` factory is gone.
// The Login.gov selectors, wall pattern, and env-var refs now live in
// the curated sign-in template at `library/loginGov.ts` (visible end-to-
// end in the admin viewer) rather than as a hidden recipe in the
// emitted runtime helper. New curated providers add their selectors
// inline in their own `library/<provider>.ts`.

// ── One-time-code allocator ───────────────────────────────────────────
//
// One-time codes are one-time use AND the same for everyone within a
// window: the same secret in the same 30s window always yields the same six
// digits, and the sign-in service rejects a code it has already accepted,
// counting the rejection toward its lockout. A run signs in more than once
// (planner, generate, execute), and runs are often started back to back, so
// two sign-ins can land in the same window with the same account.
//
// So the server makes every code. A caller asks for a code; the server
// picks a window that is open now and not claimed yet, records it, and
// returns the code for it. When there is none, it returns how long to wait,
// never a code for a later window, so every code is usable when it is
// returned. Choosing and recording are one step, so no window is given out
// twice.
//
// Who asks: the emitted `totp.ts` helper in the test process, through the
// run-key route (`routes/runtime/oneTimeCode.ts`), naming a sign-in by an
// opaque reference the run got at start (`signInRefFor`); and the planner's
// sign-in resolver, in this process, once per code attempt.
//
// The record used to be a folder every run shared, which test code could
// write and whose errors were swallowed. It now lives in this process's
// memory and is lost on a restart. A code sent just before a restart is
// still unusable for the rest of its window, so after a start no code is
// given out for one window (`TOTP_STARTUP_WAIT_MS`).
//
// Out of scope, still a risk: scripts that call the plain `generateTotp`,
// and the tool that fills a recorded login. They make codes without asking.

export const TOTP_WINDOW_SECONDS = 30
/** A code minted in the dying tail of a window can roll over before the
 * sign-in service reads it, which rejects it as expired and counts it.
 * Skip that tail. */
export const TOTP_DYING_TAIL_SECONDS = 5
/** After a start, how long before the first code is given out: one window,
 * so a code sent just before a restart can't be sent again. */
export const TOTP_STARTUP_WAIT_MS = TOTP_WINDOW_SECONDS * 1000

/** Pure: the window the next code for a secret may use. The current window
 * unless we're in its dying tail OR it was already used for this secret,
 * in which case a later one. The one rule: the allocator gives out a code
 * only when this is the current window. */
export function chooseFreshTotpWindow(
  nowSec: number,
  lastSpentWindow: number,
  opts?: { windowSeconds?: number; dyingTailSeconds?: number },
): number {
  const w = opts?.windowSeconds ?? TOTP_WINDOW_SECONDS
  const tail = opts?.dyingTailSeconds ?? TOTP_DYING_TAIL_SECONDS
  const curWindow = Math.floor(nowSec / w)
  const remaining = w - (nowSec % w)
  let target = remaining <= tail ? curWindow + 1 : curWindow
  if (target <= lastSpentWindow) target = lastSpentWindow + 1
  return target
}

/** A saved one-time-code secret that isn't valid base32, so no code can be
 * made from it. */
export class InvalidTotpSecretError extends Error {
  constructor() {
    super("The saved authenticator code secret for this sign-in isn't valid, so no code can be made from it. Check it in Test Data.")
    this.name = 'InvalidTotpSecretError'
  }
}

/** Which account a code belongs to: the workspace and a fingerprint
 * (SHA-256) of the decoded secret, so the same secret typed with spaces or
 * in lower case is the same account. Two workspaces that share an outside
 * account are kept apart here, and share only the service's own limits. */
function accountKey(workspaceId: string, secret: string): string {
  let bytes: Uint8Array
  try {
    bytes = Secret.fromBase32(secret).bytes
  } catch {
    throw new InvalidTotpSecretError()
  }
  if (bytes.length === 0) throw new InvalidTotpSecretError()
  return workspaceId + ':' + createHash('sha256').update(bytes).digest('hex')
}

/** Last window given out, by account. */
const claimedTotpWindows = new Map<string, number>()
/** When this process may first give out a code. */
let totpReadyAtMs = Date.now() + TOTP_STARTUP_WAIT_MS

/** What a claim returns: a code usable now, or how long to wait before
 * asking again. */
export type TotpClaim = { code: string } | { retryAfterMs: number }

/**
 * Claim a code for `secret` in `workspaceId`: the current window if it is
 * open and nobody has had it, recorded as used before the code is returned.
 * Otherwise how long until one may be (nothing is recorded, so a refused or
 * busy claim leaves the next window free). Drops records whose window has
 * passed. Throws `InvalidTotpSecretError` for a secret that isn't base32.
 */
export function claimTotpCode(workspaceId: string, secret: string, nowMs: number = Date.now()): TotpClaim {
  const key = accountKey(workspaceId, secret)
  if (nowMs < totpReadyAtMs) return { retryAfterMs: totpReadyAtMs - nowMs }
  const nowSec = Math.floor(nowMs / 1000)
  const current = Math.floor(nowSec / TOTP_WINDOW_SECONDS)
  for (const [k, w] of claimedTotpWindows) if (w < current) claimedTotpWindows.delete(k)
  const target = chooseFreshTotpWindow(nowSec, claimedTotpWindows.get(key) ?? -1)
  if (target !== current) return { retryAfterMs: Math.max(1, target * TOTP_WINDOW_SECONDS * 1000 - nowMs) }
  claimedTotpWindows.set(key, target)
  return { code: new TOTP({ secret }).generate({ timestamp: nowMs }) }
}

/**
 * Claim a code, waiting out a busy window (at most `maxTries` claims). For
 * the planner, which asks in this process once per attempt.
 */
export async function claimTotpCodeWhenFree(
  workspaceId: string,
  secret: string,
  opts: { maxTries?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const tries = opts.maxTries ?? TOTP_MAX_CLAIM_TRIES
  for (let i = 0; i < tries; i++) {
    const claim = claimTotpCode(workspaceId, secret)
    if ('code' in claim) return claim.code
    if (opts.signal?.aborted) break
    await new Promise((resolve) => setTimeout(resolve, claim.retryAfterMs + 100))
  }
  throw new Error('No one-time code was free for this account after waiting several windows. Another run may be signing in with it.')
}

/** How many times a sign-in asks for a code before giving up. Each busy
 * answer waits at most one window, so this is about three minutes. */
export const TOTP_MAX_CLAIM_TRIES = 6

/** A sign-in a run may ask codes for, by its reference. */
interface SignInRef {
  runId: string
  workspaceId: string
  secret: string
  createdAtMs: number
}

const signInRefs = new Map<string, SignInRef>()
/** The reference already given for a run and account, so each run gets one
 * per account however often its environment is built. */
const refByRunAccount = new Map<string, string>()
/** A reference is dropped after this long even if its run never asked
 * again; no run lasts this long. */
const SIGN_IN_REF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The opaque reference a run's test code sends to ask for codes for one of
 * its sign-ins. Given at run start, from the secrets the run started with,
 * so the route answers only for those. Throws `InvalidTotpSecretError`.
 */
export function signInRefFor(runId: string, workspaceId: string, secret: string, nowMs: number = Date.now()): string {
  for (const [ref, entry] of signInRefs) {
    if (nowMs - entry.createdAtMs > SIGN_IN_REF_MAX_AGE_MS) dropSignInRef(ref)
  }
  const runAccount = runId + '|' + accountKey(workspaceId, secret)
  const known = refByRunAccount.get(runAccount)
  if (known) return known
  const ref = randomBytes(24).toString('hex')
  signInRefs.set(ref, { runId, workspaceId, secret, createdAtMs: nowMs })
  refByRunAccount.set(runAccount, ref)
  return ref
}

/** The sign-in a reference names, when it is one of `runId`'s. */
export function findSignInRef(runId: string, ref: string): { workspaceId: string; secret: string } | null {
  const entry = signInRefs.get(ref)
  return entry && entry.runId === runId ? { workspaceId: entry.workspaceId, secret: entry.secret } : null
}

/** Forget every reference a run was given, once it has finished. */
export function releaseSignInRefs(runId: string): void {
  for (const [ref, entry] of signInRefs) if (entry.runId === runId) dropSignInRef(ref)
}

function dropSignInRef(ref: string): void {
  signInRefs.delete(ref)
  for (const [k, v] of refByRunAccount) if (v === ref) refByRunAccount.delete(k)
}

/** The environment setting that carries a run's sign-in references to its
 * test code: JSON from each `AUTH_*_TOTP_SECRET` setting's name to its
 * reference. The helper finds the setting holding the secret it was given,
 * then its reference. */
export const SIGN_IN_REFS_ENV = 'OTTOTESTER_SIGN_IN_REFS'

/** Add `SIGN_IN_REFS_ENV` to a run's environment, from the one-time-code
 * secrets in it. A secret that isn't valid gets no reference; its sign-in
 * fails the way it always would. */
export function applySignInRefs(env: Record<string, string>, runId: string, workspaceId: string): void {
  const refs: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (!/^AUTH_.+_TOTP_SECRET$/.test(name) || !value) continue
    try {
      refs[name] = signInRefFor(runId, workspaceId, value)
    } catch (err) {
      if (!(err instanceof InvalidTotpSecretError)) throw err
    }
  }
  if (Object.keys(refs).length > 0) env[SIGN_IN_REFS_ENV] = JSON.stringify(refs)
}

/** @internal For tests: no records or references, and codes given out from
 * `readyAtMs` (default now), as after a restart that has waited. */
export function __resetTotpAllocator(readyAtMs: number = Date.now()): void {
  claimedTotpWindows.clear()
  signInRefs.clear()
  refByRunAccount.clear()
  totpReadyAtMs = readyAtMs
}

/** Source for the auxiliary `totp.ts` helper file emitted alongside
 * fixture specs. Holds the helpers every curated sign-in template imports:
 * `claimFreshTotp` (reuse-safe one-time-code minting), the legacy
 * `generateTotp` + `secondsUntilFreshTotpWindow` (still imported by
 * LLM-authored MFA specs), and `assertCredentialEnv` for the fail-loud
 * preamble.
 *
 * The file is named `totp.ts` for historical reasons but really is the
 * shared runtime helper module — `assertCredentialEnv` is not TOTP-
 * specific. Each curated sign-in template keeps its own form-fill
 * recipe inline in `library/<provider>.ts` so the operator sees the
 * whole script in the admin viewer; this file ships only what's
 * provider-agnostic and stable enough that drift would be a real bug. */
export const TOTP_HELPER_SOURCE = `/**
 * Auto-generated fixture runtime helpers. DO NOT EDIT.
 */
import { TOTP } from 'otpauth'

const TOTP_WINDOW_SECONDS = 30
const TOTP_DYING_TAIL_SECONDS = 5
/** How many times a sign-in asks the server for a code before giving up.
 * Each "busy" answer waits at most one window. */
const TOTP_MAX_CLAIM_TRIES = 6
/** How long one request to the server may take. */
const TOTP_CLAIM_TIMEOUT_MS = 10_000

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The reference this run was given for the sign-in whose secret this is,
 * or null outside a run. The run's environment maps each one-time-code
 * secret setting to its reference. */
function signInRefOf(secret: string): string | null {
  let refs: Record<string, string>
  try {
    refs = JSON.parse(process.env.OTTOTESTER_SIGN_IN_REFS || '{}')
  } catch {
    return null
  }
  for (const [name, ref] of Object.entries(refs)) {
    if (process.env[name] === secret && typeof ref === 'string') return ref
  }
  return null
}

/** A code made here, for a script run outside OttoTester or a secret the
 * run didn't start with: the current window, or the next if this one is
 * about to end. Nothing guards against another sign-in using it too. */
async function localCode(secret: string): Promise<string> {
  const remaining = TOTP_WINDOW_SECONDS - (Math.floor(Date.now() / 1000) % TOTP_WINDOW_SECONDS)
  if (remaining <= TOTP_DYING_TAIL_SECONDS) await sleep((remaining + 1) * 1000)
  return new TOTP({ secret }).generate()
}

/** Generate a fresh 6-digit TOTP code from a Base32 secret. */
export function generateTotp(secret: string): string {
  if (!secret) throw new Error('generateTotp: empty secret')
  return new TOTP({ secret }).generate()
}

/**
 * Get a one-time code that no other sign-in with this account has used, by
 * this run or any other. One-time codes are the same for everyone within a
 * 30-second window and the sign-in service rejects a reused one (counting
 * it toward lockout), so in a run the OttoTester server makes the code: it
 * gives each window to one sign-in only, and never one about to end. When
 * none is free it says how long to wait, and this asks again.
 *
 * Sends only this run's reference for the sign-in, with the run's key; the
 * secret never leaves the test. Outside a run, or for a secret the run
 * didn't start with, the code is made here instead.
 */
export async function claimFreshTotp(secret: string): Promise<string> {
  if (!secret) throw new Error('claimFreshTotp: empty secret')
  const backendUrl = process.env.OTTOTESTER_BACKEND_URL
  const runId = process.env.OTTOTESTER_RUN_ID
  const token = process.env.OTTOTESTER_RUN_TOKEN
  if (!backendUrl || !runId || !token) return localCode(secret)
  const ref = signInRefOf(secret)
  if (!ref) {
    console.warn("[one-time code] This secret isn't one of the run's saved sign-ins, so the code is made here and could repeat another sign-in's.")
    return localCode(secret)
  }
  const url = backendUrl.replace(/\\/+$/, '') + '/api/runtime/runs/' + encodeURIComponent(runId) + '/one-time-code'
  let lastProblem = 'the OttoTester server did not answer'
  for (let attempt = 0; attempt < TOTP_MAX_CLAIM_TRIES; attempt++) {
    let res: Response
    const askedAt = Date.now()
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ ref }),
        signal: AbortSignal.timeout(TOTP_CLAIM_TIMEOUT_MS),
      })
    } catch {
      await sleep(1000)
      continue
    }
    const body = (await res.json().catch(() => ({}))) as { code?: unknown; retryAfterMs?: unknown; message?: unknown }
    if (res.ok && typeof body.code === 'string') {
      // The server gives out a code only with more than the dying tail
      // left in its window. A reply slower than that may arrive after the
      // window ended, so the code is dropped and another asked for.
      if (Date.now() - askedAt < (TOTP_DYING_TAIL_SECONDS - 1) * 1000) return body.code
      lastProblem = 'the OttoTester server answered too slowly for the code to still be good'
      continue
    }
    if (res.ok && typeof body.retryAfterMs === 'number') {
      lastProblem = 'every code window was taken by other sign-ins with this account'
      await sleep(Math.min(Math.max(body.retryAfterMs, 0), TOTP_WINDOW_SECONDS * 1000) + 100)
      continue
    }
    throw new Error('Could not get a one-time code: ' + (typeof body.message === 'string' ? body.message : 'the OttoTester server refused (' + res.status + ').'))
  }
  throw new Error('Could not get a one-time code: ' + lastProblem + '. Try the run again.')
}

/** How many seconds to sleep before the next "safe" TOTP window starts,
 * or 0 if we're already in one. Returns 0 unless we're within
 * \`safeThresholdSeconds\` of a 30-second window boundary.
 *
 * Why: TOTP codes are valid for the 30-second window in which they're
 * generated. Generating in the dying seconds of a window means the
 * code can roll over before the IdP processes it — the IdP rejects it
 * as expired AND counts the rejection against lockout limits. Login.gov
 * locks accounts for ~4 weeks after 5 such rejections.
 *
 * Usage:
 *   const delay = secondsUntilFreshTotpWindow()
 *   if (delay > 0) await page.waitForTimeout(delay * 1000)
 *   const code = generateTotp(secret)
 */
export function secondsUntilFreshTotpWindow(safeThresholdSeconds: number = 5, windowSeconds: number = 30): number {
  const remaining = windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds)
  return remaining <= safeThresholdSeconds ? remaining + 1 : 0
}

/** Verify that this role's saved sign-in details actually reached the
 * Playwright subprocess. Call as the FIRST line of every fixture spec —
 * without this, a missing value produces silent empty-string fills and
 * tests can phantom-pass.
 *
 * The thrown message is read by OPERATORS in the run report, so it is
 * written for them: it names what is missing in the words the Test Data
 * screen uses, and says what to do about it. It distinguishes three
 * situations that need three different answers, which the previous single
 * blob of internal vocabulary did not:
 *   1. nothing arrived at all  → our plumbing, not their setup;
 *   2. details arrived, but under a different name → the name doesn't match;
 *   3. this role's details arrived but one is blank → add that one.
 * Deliberately carries no AUTH_* key names, function names, or the words
 * "env var" — the stack trace and the spec source still carry those for a
 * contributor, and none of them help the person reading the report.
 *
 * The field wording is duplicated from the Test Data screen's labels on
 * purpose: this function is emitted verbatim into the generated spec and
 * cannot import from the app.
 *
 * @param role e.g. "Applicant"
 * @param fields the credential fields this fixture needs, e.g. ['USERNAME','PASSWORD','TOTP_SECRET','LOGIN_URL']
 */
export function assertCredentialEnv(role: string, fields: Array<'USERNAME' | 'PASSWORD' | 'TOKEN' | 'TOTP_SECRET' | 'LOGIN_URL'>): void {
  const safe = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  const prefix = 'AUTH_' + safe(role) + '_'
  const LABELS: Record<string, string> = {
    USERNAME: 'username',
    PASSWORD: 'password',
    TOKEN: 'API token',
    TOTP_SECRET: 'authenticator code',
    LOGIN_URL: 'sign-in address',
  }
  // Longest first: TOTP_SECRET and LOGIN_URL contain underscores.
  const SUFFIXES = ['_TOTP_SECRET', '_LOGIN_URL', '_USERNAME', '_PASSWORD', '_TOKEN']
  const missing: string[] = []
  for (const f of fields) {
    if (!process.env[prefix + f]) missing.push(f)
  }
  if (missing.length === 0) return

  const names = missing.map(f => LABELS[f] || f.toLowerCase())
  // Joins the names as listInWords does; emitted into the spec, so it
  // can't import it.
  const list = names.length === 1
    ? names[0]
    : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]
  const isAre = names.length === 1 ? 'is' : 'are'

  const visible = Object.keys(process.env).filter(k => k.startsWith('AUTH_'))
  if (visible.length === 0) {
    // Nothing at all arrived: this is our plumbing between the server and
    // the test run. Telling the operator to go add details would be wrong.
    throw new Error(
      'We could not pass the saved sign-in details for "' + role + '" to this test run, so it could not sign in. ' +
      'This one is on us, not your setup — please run it again, and let support know if it keeps happening.'
    )
  }

  // Which names DID arrive? If this role's details are absent entirely but
  // another name's are present, the name on the test does not match the one
  // the details are saved under — that is the operator's actual problem.
  const arrivedRoles: string[] = []
  for (const key of visible) {
    let name = key.slice('AUTH_'.length)
    for (const suffix of SUFFIXES) {
      if (name.endsWith(suffix)) { name = name.slice(0, -suffix.length); break }
    }
    if (name && arrivedRoles.indexOf(name) === -1) arrivedRoles.push(name)
  }
  const thisRole = safe(role)
  if (arrivedRoles.indexOf(thisRole) === -1) {
    throw new Error(
      'This test signs in as "' + role + '", but no sign-in details are saved under that name. ' +
      'Details are saved under: ' + arrivedRoles.join(', ').toLowerCase() + '. ' +
      'Open Test Data and either use one of those names on this test, or add a sign-in for "' + role + '".'
    )
  }

  throw new Error(
    'This test signs in as "' + role + '", but the ' + list + ' ' + isAre +
    ' missing from the sign-in details saved under that name. ' +
    'Open Test Data, fill it in for "' + role + '", then run this again.'
  )
}

`

/** Where the hand-on helpers keep what one test hands on (ADR 0041): one
 * file per run, pass and Provides label, under the run folder. A heal
 * check pass has its own folder, so it never reads what the first pass
 * handed on; the first pass uses `HAND_ON_FIRST_PASS`. The label's colon
 * becomes a folder break, since Windows doesn't allow one in a file name.
 * A test's own copy of a chain keeps its values under
 * `_copies/<copy id>/` in the pass's folder, so it never reads the shared
 * run's, or another copy's. No label starts with an underscore, so that
 * folder can't be a label's.
 *
 * The helper source below spells the same layout out, because it is plain
 * text emitted into the run folder and can't import this; the helpers'
 * test checks the two agree. */
export const HAND_ON_FIRST_PASS = FIRST_PASS_NAME
/** The run id, copy id and pass rules (`runFolderNames.ts`), read by the
 * data route and by the hand-on file layout, so an id or pass the route
 * takes is one the layout can name. */
export { RUN_OR_COPY_ID, RUN_PASS_NAME }

/** The folder an own copy's handed-on values live under, inside a pass's. */
export const HAND_ON_COPIES_DIR = '_copies'

/** The file one label's handed-on values live in, for a run, pass and,
 * for an own copy, the copy's id, or null when the label, pass, run id or
 * copy id isn't one the helpers would write. The label rule is
 * `isValidStateId`; the pass rule is `RUN_PASS_NAME`; the run and copy
 * rule is `RUN_OR_COPY_ID`. */
export function handOnFile(runDir: string, runId: string, pass: string | undefined, stateId: string, copy?: string): string | null {
  const passName = pass || HAND_ON_FIRST_PASS
  if (!isValidStateId(stateId) || !RUN_PASS_NAME.test(passName) || !RUN_OR_COPY_ID.test(runId)) return null
  if (copy !== undefined && !RUN_OR_COPY_ID.test(copy)) return null
  const { entity, state } = parseStateId(stateId)
  const passDir = path.join(runOutputDir(runDir), '.artifacts', 'state', runId, passName)
  return path.join(copy !== undefined ? path.join(passDir, HAND_ON_COPIES_DIR, copy) : passDir, entity, `${state}.json`)
}

/** What was handed on for one label in a run and pass, and own copy when
 * one is named, or null when nothing was. Read by the run's data resolver,
 * which serves it to the tests that need it through `readData`. A file
 * that isn't a JSON object reads as nothing handed on. */
export function readHandedOnValues(runDir: string, runId: string, pass: string | undefined, stateId: string, copy?: string): Record<string, unknown> | null {
  const file = handOnFile(runDir, runId, pass, stateId, copy)
  if (!file) return null
  let raw: string
  try {
    // Test code wrote it: read through the checked reader, from the run's
    // output folder, never following a link.
    raw = readFileUnder(runOutputDir(runDir), file, PARSED_FILE_LIMIT_BYTES, 'utf8')
  } catch {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** Source for the auxiliary `fixture-output.ts` helper file, written
 * beside the specs. A prerequisite test reads a value the app made up off
 * the page, such as a new record's id, and hands it on with
 * `writeFixtureOutput(label, { key: value })`; the tests that need it read
 * it through `readData`, which the run's data resolver serves from this
 * file. There is no helper to read it back in a script: `readData` is the
 * one way a script reads data. Any test may hand values on (ADR 0041).
 *
 * Lives at `tests/fixture-output.ts` in the run directory, and
 * `ensureHelperImports` adds the import. */
export const FIXTURE_OUTPUT_HELPER_SOURCE = `/**
 * Auto-generated hand-on helper. DO NOT EDIT.
 *
 * A test hands on a value the app made up (a new record's id, a
 * confirmation number) with writeFixtureOutput, under its Provides
 * label. The tests that need it read it through readData. One file per
 * run, pass and label, so parallel runs and heal check passes never read
 * each other's values. A test's own copy of a chain keeps its own file.
 */
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { test as ptTest } from '@playwright/test'

/** The own copy of a chain this test runs in, from its Playwright
 * project's metadata, or undefined in the shared run. */
function copyOfThisTest(): string | undefined {
  try {
    const copy = ptTest.info().project?.metadata?.copy
    return typeof copy === 'string' && copy !== '' ? copy : undefined
  } catch {
    // Called outside a test: the shared run.
    return undefined
  }
}

/** Where one label's values live for this run and pass:
 *   .artifacts/state/<runId>/<pass>/<entity>/<state>.json
 * or, in a test's own copy of a chain:
 *   .artifacts/state/<runId>/<pass>/_copies/<copy id>/<entity>/<state>.json
 * The first pass is "first"; a heal check pass uses its own name. The
 * label's colon becomes a folder break, since Windows doesn't allow one
 * in a file name. The label, pass, run id and copy id are checked against
 * strict patterns, so none can point outside this folder. */
function handOnPath(stateId: string): string {
  const runId = process.env.OTTOTESTER_RUN_ID
  if (!runId) {
    throw new Error('Values can only be handed on inside an OttoTester run, and this one has no run id (OTTOTESTER_RUN_ID is not set).')
  }
  const label = /^([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)$/.exec(stateId)
  if (!label) {
    throw new Error(JSON.stringify(stateId) + ' is not a Provides label. Use the entity:state form, like employee:exists.')
  }
  const pass = process.env.OTTOTESTER_RUN_PASS || 'first'
  const copy = copyOfThisTest()
  if (!/^[A-Za-z0-9-]{1,32}$/.test(pass) || !/^[A-Za-z0-9-]{1,64}$/.test(runId) || (copy !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(copy))) {
    throw new Error('This run has a run id, pass name or copy that values can not be handed on under.')
  }
  // From the run folder the server names (OTTOTESTER_RUN_DIR), not from
  // where this runs: the browser tool runs tests in the output folder.
  const passDir = path.join(process.env.OTTOTESTER_RUN_DIR || '', 'out', '.artifacts', 'state', runId, pass)
  return path.join(copy !== undefined ? path.join(passDir, '_copies', copy) : passDir, label[1], label[2] + '.json')
}

async function readHandOnFile(filePath: string): Promise<Record<string, unknown> | null> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (e: any) {
    if (e && e.code === 'ENOENT') return null
    throw e
  }
  const parsed = JSON.parse(raw)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}

/** The write to each file still running in this process. A write waits for
 * the one before it, so two writes at once never read the file while the
 * other replaces it, and both sets of keys are kept. One test runs in one
 * process, so this covers every write a test makes. */
const pendingWrites = new Map<string, Promise<void>>()
let writeCount = 0

/** Hand on values under this test's Provides label, for the tests that
 * need them. Call it once the page shows the value:
 *
 *   await writeFixtureOutput('employee:exists', { employeeId: idText })
 *
 * A second call adds its keys to the ones already handed on, so a test
 * can hand values on one at a time. */
export async function writeFixtureOutput(stateId: string, values: Record<string, unknown>): Promise<void> {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('writeFixtureOutput needs the values to hand on as an object, like { employeeId: "123" }.')
  }
  const filePath = handOnPath(stateId)
  const before = pendingWrites.get(filePath) ?? Promise.resolve()
  const write = before.catch(() => undefined).then(async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    const merged = { ...((await readHandOnFile(filePath)) ?? {}), ...values }
    // Written to a side file of its own and moved into place, so a reader
    // never sees half a file.
    const tmp = filePath + '.' + process.pid + '.' + (++writeCount) + '.tmp'
    await fs.writeFile(tmp, JSON.stringify(merged, null, 2), 'utf8')
    await fs.rename(tmp, filePath)
  })
  pendingWrites.set(filePath, write)
  try {
    await write
  } finally {
    if (pendingWrites.get(filePath) === write) pendingWrites.delete(filePath)
  }
}
`

export { CLEANUP_TIME_LIMIT_MS }

/**
 * The cleanup helper every run writes beside the specs as
 * `tests/cleanup.ts`. A test that creates data nothing else uses removes
 * it after itself: `noteCreateAttempt` just before it submits each save,
 * with the exact name it typed, and `cleanUpAfterTest` in
 * `test.afterEach`, which looks each name up, removes it and looks again.
 *
 * What happened is kept in a small file for the test in the run folder,
 * written when a create is noted and again when the cleanup ends, so a run
 * that stops mid-cleanup still says which records may be left. Where that
 * file lives is `cleanupEvidenceFileSource`, pasted in, and the run reads
 * it with `parseCleanupEvidence`.
 *
 * Inside a run, only a test on the run's list (`cleanupListFile`, from
 * `testPlansCleanup`) cleans up. A saved script keeps the cleanup it was
 * written with, so a test that another test came to require since would
 * otherwise remove what that test needs.
 *
 * A test the list names for after the pass, one other tests need, notes
 * its creates as waiting and leaves them. Once the pass's tests are done,
 * the run runs a copy of its script with the test's own steps taken out
 * (`writePrerequisiteCleanupSpecs`), whose one test calls
 * `takeOverCleanup`: its cleanup hook then removes what the test noted, by
 * the names in its evidence files, and writes the outcomes back there.
 */
export const CLEANUP_HELPER_SOURCE = `/**
 * Auto-generated cleanup helper. DO NOT EDIT.
 *
 * A test that creates data removes it after itself. Just before it
 * submits a save, it calls noteCreateAttempt with the exact name it
 * typed. From then on its cleanup looks that name up, even when the
 * save's own success check fails, since the app may have kept it. In
 * test.afterEach it calls cleanUpAfterTest, which looks each name up,
 * removes it and looks again, each record within its own time limit. It
 * never throws, so the test keeps its result. A record the lookup can't
 * find is "not confirmed", since a search that missed it looks the same,
 * unless the test called noteRemoved after deleting it in its own steps.
 *
 * What happened is kept in a small file for this test in the run folder,
 * so a run that stops mid-cleanup still says which records may be left.
 *
 * Inside an OttoTester run, only a test the run lists cleans up. A test
 * whose data other tests need is listed for after the pass: it notes what
 * it made as waiting and leaves it, and once the pass's tests are done the
 * run runs its cleanup on its own, through takeOverCleanup. When the list
 * can't be read, the test notes what it made but removes nothing, so the
 * run still says it may be left.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test } from '@playwright/test'

/** How long the cleanup may spend on each record, on top of the test's own
 * time limit. */
const CLEANUP_TIME_LIMIT_MS = ${CLEANUP_TIME_LIMIT_MS}

${cleanupEvidenceFileSource(true)}

${cleanupListFileSource(true)}

type Ended = { outcome: string; reason?: string }
/** One noted record. "later": the test is one other tests need, so its
 * cleanup waits until the pass's tests are done. */
type Noted = { record: string; removedByTest?: boolean; later?: boolean } & Partial<Ended>
/** A test's evidence file as it is written. "removed": the names of
 * records this test deleted that a test it needs made. */
type Evidence = { testId: string; title: string; file?: string; records: Noted[]; removed?: string[] }

/** Every name each test noted, in order, until its cleanup runs. */
const noted = new Map<string, Noted[]>()
/** Names each test said it deleted that it didn't note itself: records a
 * test it needs made. */
const removedOthers = new Map<string, string[]>()
/** The evidence files a cleanup that took over another test's records
 * writes its outcomes back to, by the taking-over test's id. */
const takenOver = new Map<string, Array<{ file: string; evidence: Evidence }>>()

/** Whether this test may remove what it makes. Outside an OttoTester run,
 * right after it. Inside one, only if the run's list names it: right after
 * it, or after the pass for a test other tests need; "unknown" when the
 * list can't be read. */
function mayCleanUp(title: string): 'yes' | 'later' | 'no' | 'unknown' {
  if (!process.env.OTTOTESTER_RUN_ID) return 'yes'
  try {
    const file = cleanupListFile(path.join, process.env.OTTOTESTER_RUN_DIR || '', process.env)
    const list = (file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null) as { afterTest?: unknown; afterPass?: unknown } | null
    if (!list || !Array.isArray(list.afterTest) || !Array.isArray(list.afterPass)) return 'unknown'
    if (list.afterTest.includes(title)) return 'yes'
    return list.afterPass.includes(title) ? 'later' : 'no'
  } catch {
    return 'unknown'
  }
}

function writeEvidence(records: Noted[]): void {
  try {
    const info = test.info()
    const targets = takenOver.get(info.testId)
    if (targets) {
      // A cleanup that took over another test's records: the outcomes go
      // back into that test's own files, which the run reads.
      for (const t of targets) fs.writeFileSync(t.file, JSON.stringify(t.evidence))
      return
    }
    const file = cleanupEvidenceFile(path.join, process.env.OTTOTESTER_RUN_DIR || '', info.testId, process.env)
    if (!file) return
    const removed = removedOthers.get(info.testId)
    const evidence: Evidence = { testId: info.testId, title: info.title, file: info.file, records, ...(removed ? { removed } : {}) }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(evidence))
  } catch {
    // Best effort: a cleanup never changes the test's result.
  }
}

/** Call just before submitting a save that creates a record, with the
 * exact name this run typed for it. Call it again for each record the
 * test creates; every name is kept. */
export function noteCreateAttempt(record: string): void {
  let testId: string
  let title: string
  try {
    testId = test.info().testId
    title = test.info().title
  } catch {
    return
  }
  const may = mayCleanUp(title)
  // Not on the run's list: it doesn't clean up in this run.
  if (may === 'no') return
  const records = noted.get(testId) ?? []
  const name = String(record)
  // No list to check: never removed, and not confirmed. After the pass:
  // the tests that need it use it first.
  const ended: Partial<Ended> = may === 'unknown' ? { outcome: 'not-confirmed', reason: 'did-not-run' } : {}
  if (!records.some(r => r.record === name)) records.push({ record: name, ...ended, ...(may === 'later' ? { later: true } : {}) })
  noted.set(testId, records)
  writeEvidence(records)
}

/** Call right after the test's own steps delete a record, with its name:
 * one it noted, or one a test it needs made. Only then does a lookup that
 * can't find the record read as "already gone". */
export function noteRemoved(record: string): void {
  let testId: string
  try {
    testId = test.info().testId
  } catch {
    return
  }
  const name = String(record)
  const records = noted.get(testId) ?? []
  const r = records.find(n => n.record === name)
  if (r) {
    r.removedByTest = true
  } else {
    // A record a test it needs made: that test's cleanup runs after the
    // pass and reads this from the file.
    const removed = removedOthers.get(testId) ?? []
    if (!removed.includes(name)) removed.push(name)
    removedOthers.set(testId, removed)
  }
  writeEvidence(records)
}

/**
 * Only in the cleanup the run writes for a test other tests need, once the
 * pass's tests are done: take over every record the test called \`title\`
 * noted as waiting in this pass, from its evidence files (its own copies
 * of a chain included), for this test's cleanUpAfterTest to remove. A
 * record that already has an outcome is left alone, so nothing is removed
 * twice. A record another test said it deleted (noteRemoved) counts as
 * removed by the test.
 */
export function takeOverCleanup(title: string): void {
  let testId: string
  try {
    testId = test.info().testId
  } catch {
    return
  }
  const anyFile = cleanupEvidenceFile(path.join, process.env.OTTOTESTER_RUN_DIR || '', 'x', process.env)
  if (!anyFile) return
  const dir = path.dirname(anyFile)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  const files: Array<{ file: string; evidence: Evidence }> = []
  const removed = new Set<string>()
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue
    try {
      const file = path.join(dir, name)
      const evidence = JSON.parse(fs.readFileSync(file, 'utf8')) as Evidence
      if (!evidence || !Array.isArray(evidence.records)) continue
      for (const r of Array.isArray(evidence.removed) ? evidence.removed : []) removed.add(String(r))
      if (evidence.title === title) files.push({ file, evidence })
    } catch {
      // A file that can't be read takes no part.
    }
  }
  const records = files.flatMap(f => f.evidence.records.filter(r => r && r.later === true && r.outcome === undefined))
  for (const r of records) if (removed.has(r.record)) r.removedByTest = true
  takenOver.set(testId, files)
  noted.set(testId, records)
}

/** How to find and remove a record, as the plan's cleanup steps say. */
export interface CleanupSteps {
  /** Whether the record is in the app, looked up by its exact name. */
  exists: (record: string) => Promise<boolean>
  /** Remove the record. */
  remove: (record: string) => Promise<void>
}

/** In test.afterEach: remove every record this test noted, one at a time.
 * Looks each name up, removes it and looks again, each within its own
 * time limit. Writes how each ended to the test's evidence file and never
 * throws. */
export async function cleanUpAfterTest(steps: CleanupSteps): Promise<void> {
  let testId: string
  try {
    testId = test.info().testId
  } catch {
    return
  }
  const records = noted.get(testId) ?? []
  noted.delete(testId)
  // Nothing noted: the test never tried to create anything.
  if (records.length === 0) return
  // Only what has no outcome yet: a record noted when the run's list
  // couldn't be read is never removed. One that waits for the pass's tests
  // is removed only by the cleanup that took it over.
  const toClean = records.filter(r => r.outcome === undefined && (!r.later || takenOver.has(testId)))
  if (toClean.length === 0) return
  try {
    test.info().setTimeout(test.info().timeout + CLEANUP_TIME_LIMIT_MS * toClean.length)
  } catch {
    // Keep the test's own limit.
  }
  const cleanOne = async (record: string, removedByTest: boolean, outOfTime: () => boolean): Promise<Ended> => {
    let found: boolean
    try {
      found = Boolean(await steps.exists(record))
    } catch {
      return { outcome: 'not-confirmed', reason: 'lookup-failed' }
    }
    if (outOfTime()) return { outcome: 'not-confirmed', reason: 'timed-out' }
    // Not found: gone only if the test said it removed it. Otherwise the
    // search may simply have missed it.
    if (!found) return removedByTest ? { outcome: 'already-gone' } : { outcome: 'not-confirmed', reason: 'not-found' }
    try {
      await steps.remove(record)
    } catch {
      return { outcome: 'not-confirmed', reason: 'error' }
    }
    if (outOfTime()) return { outcome: 'not-confirmed', reason: 'timed-out' }
    let stillThere: boolean
    try {
      stillThere = Boolean(await steps.exists(record))
    } catch {
      return { outcome: 'not-confirmed', reason: 'lookup-failed' }
    }
    return stillThere ? { outcome: 'not-confirmed', reason: 'still-there' } : { outcome: 'cleaned-up' }
  }
  // The steps of the record before, which may still be under way after
  // its time ran out: a step can't be stopped. The next record waits for
  // them, on its own time, so two records never act on the page at once.
  let before: Promise<void> = Promise.resolve()
  for (const r of toClean) {
    let timer: ReturnType<typeof setTimeout> | undefined
    // Once this record's time is up, it takes no further step: a lookup
    // still running then must not go on to remove it while the next record
    // or the next test runs.
    let outOfTime = false
    const timedOut = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        outOfTime = true
        resolve()
      }, CLEANUP_TIME_LIMIT_MS)
    })
    const waitFor = before
    const cleaning = (async () => {
      await waitFor
      if (outOfTime) return
      const ended = await cleanOne(r.record, r.removedByTest === true, () => outOfTime)
      // Kept only when the time hadn't run out first, so a late step can
      // never overwrite "timed out" with something gentler.
      if (!outOfTime) Object.assign(r, ended)
    })().catch(() => {
      // A late step's failure changes nothing: the record already reads
      // "timed out".
    })
    await Promise.race([cleaning, timedOut])
    if (timer) clearTimeout(timer)
    if (r.outcome === undefined) Object.assign(r, { outcome: 'not-confirmed', reason: 'timed-out' })
    before = cleaning
  }
  writeEvidence(records)
}

`

/** Source for the auxiliary `shared-set.ts` helper file emitted
 * alongside test specs that read fresh values from pool-mode shared
 * data sets.
 *
 * The generator emits `await claimRow('<setId>', '<column>')` in spec
 * code for fields bound (via `FieldPoolSource`) to a pool-mode source.
 * At run time, the spec calls back into the OttoTester backend over
 * HTTP using a per-run bearer token (env: `OTTOTESTER_RUN_TOKEN`,
 * `OTTOTESTER_RUN_ID`, `OTTOTESTER_BACKEND_URL`) to atomically claim
 * one row from the set and return the column value.
 *
 * Caching: claims are scoped to the current test invocation
 * (`test.info().testId`). The FIRST `claimRow(setId, ...)` call within
 * a test claims one row; subsequent calls in the same test reuse the
 * claimed row's column values. Two distinct tests claim two distinct
 * rows. The cache lives in the worker process; entries are not
 * actively pruned (Playwright workers restart often enough that the
 * growth is bounded for v1 — a future improvement is to wire
 * `afterEach` cleanup if memory matters).
 *
 * Emitted to `tests/shared-set.ts` in the run directory; the spec
 * imports via a relative path. Single-source-of-truth alongside
 * `tests/totp.ts` and `tests/fixture-output.ts`. */

/** The environment variable naming which Playwright pass of a run is
 * asking for data. The heal loop sets it on its check pass; `readData`
 * below sends it to the data route, so the check gets its own "new value
 * each run" values. Unset on the first pass. The helper source spells the
 * same name out, since it is plain text; its test reads it through this. */
export const RUN_PASS_ENV = 'OTTOTESTER_RUN_PASS'


export const SHARED_SET_HELPER_SOURCE = `/**
 * Auto-generated shared-data-set runtime helpers. DO NOT EDIT.
 *
 * For each field bound (via the Test Data UI or planner auto-detect)
 * to a pool-mode shared data set, the generator emits
 * \`await claimRow('<setId>', '<column>')\` in place of a literal value.
 * At run time, this helper calls back into the OttoTester backend to
 * claim one row atomically (Mongo-side per-document atomicity prevents
 * two parallel workers from claiming the same row) and returns the
 * requested column's value.
 */
import { test as ptTest } from '@playwright/test'

/** Thrown when the shared data set has no rows left to claim. The
 * message names the set + the remedy so a Playwright failure trace
 * tells the user exactly what to do. */
export class SharedSetExhaustedError extends Error {
  constructor(setId: string, detail: string) {
    super(
      'Shared data set \\'' + setId + '\\' has no rows left to claim. ' +
      'Add more rows via the Test Data UI, or switch the binding to ' +
      'static mode if the same value can be reused across runs. ' +
      'Backend detail: ' + detail,
    )
    this.name = 'SharedSetExhaustedError'
  }
}

/** Thrown when the runtime env is missing one of the three vars the
 * orchestrator should have set on the Playwright subprocess. Surfaces
 * as a clear "this is an orchestrator wiring problem" message instead
 * of a confusing fetch failure. */
export class SharedSetRuntimeEnvError extends Error {
  constructor(missing: string[]) {
    super(
      'shared-set runtime: missing env var(s) ' + missing.join(', ') + '. ' +
      'The orchestrator should have set these for the test subprocess. ' +
      'If you are running specs directly (outside the orchestrator), set ' +
      'OTTOTESTER_BACKEND_URL, OTTOTESTER_RUN_ID, and OTTOTESTER_RUN_TOKEN ' +
      'before invoking Playwright.',
    )
    this.name = 'SharedSetRuntimeEnvError'
  }
}

interface ClaimedRow {
  rowId: string
  values: Record<string, string>
}

/** Per-test claim cache. Outer key is Playwright's stable testId for
 * the current test invocation; inner key is the shared data set's id.
 * One row per (test, set) — multiple column reads from the same set
 * within one test all see the same row's values. */
const claimsByTest = new Map<string, Map<string, ClaimedRow>>()

function requireEnv(): { backendUrl: string; runId: string; token: string } {
  const backendUrl = process.env.OTTOTESTER_BACKEND_URL
  const runId = process.env.OTTOTESTER_RUN_ID
  const token = process.env.OTTOTESTER_RUN_TOKEN
  const missing: string[] = []
  if (!backendUrl) missing.push('OTTOTESTER_BACKEND_URL')
  if (!runId) missing.push('OTTOTESTER_RUN_ID')
  if (!token) missing.push('OTTOTESTER_RUN_TOKEN')
  if (missing.length > 0) throw new SharedSetRuntimeEnvError(missing)
  // Type assertion: we just checked all three are defined.
  return { backendUrl: backendUrl as string, runId: runId as string, token: token as string }
}

async function fetchClaim(setId: string): Promise<ClaimedRow> {
  const { backendUrl, runId, token } = requireEnv()
  const url = backendUrl.replace(/\\/+$/, '') +
    '/api/runtime/runs/' + encodeURIComponent(runId) +
    '/sharedSets/' + encodeURIComponent(setId) + '/claim'

  // Best-effort identity for the backend's claim record. The Slice 5E
  // backend stamps these on the row for diagnostics — they don't
  // affect correctness. Playwright's testId is unique per invocation;
  // workerIndex disambiguates parallel workers.
  const info = ptTest.info()
  const body = JSON.stringify({
    workerId: 'worker-' + info.workerIndex,
    testCaseId: info.testId,
  })

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body,
  })

  if (res.status === 409) {
    // Pool exhausted. Surface the backend's detail as the cause text;
    // SharedSetExhaustedError's constructor formats the user-facing
    // message with the remedy.
    let detail = ''
    try {
      const j = (await res.json()) as { message?: string }
      detail = j.message ?? ''
    } catch { /* body wasn't JSON; fall through with empty detail */ }
    throw new SharedSetExhaustedError(setId, detail)
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(
      'claimRow: backend returned ' + res.status + ' for set ' + setId +
      '. Body: ' + text,
    )
  }

  const json = (await res.json()) as { rowId?: string; values?: Record<string, string> }
  if (!json.rowId || !json.values) {
    throw new Error('claimRow: backend response missing rowId or values')
  }
  return { rowId: json.rowId, values: json.values }
}

/** Claim one row from a pool-mode shared data set and return the
 * requested column's value. The first call within a test triggers
 * the backend round-trip; subsequent calls for the same setId reuse
 * the claimed row's values (so \`email\` and \`password\` reads from
 * the same set return values belonging to the SAME row — i.e. the
 * same identity). Two distinct tests get two distinct rows.
 *
 * Throws \`SharedSetExhaustedError\` when the pool has no available
 * rows. Throws \`SharedSetRuntimeEnvError\` when the subprocess env
 * is missing required vars. */
export async function claimRow(setId: string, columnName: string): Promise<string> {
  const info = ptTest.info()
  const testKey = info.testId
  let claims = claimsByTest.get(testKey)
  if (!claims) {
    claims = new Map()
    claimsByTest.set(testKey, claims)
  }
  let claim = claims.get(setId)
  if (!claim) {
    claim = await fetchClaim(setId)
    claims.set(setId, claim)
  }
  const value = claim.values[columnName]
  if (value === undefined) {
    throw new Error(
      'claimRow: column \\'' + columnName + '\\' not present on claimed row ' +
      claim.rowId + ' of shared set \\'' + setId + '\\'. ' +
      'Columns on this row: ' + Object.keys(claim.values).join(', ') + '. ' +
      'Check the binding configuration in the Test Data UI.',
    )
  }
  return value
}

/** Per-test expected-values cache. Outer key is Playwright's stable
 * testId; inner key is the expected-values set's id. One read per
 * (test, set); multiple value reads from the same set within a
 * single test reuse the cached fetch.
 *
 * See \`claimsByTest\` for the parallel pool-mode cache; the two
 * caches are separate so a future per-test cleanup hook can prune
 * them independently. */
const expectedValuesByTest = new Map<string, Map<string, Record<string, string>>>()

async function fetchExpectedValues(setId: string): Promise<Record<string, string>> {
  const { backendUrl, runId, token } = requireEnv()
  const url = backendUrl.replace(/\\/+$/, '') +
    '/api/runtime/runs/' + encodeURIComponent(runId) +
    '/sharedSets/' + encodeURIComponent(setId) + '/expectedValues'

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'Authorization': 'Bearer ' + token,
    },
  })

  if (res.status === 404) {
    let detail = ''
    try {
      const j = (await res.json()) as { message?: string }
      detail = j.message ?? ''
    } catch { /* body wasn't JSON */ }
    throw new Error(
      'readExpectedValues: shared set \\'' + setId + '\\' is not in expected-values mode, ' +
      'or does not exist on this variant. Backend detail: ' + detail + '. ' +
      'Check the Test Data UI — the set must be created with mode \\'expected-values\\'.',
    )
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(
      'readExpectedValues: backend returned ' + res.status + ' for set ' + setId +
      '. Body: ' + text,
    )
  }

  const json = (await res.json()) as { values?: Record<string, string> }
  if (!json.values || typeof json.values !== 'object') {
    throw new Error('readExpectedValues: backend response missing values map')
  }
  return json.values
}

/** Read the named entries of an expected-values-mode shared data set
 * as a flat \`Record<name, value>\` map. The generator emits this
 * call when it parameterized an assertion against a semantic name;
 * use it like:
 *
 *   const expected = await readExpectedValues('<setId>')
 *   await expect(page.getByRole('heading')).toHaveText(expected.dashboardHeading)
 *
 * Per-test cached: the first call within a test triggers the
 * backend round-trip; subsequent calls within the same test return
 * the cached map. No row-claim machinery — the read is idempotent
 * and the entries are operator-edited out-of-band of runs. */
export async function readExpectedValues(setId: string): Promise<Record<string, string>> {
  const info = ptTest.info()
  const testKey = info.testId
  let bySet = expectedValuesByTest.get(testKey)
  if (!bySet) {
    bySet = new Map()
    expectedValuesByTest.set(testKey, bySet)
  }
  let values = bySet.get(setId)
  if (!values) {
    values = await fetchExpectedValues(setId)
    bySet.set(setId, values)
  }
  return values
}

/** Per-test inputs cache. Outer key is Playwright's stable
 * testId; inner key is the inputs set's id. One read per (test,
 * set); multiple value reads from the same set within a single
 * test reuse the cached fetch.
 *
 * Sibling to \`expectedValuesByTest\` — the two caches are separate
 * so a future per-test cleanup hook can prune them independently. */
const inputsByTest = new Map<string, Map<string, Record<string, string>>>()

async function fetchInputs(setId: string): Promise<Record<string, string>> {
  const { backendUrl, runId, token } = requireEnv()
  const url = backendUrl.replace(/\\/+$/, '') +
    '/api/runtime/runs/' + encodeURIComponent(runId) +
    '/sharedSets/' + encodeURIComponent(setId) + '/inputs'

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'Authorization': 'Bearer ' + token,
    },
  })

  if (res.status === 404) {
    let detail = ''
    try {
      const j = (await res.json()) as { message?: string }
      detail = j.message ?? ''
    } catch { /* body wasn't JSON */ }
    throw new Error(
      'readInputs: shared set \\'' + setId + '\\' is not in inputs mode, ' +
      'or does not exist on this variant. Backend detail: ' + detail + '. ' +
      'Check the Test Data UI — the set must be created with mode \\'inputs\\'.',
    )
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(
      'readInputs: backend returned ' + res.status + ' for set ' + setId +
      '. Body: ' + text,
    )
  }

  const json = (await res.json()) as { values?: Record<string, string> }
  if (!json.values || typeof json.values !== 'object') {
    throw new Error('readInputs: backend response missing values map')
  }
  return json.values
}

/** Read the named entries of an inputs-mode shared data set as a
 * flat \`Record<name, value>\` map. The generator emits this call
 * when it parameterized a form-fill call against a semantic name;
 * use it like:
 *
 *   const inputs = await readInputs('<setId>')
 *   await page.getByLabel('Search').fill(inputs.searchKeyword)
 *
 * Per-test cached: the first call within a test triggers the
 * backend round-trip; subsequent calls within the same test return
 * the cached map. No row-claim machinery — the read is idempotent
 * and the entries are operator-edited out-of-band of runs.
 *
 * Sibling to \`readExpectedValues\` — inputs (values the test
 * enters) vs expected-values (values the test asserts against).
 * The two helpers share runtime conventions but back different
 * routes and different per-test caches. */
export async function readInputs(setId: string): Promise<Record<string, string>> {
  const info = ptTest.info()
  const testKey = info.testId
  let bySet = inputsByTest.get(testKey)
  if (!bySet) {
    bySet = new Map()
    inputsByTest.set(testKey, bySet)
  }
  let values = bySet.get(setId)
  if (!values) {
    values = await fetchInputs(setId)
    bySet.set(setId, values)
  }
  return values
}

/** Runtime shape of a materialized file-cell column. A file
 * column on the row surfaces here, with \`path\` pointing at the file
 * the backend wrote into this run's worktree. Pass \`.path\` to
 * Playwright's \`setInputFiles\`; the path is run-scoped, so never cache
 * or hardcode it across runs. */
export interface FileCellRuntime {
  path: string
  originalName: string
  mimeType: string
  size: number
  sha256: string
}

/** Per-test data cache. Outer key is Playwright's
 * stable testId; inner key is the OttoTester testCaseId. The FIRST
 * \`readData('<testCaseId>')\` call within a test triggers the backend
 * round-trip — which, for a single-use set, atomically claims one row
 * — and subsequent calls in the same test reuse the resolved row, so
 * every \`data.<column>\` read within a test sees the SAME row.
 *
 * Value type is \`any\`: the row is a dynamic, operator-shaped map, so a
 * text column reads as a string (\`.fill(data.col)\`) and a file column
 * reads as a \`FileCellRuntime\` (\`data.col.path\`) — a static union would
 * break one or the other under the generated-spec typecheck gate. */
const dataByTest = new Map<string, Map<string, Record<string, any>>>()

/** Read this test's resolved Test Data row as a flat
 * \`Record<column, value>\`. The generator inlines the test's OWN
 * stable OttoTester testCaseId — the test identifying ITSELF; this is
 * NOT a data-set id and NOT Playwright's \`test.info().testId\`. Use it:
 *
 *   const data = await readData('<testCaseId>')
 *   await page.getByLabel('Org').fill(data.organizationName)
 *   await expect(conf).toHaveText(data.confirmationNumber)
 *
 * Single-use sets: the first call claims the next Ready row (atomic,
 * server-side). Reusable sets: returns the first row. An all-rows run
 * pins a specific row via \`OTTOTESTER_DATA_ROW_INDEX\` (set by the
 * orchestrator, one value per iteration). A heal check pass sends its
 * name from \`OTTOTESTER_RUN_PASS\`, so it gets its own fresh values. A
 * test in its own copy of a chain sends the copy its project names. A
 * fixture / no-data test resolves to an empty map rather than throwing.
 *
 * File columns come back as \`FileCellRuntime\` objects, so
 * \`data.<fileColumn>\` is \`{ path, originalName, mimeType, size, sha256 }\`
 * — pass \`data.<fileColumn>.path\` to \`setInputFiles\`. Text columns stay
 * plain strings. */
export async function readData(
  testCaseId: string,
): Promise<Record<string, any>> {
  const info = ptTest.info()
  const testKey = info.testId
  let byTestCase = dataByTest.get(testKey)
  if (!byTestCase) {
    byTestCase = new Map()
    dataByTest.set(testKey, byTestCase)
  }
  const cached = byTestCase.get(testCaseId)
  if (cached) return cached

  const { backendUrl, runId, token } = requireEnv()
  let url = backendUrl.replace(/\\/+$/, '') +
    '/api/runtime/runs/' + encodeURIComponent(runId) +
    '/data?testCaseId=' + encodeURIComponent(testCaseId)
  // An all-rows run pins this iteration's row; a normal run leaves it
  // unset and the backend claims (single-use) or returns (reusable) one.
  const rowIndex = process.env.OTTOTESTER_DATA_ROW_INDEX
  if (rowIndex !== undefined && rowIndex !== '') {
    url += '&rowIndex=' + encodeURIComponent(rowIndex)
  }
  // A heal check pass names itself, so its "new value each run" values
  // are its own and do not collide with what the first pass created.
  // The first pass leaves it unset and keeps the run's usual values.
  const pass = process.env.OTTOTESTER_RUN_PASS
  if (pass !== undefined && pass !== '') {
    url += '&pass=' + encodeURIComponent(pass)
  }
  // A test in its own copy of a chain (its project names the copy) gets
  // that copy's values. The shared run sends nothing, as before.
  const copy = info.project?.metadata?.copy
  if (typeof copy === 'string' && copy !== '') {
    url += '&copy=' + encodeURIComponent(copy)
  }

  const res = await fetch(url, {
    method: 'GET',
    headers: { 'Authorization': 'Bearer ' + token },
  })
  if (!res.ok) {
    let detail = ''
    try {
      const j = (await res.json()) as { message?: string }
      detail = j.message ?? ''
    } catch { /* body wasn't JSON */ }
    throw new Error(
      'readData: could not resolve Test Data for test \\'' + testCaseId + '\\' ' +
      '(backend returned ' + res.status + '). ' + detail,
    )
  }
  const json = (await res.json()) as {
    values?: Record<string, string>
    files?: Record<string, FileCellRuntime>
    noTestData?: boolean
  }
  // Fixture / no-data test → empty map. The generator shouldn't emit
  // readData for those, but tolerate it rather than throw.
  const values = json.noTestData ? {} : json.values
  if (!values || typeof values !== 'object') {
    throw new Error('readData: backend response missing values map')
  }
  // File columns merge in as FileCellRuntime objects alongside
  // the string cells — data.<fileColumn> is then { path, ... }. Object
  // spread (not Object.assign) so an operator-named \`__proto__\` column
  // lands as a plain own key instead of polluting the prototype.
  const merged: Record<string, any> =
    json.files ? { ...values, ...json.files } : { ...values }
  byTestCase.set(testCaseId, merged)
  return merged
}
`

/** The setting that holds the address a run opens (`runAppAddress`), read
 * by `appUrl` in `tests/app.ts`. Set on every Playwright process a run
 * starts, the agents' browser included. */
export const APP_URL_ENV = 'OTTOTESTER_APP_URL'

/**
 * `tests/app.ts`: `appUrl`, the one way a saved test names a page of the
 * app, and `expectUrl`, the one way it checks a parameter of the page's
 * address. A test says `page.goto(appUrl('/login'))` and the run supplies the
 * address through `OTTOTESTER_APP_URL`, so the same test opens the same
 * page on the variant's address or on a CI deployment's.
 *
 * The join repeats `joinAppAddress` in `domain/testCases/appAddress.ts`,
 * because a test process cannot import server code: the address without
 * its trailing slash, then the path, so the address's own path is kept.
 * On an address that is a page, such as `/web/form.html`, a lone `/` is
 * the page itself, with the same two patterns as the server (`PAGE_PATH`
 * and `LONE_SLASH` there). The two must agree, and a test checks they do.
 *
 * Given a regex, `appUrl` is that regex under the run's address, so a check
 * on a part of the address can say it must be this app's without holding
 * one environment's: a `^` stays first, then the address as plain text,
 * then the rest as one group. What `relativizeAppAddresses` turns a regex
 * with the app's address into.
 *
 * `expectUrl` is shared code, not a function the generator writes each
 * time, for three reasons. What a script asks of an address can be read by
 * name, so a heal that takes a part out is seen; a function handed to
 * `toHaveURL` can't be read. Its failure says which part was wrong, where
 * Playwright's says "Expected: predicate to succeed". And everything it is
 * asked holds for one address: checked one after the other,
 * `/search?query=wrong` followed by `/other?query=laptops` passes a check
 * on the page and a check on the parameter.
 *
 * It waits with `toHaveURL`, so it waits as long as the run's other checks.
 * Given a function, `toHaveURL` also waits for the page to finish loading,
 * and gives up when any navigation is aborted (a download, a 204 answer).
 * Neither says the address is wrong, so the helper looks at the address
 * itself and waits out the rest of its time.
 *
 * Written by the same two writers as `tests/numbers.ts`;
 * `ensureHelperImports` adds the import. No backticks inside, since this
 * whole source is itself a template literal; its only holes fill in the
 * setting's name.
 */
export const APP_URL_HELPER_SOURCE = `/**
 * Auto-generated. DO NOT EDIT.
 *
 * appUrl opens a page of the app under the address this run uses:
 * appUrl('/login') on https://example.com/app/ is
 * https://example.com/app/login. When the address is a single page, such
 * as https://example.com/form.html, appUrl('/') is that page. Given a
 * pattern, it is that pattern under the address: appUrl(/^\\/search$/).
 * OttoTester sets OTTOTESTER_APP_URL on every run. To run these tests
 * yourself, set it to the app's address.
 *
 * expectUrl checks the address the page is at: its parameters, a part of
 * it, or the whole of it. Everything asked for must hold for one address.
 */
import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'

/** A page of the app, by its path, under the run's address; or a pattern
 * under it. */
export function appUrl(path: string): string
export function appUrl(path: RegExp): RegExp
export function appUrl(path: string | RegExp): string | RegExp {
  const address = (process.env.${APP_URL_ENV} || '').trim()
  if (!address) {
    throw new Error('${APP_URL_ENV} is not set. Set it to the address of the app these tests should open, such as https://example.com/app/.')
  }
  let base: URL
  try {
    base = new URL(address)
  } catch {
    throw new Error('${APP_URL_ENV} is not a web address: ' + address)
  }
  const root = base.origin + base.pathname.replace(/\\/+$/, '')
  if (path instanceof RegExp) {
    const start = path.source.startsWith('^') ? '^' : ''
    const plain = root.replace(/[.*+?^\${}()|[\\]\\\\/]/g, '\\\\$&')
    return new RegExp(start + plain + '(?:' + path.source.slice(start.length) + ')', path.flags)
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return path
  // On a page, such as /web/form.html, a lone / is the page itself.
  const isPage = /\\.[a-z]+$/i.test(base.pathname)
  const own = isPage && /^\\/(?=$|[?#])/.test(path) ? path.slice(1) : path
  const rest = own === '' || /^[/?#]/.test(own) ? own : '/' + own
  return root + rest
}

/** What the page's address must be. Give at least one. */
export interface UrlCheck {
  /** A part of the address. */
  matches?: RegExp
  /** The whole address, such as appUrl('/search'). With params, the address
   * has those parameters and no others. */
  exactly?: string
  /** Parameters by name, each with the exact value it must have, as plain
   * text: 'desk lamp' is both desk+lamp and desk%20lamp in an address. */
  params?: Record<string, string>
}

type Pair = [name: string, value: string]
interface Problem { what: string; expected: string; received: string }

/** An address in parts that can be compared. A hash-routed app, such as
 * /#/search?query=lamp, keeps its parameters after the ? in the hash. */
function addressParts(url: URL) {
  const cut = url.hash.indexOf('?')
  return {
    origin: url.origin,
    path: url.pathname.split('/').map(decoded),
    query: [...url.searchParams] as Pair[],
    hash: decoded(cut < 0 ? url.hash : url.hash.slice(0, cut)),
    hashQuery: (cut < 0 ? [] : [...new URLSearchParams(url.hash.slice(cut + 1))]) as Pair[],
  }
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** pairs with each of params set: in place where the name is there, else
 * at the end. */
function withParams(pairs: Pair[], params: Pair[]): Pair[] {
  const out = pairs.map(([name, value]): Pair => [name, params.find(p => p[0] === name)?.[1] ?? value])
  for (const p of params) if (!pairs.some(([name]) => name === p[0])) out.push(p)
  return out
}

/** Whether a hash is a page of a hash-routed app: #/search or #!/search. */
const isRoute = (hash: string) => /^#!?\\//.test(hash)

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Each part of the check that does not hold for this address. */
function urlProblems(address: string, check: UrlCheck): Problem[] {
  const now = addressParts(new URL(address))
  const params = Object.entries(check.params ?? {})
  const problems: Problem[] = []
  for (const [name, value] of params) {
    // The first value of a repeated parameter, as the browser's get reads it.
    // On a page whose hash is a route, its own parameters come first.
    const found = (isRoute(now.hash) ? [...now.hashQuery, ...now.query] : now.query).find(p => p[0] === name)
    if (found?.[1] === value) continue
    problems.push({
      what: 'URL parameter "' + name + '"',
      expected: JSON.stringify(value),
      received: found ? JSON.stringify(found[1]) : 'no parameter of this name',
    })
  }
  if (check.exactly !== undefined) {
    const whole = new URL(check.exactly)
    const want = addressParts(whole)
    // A hash that is a route takes the parameters.
    if (isRoute(want.hash)) want.hashQuery = withParams(want.hashQuery, params)
    else want.query = withParams(want.query, params)
    // A wrong value is named above, so it alone is not named again here.
    const unnamed = (pairs: Pair[]) => pairs.map(([name, value]) => (params.some(p => p[0] === name) ? [name] : [name, value]))
    const rest = (a: typeof now) => ({ ...a, query: unnamed(a.query), hashQuery: unnamed(a.hashQuery) })
    if (!same(want, now) && (problems.length === 0 || !same(rest(want), rest(now)))) {
      const query = (pairs: Pair[]) => (pairs.length > 0 ? '?' + new URLSearchParams(pairs).toString() : '')
      problems.push({
        what: 'URL',
        expected: JSON.stringify(whole.origin + whole.pathname + query(want.query) + whole.hash.replace(/\\?.*$/, '') + query(want.hashQuery)),
        received: JSON.stringify(address),
      })
    }
  }
  if (check.matches !== undefined) {
    // Without g and y, which make a RegExp start where its last test ended.
    const part = new RegExp(check.matches.source, check.matches.flags.replace(/[gy]/g, ''))
    if (!part.test(address)) problems.push({ what: 'URL', expected: String(check.matches), received: JSON.stringify(address) })
  }
  return problems
}

/** Check the address the page is at. Waits until every part holds, as long
 * as the run's other checks do or as long as the timeout given. */
export async function expectUrl(page: Page, check: UrlCheck, options: { timeout?: number } = {}): Promise<void> {
  // Taken before any wait, so a failure points at the test's own line.
  const from = new Error()
  Error.captureStackTrace(from, expectUrl)
  const failure = (message: string): Error => {
    const error = new Error(message)
    error.stack = 'Error: ' + message + '\\n' + (from.stack ?? '').split('\\n').slice(1).join('\\n')
    return error
  }

  const params: Record<string, string> = {}
  for (const [name, value] of Object.entries<unknown>(check.params ?? {})) {
    if (value === undefined || value === null) {
      throw failure('expectUrl was given no value for the URL parameter "' + name + '". Its Test Data value is missing.')
    }
    params[name] = String(value)
  }
  if (check.matches === undefined && check.exactly === undefined && Object.keys(params).length === 0) {
    throw failure('expectUrl was given nothing to check. Give it params, matches or exactly.')
  }
  if (check.exactly !== undefined && !/^[a-z][a-z0-9+.-]*:/i.test(check.exactly)) {
    throw failure('expectUrl was given "' + check.exactly + '" as the whole address. Give it a full address, by calling appUrl with the path.')
  }
  const wanted: UrlCheck = { ...check, params }

  const started = Date.now()
  let limit = options.timeout
  for (;;) {
    const left = limit ? Math.max(1, limit - (Date.now() - started)) : limit
    try {
      await expect(page).toHaveURL(url => urlProblems(url.href, wanted).length === 0, left === undefined ? {} : { timeout: left })
      return
    } catch (err) {
      const result = (err as { matcherResult?: { timeout?: number } } | undefined)?.matcherResult
      if (!result || page.isClosed()) throw err
      const address = page.url()
      const problems = urlProblems(address, wanted)
      if (problems.length === 0) return
      limit ??= result.timeout
      // An aborted navigation ended the wait early. A limit of 0 is none.
      if (limit === 0 || (limit !== undefined && limit - (Date.now() - started) > 50)) {
        await new Promise(resolve => setTimeout(resolve, 50))
        continue
      }
      throw failure([
        'The URL is not what the test expects.',
        ...problems.flatMap(p => ['', p.what, 'Expected: ' + p.expected, 'Received: ' + p.received]),
        '',
        'Address: ' + JSON.stringify(address),
      ].join('\\n'))
    }
  }
}
`

/** Source for the `numbers.ts` helper emitted beside generated specs, for
 * the plan's number checks (`number_saved` / `number_compare`).
 *
 * Why shared code and not code the generator writes each time: reading
 * "1,234 results" as 1234, failing in plain words when there is no
 * number, matching saved names regardless of capitals, and retrying a
 * comparison while the page settles are each easy to get subtly wrong,
 * and a test that compares the wrong number passes silently. One copy,
 * tested here, keeps every generated test on the same rules the plan was
 * checked against (`savedNumberKey` in `mcpStep.ts`).
 *
 * Lives at `tests/numbers.ts` in the run directory, written by the same
 * two writers as `tests/shared-set.ts`; `ensureHelperImports` adds the
 * import with the right relative path. No backticks or template holes
 * inside: this whole source is itself a template literal. */
export const NUMBER_HELPER_SOURCE = `/**
 * Auto-generated number-check runtime helpers. DO NOT EDIT.
 *
 * readNumber reads a number from the page, savedNumbers keeps numbers a
 * test saved under a name, and expectNumber compares a number read now
 * with a saved or fixed one, retrying while the page settles.
 *
 * Each save and each comparison also shows as a step named with its
 * numbers, so a passing run's report and trace say what was compared.
 * Without the steps, the numbers appear only in a failure message.
 */
import { test } from '@playwright/test'
import type { Locator } from '@playwright/test'

export type NumberMeasure = 'shown' | 'elements'
export type NumberCompareOp = 'greater_than' | 'less_than' | 'equals' | 'not_equals'

/** 4945562 as "4,945,562", with every digit of the number written out,
 * so a title never shows a number other than the one compared. Starts
 * from the shortest form that reads back as the same number, which
 * JavaScript writes as "1e-21" for very small or large numbers, and
 * writes that out in full: a fixed limit on decimal places would still
 * show 1e-21 as 0. */
function shown(n: number): string {
  if (!Number.isFinite(n)) return String(n)
  const shortest = String(Math.abs(n))
  const parts = shortest.match(/^(\\d+)(?:\\.(\\d+))?(?:e([+-]\\d+))?$/)
  if (!parts) return String(n)
  const whole = parts[1]
  const fraction = parts[2] ?? ''
  const digits = whole + fraction
  // Where the decimal point falls in digits once the exponent is applied.
  const point = whole.length + Number(parts[3] ?? 0)
  let text: string
  if (point <= 0) text = '0.' + '0'.repeat(-point) + digits
  else if (point >= digits.length) text = digits + '0'.repeat(point - digits.length)
  else text = digits.slice(0, point) + '.' + digits.slice(point)
  const [intPart, decimals] = text.split('.')
  const grouped = intPart.replace(/\\B(?=(\\d{3})+$)/g, ',')
  return (n < 0 ? '-' : '') + grouped + (decimals ? '.' + decimals : '')
}

/** Add a step titled with what happened, failed when failure is given.
 * Outside a Playwright test (the helper's own unit tests) there is no
 * step list, so it does nothing. */
export async function showStep(title: string, failure?: unknown): Promise<void> {
  try {
    test.info()
  } catch {
    return
  }
  await test.step(title, async () => {
    if (failure !== undefined) throw failure
  })
}

/** Every number written in a piece of text, in order. "1,234" is one
 * number and a decimal part is kept. A minus sign counts only when no
 * letter or digit is right before it, so "1-25" is 1 and 25, not -25,
 * and digits inside a word ("v2", "A10") are not read. The minus sign
 * "\\u2212" some apps print counts as a minus too. */
export function numbersIn(text: string): number[] {
  const found = text.match(/(?<![\\w.])[-\\u2212]?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|(?<![\\w.])[-\\u2212]?\\d+(?:\\.\\d+)?/g) ?? []
  return found.map(n => Number(n.replace(/,/g, '').replace('\\u2212', '-')))
}

/** How many elements the target matches, without a table's header rows.
 * A header row is there when the table lists nothing, so counting it would
 * let a check for results pass with none. It is a row in a thead, or one
 * whose cells are all column headers. */
function countOf(target: Locator): Promise<number> {
  return target.evaluateAll(elements => {
    const isHeaderCell = (cell: Element): boolean => {
      const role = cell.getAttribute('role')
      return role ? role === 'columnheader' : cell.tagName === 'TH' && !/^row/i.test(cell.getAttribute('scope') || '')
    }
    const isHeaderRow = (el: Element): boolean => {
      const role = el.getAttribute('role')
      if (role ? role !== 'row' : el.tagName !== 'TR') return false
      if (el.closest('thead')) return true
      const cells = Array.from(el.querySelectorAll('th, td, [role=columnheader], [role=rowheader], [role=cell], [role=gridcell]'))
        .filter(cell => cell.closest('tr, [role=row]') === el)
      return cells.length > 0 && cells.every(isHeaderCell)
    }
    return elements.filter(el => !isHeaderRow(el)).length
  })
}

/** Read a number from the page.
 *
 * 'shown' reads the number written in the target, and 'elements' counts
 * the elements the target matches, never a table's header row. When the target shows several numbers
 * ("Showing 1-25 of 1,234"), pick says which to read; without it the
 * check fails rather than guess. */
export async function readNumber(
  target: Locator,
  measure: NumberMeasure,
  opts: { pick?: 'first' | 'last'; timeout?: number } = {},
): Promise<number> {
  if (measure === 'elements') {
    // A list that is still loading counts low, often 0. Count again until
    // two counts a moment apart agree, for up to the timeout (2s unless
    // given), so a save does not keep the count from before the load.
    let last = await countOf(target)
    const until = Date.now() + (opts.timeout ?? 2000)
    while (Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 250))
      const now = await countOf(target)
      if (now === last) return now
      last = now
    }
    return last
  }
  const first = target.first()
  await first.waitFor({ state: 'visible', timeout: opts.timeout })
  const text = (await first.innerText()).trim()
  const numbers = numbersIn(text)
  if (numbers.length === 0) {
    throw new Error('Expected a number here, but the page shows "' + text + '".')
  }
  if (numbers.length > 1 && !opts.pick) {
    throw new Error(
      'This part of the page shows more than one number ("' + text + '"), so the check cannot tell which to read.',
    )
  }
  return opts.pick === 'last' ? numbers[numbers.length - 1] : numbers[0]
}

/** Numbers a test saved, by name. Names match trimmed and ignoring
 * capitals, the same rule the test's plan was checked against. */
export function savedNumbers(): { save(name: string, value: number): void; get(name: string): number } {
  const byKey = new Map<string, number>()
  const key = (name: string) => name.trim().toLowerCase()
  return {
    save(name, value) {
      byKey.set(key(name), value)
      // Generated tests call save without await, so its step is not
      // awaited either. The step holds no work and ends at once.
      showStep('Saved "' + name.trim() + '": ' + shown(value)).catch(() => undefined)
    },
    get(name) {
      const value = byKey.get(key(name))
      if (value === undefined) {
        throw new Error('No number was saved as "' + name.trim() + '" earlier in this test.')
      }
      return value
    },
  }
}

const WORDS: Record<NumberCompareOp, string> = {
  greater_than: 'be more than',
  less_than: 'be less than',
  equals: 'equal',
  not_equals: 'not equal',
}

const PASSED: Record<NumberCompareOp, string> = {
  greater_than: 'is more than',
  less_than: 'is less than',
  equals: 'equals',
  not_equals: 'does not equal',
}

function holds(op: NumberCompareOp, actual: number, expected: number): boolean {
  switch (op) {
    case 'greater_than': return actual > expected
    case 'less_than': return actual < expected
    case 'equals': return actual === expected
    case 'not_equals': return actual !== expected
  }
}

/** Compare a number read now with an expected one. Reads again until the
 * comparison holds or the time runs out, so a total that is still
 * updating, or not on the page yet, is not judged too early. Fails with
 * both numbers in words, or with the last reading's own error. Either
 * way it ends with one step naming the outcome. */
export async function expectNumber(
  read: () => Promise<number>,
  op: NumberCompareOp,
  expected: number,
  opts: { timeout?: number; label?: string } = {},
): Promise<void> {
  const deadline = Date.now() + (opts.timeout ?? 5000)
  const label = opts.label ?? 'the number'
  let actual: number | undefined
  let lastError: unknown
  for (;;) {
    let held = false
    try {
      // One reading may wait on the page (readNumber waits for its target
      // to show), so it gets only the time left, and the whole comparison
      // ends at the deadline rather than after the last slow read.
      actual = await withinTime(read(), deadline - Date.now(), 'Timed out reading ' + label + '.')
      lastError = undefined
      held = holds(op, actual, expected)
    } catch (err) {
      lastError = err
    }
    if (held) {
      // Outside the try, so trouble adding the step is never taken for a
      // failed reading and retried.
      await showStep('Number check passed: ' + shown(actual as number) + ' ' + PASSED[op] + ' ' + shown(expected))
      return
    }
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  const failure = lastError !== undefined
    ? lastError
    : new Error('Expected ' + label + ' to ' + WORDS[op] + ' ' + expected + ', but it was ' + actual + '.')
  // A reading error can quote a large part of the page. The title keeps
  // the start of it; the thrown error keeps it whole.
  const message = failure instanceof Error ? failure.message : String(failure)
  const title = message.length > 200 ? message.slice(0, 200) + '…' : message
  // Inside a Playwright test the failed step rethrows the failure itself.
  await showStep('Number check failed: ' + title, failure)
  throw failure
}

/** Settle with the reading, or fail with the message once the time is up.
 * Exported for the sort check in sorting.ts, as showStep and numbersIn are. */
export async function withinTime<T>(reading: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  // A reading that fails after the time is up has nobody waiting on it;
  // without this it surfaces as an unhandled rejection in the run.
  reading.catch(() => undefined)
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(1, ms))
  })
  try {
    return await Promise.race([reading, late])
  } finally {
    clearTimeout(timer)
  }
}
`

/** Source for the `sorting.ts` helper emitted beside generated specs:
 * `expectSorted`, the one way a generated test checks that a column is in
 * order.
 *
 * Why shared code and not code the generator writes each time: a test that
 * sorts the cells itself sorts them as text, so "10" comes before "9" and
 * "Mar 1, 202" lands anywhere. And a test that checks the order with its own
 * function that answers true or false fails with only
 * "Expected: true, Received: false", which tells neither a tester nor the
 * repair agent which rows were wrong. This helper reads dates, amounts and
 * blank cells as what they are, reads the page again until the order holds,
 * and when it never does, names the two rows out of order and their values.
 *
 * Amounts are read by `numbersIn` and steps are added by `showStep`, both
 * from `tests/numbers.ts`, so one number is read one way in every check.
 *
 * Lives at `tests/sorting.ts` in the run directory, written by the same two
 * writers as `tests/numbers.ts`; `ensureHelperImports` adds the import of
 * `expectSorted`. Not `order.ts`: that sits beside a team's own files, and
 * "order" is a common page name in a shop's tests. No backticks or template
 * holes inside: this whole source is itself a template literal. */
export const SORT_HELPER_SOURCE = `/**
 * Auto-generated sort-check runtime helper. DO NOT EDIT.
 *
 * expectSorted checks that the cells a locator finds are in order, reading
 * each as a date, a number or text. It reads again while the page settles,
 * and a failure names the two rows out of order, with their cells' text.
 *
 * It checks only the cells it is given, usually the rows on the page it
 * shows. Equal values next to each other always pass. What it reads:
 *  - dates: "Jul 10, 2026", "2026-07-10", either with a time, and a
 *    timestamp with its own offset ("Z", "+02:00"). "07/10/2026" is month
 *    first unless dayFirst is set. A year under 1000 is a real year. A cell
 *    it can't read as a date fails the check and is named; it is never taken
 *    for a blank. Relative dates such as "2 days ago" are not read.
 *  - numbers: "$1,250,000", "($500)" as -500, "1.2K", "$3M". A range such
 *    as "$5,000 - $10,000" fails unless a key picks the value. "1.250,00"
 *    only with decimalComma.
 *  - text: capitals and accents are ignored; symbols count as written.
 *  - key: any other cell, turned into the value the app sorts on.
 */
import type { Locator } from '@playwright/test'
import { numbersIn, showStep, withinTime } from './numbers'

export type SortBy = 'date' | 'number' | 'text'
export type SortDirection = 'ascending' | 'descending'

export interface SortOptions {
  /** How to read each cell. 'number' reads amounts too ("$1,234.50"). */
  by: SortBy
  direction: SortDirection
  /** Where empty cells must be. Left out, they may be at either end, all
   * together, but never between filled cells. */
  blanks?: 'first' | 'last'
  /** A date such as 3/4/2026 is month first unless this is set. */
  dayFirst?: boolean
  /** How text is ordered: 'plain' (the default) letter by letter, or
   * 'natural', with the numbers in it read as numbers, so "Item 2" comes
   * before "Item 10". Either way capitals and accents are ignored. One
   * order for the whole column, so a column sorted neither way fails. */
  text?: 'plain' | 'natural'
  /** The cells that count as blank, compared ignoring capitals and spaces
   * at either end. "", "TBD", "--", "\\u2014" and "N/A" unless given. */
  blankValues?: string[]
  /** Read "1.250,00" as 1250: a dot between thousands, a comma before the
   * decimals. */
  decimalComma?: boolean
  /** Turns a filled cell's text into the value the app sorts on, for a cell
   * the other options can't read (a range, a code). Numbers compare as
   * numbers and text as text; by then only names the order in a message. */
  key?: (cellText: string) => number | string
  /** How long to keep reading, in milliseconds. 5 seconds unless given. */
  timeout?: number
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

export const DEFAULT_BLANK_VALUES = ['', 'TBD', '--', '\\u2014', 'N/A']

/** A cell that shows one of the blank values. */
export function isBlank(text: string, blankValues: string[] = DEFAULT_BLANK_VALUES): boolean {
  const t = text.trim().toLowerCase()
  return blankValues.some(b => b.trim().toLowerCase() === t)
}

/** An amount read as a number, or a plain message saying why it can't be. */
export function numberValue(text: string, decimalComma = false): { value: number } | { problem: string } {
  // Currency signs go first, so a bracket after one ("$(500)") is still seen.
  let t = text.replace(/[$\\u20ac\\u00a3\\u00a5]/g, '').trim()
  // "($500)" is how accounts write a negative amount; "-($500)" too.
  const bracket = t.match(/^[-\\u2212]?\\s*\\(\\s*(.*?)\\s*\\)$/)
  const bracketed = bracket !== null
  if (bracket) t = bracket[1]
  // A size letter after a space is a unit ("3 m" is metres), not a size,
  // so the cell is not read rather than read a million times too big.
  if (/\\d\\s+[kmb]\\b/i.test(t)) {
    return { problem: 'shows ' + quoted(text) + ', which is not one number' }
  }
  if (decimalComma) t = t.replace(/\\./g, '').replace(/,/g, '.')
  const numbers = numbersIn(t)
  if (numbers.length === 2 && /\\d\\s*(?:[-\\u2013\\u2014]|to)\\s*-?\\d/i.test(t)) {
    return { problem: 'shows ' + quoted(text) + ', a range, so the check cannot tell which value the app sorts on: give it a key' }
  }
  if (numbers.length !== 1) return { problem: 'shows ' + quoted(text) + ', which is not one number' }
  // A size letter only when it is attached to the digits: "3M", "$1.2K".
  const scale = t.match(/\\d([kmb])\\b/i)?.[1]?.toLowerCase()
  const n = numbers[0] * (scale === 'k' ? 1e3 : scale === 'm' ? 1e6 : scale === 'b' ? 1e9 : 1)
  return { value: bracketed ? -Math.abs(n) : n }
}

/** Seconds into the day from a time such as "14:05", "2:05 PM" or
 * "14:05:30", or 0 when the text shows none. */
function timeOf(text: string): number {
  const t = text.match(/(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*([ap])?\\.?m?\\.?/i)
  if (!t) return 0
  let hours = Number(t[1]) % 24
  const half = t[4]?.toLowerCase()
  if (half === 'p' && hours < 12) hours += 12
  if (half === 'a' && hours === 12) hours = 0
  return hours * 3600 + Number(t[2]) * 60 + Number(t[3] ?? 0)
}

/** A date read as a number that sorts in time order, or undefined when the
 * text is not a date this check can read. The year is kept as written, so
 * year 202 stays 202 and never turns into 1902. */
export function dateValue(text: string, dayFirst = false): number | undefined {
  // A timestamp with its own offset ("Z" or "+02:00") names a point in time,
  // so it is moved to UTC first: 10:00+02:00 comes before 09:00Z. Only a
  // four-digit year has an offset in practice, which leaves dates such as
  // year 202 to the reading below, unchanged.
  const stamped = text.match(/^\\s*(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.\\d+)?)?\\s*(Z|[+-]\\d{2}:?\\d{2})\\s*$/i)
  if (stamped) {
    const offset = stamped[7].toUpperCase() === 'Z' ? 0
      : (stamped[7][0] === '-' ? -1 : 1) * (Number(stamped[7].slice(1, 3)) * 60 + Number(stamped[7].slice(-2)))
    const utc = new Date(Date.UTC(Number(stamped[1]), Number(stamped[2]) - 1, Number(stamped[3]),
      Number(stamped[4]), Number(stamped[5]), Number(stamped[6] ?? 0)) - offset * 60000)
    return ((utc.getUTCFullYear() * 12 + utc.getUTCMonth()) * 31 + (utc.getUTCDate() - 1)) * 86400
      + utc.getUTCHours() * 3600 + utc.getUTCMinutes() * 60 + utc.getUTCSeconds()
  }
  let year: number
  let month: number
  let day: number
  // The time is taken out first, so its numbers aren't read as the date's.
  const dateText = text.replace(/\\d{1,2}:\\d{2}(?::\\d{2})?\\s*([ap]\\.?m\\.?)?/i, ' ')
  const iso = dateText.match(/^\\s*(\\d{1,4})-(\\d{1,2})-(\\d{1,2})(?![\\d])/)
  const named = dateText.toLowerCase().match(/\\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?/)
  if (iso) {
    year = Number(iso[1]); month = Number(iso[2]); day = Number(iso[3])
  } else if (named) {
    month = MONTHS.indexOf(named[1]) + 1
    const parts = (dateText.match(/\\d+/g) ?? [])
    if (parts.length !== 2) return undefined
    const [a, b] = parts
    // "Jan 3, 1920" or "3 Jan 1920": the day has two digits at most and is
    // written first. "1920 Jan 3": a longer first number is the year.
    if (a.length <= 2) { day = Number(a); year = Number(b) } else { year = Number(a); day = Number(b) }
  } else {
    // A comma may be left where the time was: "7/10/2026, 2:05 PM".
    const parts = dateText.match(/^\\s*(\\d{1,4})[\\/.](\\d{1,2})[\\/.](\\d{1,4})[\\s,]*$/)
    if (!parts) return undefined
    if (parts[1].length > 2) {
      year = Number(parts[1]); month = Number(parts[2]); day = Number(parts[3])
    } else {
      year = Number(parts[3])
      month = Number(dayFirst ? parts[2] : parts[1])
      day = Number(dayFirst ? parts[1] : parts[2])
    }
  }
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return undefined
  return ((year * 12 + (month - 1)) * 31 + (day - 1)) * 86400 + timeOf(text)
}

/** A cell's value for the sort, or a plain message saying why it can't be
 * read. Currency signs are dropped, so "-$5.00" is -5. */
function valueOf(text: string, opts: SortOptions): { value: number | string } | { problem: string } {
  if (opts.key) {
    try {
      return { value: opts.key(text) }
    } catch (err) {
      return { problem: 'shows ' + quoted(text) + ', which the key could not read: ' + (err instanceof Error ? err.message : String(err)) }
    }
  }
  if (opts.by === 'text') return { value: text.trim() }
  if (opts.by === 'number') return numberValue(text, opts.decimalComma)
  const date = dateValue(text, opts.dayFirst)
  if (date === undefined) return { problem: 'shows ' + quoted(text) + ', which is not a date this check can read' }
  return { value: date }
}

/** Whether a may come before b. Text uses the one order the check asks
 * for, the same for every pair, so a column can't pass by being sorted one
 * way here and another way there. */
function inOrder(a: number | string, b: number | string, opts: SortOptions): boolean {
  const [first, second] = opts.direction === 'ascending' ? [a, b] : [b, a]
  if (typeof first === 'number' && typeof second === 'number') return first <= second
  return String(first).localeCompare(String(second), undefined, { sensitivity: 'base', numeric: opts.text === 'natural' }) <= 0
}

/** A cell quoted for a message, cut short when long, so one huge cell
 * can't flood the error. */
function quoted(text: string): string {
  const t = text.trim()
  return '"' + (t.length > 80 ? t.slice(0, 80) + '\\u2026' : t) + '"'
}

/** What is wrong with the order of these cells, in plain words, or
 * undefined when they are in order. Rows are counted from 1, in the order
 * the cells were found. */
export function orderProblem(cells: string[], opts: SortOptions): string | undefined {
  const sort = opts.direction + ' ' + (opts.by === 'text' && opts.text === 'natural' ? 'natural text' : opts.by) + ' order'
  const blankValues = opts.blankValues ?? DEFAULT_BLANK_VALUES
  const filled = cells.map((text, i) => ({ text, row: i + 1 })).filter(c => !isBlank(c.text, blankValues))
  if (filled.length < 2) {
    return 'Found ' + filled.length + ' filled cell' + (filled.length === 1 ? '' : 's') + ' to check, so there is no order to check. A sort check needs at least two.'
  }
  // Blank cells: all at the start, or all at the end.
  const blankRows = cells.map((text, i) => (isBlank(text, blankValues) ? i + 1 : 0)).filter(r => r > 0)
  if (blankRows.length > 0) {
    const atStart = blankRows.every((r, i) => r === i + 1)
    const atEnd = blankRows.every((r, i) => r === cells.length - blankRows.length + i + 1)
    const allowed = opts.blanks === 'first' ? atStart : opts.blanks === 'last' ? atEnd : atStart || atEnd
    if (!allowed) {
      const where = opts.blanks ? 'blank cells should come ' + opts.blanks : 'blank cells should all be at one end'
      return 'Row ' + blankRows[0] + ' is blank, but ' + where + '. Values read: ' + listed(cells)
    }
  }
  const values: Array<{ value: number | string; text: string; row: number }> = []
  for (const c of filled) {
    const v = valueOf(c.text, opts)
    if ('problem' in v) return 'Row ' + c.row + ' ' + v.problem + '.'
    values.push({ value: v.value, text: c.text.trim(), row: c.row })
  }
  for (let i = 1; i < values.length; i++) {
    const a = values[i - 1]
    const b = values[i]
    if (!inOrder(a.value, b.value, opts)) {
      return 'Rows ' + a.row + ' and ' + b.row + ' are out of ' + sort + ': ' + quoted(a.text) + ' comes before ' + quoted(b.text) + '. Values read: ' + listed(cells)
    }
  }
  return undefined
}

/** The cells as a short quoted list for a message. */
function listed(cells: string[]): string {
  const shown = cells.slice(0, 30).map(quoted).join(', ')
  return cells.length > 30 ? shown + ', and ' + (cells.length - 30) + ' more' : shown
}

/** Check that the cells a locator finds are in order. Reads them again
 * until they are, or the time runs out, so a page that sorts after a
 * moment is not judged too early. Fails naming the two rows out of order
 * and the values read. Either way it ends with one step saying so. */
export async function expectSorted(cells: Locator, opts: SortOptions): Promise<void> {
  const deadline = Date.now() + (opts.timeout ?? 5000)
  // What the last read that worked found wrong, and why the last read
  // failed. A read cut off at the deadline must not hide the rows found
  // out of order before it, so the order's problem is the one reported.
  let problem: string | undefined
  let readError: string | undefined
  for (;;) {
    let count: number | undefined
    try {
      const texts = await withinTime(cells.allInnerTexts(), deadline - Date.now(), 'Timed out reading the cells to check their order.')
      readError = undefined
      problem = orderProblem(texts, opts)
      if (problem === undefined) count = texts.length
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err)
    }
    if (count !== undefined) {
      // Outside the try, so trouble adding the step is never taken for a
      // failed reading and retried.
      await showStep('Sort check passed: ' + count + ' cells in ' + opts.direction + ' ' + opts.by + ' order')
      return
    }
    // One deadline for the whole check: the wait before a new read never
    // runs past it, and no read starts once it has passed.
    const left = deadline - Date.now()
    if (left <= 0) break
    await new Promise(resolve => setTimeout(resolve, Math.min(250, left)))
    if (Date.now() >= deadline) break
  }
  const message = problem ?? readError ?? 'The cells could not be read.'
  const failure = new Error(message)
  const title = message.length > 200 ? message.slice(0, 200) + '\\u2026' : message
  await showStep('Sort check failed: ' + title, failure)
  throw failure
}
`

/** The environment variable that tells a run's tests the largest
 * download the server checks for viruses, in bytes. `buildRunDataEnv`
 * sets it beside the run token. The helper source spells the same name
 * out, since it is plain text; its test reads it through this. */
export const DOWNLOAD_CHECK_LIMIT_ENV = 'OTTOTESTER_DOWNLOAD_CHECK_MAX_BYTES'

/** `MAX_DOWNLOAD_CHECK_MB` when unset: the same as the upload check's
 * `MAX_SHARED_SET_FILE_MB`, well under ClamAV's own 100 MB stream limit. */
const DEFAULT_DOWNLOAD_CHECK_MB = 25

/** The largest downloaded file the server checks for viruses, in bytes,
 * from `MAX_DOWNLOAD_CHECK_MB`. One rule for both places that use it: the
 * scan route refuses a bigger file, and the run hands the same number to
 * its tests so they refuse one before reading it into memory. A blank,
 * non-number or non-positive value means the default. */
export function downloadCheckLimitBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MAX_DOWNLOAD_CHECK_MB?.trim()
  const mb = raw ? Number(raw) : Number.NaN
  return Math.floor((Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_DOWNLOAD_CHECK_MB) * 1024 * 1024)
}

/** Source for the `downloads.ts` helper emitted beside generated specs:
 * the virus check on every downloaded file, and `readZip` /
 * `readPdfText` for checking what a downloaded zip or PDF holds.
 *
 * Why shared code and not code the generator writes each time: a test
 * that picks its own zip library may pick one only development installs
 * (`jszip`), and passes locally while failing in the released image. Safe
 * unpacking is also easy to get wrong. This copy uses `fflate` and
 * `unpdf`, which the server ships as production dependencies.
 *
 * The unpacking loop repeats the workbook reader's (`unpacksPast` in
 * `infrastructure/textExtraction/spreadsheet.ts`): it counts the bytes it
 * actually unpacks and stops past the limit, never trusting the sizes a
 * zip records. The copy is deliberate. This file runs in the test
 * process, which can import packages but not server code.
 *
 * The virus check goes to the server's scan route
 * (`routes/runtime/scan.ts`) with the run token, as `claimRow` calls the
 * data routes. The executor adds `watchDownloads()` to the first line and
 * `checkDownloads()` to the last line of every spec copy in the run folder
 * (`infrastructure/playwright/downloadWatch.ts`), so every download is
 * checked whether or not the test opens it, setup and teardown included.
 *
 * Lives at `tests/downloads.ts` in the run directory, written by the same
 * two writers as `tests/numbers.ts`; `ensureHelperImports` adds the
 * import of `readZip` / `readPdfText`. No backticks or template holes
 * inside: this whole source is itself a template literal. */
export const DOWNLOAD_HELPER_SOURCE = `/**
 * Auto-generated download helpers. DO NOT EDIT.
 *
 * Every file a test downloads is checked for viruses by the OttoTester
 * server before the test ends, whether or not the test opens it. The run
 * adds watchDownloads() and checkDownloads() to every spec for that. readZip and readPdfText
 * open a downloaded zip or PDF, and only once the file was found clean.
 *
 * Each check and each read shows as a step naming the file, so a passing
 * run's report and trace say which files were checked and what they held.
 * No step shows a PDF's text or a folder path.
 */
import { test } from '@playwright/test'
import type { Browser, BrowserContext, BrowserType, Download, Page } from '@playwright/test'
import { readFile, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { Unzip, UnzipInflate } from 'fflate'

/** Most bytes one zip may unpack to: 200 MB. */
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024
/** Most files one zip may hold. */
const MAX_ZIP_FILES = 10000
/** Compressed bytes handed to the unpacker at a time. Deflate expands at
 * most about 1,000 to 1, so one step gives at most about 16 MB before
 * the running count is checked again. */
const UNPACK_STEP_BYTES = 16 * 1024
/** Most file names a zip's step lists. */
const NAMES_SHOWN = 10
/** The largest file checked when the run did not say: the server's default. */
const DEFAULT_LARGEST_CHECKED = 25 * 1024 * 1024
/** How long one virus check may take, answer included. The scanner itself
 * gives up after 30 seconds by default. */
const SCAN_TIME_LIMIT_MS = 60 * 1000

/** A file to open: a Playwright download, a path, or bytes with a name. */
export type DownloadedFile = Download | string | Uint8Array

/** What the virus check said about one file. 'nothing' is a download
 * that failed or was canceled, which left no file to check. */
type Verdict =
  | { kind: 'clean' }
  | { kind: 'refused'; outcome: string; message: string }
  | { kind: 'nothing' }

/** Checks of files on disk, by full path, so a file is sent only once. */
const checksByPath = new Map<string, Promise<Verdict>>()
/** Full paths whose check already has its step, or already failed the test. */
const reported = new Set<string>()
/** Bytes taken out of a zip that was checked whole. */
const fromCheckedZip = new WeakSet<Uint8Array>()

/** Add a step titled with what happened, failed when failure is given.
 * Outside a Playwright test (the helper's own unit tests) there is no
 * step list, so it does nothing. */
async function addStep(title: string, failure?: unknown): Promise<void> {
  try {
    test.info()
  } catch {
    return
  }
  await test.step(title, async () => {
    if (failure !== undefined) throw failure
  })
}

/** A count with its noun, as "1 file" or "1,204 characters". */
function count(n: number, one: string, many: string): string {
  return n === 1 ? '1 ' + one : n.toLocaleString('en-US') + ' ' + many
}

/** The largest file the server checks, in bytes, as the run said. */
function largestChecked(): number {
  const n = Number(process.env.OTTOTESTER_DOWNLOAD_CHECK_MAX_BYTES)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LARGEST_CHECKED
}

function tooLarge(name: string): Verdict {
  return { kind: 'refused', outcome: 'too large to check', message: name + ' is too large to check for viruses, so it was not opened.' }
}

function noAnswerInTime(): string {
  return 'The OttoTester server did not answer within ' + count(Math.round(SCAN_TIME_LIMIT_MS / 1000), 'second', 'seconds') + '.'
}

function notChecked(name: string, why: string): Verdict {
  return { kind: 'refused', outcome: "couldn't be checked", message: name + " couldn't be checked for viruses, so it was not opened. " + why }
}

/** Send a file's bytes to the server's virus check. Never throws: every
 * problem comes back as a refusal, so no file is opened unchecked. An
 * empty file holds nothing to check. */
async function scan(bytes: Uint8Array, name: string): Promise<Verdict> {
  if (bytes.length === 0) return { kind: 'clean' }
  if (bytes.length > largestChecked()) return tooLarge(name)
  const backendUrl = process.env.OTTOTESTER_BACKEND_URL
  const runId = process.env.OTTOTESTER_RUN_ID
  const token = process.env.OTTOTESTER_RUN_TOKEN
  if (!backendUrl || !runId || !token) {
    return notChecked(name, 'This test is not running inside an OttoTester run.')
  }
  const url = backendUrl.replace(/\\/+$/, '') + '/api/runtime/runs/' + encodeURIComponent(runId) + '/scan'
  let res: Response
  // The time limit covers the whole answer, its body included, so a server
  // that takes the file and never replies fails the check instead of
  // holding the test until it times out.
  const signal = AbortSignal.timeout(SCAN_TIME_LIMIT_MS)
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
      // A plain copy: fetch's types refuse bytes that may sit on shared memory.
      body: new Uint8Array(bytes),
      signal,
    })
  } catch {
    return notChecked(name, signal.aborted ? noAnswerInTime() : 'The OttoTester server did not answer.')
  }
  if (res.status === 413) return tooLarge(name)
  let body: { verdict?: unknown; signatures?: unknown; message?: unknown } = {}
  try {
    body = (await res.json()) as typeof body
  } catch {
    if (signal.aborted) return notChecked(name, noAnswerInTime())
    /* not JSON */
  }
  if (res.ok && body.verdict === 'clean') return { kind: 'clean' }
  if (res.ok && body.verdict === 'infected') {
    const names = Array.isArray(body.signatures) ? body.signatures.map(String).filter(s => s !== '') : []
    const found = names.length > 0 ? names.join(', ') : 'a virus'
    return { kind: 'refused', outcome: 'found ' + found, message: name + ' has a virus (' + found + '), so it was not opened.' }
  }
  if (res.status === 503) return notChecked(name, 'The virus scanner is not available.')
  return notChecked(name, typeof body.message === 'string' ? body.message : 'The server answered ' + res.status + '.')
}

/** Check a file on disk, once however many times it is asked for. */
function checkFile(fullPath: string, name: string): Promise<Verdict> {
  let check = checksByPath.get(fullPath)
  if (!check) {
    check = (async (): Promise<Verdict> => {
      try {
        if ((await stat(fullPath)).size > largestChecked()) return tooLarge(name)
        return await scan(await readFile(fullPath), name)
      } catch {
        return notChecked(name, 'The file could not be read.')
      }
    })()
    checksByPath.set(fullPath, check)
  }
  return check
}

function checkTitle(name: string, verdict: Verdict): string {
  return 'Checked ' + name + ' for viruses: ' + (verdict.kind === 'refused' ? verdict.outcome : 'clean')
}

/** Show a read's check as a step, once per file, and stop the read when
 * the file was refused. key is the file's full path, when it has one. */
async function requireClean(verdict: Verdict, name: string, key?: string): Promise<void> {
  const first = key === undefined || !reported.has(key)
  if (key !== undefined) reported.add(key)
  if (verdict.kind !== 'refused') {
    if (first) await addStep(checkTitle(name, verdict))
    return
  }
  const failure = new Error(verdict.message)
  if (first) {
    // The failed step rethrows; the error is thrown once, below.
    try { await addStep(checkTitle(name, verdict), failure) } catch { /* shown on the step */ }
  }
  throw failure
}

function isDownload(source: unknown): source is Download {
  return typeof source === 'object' && source !== null &&
    typeof (source as Download).path === 'function' &&
    typeof (source as Download).suggestedFilename === 'function'
}

/** Check a file for viruses, then read it into memory. A download is
 * named by its suggested file name, since its own path is a random name;
 * a path by its file name; bytes by the name the test passes. */
async function openChecked(source: DownloadedFile, name: string | undefined, helper: string): Promise<{ bytes: Uint8Array; name: string }> {
  if (source instanceof Uint8Array) {
    if (!name) {
      throw new Error(helper + ' needs the file name with the bytes, such as ' + helper + '(bytes, "application.pdf").')
    }
    if (!fromCheckedZip.has(source)) await requireClean(await scan(source, name), name)
    return { bytes: source, name }
  }
  let fullPath: string
  let label: string
  if (typeof source === 'string') {
    fullPath = path.resolve(source)
    label = name ?? path.basename(source)
  } else if (isDownload(source)) {
    label = name ?? source.suggestedFilename()
    fullPath = path.resolve(await source.path())
  } else {
    throw new Error(helper + ' takes a download, a file path, or bytes with a file name.')
  }
  await requireClean(await checkFile(fullPath, label), label, fullPath)
  try {
    return { bytes: await readFile(fullPath), name: label }
  } catch {
    throw new Error(label + ' could not be read.')
  }
}

/** Whether bytes start the way a zip does: 'files' for one with entries,
 * 'empty' for one with none, false for anything else. */
function zipKind(bytes: Uint8Array): 'files' | 'empty' | false {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false
  if (bytes[2] === 3 && bytes[3] === 4) return 'files'
  if (bytes[2] === 5 && bytes[3] === 6) return 'empty'
  return false
}

function joined(parts: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** Unpack a zip in memory, a slice at a time, counting what comes out.
 * Stops at the first byte past MAX_UNPACKED_BYTES or the first file past
 * MAX_ZIP_FILES, so memory stays bounded however far the zip would
 * expand. Folders are left out. Nothing is written to disk. */
function unzipInMemory(bytes: Uint8Array, name: string): Record<string, Uint8Array> {
  const kind = zipKind(bytes)
  if (!kind) throw new Error(name + " isn't a zip file.")
  // No prototype, so a file named __proto__ is an ordinary key.
  const files: Record<string, Uint8Array> = Object.create(null)
  if (kind === 'empty') return files
  const seen = new Set<string>()
  let unpacked = 0
  let unfinished = 0
  let stop: Error | undefined
  const halt = (message: string): never => {
    stop = new Error(message)
    throw stop
  }
  const unzip = new Unzip((entry) => {
    const folder = entry.name.endsWith('/')
    if (!folder) {
      if (seen.size >= MAX_ZIP_FILES) {
        halt(name + ' holds more than ' + MAX_ZIP_FILES.toLocaleString('en-US') + ' files, too many to open.')
      }
      if (seen.has(entry.name)) {
        halt(name + ' holds ' + entry.name + ' more than once, so there is no telling which one to read.')
      }
      seen.add(entry.name)
      unfinished += 1
    }
    const parts: Uint8Array[] = []
    let size = 0
    entry.ondata = (err, chunk, final) => {
      if (err) throw err
      unpacked += chunk.length
      if (unpacked > MAX_UNPACKED_BYTES) halt(name + ' unpacks to more than 200 MB, too much to open.')
      if (folder) return
      parts.push(chunk)
      size += chunk.length
      if (final) {
        files[entry.name] = joined(parts, size)
        unfinished -= 1
      }
    }
    entry.start()
  })
  unzip.register(UnzipInflate)
  try {
    for (let at = 0; at < bytes.length; at += UNPACK_STEP_BYTES) {
      const end = at + UNPACK_STEP_BYTES
      unzip.push(bytes.subarray(at, end), end >= bytes.length)
    }
  } catch (err) {
    if (stop !== undefined && err === stop) throw stop
    throw new Error(name + " couldn't be unpacked: " + (err instanceof Error ? err.message : String(err)))
  }
  if (unfinished > 0) throw new Error(name + " couldn't be unpacked: the file is cut short.")
  return files
}

/** Open a downloaded zip and return every file in it, keyed by its path
 * inside the zip, with that file's bytes. The zip is checked for viruses
 * first. Fails, saying why, for a file that isn't a zip, a zip that
 * unpacks to more than 200 MB or holds more than 10,000 files, or one
 * that holds the same path twice. */
export async function readZip(source: DownloadedFile, name?: string): Promise<Record<string, Uint8Array>> {
  const file = await openChecked(source, name, 'readZip')
  const files = unzipInMemory(file.bytes, file.name)
  const names = Object.keys(files)
  for (const n of names) fromCheckedZip.add(files[n])
  const listed = names.slice(0, NAMES_SHOWN).join(', ') +
    (names.length > NAMES_SHOWN ? ', and ' + (names.length - NAMES_SHOWN).toLocaleString('en-US') + ' more' : '')
  await addStep('Open ' + file.name + ': ' + (names.length === 0 ? 'no files' : count(names.length, 'file', 'files') + ': ' + listed))
  return files
}

/** Read a PDF's text, every page joined, with runs of spaces and line
 * breaks turned into one space. The PDF is checked for viruses first,
 * unless it came out of a zip that was. Fails when it has no readable
 * text, such as a scanned image. */
export async function readPdfText(source: DownloadedFile, name?: string): Promise<string> {
  const file = await openChecked(source, name, 'readPdfText')
  // Loaded here, not at the top: every spec imports this file for the
  // virus check, and most never read a PDF.
  const { extractText, getDocumentProxy } = await import('unpdf')
  let pages: number
  let text: string
  try {
    // A copy: the PDF reader may take over the buffer it is given.
    const read = await extractText(await getDocumentProxy(new Uint8Array(file.bytes)), { mergePages: true })
    pages = read.totalPages
    text = read.text
  } catch (err) {
    throw new Error(file.name + " couldn't be read as a PDF: " + (err instanceof Error ? err.message : String(err)))
  }
  const clean = text.replace(/\\s+/g, ' ').trim()
  if (clean === '') throw new Error(file.name + ' has no readable text. It may be a scanned image.')
  await addStep('Read ' + file.name + ': ' + count(pages, 'page', 'pages') + ', ' + count(clean.length, 'character', 'characters'))
  return clean
}

/** One download the test's pages made, and its check. */
interface Watched {
  name: string
  fullPath: Promise<string | undefined>
  check: Promise<Verdict>
}

let downloads: Watched[] = []
const watchedContexts = new WeakSet<BrowserContext>()
/** Browsers this test process started, kept for the next spec file:
 * Playwright starts one the first time a test asks for it and shares it
 * across every file the process runs. One closes only when the process
 * ends, so nothing is ever taken out. */
const startedBrowsers = new Set<Browser>()
/** Undoes what watchDownloads() set up for the current spec file. */
let stopWatching: (() => void) | undefined

function watchPage(page: Page): void {
  page.on('download', (download: Download) => {
    const name = download.suggestedFilename()
    // path() waits for the download to finish, and fails for one that
    // failed or was canceled, which left no file to check.
    const fullPath = download.path().then(p => path.resolve(p), () => undefined)
    const check = fullPath.then((p): Verdict | Promise<Verdict> => p === undefined ? { kind: 'nothing' } : checkFile(p, name))
    downloads.push({ name, fullPath, check })
  })
}

function watchContext(context: BrowserContext): void {
  if (watchedContexts.has(context)) return
  watchedContexts.add(context)
  for (const page of context.pages()) watchPage(page)
  // Every page opened later: new tabs and popups.
  context.on('page', watchPage)
  // Playwright deletes a context's downloads when it closes, so a context
  // the test closes itself waits for the checks first.
  const close = context.close
  context.close = async function (...args: Parameters<BrowserContext['close']>) {
    await Promise.all(downloads.map(d => d.check))
    return close.apply(context, args)
  }
}

/** Watch the contexts and pages the test makes itself, for the length of
 * the test. Returns the undo. */
function wrapBrowser(browser: Browser): () => void {
  const newContext = browser.newContext
  const newPage = browser.newPage
  browser.newContext = async function (...args: Parameters<Browser['newContext']>) {
    const context = await newContext.apply(browser, args)
    watchContext(context)
    return context
  }
  browser.newPage = async function (...args: Parameters<Browser['newPage']>) {
    const page = await newPage.apply(browser, args)
    watchContext(page.context())
    return page
  }
  return () => {
    browser.newContext = newContext
    browser.newPage = newPage
  }
}

/** The browser kinds Playwright can start, as its playwright object holds
 * them. */
type BrowserKinds = Record<'chromium' | 'firefox' | 'webkit', BrowserType>

/** Watch the browsers this process already started, and each one it starts
 * or connects to from now on, the moment it is ready. Starts none itself:
 * a spec whose tests only call an API never starts a browser. Returns the
 * undo. */
function watchBrowsers(kinds: BrowserKinds): () => void {
  const undo: Array<() => void> = []
  const watch = (browser: Browser): Browser => {
    startedBrowsers.add(browser)
    undo.push(wrapBrowser(browser))
    return browser
  }
  for (const browser of startedBrowsers) undo.push(wrapBrowser(browser))
  // Playwright's own browser fixture calls launch, or connect for a remote
  // browser. Either way the browser is watched before any test sees it.
  //
  // The original is called as the kind's own launch or connect, put back
  // for just that call, never through apply: Playwright names a failed
  // call after how it was called, and a browser that fails to start should
  // still say browserType.launch, not browserType.apply.
  for (const kind of [kinds.chromium, kinds.firefox, kinds.webkit]) {
    const launch = kind.launch
    const connect = kind.connect
    const watchedLaunch = async function (...args: Parameters<BrowserType['launch']>): Promise<Browser> {
      kind.launch = launch
      let starting: Promise<Browser>
      try { starting = kind.launch(...args) } finally { kind.launch = watchedLaunch }
      return watch(await starting)
    }
    const watchedConnect = async function (...args: unknown[]): Promise<Browser> {
      kind.connect = connect
      let starting: Promise<Browser>
      try { starting = (kind.connect as (...a: unknown[]) => Promise<Browser>)(...args) } finally { kind.connect = watchedConnect as BrowserType['connect'] }
      return watch(await starting)
    }
    kind.launch = watchedLaunch
    kind.connect = watchedConnect as BrowserType['connect']
    undo.push(() => {
      kind.launch = launch
      kind.connect = connect
    })
  }
  return () => {
    while (undo.length > 0) undo.pop()!()
  }
}

/** Wait for every download's check, show each as a step, and fail the
 * test for any file that was infected, too large or couldn't be checked.
 * A file a read already reported is not reported again. */
async function finishChecks(): Promise<void> {
  const done = downloads
  downloads = []
  const alreadyReported = new Set(reported)
  // The next test starts afresh.
  checksByPath.clear()
  reported.clear()
  const failures: string[] = []
  for (const d of done) {
    const verdict = await d.check
    if (verdict.kind === 'nothing') continue
    const key = await d.fullPath
    if (key !== undefined) {
      if (alreadyReported.has(key)) continue
      alreadyReported.add(key)
    }
    if (verdict.kind === 'clean') {
      await addStep(checkTitle(d.name, verdict))
      continue
    }
    failures.push(verdict.message)
    try { await addStep(checkTitle(d.name, verdict), new Error(verdict.message)) } catch { /* shown on the step */ }
  }
  if (failures.length > 0) throw new Error(failures.join(' '))
}

/** Start watching every download in this spec. The run calls it on the
 * spec's first line, so its hook is the file's first: from then on, every
 * context a browser opens is watched as it opens, the test's own
 * included, before any setup hook of the spec can download a file. Asks
 * for Playwright's playwright object, not the browser, so a spec whose
 * tests never use a browser doesn't start one. */
export function watchDownloads(): void {
  test.beforeAll(async ({ playwright }) => {
    stopWatching?.()
    stopWatching = watchBrowsers(playwright)
  })
}

/** Finish checking this spec's downloads. The run calls it on the spec's
 * last line, so its hooks are the file's last: each test's check runs
 * after every teardown hook of the spec, and so sees what they download
 * too. */
export function checkDownloads(): void {
  test.afterEach(async () => {
    await finishChecks()
  })
  test.afterAll(async () => {
    stopWatching?.()
    stopWatching = undefined
  })
}
`

/** Source for the `mail.ts` helper emitted beside generated specs:
 * `waitForEmail`, which waits for an email in the workspace's test
 * mailbox and returns what a test needs from it.
 *
 * The test process never signs in to the mailbox. It asks the server's
 * mail route (`routes/runtime/mail.ts`) with the run token, as
 * `claimRow` calls the data routes, and the server reads the mailbox
 * through `findEmail` (`application/mailboxes`), which owns which email
 * counts. What this file adds is the waiting: it asks every 5 seconds,
 * makes the test's own time limit longer by the wait, cuts each request
 * off at the end of the wait, and remembers which emails this attempt of
 * the test was already given, so a second call gets the next email.
 *
 * Where an attempt's window starts: Playwright runs every retry of a
 * failed test in a new test process, and this file is loaded fresh in
 * each, so the time it loaded is where a retry's emails start.
 *
 * The report step names the address, the sender, the subject (with any
 * one-time code hidden) and how long the wait took. No step or error this
 * file writes carries the email's text, links or code.
 *
 * Lives at `tests/mail.ts` in the run directory, written by the same two
 * writers as `tests/numbers.ts`; `ensureHelperImports` adds the import.
 * The longest wait and its margin come from `infrastructure/playwright/
 * emailWait.ts`, which the executor also reads to give the run's process
 * room for every wait. No backticks inside: this whole source is itself a
 * template literal. */
export const MAIL_HELPER_SOURCE = `/**
 * Auto-generated email helper. DO NOT EDIT.
 *
 * waitForEmail waits for an email in the workspace's test mailbox, which
 * an admin connects in Workspace Settings, Integrations. The OttoTester
 * server reads the mailbox; this test never sees its password.
 *
 * Each email a test waits for shows as a step naming who sent it, its
 * subject and how long it took to arrive. No step shows the email's text,
 * links or code.
 */
import { test } from '@playwright/test'

/** When this test process loaded the helper. A retry runs in a new
 * process, so its emails start after the failed attempt's. */
const LOADED_AT = Date.now()
/** Emails received this long before LOADED_AT still count, for a mail
 * server whose clock is slightly behind this machine's. */
const CLOCK_ALLOWANCE_MS = ${EMAIL_CLOCK_ALLOWANCE_MS}
/** How often the server is asked. */
const ASK_EVERY_MS = 5000
const DEFAULT_WAIT_MS = 60000
const MAX_WAIT_MS = ${EMAIL_WAIT_MAX_MS}
/** The longest one request may take. The server's own look gives up
 * after 30 seconds. */
const REQUEST_LIMIT_MS = 45000
/** How often the server is asked in the last 5 seconds of the wait, so
 * mail that arrives near the end is still seen. */
const ASK_NEAR_END_EVERY_MS = 1000
/** Added to the test's time limit beyond the wait: the last look, and the
 * step itself. */
const LIMIT_MARGIN_MS = ${EMAIL_WAIT_MARGIN_MS}

/** A file attached to the email, already checked for viruses. */
export interface EmailAttachment {
  name: string
  contentType: string
  content: Uint8Array
}

/** What waitForEmail returns. */
export interface Email {
  /** The sender's address. */
  from: string
  subject: string
  /** When the mailbox received it. */
  receivedAt: Date
  /** The plain text. For an email with only HTML, the text of the HTML. */
  text: string
  /** Every web link in the email, in order. */
  links: string[]
  /** The one-time code in the email, or null when there is none. */
  code: string | null
  attachments: EmailAttachment[]
}

export interface WaitForEmailOptions {
  /** The address the email was sent to, such as data.email from a
   * "new value each run" Test Data column. */
  to: string
  /** Only an email whose subject contains this text counts. */
  subject?: string
  /** How long to wait, in milliseconds. 60 seconds when left out, at most
   * 300 seconds. */
  timeout?: number
}

/** The ids of emails already given, per attempt of each test. */
const givenByAttempt = new Map<string, string[]>()

interface Found {
  id: string
  from: string
  subject: string
  shownSubject: string
  receivedAt: string
  text: string
  links: string[]
  code: string | null
  attachments: Array<{ name: string; contentType: string; content: string }>
}

/** One answer from the server: the email, nothing yet, a problem worth
 * asking again about, a problem that ends the wait, or no answer before
 * the request's time ran out. */
type Answer =
  | { kind: 'found'; email: Found }
  | { kind: 'none' }
  | { kind: 'trouble'; message: string }
  | { kind: 'stop'; message: string }
  | { kind: 'cut' }

function seconds(ms: number): string {
  const s = Math.round(ms / 1000)
  return s === 1 ? '1 second' : s + ' seconds'
}

async function ask(url: string, token: string, body: string, limitMs: number): Promise<Answer> {
  const signal = AbortSignal.timeout(Math.max(1, limitMs))
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body,
      signal,
    })
  } catch {
    return signal.aborted ? { kind: 'cut' } : { kind: 'trouble', message: 'The OttoTester server did not answer.' }
  }
  let json: { email?: Found | null; message?: unknown; retry?: unknown } = {}
  try {
    json = (await res.json()) as typeof json
  } catch {
    if (signal.aborted) return { kind: 'cut' }
  }
  const message = typeof json.message === 'string' ? json.message : 'The OttoTester server answered ' + res.status + '.'
  if (res.ok) return json.email ? { kind: 'found', email: json.email } : { kind: 'none' }
  if (res.status === 401) return { kind: 'stop', message: 'The OttoTester server refused this run, so the test mailbox could not be read.' }
  if (res.status === 502 && json.retry === true) return { kind: 'trouble', message }
  if (res.status >= 500 && res.status !== 502) return { kind: 'trouble', message }
  return { kind: 'stop', message }
}

/** Add a step titled with what happened, failed when failure is given. */
async function addStep(title: string, failure?: Error): Promise<void> {
  await test.step(title, async () => {
    if (failure !== undefined) throw failure
  })
}

/** Fail the test with a step that says why. */
async function fail(title: string, message: string): Promise<never> {
  const failure = new Error(message)
  try { await addStep(title, failure) } catch { /* shown on the step */ }
  throw failure
}

/**
 * Wait for an email to the given address and return it.
 *
 * An email counts when it was sent to exactly this address, +tag
 * included, arrived after this attempt of the test started, and has the
 * subject text when one is given. Each call returns the earliest email
 * that counts which this attempt of the test hasn't been given yet, so a
 * second call returns the next one. The email is marked read in the
 * mailbox, never deleted.
 *
 * Fails the test when no email arrives in time, when the address isn't
 * the test mailbox's, when no mailbox is connected, when the mailbox
 * can't be read, or when an attachment fails the virus check.
 */
export async function waitForEmail(options: WaitForEmailOptions): Promise<Email> {
  const to = typeof options?.to === 'string' ? options.to.trim() : ''
  if (to === '') throw new Error('waitForEmail needs the address the email was sent to, such as waitForEmail({ to: data.email }).')
  const wait = options.timeout === undefined ? DEFAULT_WAIT_MS : options.timeout
  if (typeof wait !== 'number' || !Number.isFinite(wait) || wait <= 0 || wait > MAX_WAIT_MS) {
    throw new Error('waitForEmail can wait at most ' + seconds(MAX_WAIT_MS) + '. Pass a timeout in milliseconds, such as 120000 for two minutes.')
  }
  const subject = typeof options.subject === 'string' && options.subject.trim() !== '' ? options.subject : undefined
  const info = test.info()
  const lookingFor = 'Email to ' + to + (subject ? ' with "' + subject + '" in its subject' : '')
  const backendUrl = process.env.OTTOTESTER_BACKEND_URL
  const runId = process.env.OTTOTESTER_RUN_ID
  const token = process.env.OTTOTESTER_RUN_TOKEN
  if (!backendUrl || !runId || !token) {
    return fail(lookingFor + " couldn't be read", 'waitForEmail works only inside an OttoTester run, which reads the test mailbox for it.')
  }
  // The wait never runs into the test's own time limit.
  if (info.timeout > 0) info.setTimeout(info.timeout + wait + LIMIT_MARGIN_MS)

  const attempt = info.testId + ':' + info.retry
  const given = givenByAttempt.get(attempt) ?? []
  givenByAttempt.set(attempt, given)
  const url = backendUrl.replace(/\\/+$/, '') + '/api/runtime/runs/' + encodeURIComponent(runId) + '/mail/find'
  const body = JSON.stringify({
    to,
    ...(subject ? { subject } : {}),
    since: new Date(LOADED_AT - CLOCK_ALLOWANCE_MS).toISOString(),
    skip: given,
  })

  const started = Date.now()
  const deadline = started + wait
  let trouble: string | null = null
  for (;;) {
    // Every look is cut off when the wait ends, and none starts after it.
    const left = deadline - Date.now()
    if (left <= 0) break
    const limit = Math.min(REQUEST_LIMIT_MS, left)
    const answer = await ask(url, token, body, limit)
    if (answer.kind === 'found') {
      const email = answer.email
      given.push(email.id)
      await addStep('Email to ' + to + " arrived: '" + email.shownSubject + "' from " + (email.from || 'an unknown sender') + ' after ' + Math.round((Date.now() - started) / 1000) + ' s')
      return {
        from: email.from,
        subject: email.subject,
        receivedAt: new Date(email.receivedAt),
        text: email.text,
        links: email.links,
        code: email.code,
        attachments: email.attachments.map(a => ({ name: a.name, contentType: a.contentType, content: new Uint8Array(Buffer.from(a.content, 'base64')) })),
      }
    }
    if (answer.kind === 'stop') return fail(lookingFor + " couldn't be read", answer.message)
    if (answer.kind === 'cut') {
      // Cut off by the end of the wait, it says nothing about the mailbox.
      // Cut off by its own limit, the server is too slow to answer.
      if (limit === REQUEST_LIMIT_MS) trouble = 'The OttoTester server did not answer in time.'
    } else {
      trouble = answer.kind === 'trouble' ? answer.message : null
    }
    // Every 5 seconds, then every second in the last 5, up to the end.
    const after = deadline - Date.now()
    if (after <= 0) break
    await new Promise(settle => setTimeout(settle, Math.min(after > ASK_EVERY_MS ? ASK_EVERY_MS : ASK_NEAR_END_EVERY_MS, after)))
  }
  if (trouble !== null) {
    return fail(lookingFor + " couldn't be read", "The test mailbox couldn't be read in " + seconds(wait) + ': ' + trouble)
  }
  return fail(lookingFor + " didn't arrive", 'No ' + lookingFor.charAt(0).toLowerCase() + lookingFor.slice(1) + ' arrived within ' + seconds(wait) + '.')
}
`

/** Subdirectory under `tests/` where fixture specs live. Keeps them
 * separate from regular tests: the run's main project leaves the folder
 * out, and each one a run needs is a project of its own. */
export const FIXTURE_TESTS_DIR = '_fixtures'

/** One regular test case whose role has no credential row on the
 * variant. The orchestrator composes the agent-phase MCP subprocess
 * env from `composeCredentialEnv(credentials)`; if a role's
 * credential is missing, the resulting env has no `AUTH_<ROLE>_*`
 * keys and any fixture spec invoked as a seedFile for that role
 * fails with `assertCredentialEnv: missing env var(s)`. Same fail-
 * loud shape as the on-disk preflight in `service.ts` — surface the
 * orchestrator regression at second 0 instead of via agent budget
 * burn. */
export interface MissingCredentialForRole {
  testCaseId: string
  testCaseName: string
  role: string
}

/** Preflight check for the generator phase (a companion to
 * `findMissingFixtureSpecsOnDisk`). For every regular test case
 * with a `role`, verify the agent's authEnv map has a credential key
 * for that role (`AUTH_<ROLE>_USERNAME` or `AUTH_<ROLE>_TOKEN` —
 * matching what `composeCredentialEnv` would emit). Returns one
 * entry per test case whose role lacks credentials in the env.
 *
 * Reads from `authEnv` rather than the raw `credentials` array on
 * purpose: the env map IS the contract for the MCP subprocess, so
 * checking it directly mirrors what the fixture spec's
 * `assertCredentialEnv` will see at runtime. Any divergence between
 * `composeCredentialEnv` and this check would be the same bug class.
 *
 * Pure, side-effect-free. The caller (`runGeneratorPhase`)
 * interprets the result: emit a clear log, checkpoint the test case
 * as failed with the missing-role reason, and skip the MCP
 * invocation entirely. Without this preflight an upstream
 * credential-configuration regression manifests as the agent burning
 * iteration budget against `assertCredentialEnv: missing env var(s)`
 * MCP errors. */
export function findMissingCredentialsForRoles(
  testCases: TestCaseRow[],
  authEnv: Record<string, string>,
): MissingCredentialForRole[] {
  const missing: MissingCredentialForRole[] = []
  for (const tc of testCases) {
    if (tc.type === 'fixture') continue
    const role = tc.role?.trim()
    if (!role) continue
    const usernameKey = getEnvKey(role, 'USERNAME')
    const tokenKey = getEnvKey(role, 'TOKEN')
    const hasCredential = !!authEnv[usernameKey] || !!authEnv[tokenKey]
    // A safety net: a "no login" word (anonymous/guest/public/...) with no
    // saved credential is a signed-out test, not a missing sign-in. Skip it
    // rather than block. This un-ensnares rows stored before the shred-seam
    // guard (e.g. a test already blocked as role="anonymous"): the next run
    // that includes it stops false-blocking. If a credential by that name
    // DOES exist it is a real role and falls through to the normal check.
    if (!hasCredential && isNoLoginRole(role)) continue
    if (!hasCredential) {
      missing.push({ testCaseId: tc._id, testCaseName: tc.name, role })
    }
  }
  return missing
}

/**
 * How a role-tagged test's sign-in resolves — the SINGLE
 * definition of "this role can't sign in", shared by every layer that
 * needs to say so.
 *
 * Two producers ask the question from different data: the planner's
 * persist step knows it from repository lookups (is there a credential?
 * did the role join to a sign-in fixture?), and the generator's preflight
 * knows it from the composed auth env plus the variant's sign-in fixtures.
 * Rather than force one data source on both, they each compute the two
 * booleans and share THIS classification and its wording — so "missing"
 * means exactly one thing everywhere, and the operator sees consistent
 * language wherever it surfaces.
 *
 * Ordering is deliberate: a missing credential is reported ahead of a
 * missing sign-in setup, because the credential is the thing the operator
 * actually has to supply — the sign-in setup is built from it.
 */
export type RoleSignInResolution = 'ready' | 'no-credential' | 'no-sign-in-setup'

/** Classify a role-tagged test's sign-in readiness. See
 * `RoleSignInResolution` for why the inputs are booleans rather than a
 * repository or an env map. */
export function classifyRoleSignIn(input: {
  hasCredential: boolean
  hasSignInSetup: boolean
}): RoleSignInResolution {
  if (!input.hasCredential) return 'no-credential'
  if (!input.hasSignInSetup) return 'no-sign-in-setup'
  return 'ready'
}

/**
 * The operator-facing sentence for an unresolvable role. Plain
 * language — names what is missing and what to do, never "dependency",
 * "binding", "env var", or an internal symbol.
 *
 * The no-sign-in-setup case was once SILENT: the planner dropped
 * the link and the test ran unauthenticated, failing at the app's login
 * wall with nothing pointing at the cause.
 */
export function describeRoleSignInProblem(
  role: string,
  resolution: Exclude<RoleSignInResolution, 'ready'>,
): string {
  if (resolution === 'no-credential') {
    return (
      `This test signs in as "${role}", but no sign-in details are saved for that name. ` +
      `Add them in Test Data — and check the spelling if you saved them under a different name.`
    )
  }
  return (
    `This test signs in as "${role}", and the sign-in details are saved, but no sign-in ` +
    `setup was created for that name — so the test would run signed out. Use New Test on the ` +
    `Tests page so OttoTester can build the sign-in step (Resume Tests does not build one), or add it yourself in Test Data.`
  )
}

/** One role-tagged test whose role has sign-in details but NO sign-in
 * setup to use them. Shape mirrors `MissingCredentialForRole` so
 * the generator's preflight handler treats the two identically. */
export interface TestWithoutSignInSetup {
  testCaseId: string
  testCaseName: string
  role: string
}

/**
 * Fail-loud preflight: a regular test tagged with a role that has
 * a credential but NO sign-in fixture. The planner's persist step wires a
 * role-tagged test to its sign-in fixture when the role resolves; when it
 * doesn't, the link was silently dropped and the test runs signed out —
 * failing at the app's login wall with no explanation. This surfaces it on
 * the affected test BEFORE it executes.
 *
 * `signInSetupRoles` is the set of roles that HAVE a sign-in fixture on
 * the variant, already folded with `normalizeRole` by the caller —
 * so a case difference is never reported as missing.
 *
 * Scoped to regular tests: fixtures are excluded (a sign-in fixture is
 * itself the setup, and a state fixture is identified by its state, not
 * its role), matching `findMissingCredentialsForRoles`. Roles with no
 * credential at all are left to that preflight, so the two never
 * double-report the same test. Pure + side-effect-free.
 */
export function findRoleTaggedTestsWithoutSignIn(
  testCases: TestCaseRow[],
  authEnv: Record<string, string>,
  signInSetupRoles: ReadonlySet<string>,
): TestWithoutSignInSetup[] {
  const missing: TestWithoutSignInSetup[] = []
  for (const tc of testCases) {
    if (tc.type === 'fixture') continue
    const role = tc.role?.trim()
    if (!role) continue
    const hasCredential =
      !!authEnv[getEnvKey(role, 'USERNAME')] || !!authEnv[getEnvKey(role, 'TOKEN')]
    const resolution = classifyRoleSignIn({
      hasCredential,
      hasSignInSetup: signInSetupRoles.has(normalizeRole(role)),
    })
    if (resolution === 'no-sign-in-setup') {
      missing.push({ testCaseId: tc._id, testCaseName: tc.name, role })
    }
  }
  return missing
}

/** One fixture-backed test case (a curated sign-in helper) whose sign-in
 * ENTRY url resolves from none of the runtime sources. Shape mirrors
 * `MissingCredentialForRole` so the generator's preflight handler treats it
 * identically. */
export interface FixtureWithUnresolvableEntry {
  testCaseId: string
  testCaseName: string
  role: string
}

/** Fail-loud preflight: every fixture-backed role with a curated sign-in
 * helper needs a `LOGIN_URL` available in the MCP subprocess env (the
 * curated template asserts on it as its first line). Without it, the agent
 * burns iteration budget against `assertCredentialEnv: missing env var(s)`
 * MCP errors. This returns every fixture-backed role whose `LOGIN_URL`
 * resolves from neither source:
 *   1. the `signInEntryUrl` stamped on the fixture plan (the observer's
 *      capture from a `browser_navigate` to the sign-in URL), or
 *   2. the operator-typed sign-in address in `AUTH_<ROLE>_LOGIN_URL`.
 *
 * Only fixture-backed roles (a curated helper, i.e. a `sourceLibraryId`)
 * are gated. Pure + side-effect-free; the caller checkpoints each returned
 * case as failed BEFORE invoking the MCP agent. Mirrors
 * `findMissingCredentialsForRoles` so the two preflights stay symmetric. */
export function findFixturesWithUnresolvableEntry(
  testCases: TestCaseRow[],
  authEnv: Record<string, string>,
): FixtureWithUnresolvableEntry[] {
  const blocked: FixtureWithUnresolvableEntry[] = []
  for (const tc of testCases) {
    if (tc.type !== 'fixture' || !tc.sourceLibraryId) continue
    const role = tc.role?.trim()
    if (!role) continue
    const fromPlan = tc.signInEntryUrl?.trim()
    const fromEnv = authEnv[getEnvKey(role, 'LOGIN_URL')]?.trim()
    // A usable recording IS a way to reach the sign-in form, so it
    // satisfies the entry-address requirement. `isUsableRecording` is the one
    // definition of "usable" everywhere; the recording replaces an address the
    // operator would otherwise have to know.
    const hasUsableRecording = isUsableRecording(tc.signInNavigation, tc.sourceLibraryId)
    if (!fromPlan && !fromEnv && !hasUsableRecording) {
      blocked.push({ testCaseId: tc._id, testCaseName: tc.name, role })
    }
  }
  return blocked
}
