/**
 * Better Auth instance — single point of configuration for OttoTester's
 * auth backend.
 *
 * - Stack: Better Auth 1.x + MongoDB adapter, mounted in Express via
 *   `toNodeHandler` (see apps/server/src/index.ts).
 * - Persistence: reuses the existing Mongoose connection's underlying
 *   `MongoClient` so Better Auth's collections (user, session,
 *   organization, member, invitation, account, verification) live in
 *   the same MongoDB instance as OttoTester's domain data. No second
 *   connection pool. `transaction: false` because our local Mongo is
 *   a standalone instance (no replica set).
 * - Plugins: Organization plugin enabled from day one (members,
 *   roles, invitations). Workspaces (OttoTester's tenancy unit) live
 *   *under* an organization via `Workspace.orgId` — one org can own
 *   many workspaces.
 * - Auth methods (Phase 1 locked): email/password (always),
 *   Google, GitHub and Microsoft sign-in, each only when its ID and
 *   secret are set (see `socialProviders.ts`). An installed copy never
 *   sets them.
 * - Email verification: required by default. Bypassed in dev when
 *   `DISABLE_EMAIL_VERIFICATION=true` AND `NODE_ENV !== 'production'`
 *   (that one is ignored in prod regardless of the env var), and also
 *   whenever there is no way to send the mail at all.
 * - Sessions: cookie-based, HttpOnly + SameSite (defaults). CSRF
 *   protection via Better Auth's built-in token rotation.
 *
 * Initialization order matters: this module exports a function that
 * builds the auth instance once Mongoose has connected, because the
 * adapter needs the connected `MongoClient` and `Db`. The server
 * entrypoint calls `createBetterAuth()` after `connectDB()` resolves.
 */
import { randomBytes } from 'node:crypto'
import { betterAuth, type BetterAuthOptions } from 'better-auth'
import { mongodbAdapter } from 'better-auth/adapters/mongodb'
import { organization, admin, jwt } from 'better-auth/plugins'
import { apiKey } from '@better-auth/api-key'
import { sso } from '@better-auth/sso'
import { oauthProvider } from '@better-auth/oauth-provider'
import {
  AGENT_SCOPES,
  agentReturnAddressProblem,
  codingAgentResource,
  codingAgents,
} from './agentConnections.js'
import {
  accountServiceOAuthClient,
  assertHandoffScope,
  handoffSettingsPresent,
  customClaimsForOrgs,
  internalClaim,
  standardProfileClaims,
} from './accountServiceOAuth.js'
import { accountScope } from '@server/infrastructure/accounts/accountServiceConfig.js'
import { createAccessControl } from 'better-auth/plugins/access'
import {
  defaultStatements,
  ownerAc,
  adminAc,
  memberAc,
} from 'better-auth/plugins/organization/access'
import mongoose from 'mongoose'
import { withEncryptedSsoSecret } from './ssoSecretAtRest.js'
import { socialProvidersFromEnv } from './socialProviders.js'

import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'

/** Access-control config for the org plugin's four-role set
 * (owner / admin / tester / reviewer). Phase 8 added `tester`
 * (renamed from Better Auth's default `member`) and `reviewer` —
 * Better Auth's createInvitation validates the body's `role` field
 * against this set, so unknown roles must be registered here.
 *
 *   - `owner`    inherits Better Auth's `ownerAc`  (full control)
 *   - `admin`    inherits Better Auth's `adminAc`  (manage members/settings)
 *   - `tester`   inherits Better Auth's `memberAc` (standard contributor;
 *                  the role formerly called `member`)
 *   - `reviewer` is read-only — same statements as memberAc but the
 *                  app-level route guards block it from writes too. */
const ac = createAccessControl(defaultStatements)
const orgRoles = {
  owner: ac.newRole({ ...ownerAc.statements }),
  admin: ac.newRole({ ...adminAc.statements }),
  tester: ac.newRole({ ...memberAc.statements }),
  reviewer: ac.newRole({ ...memberAc.statements }),
}
import {
  sendPasswordResetEmail,
  sendVerificationEmail,
  sendEmailChangeVerificationEmail,
  sendWelcomeEmail,
  sendInvitationEmail,
} from '@server/infrastructure/email/index.js'
import { canSend } from '@server/infrastructure/email/transport.js'
import { BASE_ERROR_CODES } from 'better-auth'
import { findUserByEmail } from '@server/infrastructure/auth/userRepository.js'
import { hashPassword } from 'better-auth/crypto'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { isPasswordCompromised } from '@server/infrastructure/auth/hibp.js'
import { SSO_DOMAIN_RECORD_PREFIX } from '@ottotester/shared-types'
import { CLIENT_ADDRESS_HEADER } from '@server/infrastructure/web/clientAddress.js'

/** Where the auth library finds the caller's address: only the header
 * set from `req.ip` on every auth request (`passClientAddress`). */
export const AUTH_CLIENT_ADDRESS = { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] }

/** Stable code surfaced via Better Auth's `{ error: { code, message } }`
 * response shape when the HIBP screen rejects a candidate password.
 * The frontend keys off this code (defense-in-depth) so it can render
 * the friendly message even if the server-side text ever drifts. */
export const PASSWORD_COMPROMISED_CODE = 'PASSWORD_COMPROMISED'

/** User-facing message — short, action-oriented, no jargon. Matches the
 * frontend's hardcoded fallback for `code === PASSWORD_COMPROMISED_CODE`,
 * so the wording stays in sync across both ends. */
export const PASSWORD_COMPROMISED_MESSAGE =
  'This password appears on known-breach lists. Try a different one.'

/** Code + message for a signup that carries a plan the pricing page
 * doesn't offer (unknown, contact-sales, or a paid plan whose prices haven't
 * synced). The account-creation guard throws `APIError('BAD_REQUEST', ...)`
 * with this code so a scripted signup can't store an unusable plan on the user
 * record. Plain language — the operator is told what to do next. */
export const INVALID_SIGNUP_PLAN_CODE = 'INVALID_SIGNUP_PLAN'
export const INVALID_SIGNUP_PLAN_MESSAGE =
  'Choose a plan from the pricing page to get started.'

const REQUIRED_KEY_BYTES = 32

/** Wire-in for Better Auth's `emailAndPassword.password.hash` hook
 * (the only password-hashing path — every signup / change-password /
 * reset-password flow goes through it).
 *
 * Contract:
 *   1. Screen the candidate against the HIBP breach corpus
 *      (k-anonymity range API; full hash never leaves this
 *      server).
 *   2. Compromised → throw an `APIError` with status 400 +
 *      `code: PASSWORD_COMPROMISED_CODE` + the friendly message.
 *      Throwing a plain `Error` would surface as a generic
 *      500 / "Failed to change password" — `APIError` is what
 *      Better Auth's client serializes into the
 *      `{ error: { code, message, status } }` shape the UI reads.
 *   3. Happy path → fall through to Better Auth's default Scrypt
 *      hash so `verifyPassword` works on the reverse path.
 *
 * Exported so the wire-in contract is unit-testable directly —
 * the integration suites run with `HIBP_SCREENING_ENABLED=false`,
 * so without an explicit unit test the "compromised → throw" path
 * would have zero coverage and could silently regress. */
export async function hashPasswordWithBreachCheck(password: string): Promise<string> {
  if (await isPasswordCompromised(password)) {
    throw new APIError('BAD_REQUEST', {
      code: PASSWORD_COMPROMISED_CODE,
      message: PASSWORD_COMPROMISED_MESSAGE,
    })
  }
  return hashPassword(password)
}

/** Validate `BETTER_AUTH_SECRET` at boot. Same shape contract as
 * `MASTER_KEY` (32 bytes base64). Called by the server entrypoint
 * before Mongo connects so a misconfigured deploy fails immediately. */
export function assertBetterAuthSecret(): void {
  const raw = process.env.BETTER_AUTH_SECRET
  if (!raw || !raw.trim()) {
    throw new Error(
      '[auth] BETTER_AUTH_SECRET env var is missing. Generate one with `openssl rand -base64 32` (or `node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"`) and add to .env. Refusing to start without it.',
    )
  }
  // Buffer.from(_, 'base64') is permissive — it silently ignores invalid
  // chars, so the length check below would catch malformed input but with
  // a confusing "decodes to N bytes" message. Validate the canonical
  // base64 charset explicitly first.
  const trimmed = raw.trim()
  const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
  if (!STRICT_BASE64.test(trimmed)) {
    throw new Error('[auth] BETTER_AUTH_SECRET is not valid base64.')
  }
  const decoded = Buffer.from(trimmed, 'base64')
  if (decoded.length !== REQUIRED_KEY_BYTES) {
    throw new Error(
      `[auth] BETTER_AUTH_SECRET decodes to ${decoded.length} bytes, expected ${REQUIRED_KEY_BYTES}. Regenerate with the openssl/node one-liner.`,
    )
  }
}

/**
 * Whether to bypass email verification at signup.
 *
 * Two independent reasons, and the second was added later.
 *
 * The env var stays a dev-only shortcut, ignored when
 * `NODE_ENV=production`, because it says "skip a security step" without
 * saying why and a deployed install should never take it by accident.
 *
 * `EMAIL_PROVIDER=none` is different in kind. It is a deliberate
 * statement that this install has nowhere to send mail, so it holds
 * whatever `NODE_ENV` says. Requiring a verification mail that cannot be
 * sent locks the first user out of a system running on their own
 * machine, and "production" is our word for our deploy anyway: someone
 * running a packaged image on a laptop has that set without ever
 * choosing it.
 */
function emailVerificationDisabled(): boolean {
  if (!canSend()) return true
  const disabled = process.env.DISABLE_EMAIL_VERIFICATION === 'true'
  const isProd = process.env.NODE_ENV === 'production'
  return disabled && !isProd
}

/** Process-wide Better Auth singleton, populated by the server
 * entrypoint after `createBetterAuth()`. Middleware reads this to call
 * `auth.api.getSession({...})` for session resolution. Tests build
 * their own factory output and never go through the singleton. */
let _authSingleton: ReturnType<typeof createBetterAuth> | null = null

/** Returns the live Better Auth instance. Throws if called before
 * boot wired the singleton — that's a setup bug, not a runtime
 * condition to recover from. */
export function getAuth(): ReturnType<typeof createBetterAuth> {
  if (!_authSingleton) {
    throw new Error(
      '[auth] getAuth() called before Better Auth was initialized. The server entrypoint must call createBetterAuth() once Mongo is connected.',
    )
  }
  return _authSingleton
}

/** Records the singleton for subsequent `getAuth()` calls. Called
 * once by the server entrypoint after `createBetterAuth()`; calling
 * twice surfaces accidental re-init by throwing. */
export function setAuthSingleton(auth: ReturnType<typeof createBetterAuth>): void {
  if (_authSingleton) {
    throw new Error('[auth] setAuthSingleton called twice — Better Auth instance already initialized.')
  }
  _authSingleton = auth
}

/**
 * The link a person follows to set a new password. It opens the
 * frontend's reset-confirm screen, not Better Auth's own GET handler,
 * which answers with raw JSON. The reset email and the server command
 * both build it here, so the two links cannot drift apart.
 */
export function passwordResetUrl(token: string): string {
  return `${frontendBaseUrl()}/auth/reset-confirm?token=${encodeURIComponent(token)}`
}

/**
 * Refuse an email sign-up whose address already has an account, before
 * Better Auth handles it.
 *
 * With email verification on, Better Auth answers such a sign-up exactly
 * like a new one and sends nothing, so a stranger cannot learn which
 * addresses have accounts. The cost is that the real owner sits on
 * "Check your inbox" waiting for an email that never comes. We tell them
 * on the sign-up screen instead. That also tells anybody who tries an
 * address whether it has an account, and that trade was made on purpose.
 *
 * The lookup ignores capitalization, so an older row stored with capitals
 * still counts. The error is Better Auth's own code, the one it raises
 * itself when verification is off, so the screen reads both the same way.
 */
export const refuseExistingEmailSignUp = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== '/sign-up/email') return
  const email = (ctx.body as { email?: unknown } | undefined)?.email
  if (typeof email !== 'string' || !email.trim()) return
  if (await findUserByEmail(email)) {
    throw APIError.from('UNPROCESSABLE_ENTITY', BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL)
  }
})

/** Better Auth's default lifetime for a reset token, in seconds, used
 * when the options leave it unset. Better Auth 1.7.4 applies the same
 * fallback in `requestPasswordReset`. */
const DEFAULT_RESET_TOKEN_SECONDS = 3600

/**
 * Make a password reset token for one user and return its link, with no
 * email sent.
 *
 * For whoever runs the server, when email is off or nobody can sign in.
 * The token goes through Better Auth's own storage, the same call its
 * forgot-password endpoint makes, so it is stored, expires and is used
 * up exactly like an emailed one. Writing the row by hand would copy
 * Better Auth's storage rules (id conversion, any identifier hashing)
 * and break silently when they change.
 *
 * The link is returned, never logged: it is as good as the password.
 */
export async function createPasswordResetLink(
  auth: ReturnType<typeof createBetterAuth>,
  userId: string,
): Promise<string> {
  const ctx = await auth.$context
  // Read through the general options type: ours leaves the lifetime
  // unset, so the narrow inferred type has no such field.
  const options: BetterAuthOptions = ctx.options
  const seconds =
    options.emailAndPassword?.resetPasswordTokenExpiresIn ?? DEFAULT_RESET_TOKEN_SECONDS
  // 18 random bytes make 24 URL-safe characters, the same length as the
  // token Better Auth makes for an emailed reset.
  const token = randomBytes(18).toString('base64url')
  await ctx.internalAdapter.createVerificationValue({
    value: userId,
    identifier: `reset-password:${token}`,
    expiresAt: new Date(Date.now() + seconds * 1000),
  })
  return passwordResetUrl(token)
}

/** Compose the Better Auth instance. Caller must have:
 *   1. Validated env vars via `assertBetterAuthSecret()`
 *   2. Connected mongoose (so we can reach the live `MongoClient`).
 *   3. Resolved the current superadmin user ids (see
 *      `superadminBootstrap.runSuperadminBootstrap` +
 *      `listSuperadminUserIds`) and threaded them in as
 *      `opts.superadminUserIds`. These flow into the admin plugin's
 *      `adminUserIds` allowlist so impersonation routes accept them as
 *      authoritative — orthogonal to org roles, matching the
 *      flag-based superadmin model.
 *
 * Returns the configured `auth` object whose `.handler` mounts on
 * Express and whose `.api.*` methods are used by route handlers
 * that need session info. */
export function createBetterAuth(
  opts: {
    superadminUserIds?: readonly string[]
    /**
     * Validate the `signupPlanTier` a client passes to `signUp.email`
     * against the canonical set of self-serve plans, injected so this layer
     * never imports `domain/plans`. The entrypoint wires it to
     * `planRepository.isSelfServeSignupTier`. When omitted (tests that don't
     * need it, self-host without the catalog), the create-time plan guard is a
     * no-op. Returns true for an accepted tier, false to reject the signup.
     */
    isValidSignupPlanTier?: (tier: string) => Promise<boolean>
    /**
     * The organizations a person belongs to, for the OAuth
     * handoff's ID-token claims. Injected for the same reason as
     * `isValidSignupPlanTier`: this layer must not import `domain/orgs`.
     * The entrypoint wires it to `listOrgsForUser`. When omitted (tests,
     * or an install that hands nobody over) the claims are simply empty.
     */
    resolveUserOrgs?: (
      userId: string,
    ) => Promise<ReadonlyArray<{ id: string; role: string }>>
    /**
     * Whether a person is a global admin of the whole engine (a
     * superadmin), for the handoff's internal-staff claim. Injected for
     * the same reason as `resolveUserOrgs`, and wired at boot to
     * `isSuperadminUser`, which reads the `superadminGrants` collection
     * (the source of truth), not the lagging `users.isSuperadmin` flag.
     * Omitted (tests, or an install that hands nobody over) means the
     * claim is simply absent.
     */
    resolveIsGlobalAdmin?: (userId: string) => Promise<boolean>
    /**
     * Runs after every account is created, however it was made: the
     * sign-up form, sign-in with another service, single sign-on, or an
     * admin adding someone. The entrypoint wires it to the global-admin
     * seed, so the first account on an install with no global admin
     * becomes one without a restart. A failure is logged and never
     * fails the sign-up; the next start retries the same seed.
     */
    afterUserCreated?: () => Promise<void>
  } = {},
) {
  const conn = mongoose.connection
  if (conn.readyState !== 1) {
    throw new Error(
      `[auth] createBetterAuth called before mongoose connected (readyState=${conn.readyState}). Call after connectDB resolves.`,
    )
  }
  // mongoose.connection.getClient() returns the underlying MongoClient
  // that the Mongoose connection was established with. Sharing it
  // avoids a second connection pool.
  const client = conn.getClient()
  const db = conn.db
  if (!db) {
    throw new Error('[auth] mongoose.connection.db is undefined; cannot build adapter.')
  }

  // Google, GitHub and Microsoft, each only when its ID and secret are
  // both set. Worked out in socialProviders.ts, which the public settings
  // route also reads, so the sign-in page shows exactly these.
  const socialProviders = socialProvidersFromEnv()

  const trustedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:8090')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

  // Friendly OAuth-error landing page. better-auth's default
  // /api/auth/error renders as a debug screen with an "Ask AI" link
  // — not appropriate for end users. We send every auth-API failure
  // (declined consent, redirect_uri_mismatch, etc.) to our own
  // /auth/error page, which parses the ?error code + description
  // and renders user-friendly copy. The client-side
  // `errorCallbackURL` option on signIn.social is the documented
  // surface for this but ships broken for social-flow callbacks
  // (better-auth#1580), so the server-side onAPIError.errorURL is
  // what actually fires for the case the user just hit (declined
  // Microsoft consent → defaults to /api/auth/error).
  const oauthErrorURL = `${frontendBaseUrl()}/auth/error`

  // Only a server that hosts customers hands them over; on an
  // install-scope server this refuses to start. Before the client is read,
  // so a refused server never validates (and quotes back) the values.
  assertHandoffScope(handoffSettingsPresent(), accountScope())

  // Whether this install signs hosted customers in to an account
  // service. Null on every install that does not, and then the
  // two plugins below are never mounted, so the OAuth doors do not
  // exist. Read once here rather than inside the plugin list so a
  // partial config throws at boot, before anything is built.
  const accountOAuth = accountServiceOAuthClient()

  /**
   * The organization and role we vouch for, read from the person the
   * token is being minted for.
   *
   * `customClaimsForOrgs` decides what org and role to emit: exactly one
   * organization is named; zero or several name nothing, so a person who
   * belongs to two organizations never has the wrong one guessed. This
   * pair rides on BOTH the ID token and UserInfo.
   */
  const orgRoleClaims = async (
    userId: string | number,
  ): Promise<Record<string, string>> => {
    if (!opts.resolveUserOrgs) return {}
    return customClaimsForOrgs(await opts.resolveUserOrgs(String(userId)))
  }

  /**
   * The internal-staff claim, read live from the grant on every token
   * build. Sent regardless of org count, unlike org/role, so it rides on
   * both hooks alongside `orgRoleClaims`.
   */
  const internalStaffClaim = async (
    userId: string | number,
  ): Promise<Record<string, true>> => {
    if (!opts.resolveIsGlobalAdmin) return {}
    return internalClaim(await opts.resolveIsGlobalAdmin(String(userId)), accountScope())
  }

  // The standard profile and email claims for the ID token, which
  // oauth-provider leaves off it (they live on UserInfo, which we bypass).
  // `standardProfileClaims` in accountServiceOAuth. In production a person
  // cannot sign in without a verified email, so email_verified is true for
  // anyone the engine hands over.

  return betterAuth({
    secret: process.env.BETTER_AUTH_SECRET!,
    baseURL: process.env.BETTER_AUTH_URL || 'http://localhost:3002',
    trustedOrigins,
    onAPIError: {
      // `throw: false` (the default) keeps the response shape
      // unchanged for callers that handle errors themselves; the
      // `errorURL` only redirects the BROWSER-facing flows that
      // would otherwise land on the default error page.
      errorURL: oauthErrorURL,
      onError: (err: unknown) => {
        // Log on every auth-API failure for support visibility —
        // the friendly page strips most provider-noise, so the
        // backend logs are the source of truth when a customer
        // reports a failed sign-in. Pass the raw `err` as a second
        // argument so stack traces + `cause` chains survive the
        // log call — losing them via `String(err)` would force
        // every triage to recreate the failure locally.
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[auth] API error redirecting user to /auth/error: ${msg}`, err)
      },
    },
    // Wrapped so a customer's identity-provider client secret is
    // encrypted at rest. The SSO plugin stores it in clear
    // text inside a JSON column and offers no hook on that model, and
    // every access it makes goes through this adapter — see
    // `ssoSecretAtRest.ts` for why that is the seam. Every model other
    // than the connection row passes straight through.
    database: withEncryptedSsoSecret(mongodbAdapter(db, {
      client,
      // Local Mongo is standalone (no replica set); transactions
      // would error. Production deployment with replica sets can
      // flip this to true via env var if desired.
      transaction: false,
    })),
    // Override Better Auth's default singular collection names so
    // every collection in this DB follows the plural Mongo idiom
    // (`users`, `sessions`, ...). Without these overrides the auth
    // collections land at `user`, `session`, etc., while every
    // Mongoose-managed collection in this app (workspaces,
    // applications, variants, ...) is plural. The migration that
    // renames the existing singular collections to plural lives at
    // `apps/server/src/db/migrations/renameCollectionsToPlural.ts`
    // and runs at boot.
    // `user` config is merged below with the welcome-email
    // `additionalFields` extension; consolidating here keeps a
    // single source of truth for user-table modeling.
    session: { modelName: 'sessions' },
    account: { modelName: 'accounts' },
    // The caller's address, for the sign-in rate limit and the session
    // list, read only from the header the server sets from `req.ip`
    // (`infrastructure/web/clientAddress.ts`), never from one a caller sent.
    advanced: { ipAddress: AUTH_CLIENT_ADDRESS },
    verification: { modelName: 'verifications' },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: !emailVerificationDisabled(),
      // Password policy — NIST SP 800-63B §5.1.1.2 aligned. See
      // docs/adrs/README.md#0011-password-policy for the rationale.
      //   - 8-char floor: NIST minimum for memorized secrets.
      //   - 64-char cap: NIST minimum-acceptable maximum;
      //     permissive enough for passphrases, defends against
      //     Argon2-DoS via multi-kilobyte hash inputs.
      //   - No composition rules and no rotation policy are
      //     intentionally absent — composition + rotation degrade
      //     real-world password quality per the empirical research
      //     SP 800-63B Appendix A cites.
      //   - HIBP breach-list screening — the `password.hash` hook
      //     below intercepts every sign-up / change-password /
      //     reset-password flow and rejects compromised passwords
      //     BEFORE storing the hash. Closes the ADR 0011
      //     §5.1.1.2(8) follow-up.
      minPasswordLength: 8,
      maxPasswordLength: 64,
      password: {
        // Custom hash hook = HIBP screen → throw on compromised
        // → fall through to Better Auth's default Scrypt hash.
        // Extracted into a named exported function so the wire-in
        // is unit-testable without booting Better Auth (so the
        // contract that this hook *will* reject compromised passwords
        // cannot silently regress, even with
        // HIBP_SCREENING_ENABLED=false set in the integration suite).
        hash: hashPasswordWithBreachCheck,
      },
      sendResetPassword: async ({ user, token }) => {
        // Send the user to the FRONTEND reset-confirm screen with the
        // token. The frontend collects the new password and calls
        // authClient.resetPassword({ newPassword, token }) — that round-trip
        // hits the backend's POST /reset-password endpoint. The default
        // `url` Better Auth provides points at the backend's GET handler,
        // which renders raw JSON.
        const resetUrl = passwordResetUrl(token)
        await sendPasswordResetEmail({
          to: user.email,
          resetUrl,
          recipientName: user.name,
        })
      },
    },
    // Runs before every auth request. Today it only refuses a sign-up
    // for an address that already has an account (see the function).
    hooks: {
      before: refuseExistingEmailSignUp,
    },
    emailVerification: {
      // Send the "verify your email" mail on signup ONLY when verification is
      // actually required — the same condition that gates `requireEmailVerification`
      // above. When verification is disabled (dev / self-host with the flag),
      // `signUp.email` signs the user in immediately, which fires the welcome
      // email; a simultaneous "please verify" mail for something nothing
      // enforces is contradictory noise. Keeping the two toggles aligned means:
      // verification on → verify mail, welcome only after verifying; verification
      // off → no verify mail, just the welcome. Two things turn it off: the
      // dev-only flag, which `NODE_ENV=production` ignores, and
      // `EMAIL_PROVIDER=none`, which holds whatever `NODE_ENV` says because
      // an install with nowhere to send cannot verify anyone.
      sendOnSignUp: !emailVerificationDisabled(),
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, token }) => {
        // Same pattern as sendResetPassword: hand the user a frontend URL
        // so they land on /auth/verify-email which calls
        // authClient.verifyEmail({ query: { token } }) and shows a real
        // success/error UI rather than the backend's JSON response.
        const verificationUrl = `${frontendBaseUrl()}/auth/verify-email?token=${encodeURIComponent(token)}`
        await sendVerificationEmail({
          to: user.email,
          verificationUrl,
          recipientName: user.name,
        })
      },
    },
    socialProviders,
    // Fire the welcome email exactly once per user, on the first
    // session creation that follows their email verification. The
    // `welcomeEmailSentAt` field on the user gates re-sends. The
    // boot migration `backfillWelcomeEmailSentAt` stamps this for
    // pre-Phase-5c-2 users so they don't get a "welcome" email
    // they shouldn't get.
    user: {
      modelName: 'users',
      // Email change with verification. Better Auth's
      // changeEmail API enqueues the new address and sends a
      // verification link to it; the change applies only when the
      // user clicks. Until then, `user.email` stays at the prior
      // value — keeping it stable matters because email is the
      // login identifier and the user-visible account address
      // (audit rows, members, workspace grants, and permission
      // resolution are all keyed on `userId`, not email, so they
      // continue to work either way; the concern is "the user can
      // still sign in" + "no surprise email-address-flip in the UI
      // until the new address is confirmed reachable").
      changeEmail: {
        enabled: true,
        sendChangeEmailVerification: async (params: {
          user: { email: string; name?: string }
          newEmail: string
          token: string
        }) => {
          const verificationUrl = `${frontendBaseUrl()}/auth/verify-email-change?token=${encodeURIComponent(params.token)}`
          await sendEmailChangeVerificationEmail({
            to: params.newEmail,
            verificationUrl,
            currentEmail: params.user.email,
            recipientName: params.user.name,
          })
        },
      },
      additionalFields: {
        welcomeEmailSentAt: {
          type: 'date',
          required: false,
          input: false,
        },
        // Superadmin flag — orthogonal to org-membership roles. Set to
        // true via the `INITIAL_SUPERADMINS` env bootstrap (see
        // `superadminBootstrap.ts`) and consulted by the
        // `requirePermission` / `requireOrgPermission` middlewares when
        // the caller also sets the `x-superadmin-mode: on` header
        // (opt-in escalation). Sparse-indexed in
        // `ensureSuperadminIndexes()` so the lookup `{ isSuperadmin:
        // true }` stays cheap.
        isSuperadmin: {
          type: 'boolean',
          required: false,
          input: false,
          defaultValue: false,
        },
        // Reserved — middleware behavior deferred to post-v1.
        // Carved out now so the schema doesn't drift when
        // the internal-support tier ships. No code reads this today.
        isInternalSupport: {
          type: 'boolean',
          required: false,
          input: false,
          defaultValue: false,
        },
        // Preferred IANA timezone identifier (e.g. `America/New_York`,
        // `Europe/London`). Editable from Account Settings → Profile.
        // Not yet consumed by any display code — surfaces that need
        // timezone-aware rendering (audit log timestamps, scheduled-run
        // tooltips) read `user.timezone` and fall back to the
        // browser's `Intl.DateTimeFormat().resolvedOptions().timeZone`
        // when absent. Stored as a free-form string so the closed set
        // doesn't bind us to the IANA snapshot at schema-write time.
        timezone: {
          type: 'string',
          required: false,
          input: true,
        },
        // The plan choice a user makes at signup, carried on the user
        // record so it survives to onboarding on ANY device. An earlier
        // design carried it in a same-device browser stash, which a
        // cross-device email verification (sign up on a laptop, click the link
        // on a phone) silently lost — landing the account plan-less. Persisting
        // it here, the instant the account is created, removes that failure
        // mode entirely. `input: true` so the signup form can set them;
        // `returned: false` so they stay out of the session/identity payload —
        // they are consumed exactly once, server-side, at `/api/signup/resolve`
        // (which materializes the canonical `SignupIntent` + ToS consent from
        // them and then clears them). OAuth signups can't pass fields through
        // the provider round-trip, but that round-trip returns to the same
        // browser, so OAuth keeps the same-device stash.
        signupPlanTier: {
          type: 'string',
          required: false,
          input: true,
          returned: false,
        },
        signupPlanInterval: {
          type: 'string',
          required: false,
          input: true,
          returned: false,
        },
        signupAcceptedTerms: {
          type: 'boolean',
          required: false,
          input: true,
          returned: false,
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Reject account creation that carries a `signupPlanTier`
          // the pricing page doesn't offer, BEFORE the user row is written, so
          // a scripted/hand-crafted signup (bypassing the form's redirect) can
          // never store an unusable plan that would later strand the account
          // plan-less at /resolve. Fires only when a plan is present AND a
          // validator was injected — OAuth, admin-created users, and users with
          // no plan field pass through untouched. Throwing `APIError` surfaces
          // as the client-readable `{ error: { code, message, status } }`,
          // same shape as the breach-check reject above.
          before: async (user) => {
            if (!opts.isValidSignupPlanTier) return
            const tier = (user as { signupPlanTier?: unknown }).signupPlanTier
            if (typeof tier !== 'string' || !tier.trim()) return
            if (!(await opts.isValidSignupPlanTier(tier))) {
              throw new APIError('BAD_REQUEST', {
                code: INVALID_SIGNUP_PLAN_CODE,
                message: INVALID_SIGNUP_PLAN_MESSAGE,
              })
            }
          },
          after: async () => {
            if (!opts.afterUserCreated) return
            try {
              await opts.afterUserCreated()
            } catch (err) {
              console.warn('[auth] after-signup step failed:', err instanceof Error ? err.message : err)
            }
          },
        },
      },
      session: {
        create: {
          after: async (session) => {
            // Impersonation telemetry (START events only). The admin
            // plugin's `/admin/impersonate-user` endpoint creates a session
            // with `impersonatedBy` set to the acting superadmin's user id.
            // We record it in the audit log below, without depending
            // on plugin internals. Logged BEFORE the welcome-email
            // claim because the email shouldn't fire for impersonated
            // sessions (real session belongs to a different user).
            //
            // STOP events do NOT come through this hook —
            // `/admin/stop-impersonating` creates a replacement session
            // for the original admin WITHOUT `impersonatedBy`, so this
            // branch is correctly skipped. Stop telemetry is emitted
            // from `betterAuthAdminGate()` instead, which intercepts the
            // stop request at the Express layer.
            const impersonatedBy =
              (session as { impersonatedBy?: string | null }).impersonatedBy ?? null
            if (impersonatedBy) {
              // `auditRepo.record` is the canonical store for
              // impersonation telemetry. Records the
              // START event with actor = impersonating superadmin and
              // target = impersonated user. STOP events are recorded
              // separately in `betterAuthAdminGate` (the stop request
              // creates a NEW session for the original admin WITHOUT
              // `impersonatedBy`, so this hook correctly skips them).
              const sessionId =
                (session as { id?: string; _id?: string }).id
                ?? (session as { _id?: string })._id
                ?? null
              try {
                // Dynamic import INSIDE the try so an import or
                // module-evaluation failure is swallowed alongside
                // the record() failure — the audit hook is
                // best-effort and must NEVER block impersonation
                // session creation.
                const { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } =
                  await import('@server/infrastructure/audit/index.js')
                await auditRepo.record({
                  action: AUDIT_ACTIONS.impersonation.started,
                  actorUserId: impersonatedBy,
                  targetType: AUDIT_TARGET_TYPES.user,
                  targetId: session.userId,
                  meta: { sessionId, via: 'databaseHooks.session.create.after' },
                  result: 'success',
                })
              } catch (err) {
                // Audit infra failure must not block sign-in /
                // impersonation start — log and move on.
                console.warn(
                  '[audit] failed to record impersonation.started:',
                  err instanceof Error ? err.message : String(err),
                )
              }
              // Don't run the welcome-email gate for an impersonation
              // session — `userColl.findOneAndUpdate` below would
              // claim the slot for the impersonated user and the
              // welcome email would fire on their next real sign-in.
              return
            }
            try {
              const conn = mongoose.connection
              const userColl = conn.db?.collection('users')
              if (!userColl) return

              // Two correctness concerns the naive find-then-update
              // pattern misses:
              //
              //   1. Race: two concurrent session creates can both
              //      observe the unset field and both fire the email.
              //      Solved with a single `findOneAndUpdate` that
              //      atomically claims the slot — only the winner
              //      gets back a `before` doc.
              //   2. ID coercion: Better Auth's mongo adapter stores
              //      24-hex-char ids as `ObjectId`, but
              //      `session.userId` is a string. A bare-string
              //      filter would silently miss the user. The shared
              //      `asId` helper handles ObjectId-vs-string the
              //      same way orgRepository does.
              const { asId } = await import('@server/domain/orgs/orgRepository.js')
              // `includeResultMetadata: false` makes the driver return
              // the document itself (not a `ModifyResult` wrapper with
              // `.value`). Without this, the cast below would silently
              // read `email`/`name` off the wrapper object and the
              // welcome email would never send. The mongodb v6+ driver
              // defaults to this behavior anyway, but pinning it
              // explicitly hedges against driver upgrades.
              const claim = (await userColl.findOneAndUpdate(
                {
                  _id: asId(session.userId),
                  // Match users where the field is unset OR null.
                  // Both states mean "welcome email never sent."
                  $or: [
                    { welcomeEmailSentAt: { $exists: false } },
                    { welcomeEmailSentAt: null },
                  ],
                } as never,
                { $set: { welcomeEmailSentAt: new Date() } },
                { returnDocument: 'before', includeResultMetadata: false },
              )) as { email?: string; name?: string } | null

              // Lost the race (or no matching user) — nothing to do.
              if (!claim || !claim.email) return

              try {
                await sendWelcomeEmail({
                  to: claim.email,
                  appUrl: frontendBaseUrl(),
                  recipientName: claim.name,
                })
              } catch {
                // Send failed AFTER we claimed the slot. Roll back
                // the claim so the next sign-in re-tries. Better
                // than silently swallowing — the email is UX polish
                // but missing it entirely is worse than a delay.
                await userColl.updateOne(
                  { _id: asId(session.userId) } as never,
                  { $set: { welcomeEmailSentAt: null } },
                )
              }
            } catch {
              // Welcome-email failure must not block sign-in. The
              // mail is UX polish; the auth flow itself is what
              // matters here.
            }
          },
        },
        // Audit session deletion (sign-out,
        // explicit `/revoke-session`, expiry-based cleanup). Fires
        // once per session row removed. The hook runs after the
        // delete commits, so the session object passed in IS the
        // row that was removed (with `userId` populated).
        delete: {
          after: async (session) => {
            try {
              const { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } =
                await import('@server/infrastructure/audit/index.js')
              const sessionId =
                (session as { id?: string; _id?: string }).id
                ?? (session as { _id?: string })._id
                ?? null
              await auditRepo.record({
                action: AUDIT_ACTIONS.auth.session_revoked,
                // Actor and target collapse here — a user revoking
                // their own session is acting on themselves. When
                // an admin-revoke surface eventually exists (not
                // today) actor would diverge from target; the
                // schema is ready for it.
                actorUserId: session.userId,
                targetType: AUDIT_TARGET_TYPES.session,
                targetId: String(sessionId ?? 'unknown'),
                meta: {
                  via: 'databaseHooks.session.delete.after',
                  // `impersonatedBy` is set on impersonation
                  // sessions — preserving it here lets a later
                  // query correlate the revoke with the
                  // impersonation.started event.
                  impersonatedBy:
                    (session as { impersonatedBy?: string | null })
                      .impersonatedBy ?? null,
                },
                result: 'success',
              })
            } catch (err) {
              console.warn(
                '[audit] failed to record auth.session_revoked:',
                err instanceof Error ? err.message : String(err),
              )
            }
          },
        },
      },
      // Audit account updates. The only currently
      // mutable account-row field in this codebase is the password
      // (no OAuth providers, no token refresh, no email-change-on-
      // account-row), so every after-update event corresponds to a
      // password change. If future plugins make account.update fire
      // for other reasons, narrow this filter.
      account: {
        update: {
          after: async (account) => {
            try {
              const { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } =
                await import('@server/infrastructure/audit/index.js')
              await auditRepo.record({
                action: AUDIT_ACTIONS.auth.password_changed,
                actorUserId: account.userId,
                targetType: AUDIT_TARGET_TYPES.user,
                targetId: account.userId,
                meta: {
                  via: 'databaseHooks.account.update.after',
                  providerId: account.providerId,
                },
                result: 'success',
              })
            } catch (err) {
              console.warn(
                '[audit] failed to record auth.password_changed:',
                err instanceof Error ? err.message : String(err),
              )
            }
          },
        },
      },
    },
    plugins: [
      // Scoped API tokens. The eval harness (and any
      // future external automation) authenticate with a `Bearer` token
      // issued from the Account Settings UI rather than reusing the
      // Better Auth session cookie. Tokens are hashed at rest (the
      // plugin defaults to a SHA-256 hash); only the prefix +
      // `start` slice are recoverable for UI display.
      //
      // Configuration choices:
      //   - `defaultPrefix: 'otto_pat_'` — easy to grep for in logs,
      //     and clearly distinguishes our PATs from third-party tokens
      //     a user may have pasted into the wrong field.
      //   - `keyExpiration` units in the plugin are deliberately
      //     asymmetric: `defaultExpiresIn` is **seconds** (the same
      //     unit the client body's `expiresIn` field uses), while
      //     `maxExpiresIn` / `minExpiresIn` are **days** (the plugin
      //     divides incoming `expiresIn` by `3600 * 24` and compares).
      //     Default 90 days, min 1 day, max 3650 days (~10y) — covers
      //     the UI's "never" dropdown option, which the harness emits
      //     as 10y in seconds.
      //   - `enableMetadata: true` — we store `{ workspaceIds: [...] }`
      //     in the metadata blob so a token can be scoped to a subset
      //     of the user's workspace memberships. The middleware reads
      //     this on each request and 403s if the token's set doesn't
      //     include the resolved workspace.
      //   - `enableSessionForAPIKeys: true` — when a request arrives
      //     with a valid API key (via Bearer or x-api-key), the plugin
      //     mints a virtual session for the key's owner so all existing
      //     `requireSession` / `requireWorkspaceMember` middleware
      //     resolve `req.user` exactly like a cookie-based call would.
      //     The plugin doesn't persist this mock — it's request-scoped.
      //   - `customAPIKeyGetter` — accept the token from either
      //     `Authorization: Bearer <token>` or `x-api-key`. Bearer
      //     is the documented surface (matches GitHub/Stripe/etc),
      //     `x-api-key` is the plugin's default and is kept as a
      //     fallback for the small set of clients that already use it.
      //   - `rateLimit.enabled: false` — we don't have per-token
      //     rate-limiting requirements yet; revisit if/when public
      //     scripted access becomes a concern.
      apiKey({
        defaultPrefix: 'otto_pat_',
        enableMetadata: true,
        enableSessionForAPIKeys: true,
        // Same pluralization convention as the other Better Auth
        // collections (`users`, `sessions`, `organizations`, ...).
        // Without this the plugin would land at the singular `apikey`,
        // which sticks out from every other Mongo collection in this DB.
        schema: { apikey: { modelName: 'apikeys' } },
        // Names from the UI cap at ~50 characters (see Account.tsx
        // input maxLength). Pad slightly server-side to leave room
        // for whitespace trimming oddities without rejecting valid
        // input.
        maximumNameLength: 80,
        minimumNameLength: 1,
        keyExpiration: {
          // 90 days, in SECONDS (matches the client body's `expiresIn`
          // unit). Plugin source: `getDate(defaultExpiresIn, 'sec')`.
          defaultExpiresIn: 60 * 60 * 24 * 90,
          // 10 years, in DAYS (plugin computes `expiresIn / (3600 * 24)`
          // and compares against this bound).
          maxExpiresIn: 3650,
          // 1 day, in DAYS.
          minExpiresIn: 1,
        },
        rateLimit: { enabled: false },
        // Accept the token from either header. The Bearer form is the
        // one the docs + eval-harness README recommend; `x-api-key`
        // keeps the plugin's default for clients that already use it.
        customAPIKeyGetter: (ctx) => {
          const headers = ctx.headers
          if (!headers) return null
          const authHeader = headers.get('authorization') ?? headers.get('Authorization')
          if (authHeader) {
            // Match "Bearer <token>" case-insensitively. Reject anything
            // else so a basic-auth header doesn't accidentally feed the
            // key validator with `user:pass`.
            const m = authHeader.trim().match(/^Bearer\s+(\S+)$/i)
            if (m) return m[1] ?? null
          }
          // Fallback to the plugin's default header — kept for
          // backwards compatibility with any client that already
          // ships `x-api-key` rather than Bearer.
          return headers.get('x-api-key') ?? null
        },
      }),
      // Superadmin impersonation.
      // We authorize callers as "admin" purely via `adminUserIds`
      // (explicit allowlist resolved at boot from
      // `INITIAL_SUPERADMINS` + pre-existing `isSuperadmin: true`
      // rows by `superadminBootstrap.ts`). The plugin's default
      // `adminRoles: ['admin']` is explicitly DISABLED below
      // (`adminRoles: []`) — otherwise any user carrying the
      // Better-Auth role `'admin'` would also be authorized for
      // `/api/auth/admin/*`, defeating our flag-orthogonal-to-roles
      // design.
      //
      // The plugin also exposes many endpoints we DON'T want
      // (`/admin/list-users`, `/admin/set-role`, `/admin/ban-user`,
      // session management, etc.) — only impersonation is in scope.
      // `betterAuthAdminGate()` below is an Express filter mounted
      // BEFORE the Better Auth handler that allowlists only
      // `/api/auth/admin/impersonate-user` and
      // `/api/auth/admin/stop-impersonating`; everything else under
      // `/api/auth/admin/*` 404s at the Express layer regardless
      // of plugin authorization.
      // Per-customer single sign-on. A customer's own owner or
      // admin connects their company identity provider from their org
      // settings; their people are then routed by email domain.
      //
      // The plugin's own endpoints (`/api/auth/sso/register`,
      // `update-provider`, `delete-provider`) are mounted by installing
      // it, and it authorizes them by org role alone. Our plan
      // entitlement is enforced in front of them by `ssoEntitlementGate`
      // in `index.ts` — the plugin has no hook for it, and gating only
      // our own screen would leave the endpoints open.
      sso({
        // ON from the first slice, not deferred. Without it any org
        // owner or admin could register a connection claiming a domain
        // they do not own — including one belonging to another customer
        // — and route those people to an identity provider they chose.
        // With it, a connection is unusable for sign-in until a DNS TXT
        // record proves control of the domain.
        //
        // The prefix names that record. It comes from the shared
        // constant the Single sign-on screen builds the record's name
        // from, so the screen shows the name the plugin looks up.
        domainVerification: { enabled: true, tokenPrefix: SSO_DOMAIN_RECORD_PREFIX },
        organizationProvisioning: {
          // A first-time person is read-only until an admin says
          // otherwise. Existing members are untouched: the plugin
          // returns early when a membership row already exists, so
          // signing in a second way never demotes anyone.
          //
          // The cast is deliberate, not laziness. This plugin types
          // the role as Better Auth's built-in `member | admin`, while
          // the organization plugin above registers our own set
          // (owner / admin / tester / reviewer) and has no `member` at
          // all. At runtime the value is written straight to the member
          // row with no validation, so `reviewer` is correct and the
          // type is simply behind. Re-confirmed on 1.7.4: the plugin's
          // `assignOrganization` still does
          // `adapter.create({ model: 'member', data: { role } })`.
          //
          // `ssoProvisioningRole.integration.test.ts` asserts a member
          // row keeps `reviewer` through Better Auth's own adapter, so
          // a version that coerces or rejects it fails there. That is
          // the persistence half only: validation added inside the
          // plugin's own provisioning function would still slip past,
          // and a sign-in test that would catch it is still to be written.
          defaultRole: 'reviewer' as unknown as 'member',
        },
        // Runs once, on the sign-in that creates the account. The
        // plugin adds org membership straight after; membership alone
        // renders the no-workspace-access screen, so this is what makes
        // the sign-in land somewhere. Best-effort by design — see
        // `provisionSsoUser`.
        provisionUser: async ({ user, provider }) => {
          const orgId = (provider as { organizationId?: string | null }).organizationId
          if (!orgId) return
          try {
            const { provisionSsoUser } = await import(
              '@server/application/provisioning/index.js'
            )
            const result = await provisionSsoUser({ userId: String(user.id), orgId })
            if (result.skippedWorkspaceIds.length > 0) {
              console.warn(
                `[sso] org=${orgId} lists ${result.skippedWorkspaceIds.length} workspace(s) ` +
                  `for new sign-ins that no longer exist; they were skipped`,
              )
            }
          } catch (err) {
            // Never fail the sign-in over access we can grant later.
            console.error(
              `[sso] first-sign-in provisioning failed for user=${user.id} org=${orgId}:`,
              err,
            )
          }
        },
        // Plural collection name, matching every other collection in
        // this database (`users`, `organizations`, `apikeys`).
        schema: { ssoProvider: { modelName: 'ssoproviders' } },
      }),
      admin({
        adminUserIds: opts.superadminUserIds ? [...opts.superadminUserIds] : [],
        // Disable the role-based admin path — we want allowlist-only.
        // Empty array means no role is considered admin by the plugin.
        adminRoles: [],
        // 30-minute impersonation window.
        // Plugin unit is seconds.
        impersonationSessionDuration: 60 * 30,
      }),
      organization({
        // Custom role set (Phase 8): owner / admin / tester / reviewer.
        // Without registering these, Better Auth's createInvitation
        // rejects any role outside its built-in `member/admin/owner`
        // defaults with ROLE_NOT_FOUND.
        ac,
        roles: orgRoles,
        creatorRole: 'owner',
        // Same pluralization for the org plugin's collections.
        schema: {
          organization: { modelName: 'organizations' },
          member: { modelName: 'members' },
          invitation: { modelName: 'invitations' },
        },
        // Fire when an org admin creates an invitation. Better Auth
        // hands us the invite + invited email + inviter user. We
        // build the accept URL pointing at the frontend page that
        // handles the four states (preview/wrong-email/expired/ok).
        sendInvitationEmail: async ({ id, email, role, organization: org, inviter }) => {
          const acceptUrl = `${frontendBaseUrl()}/accept-invitation/${id}`
          const inviterLabel =
            (inviter as { user?: { name?: string; email?: string } })?.user?.name ||
            (inviter as { user?: { email?: string } })?.user?.email ||
            'Someone'
          await sendInvitationEmail({
            to: email,
            orgName: org.name,
            inviterLabel,
            role: typeof role === 'string' ? role : 'tester',
            acceptUrl,
          })

          // Fan out member.invited to existing org members.
          // The transactional invite-to-the-recipient email above is
          // a SEPARATE flow (the recipient doesn't have a notification
          // preference doc yet, by definition). This event addresses
          // existing members who care about org-membership changes.
          // Best-effort — never let a notification failure break the
          // invitation flow.
          try {
            // Dynamic import avoids a static cycle between auth and
            // notifications (which itself depends on user lookup).
            // notifyEvent looks up member.invited's scope from
            // metadata (org:[owner,admin]) — fan-out is
            // role-filtered automatically. The inviter is in that
            // role set too; we don't double-skip them here because
            // they explicitly performed the action and seeing the
            // resulting feed entry is a healthy confirmation.
            const notifications = await import('@server/application/notifications/index.js')
            await notifications.notifyEvent({
              orgId: String(org.id),
              eventType: 'member.invited',
              severity: 'info',
              payload: {
                invitedEmail: email,
                invitedBy: inviterLabel,
                // Org name surfaces as workspaceName for backward
                // compat with the renderer's prior copy.
                workspaceName: org.name,
                // orgId drives the renderer's deep-link target
                // (/orgs/:orgId/settings → OrgSettingsRedirect).
                orgId: String(org.id),
              },
            })
          } catch (notifyErr) {
            console.error('[notifications] member.invited fan-out failed:', notifyErr)
          }
        },
      }),
      // The OAuth provider, on every install (ADR 0042). Two callers use it:
      //
      // - Coding agents connect by signing in through the browser: they
      //   register themselves, the person approves them on the approve
      //   screen, and the token step hands them a personal access token
      //   (the `codingAgents` plugin below does the swap).
      // - Where this install hands hosted customers to the account service,
      //   that sign-in runs through it too.
      //
      // The JWT plugin travels with the handoff only. `oauthProvider` looks
      // up the `jwt` plugin at request time and throws `jwt_config` if it
      // is missing, unless `disableJwtPlugin` says not to. The JWT plugin
      // signs the handoff's ID token with our own keypair (published at
      // /jwks), the reason the account service can trust it without a
      // secret of ours.
      //
      // It sets no `issuer`, on purpose. The provider then names Better
      // Auth's own auth address (`<BETTER_AUTH_URL>/api/auth`) as issuer,
      // in its documents, on the sign-in reply and in its tokens, the same
      // as on an install with no handoff. That is the address `/mcp` sends
      // agents to, and agents that follow the standards check the two
      // match. The account service reads this install's document from that
      // address and follows whatever issuer it names (ADR 0042), so a fixed
      // issuer here would only break those agents.
      ...(accountOAuth ? [jwt()] : []),
      oauthProvider({
        disableJwtPlugin: !accountOAuth,
        // Set explicitly, not left to default. The plugin's
        // discovery hook serves `/.well-known/openid-configuration`
        // only when `openid` is in THIS option (it reads the raw
        // option, not the defaulted copy it uses elsewhere), so an
        // unset `scopes` means no discovery document and a consumer
        // with nothing to configure against. These three are all
        // the account service needs: who the person is, plus name
        // and email. No `offline_access`; it opens its own session
        // from the ID token and never needs a refresh token of ours.
        // Agents get a narrower set, below.
        scopes: ['openid', 'profile', 'email'],
        // Where an unauthenticated arrival is sent to sign in.
        // `/auth/login` is the real route (App.tsx), not `/login`,
        // which is a 404. A coding agent's sign-in lands here when the
        // person is not signed in yet. For the handoff it is only the
        // edge where a session expired mid-handoff. Either way the
        // sign-in carries the pending authorization (the frontend
        // installs `oauthProviderClient`) and this provider resumes it
        // the moment sign-in sets a session, handing back where to go
        // next, which the sign-in screen follows.
        loginPage: `${frontendBaseUrl()}/auth/login`,
        // The approve screen a coding agent's sign-in shows
        // (`ConnectAgent` in the frontend). The handoff's client skips
        // it (below).
        consentPage: `${frontendBaseUrl()}/oauth/consent`,
        // The account service is the one client we trust to skip
        // the consent screen: it is us, not a third party asking
        // for access to someone's data. Its id is listed here;
        // the client row itself is seeded separately.
        cachedTrustedClients: new Set(accountOAuth ? [accountOAuth.clientId] : []),
        // The organization and role, on both the ID token and
        // UserInfo. The two hooks carry different context, so each
        // wraps the shared lookup. Merged with the standard claims,
        // never replacing them (the plugin strips reserved names),
        // so sub, email and name still ride for free.
        customIdTokenClaims: async (info) => ({
          ...standardProfileClaims(info.user, info.scopes),
          ...(await orgRoleClaims(info.user.id)),
          ...(await internalStaffClaim(info.user.id)),
        }),
        // The internal claim rides the ID token only, not UserInfo.
        // The account service reads the ID token (ADR 0012), and
        // UserInfo does not surface these custom claims for the
        // access token anyway, so populating it there would be an
        // untested, unread path.
        customUserInfoClaims: (info) => orgRoleClaims(info.user.id),
        // Signing in is the only grant. No client credentials (a client
        // acting as itself) and no refresh tokens: the handoff never
        // needs one, and an agent's token lasts on its own.
        grantTypes: ['authorization_code'],
        // Any coding agent may register itself, with no session and no
        // secret (a "public client" proving itself with PKCE). The approve
        // screen is the real check. `codingAgents` refuses a return
        // address other than the person's own computer or https before
        // the provider sees the registration.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationRequirePKCE: true,
        // A coding agent on the person's computer returns to a loopback
        // address over plain http, which the provider allows only for a
        // "native" app; its default, "web", demands https. `infer` makes a
        // loopback registration native and an https one web.
        clientRegistrationDefaultApplicationType: 'infer',
        clientRegistrationDefaultScopes: [...AGENT_SCOPES],
        clientRegistrationAllowedScopes: [...AGENT_SCOPES],
        // The MCP endpoint, which an agent's sign-in names as the thing it
        // wants a token for (RFC 8707). Every agent registration is linked
        // to it. The provider's own token for it lives a minute: the token
        // step swaps it for a personal access token and deletes it, and
        // where the handoff's JWT plugin makes it a signed token there is no
        // stored row to delete, so it simply lapses.
        resources: [{ identifier: codingAgentResource(), name: 'OttoTester for coding agents', accessTokenTtl: 60 }],
        clientRegistrationDefaultResources: [codingAgentResource()],
        // The same return-address rule at sign-in, for a client that
        // registered before the rule. The handoff's client returns to an
        // https address, so it passes.
        validateRedirectUri: (redirectUri, _registered, defaultResult) =>
          defaultResult && agentReturnAddressProblem(redirectUri) === null,
        // No client-management action from a browser session: listing,
        // reading, changing or deleting registered clients is refused.
        // Agents register without a session, which the provider does not
        // check here, and the handoff's client is written at boot. Copilot
        // found the original hole on the note design's equivalent.
        clientPrivileges: async () => false,
      }),
      codingAgents(),
    ],
  })
}

/**
 * Express middleware that wraps the Better Auth admin plugin surface
 * — mounted on `/api/auth/admin/*` BEFORE `toNodeHandler(auth)` so it
 * runs ahead of the plugin's own request handling.
 *
 * Two responsibilities:
 *
 *   1. **Endpoint allowlist.** The Better Auth admin plugin exposes
 *      a wide surface (user listing/management, role changes, bans,
 *      session ops, impersonation start/stop, etc.). Only impersonation
 *      is in scope — this gate 404s
 *      every admin endpoint except `/impersonate-user` and
 *      `/stop-impersonating`, even though the plugin would otherwise
 *      authorize the caller for them via `adminUserIds`. Defense in
 *      depth against accidentally widening the admin surface.
 *
 *   2. **Stop-impersonation telemetry.** The `databaseHooks.session.create.after`
 *      hook in `createBetterAuth` only captures START events (it fires
 *      on the impersonated session, which carries `impersonatedBy`).
 *      The `/stop-impersonating` endpoint creates a replacement session
 *      for the original admin WITHOUT `impersonatedBy`, so the hook
 *      doesn't see stops. This middleware emits the stop log on
 *      successful response so the Wave 2 audit-wiring grep sees the
 *      full lifecycle.
 *
 * Mount in `index.ts` BEFORE `toNodeHandler(auth)`. Order matters:
 * the allowlist must run before the plugin gets a chance to handle
 * the disallowed endpoints.
 */
export function betterAuthAdminGate(): import('express').RequestHandler {
  // Path SUFFIXES allowed under `/api/auth/admin/`. The Express
  // mount strips the prefix, so `req.path` here is e.g.
  // `/impersonate-user` or `/stop-impersonating`.
  const ALLOWED_SUFFIXES = new Set([
    '/impersonate-user',
    '/stop-impersonating',
  ])
  return async function adminGateMw(req, res, next) {
    if (!ALLOWED_SUFFIXES.has(req.path)) {
      // 404 (not 403) — the disallowed endpoints should appear to not
      // exist at all, matching how Express handles unmounted routes.
      res.status(404).json({ error: 'Not found' })
      return
    }
    // For stop-impersonating, record an audit row on successful
    // response. Capture actor/target identities BEFORE the stop runs
    // (the request is still on the impersonation session, so
    // `impersonatedBy` = original admin and `userId` = impersonated
    // user are both readable). After the stop succeeds the session
    // has been swapped and that information is no longer available
    // at this layer. (auditRepo.record replaced an earlier
    // console.info stub here.)
    if (req.path === '/stop-impersonating') {
      let actorUserId: string | null = null
      let impersonatedUserId: string | null = null
      try {
        const { fromNodeHeaders } = await import('better-auth/node')
        const session = await getAuth().api.getSession({
          headers: fromNodeHeaders(req.headers),
        })
        const raw = session?.session as
          | { impersonatedBy?: string | null; userId?: string }
          | undefined
        actorUserId = raw?.impersonatedBy ?? null
        impersonatedUserId = raw?.userId ?? null
      } catch {
        // Session lookup failure — proceed with the request anyway
        // (the audit hook is non-blocking) but the resulting audit
        // row will carry null actor/target. Better than silently
        // skipping the row.
      }
      const originalEnd = res.end.bind(res) as typeof res.end
      res.end = function patchedEnd(this: typeof res, ...args: unknown[]) {
        const result = (originalEnd as (...a: unknown[]) => typeof res).apply(this, args)
        if (res.statusCode >= 200 && res.statusCode < 300) {
          // Fire-and-forget audit write — must not block response.
          void (async () => {
            try {
              const { auditRepo, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } =
                await import('@server/infrastructure/audit/index.js')
              await auditRepo.record({
                action: AUDIT_ACTIONS.impersonation.stopped,
                // `actorUserId` is required on the audit schema. When
                // the pre-stop session lookup failed (rare), fall back
                // to `'unknown'` rather than dropping the row entirely.
                actorUserId: actorUserId ?? 'unknown',
                targetType: AUDIT_TARGET_TYPES.user,
                targetId: impersonatedUserId ?? 'unknown',
                meta: {
                  via: 'betterAuthAdminGate',
                  route: req.originalUrl,
                  actorResolved: actorUserId !== null,
                  targetResolved: impersonatedUserId !== null,
                },
                result: 'success',
              })
            } catch (err) {
              console.warn(
                '[audit] failed to record impersonation.stopped:',
                err instanceof Error ? err.message : String(err),
              )
            }
          })()
        }
        return result
      } as typeof res.end
    }
    next()
  }
}
