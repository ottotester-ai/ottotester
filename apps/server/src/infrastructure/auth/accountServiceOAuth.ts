/**
 * How this install signs a hosted customer in to the account service
 * over OAuth.
 *
 * The account service (OttoCloud, or a fork's own) is registered here as
 * one trusted OAuth client. When a customer clicks through to manage
 * billing, the flow starts on the account service, bounces the browser
 * here where they are already signed in, and we hand back an ID token
 * vouching for them. The account service reads it and opens a session of
 * its own. Nothing per customer is stored on either side.
 *
 * **Dormant unless configured.** Read this and get `null` on every
 * install that does not hand customers to an account service, which is
 * every install we do not run. The OAuth provider is then not mounted at
 * all and the doors it would add (`/oauth2/authorize`, the discovery
 * document, `/oauth2/register`) do not exist. The config IS the switch:
 * there is no separate on/off flag, because a flag and the config it
 * guards can disagree, and then one of them is wrong.
 *
 * **All three or none.** A partial config is refused at startup rather
 * than run half-open. A client id with no secret, or no redirect, is not
 * a working handoff and is not a dormant one either; it is a deployment
 * that meant to hand customers over and cannot, which must say so out
 * loud rather than 404 as though it were never asked.
 *
 * Layer note: infrastructure. It reads settings and returns a shape. It
 * holds no policy about who may be handed over; that lives at the route
 * and in the provider mount.
 */
import { SafeUrlSchema } from '@better-auth/core/utils/redirect-uri'

/** The account service, as one registered OAuth client of this install. */
export interface AccountServiceOAuthClient {
  /**
   * The client id the account service authenticates as. Public, safe in
   * a log. Must be the same string the account service is configured
   * with; it is the name the two systems agree on, set once, not per
   * customer.
   */
  clientId: string
  /**
   * The secret the account service proves itself with when it trades the
   * one-time code for tokens. A secret: never printed. Shared with the
   * account service and nothing else.
   */
  clientSecret: string
  /**
   * The one address a signed-in customer is ever returned to. Registered
   * here so a code is only ever sent to the account service's own
   * callback and nowhere a request could name, which would make this an
   * open redirect in front of a sign-in.
   */
  redirectUri: string
}

const SETTING = {
  clientId: 'ACCOUNT_SERVICE_OAUTH_CLIENT_ID',
  clientSecret: 'ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET',
  redirectUri: 'ACCOUNT_SERVICE_OAUTH_REDIRECT_URI',
} as const


/**
 * The claim names the account service reads a person's organization and
 * role from, agreed with it and fixed forever (ottocloud coordination,
 * 2026-09-14).
 *
 * These are identifiers, not addresses. Nothing fetches them. They stay
 * `https://ottotester.ai/...` even if the product is served from another
 * host entirely, because changing them renumbers a contract between two
 * systems for no gain. A namespaced URI is also what the OAuth provider
 * requires: it strips bare reserved claim names at issuance, and a
 * namespace under a domain we control is the convention for custom data.
 */
export const CLAIM = {
  org: 'https://ottotester.ai/org',
  role: 'https://ottotester.ai/role',
  internal: 'https://ottotester.ai/internal',
} as const

/**
 * The organization and role claims for a person, from the organizations
 * they belong to.
 *
 * Exactly one organization is the hosted case: one email, one account,
 * one org, so that one is theirs and we name it. Zero, or more than one,
 * and we name none. A person in two organizations has no single billing
 * org we can pick without guessing, and naming the older of two by
 * accident would link their billing to the wrong one. The account
 * service reads an absent org as "no billing org yet", which is the safe
 * reading; choosing between two is the later multi-organization slice,
 * not something to guess here.
 *
 * Kept as a pure function so the choice is tested directly rather than
 * only through a live token.
 */
export function customClaimsForOrgs(
  orgs: ReadonlyArray<{ id: string; role: string }>,
): Record<string, string> {
  if (orgs.length !== 1) return {}
  return { [CLAIM.org]: orgs[0].id, [CLAIM.role]: orgs[0].role }
}

/**
 * The internal-staff claim, marking a person who is a global admin of the
 * whole engine (a superadmin), so the account service can open a
 * billing-exempt account for our own staff instead of a customer one.
 *
 * Present as `true` only when the person currently holds the grant.
 * Absent otherwise. Built from a live grant lookup (`isSuperadminUser`,
 * wired in at boot), never the `users.isSuperadmin` projection flag: that
 * flag is deliberately non-authoritative and lags a revocation, so a
 * just-revoked admin whose flag has not caught up must not still be
 * handed an exempt account.
 *
 * Emitted regardless of how many organizations the person belongs to,
 * unlike org and role. It is a person-level fact about a global admin,
 * not tied to a single billing org.
 *
 * Sent only from a server whose `ACCOUNT_SCOPE` is `organization`, the
 * setting for a server that hosts customers. On an install-scope server,
 * which is what the installer writes for a self-hoster, the owner is that
 * install's global admin and must never be marked as our staff. The scope
 * is an operator's setting, not proof of who runs the server, so the
 * account service also honors the claim only from deployments it
 * registered as ours; this is the engine's half of that rule.
 *
 * Kept pure, with the scope passed in, so the rule is tested directly
 * rather than only through the boot refusal that stops an install-scope
 * server from reaching it (`assertHandoffScope`).
 */
export function internalClaim(
  isGlobalAdmin: boolean,
  scope: 'install' | 'organization',
): Record<string, true> {
  return isGlobalAdmin && scope === 'organization' ? { [CLAIM.internal]: true } : {}
}

/**
 * Refuse to start a handoff on an install-scope server.
 *
 * The handoff signs a hosted customer in to billing, so it belongs on a
 * server that hosts customers (`ACCOUNT_SCOPE=organization`). A
 * self-hosted install has no customers to hand over; one with the three
 * settings filled in is a misconfiguration, and the one that could mark
 * its owner as staff. The message names the settings, never their values:
 * the client secret is never printed.
 *
 * Runs on whether the settings are filled in at all, BEFORE
 * `accountServiceOAuthClient()` checks their values: that check quotes a
 * malformed redirect back in its error, which would put a setting's value
 * in front of a server that should never have read it. A partly filled set
 * is refused here too.
 *
 * Takes presence and scope as arguments: the scope's module already
 * imports this one, so reading it here would make the two import each
 * other. `createBetterAuth` calls this before reading the client.
 */
export function assertHandoffScope(
  settingsPresent: boolean,
  scope: 'install' | 'organization',
): void {
  if (!settingsPresent || scope === 'organization') return
  throw new Error(
    `Signing customers in to OttoCloud (${Object.values(SETTING).join(', ')}) needs ` +
      `ACCOUNT_SCOPE=organization, the setting for a server that hosts customers. This server is ` +
      `set to ACCOUNT_SCOPE=install, which has no customers to hand over. Leave those three blank, ` +
      `or set ACCOUNT_SCOPE=organization if this server hosts customers.`,
  )
}

/**
 * The standard profile and email claims for an ID token, scope-gated.
 *
 * oauth-provider builds the ID token from protocol claims plus the custom
 * hook and does NOT copy the standard claims (email, name, ...) onto it —
 * those live on UserInfo. We consume the ID token and bypass UserInfo, so
 * without this the account service receives a token with no email or name.
 *
 * Gated so a client that did not request `email` or `profile` gets neither.
 * `email_verified` is always a real boolean when the email scope is
 * present, never a string and never absent, because the account service
 * writes it onto its person and a missing or non-boolean value there is
 * the difference between a billable person and a blocked one.
 */
export function standardProfileClaims(
  user: {
    email?: string
    emailVerified?: boolean
    name?: string
    image?: string | null
  },
  scopes: readonly string[],
): Record<string, unknown> {
  const claims: Record<string, unknown> = {}
  if (scopes.includes('email')) {
    if (user.email) claims.email = user.email
    claims.email_verified = user.emailVerified === true
  }
  if (scopes.includes('profile')) {
    if (user.name) claims.name = user.name
    if (user.image) claims.picture = user.image
  }
  return claims
}

/**
 * Read the account-service OAuth client from settings, or `null` when
 * this install hands nobody over.
 *
 * Throws on a partial config, naming the missing setting, so a
 * deployment that meant to sign customers in and left a blank learns it
 * at boot rather than at a customer's first click.
 */
/** Whether any handoff setting is filled in, without checking any value.
 * What `assertHandoffScope` decides on. */
export function handoffSettingsPresent(): boolean {
  return Object.values(SETTING).some(name => (process.env[name] ?? '').trim() !== '')
}

export function accountServiceOAuthClient(): AccountServiceOAuthClient | null {
  const clientId = (process.env[SETTING.clientId] ?? '').trim()
  const clientSecret = (process.env[SETTING.clientSecret] ?? '').trim()
  const redirectUri = (process.env[SETTING.redirectUri] ?? '').trim()

  const filled = [clientId, clientSecret, redirectUri].filter(Boolean).length
  if (filled === 0) return null
  if (filled < 3) {
    const missing = (
      [
        [clientId, SETTING.clientId],
        [clientSecret, SETTING.clientSecret],
        [redirectUri, SETTING.redirectUri],
      ] as const
    )
      .filter(([value]) => !value)
      .map(([, name]) => name)
    throw new Error(
      `Handing customers to the account service needs all of ` +
        `${Object.values(SETTING).join(', ')}. Missing: ${missing.join(', ')}. ` +
        `Set all three, or leave all three blank to not hand anyone over.`,
    )
  }

  // Validate the redirect with Better Auth's own schema, `SafeUrlSchema`
  // from `@better-auth/core/utils/redirect-uri`, rather than a copy of its
  // rule. It is a parseable URL, no dangerous scheme, no fragment, and
  // https unless the host is loopback (localhost, a *.localhost name,
  // 127.0.0.0/8, ::1): the same rule the authorize step applies to this
  // client's redirect, since the client is seeded with no application
  // type. Importing it is the whole point: a boot check that used a
  // near-copy diverged in two ways at once, and it accepted
  // host.docker.internal (which the flow refuses) while rejecting a
  // trailing-dot host (which the flow accepts). The provider mount test
  // drives the real authorize step to prove the two still agree.
  const checked = SafeUrlSchema.safeParse(redirectUri)
  if (!checked.success) {
    throw new Error(
      `${SETTING.redirectUri} is not a usable redirect: ` +
        `${checked.error.issues.map((i) => i.message).join('; ')}. Got: ${redirectUri}`,
    )
  }

  return { clientId, clientSecret, redirectUri }
}
