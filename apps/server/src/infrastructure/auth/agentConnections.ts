/**
 * Coding agents that connect by signing in through the browser (ADR 0042).
 *
 * An agent such as Claude Code registers itself with the OAuth provider,
 * sends the person to sign in and approve it, then trades the approval for
 * a token at the provider's token step. The token it ends up with is an
 * ordinary personal access token, an `apikeys` row, so the API checks it
 * exactly like any other: workspace limits, revoking, expiry, and the 401.
 * Nothing downstream learns a second kind of token.
 *
 * This file holds the auth-side pieces, kept together because they only
 * mean something as one flow:
 *
 * - **The marker.** An agent's token carries `metadata.source =
 *   'coding-agent'`, its name, its return address and the workspaces the
 *   person picked. Anyone can mint a token with any metadata through the
 *   token plugin's own endpoint, so the marker only ever takes power away
 *   (it is denied Global Admin and gets an expiry that lapses when idle);
 *   it never grants anything.
 * - **The registration rules**: the return address is the person's own
 *   computer or https, nothing else, and the agent asks to sign in, nothing
 *   more.
 * - **The approve screen on every sign-in.** The provider remembers an
 *   earlier Allow and would skip the screen next time, but the screen is
 *   where the person picks workspaces, and the token step needs those picks.
 * - **The picks**, saved for one sign-in request between Allow and the
 *   token step, in Better Auth's own short-lived `verification` store.
 * - **The token swap** at the provider's token step, which also clears the
 *   provider's own token and its record of the Allow.
 *
 * In `infrastructure/` because it is auth plumbing for this install, next
 * to the OttoCloud handoff's glue (`accountServiceOAuth.ts`). Checking that
 * the person may open the workspaces they picked is the route's job
 * (`routes/agentConnections.ts`), since it needs the access rules in
 * `application/`, which this layer may not import.
 */
import { createHash } from 'node:crypto'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import type { BetterAuthPlugin } from 'better-auth'
import { getOAuthProviderApi, type OAuthOptions, type Scope } from '@better-auth/oauth-provider'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'

/** The address agents connect to, and the resource their sign-in names
 * (RFC 8707). The install's public address, the one the docs tell people
 * to give their agent. */
export function codingAgentResource(): string {
  return `${frontendBaseUrl().replace(/\/+$/, '')}/mcp`
}

/** The scopes an agent may ask for. Not `openid`: an agent gets a personal
 * access token, never an ID token, and on an install without the JWT
 * plugin an ID token for a client with no secret could not be signed. */
export const AGENT_SCOPES = ['profile', 'email'] as const

/** The value of `metadata.source` on an agent's token. */
export const AGENT_TOKEN_SOURCE = 'coding-agent'

/** An agent's token lapses after this many days without use. */
export const AGENT_IDLE_DAYS = 90

/** How often, at most, one agent token's expiry is moved forward. Once a
 * day keeps a busy agent from writing on every request, and the most a
 * token can lose is one day of its 90. */
export const AGENT_RENEW_EVERY_MS = 24 * 60 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000

/** What an agent's token carries in `metadata`. */
export interface AgentTokenMetadata {
  source: typeof AGENT_TOKEN_SOURCE
  /** The name the agent registered under, such as "Claude Code". */
  agentName: string
  /** Where the sign-in sent the person back to, as shown on the approve
   * screen (no query values). */
  returnAddress: string
  /** The OAuth client the agent registered as. */
  clientId: string
  /** The workspaces the person picked; empty means all of theirs, the same
   * meaning it has on every token. */
  workspaceIds: string[]
}

/** True when a token's metadata marks it as an agent's. */
export function isAgentTokenMetadata(meta: unknown): boolean {
  return !!meta && typeof meta === 'object' && (meta as { source?: unknown }).source === AGENT_TOKEN_SOURCE
}

/**
 * The expiry an agent token should move to on this use, or null when it
 * should stay. Called only after the token plugin has accepted the token,
 * so an expired one never reaches here: it is refused before it is used,
 * and its expiry is never moved. Renews at most once a day.
 */
export function renewedAgentExpiry(expiresAt: Date | null | undefined, now = new Date()): Date | null {
  const next = new Date(now.getTime() + AGENT_IDLE_DAYS * DAY_MS)
  if (!expiresAt) return next
  return next.getTime() - expiresAt.getTime() >= AGENT_RENEW_EVERY_MS ? next : null
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * Why an agent may not register with this return address, or null when it
 * may. The person's own computer (a loopback address, any port) or any
 * https address. The approve screen shows the address, so the person can
 * still see where the sign-in goes; this rule only stops the addresses no
 * honest agent needs.
 */
export function agentReturnAddressProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return 'A return address is required.'
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return `"${value.slice(0, 80)}" is not a web address.`
  }
  if (url.protocol === 'https:') return null
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return null
  return 'A coding agent can only return to an address on your own computer (127.0.0.1 or localhost) or to an https address.'
}

/** The grants an agent may ask for when it registers. Most agents ask for
 * `refresh_token` beside sign-in, Claude Code among them, so it is let
 * through here. The provider registers a client only for the grants in its
 * own `grantTypes` setting (sign-in alone, in betterAuth.ts) and lists
 * those in its reply, so a refresh token is never issued. An agent signs in
 * again when its token lapses. */
const AGENT_REQUESTABLE_GRANTS: ReadonlySet<string> = new Set(['authorization_code', 'refresh_token'])

const SIGN_IN_ONLY = 'A coding agent can only connect by signing in.'

/**
 * Why an agent may not register with these grants, or null when it may.
 * It must ask to sign in (`authorization_code`) and may also ask for
 * `refresh_token`; any other grant, such as `client_credentials`, is
 * refused. No grants named at all is left to the provider's default, which
 * is sign-in.
 */
export function agentGrantTypesProblem(grantTypes: unknown): string | null {
  if (grantTypes === undefined || grantTypes === null) return null
  if (!Array.isArray(grantTypes) || !grantTypes.includes('authorization_code')) return SIGN_IN_ONLY
  return grantTypes.every(g => typeof g === 'string' && AGENT_REQUESTABLE_GRANTS.has(g)) ? null : SIGN_IN_ONLY
}

/**
 * The authorize request's parameters with `consent` added to `prompt`, or
 * null to leave them as they are. `consent` makes the provider show the
 * approve screen even when it holds an earlier Allow for this agent, which
 * it would otherwise reuse and send back a code no workspaces were picked
 * for, a code the token step can only refuse.
 *
 * Null for a client in the trusted set (the OttoCloud handoff skips
 * approval by design), for a request with no client, for one that already
 * asks for consent, and for `prompt=none`: the provider refuses `none`
 * combined with anything else, and a sign-in with no screen can't save
 * picks, so the token step refuses whatever code it yields. A `prompt` that
 * isn't text is left for the provider to refuse.
 */
export function withApproveScreen(
  params: Record<string, unknown>,
  trustedClientIds: ReadonlySet<string>,
): Record<string, unknown> | null {
  const clientId = params.client_id
  if (typeof clientId !== 'string' || !clientId || trustedClientIds.has(clientId)) return null
  if (params.prompt !== undefined && typeof params.prompt !== 'string') return null
  const prompt = typeof params.prompt === 'string' ? params.prompt.split(' ').filter(Boolean) : []
  if (prompt.includes('none') || prompt.includes('consent')) return null
  return { ...params, prompt: [...prompt, 'consent'].join(' ') }
}

/** The longest return address the approve screen shows. */
const SHOWN_ADDRESS_MAX = 80

/**
 * The return address as the approve screen shows it: scheme, host, port
 * and path, never its query values or fragment, cut to 80 characters.
 * React escapes it on the way to the page.
 */
export function shownReturnAddress(value: string): string {
  let shown: string
  try {
    const url = new URL(value)
    const path = url.pathname === '/' ? '' : url.pathname
    shown = `${url.protocol}//${url.host}${path}`
  } catch {
    shown = value.split(/[?#]/, 1)[0] ?? ''
  }
  return shown.length > SHOWN_ADDRESS_MAX ? `${shown.slice(0, SHOWN_ADDRESS_MAX - 1)}…` : shown
}

/** The `verification` identifier the picks for one sign-in are saved
 * under. Keyed on a fingerprint of the authorization code, so the token
 * step finds exactly the picks made for the code it is handed, and the
 * code itself is never stored. */
export function picksIdentifier(code: string): string {
  return `coding-agent:${createHash('sha256').update(code).digest('base64url')}`
}

/** What is saved at Allow, for the token step to turn into a token. */
export interface AgentConnectionPicks {
  userId: string
  clientId: string
  agentName: string
  returnAddress: string
  /** Empty means all of the person's workspaces. */
  workspaceIds: string[]
}

/** The token name shown in lists. Only the agent's own name: the
 * Connected coding agents list shows it as is. */
export function agentTokenName(agentName: string): string {
  const trimmed = agentName.trim() || 'Coding agent'
  return trimmed.length > 80 ? trimmed.slice(0, 80) : trimmed
}

/** A code from an OAuth redirect URL, or null. */
export function codeFromRedirect(redirectUrl: string): string | null {
  try {
    return new URL(redirectUrl).searchParams.get('code')
  } catch {
    return null
  }
}

/** Refuses an agent registration that names a return address other than
 * the person's own computer or https (decision 3), or asks for a grant
 * beyond signing in (`agentGrantTypesProblem`). Runs before the provider's
 * own registration, on `/oauth2/register` only. */
const refuseBadAgentRegistration = createAuthMiddleware(async (ctx) => {
  const body = (ctx.body ?? {}) as { redirect_uris?: unknown; grant_types?: unknown }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : []
  if (uris.length === 0) {
    throw new APIError('BAD_REQUEST', { error: 'invalid_redirect_uri', error_description: 'A return address is required.' })
  }
  for (const uri of uris) {
    const problem = agentReturnAddressProblem(uri)
    if (problem) throw new APIError('BAD_REQUEST', { error: 'invalid_redirect_uri', error_description: problem })
  }
  const grantProblem = agentGrantTypesProblem(body.grant_types)
  if (grantProblem) throw new APIError('BAD_REQUEST', { error: 'invalid_client_metadata', error_description: grantProblem })
})

/** The OAuth provider's options, read from the mounted plugin, or null
 * when it isn't mounted. Both hooks below need its trusted clients. */
function providerOptionsOf(ctx: { context: { options: { plugins?: unknown[] } } }): OAuthOptions<Scope[]> | null {
  const plugins = (ctx.context.options.plugins ?? []) as Array<{ id?: string; options?: OAuthOptions<Scope[]> }>
  return plugins.find(p => p.id === 'oauth-provider')?.options ?? null
}

/** True when the request is a visit to the authorize address itself. The
 * provider also runs authorize from inside other requests, through this
 * same hook pipeline: after Allow, from the consent request, with
 * `consent` taken back out of `prompt`, and after a fresh sign-in, from
 * the sign-in request. Acting on those would send the person back to the
 * approve screen forever. */
function isOwnAuthorizeRequest(request: Request | undefined): boolean {
  if (!request) return false
  try {
    return new URL(request.url).pathname.endsWith('/oauth2/authorize')
  } catch {
    return false
  }
}

/** Shows the approve screen on every agent sign-in (`withApproveScreen`).
 * Runs before the provider's authorize, on the agent's own visit only. A
 * GET carries its parameters in the query, a form POST in the body. */
const showApproveScreenEveryTime = createAuthMiddleware(async (ctx) => {
  if (!isOwnAuthorizeRequest(ctx.request)) return
  const trusted = providerOptionsOf(ctx)?.cachedTrustedClients ?? new Set<string>()
  if (ctx.request?.method === 'POST') {
    const body = withApproveScreen((ctx.body ?? {}) as Record<string, unknown>, trusted)
    return body ? { context: { body } } : undefined
  }
  const query = withApproveScreen((ctx.query ?? {}) as Record<string, unknown>, trusted)
  return query ? { context: { query } } : undefined
})

/** Seconds in the 90 days an agent token lasts without use. */
export const AGENT_TOKEN_SECONDS = AGENT_IDLE_DAYS * 24 * 60 * 60

/** Who and what the provider's own token was made for, read from the
 * provider's stored row (an opaque token) or from the token it signed
 * (a JWT, issued where the handoff's JWT plugin is on and the agent named
 * a resource). Never from anything the agent sent. */
export interface ProviderTokenFacts {
  userId: string | null
  clientId: string | null
}

/** What the token step needs from the stores, passed in so each path,
 * the failures above all, can be tested on its own. */
export interface AgentTokenStepDeps {
  /** The handoff's client and any other client trusted to skip consent:
   * their sign-ins pass through untouched. */
  trustedClientIds: ReadonlySet<string>
  /** The client the provider just authenticated for this request (its
   * credentials, or its id for a public client the provider checked with
   * PKCE). Used only to recognize a trusted client when the provider's
   * record of the token can't be read. */
  requestClientId?: string | null
  readProviderToken: (accessToken: string) => Promise<ProviderTokenFacts>
  /** Deletes the provider's stored row for this token, if it has one. */
  deleteProviderToken: (accessToken: string) => Promise<void>
  /** Deletes the provider's record of every Allow for this agent, so no
   * later sign-in can lean on it. The approve screen is shown every time
   * anyway (`withApproveScreen`); this keeps nothing saved that a change
   * there could start reusing. */
  deleteProviderConsent: (clientId: string) => Promise<void>
  /** Finds and deletes, in one step, the picks saved at Allow for a code. */
  consumePicks: (code: string) => Promise<{ value: string; expiresAt: Date } | null>
  /** Makes the personal access token; returns its value and expiry. */
  createToken: (input: { userId: string; name: string; metadata: AgentTokenMetadata }) => Promise<{ key: string; expiresAt: Date | null }>
  now?: () => Date
}

/** The reply the agent gets, or `pass` to leave the provider's reply as it
 * is (a trusted client such as the handoff). Any failure, reading the
 * provider's own record included, is thrown as an OAuth error after the
 * provider's own token is deleted. */
export async function finishAgentTokenStep(
  code: string,
  accessToken: string,
  deps: AgentTokenStepDeps,
): Promise<'pass' | { access_token: string; token_type: 'Bearer'; expires_in: number }> {
  const fail = (description: string): never => {
    throw new APIError('BAD_REQUEST', { error: 'invalid_grant', error_description: description })
  }
  // Only a trusted client's token is kept. Decided inside the cleanup, so a
  // failure to read the provider's record still deletes it.
  let keepProviderToken = false
  // The agent whose Allow is cleared at the end. The client the provider
  // authenticated for this request, known before anything can fail.
  let agentClientId: string | null = deps.requestClientId ?? null
  try {
    const facts = await deps.readProviderToken(accessToken)
    agentClientId = agentClientId ?? facts.clientId
    const clientId = facts.clientId ?? deps.requestClientId ?? null
    if (clientId && deps.trustedClientIds.has(clientId)) {
      keepProviderToken = true
      return 'pass'
    }
    const saved = await deps.consumePicks(code)
    if (!saved) return fail('This sign-in was not approved. Start again from your coding agent.')
    const now = (deps.now ?? (() => new Date()))()
    if (saved.expiresAt.getTime() < now.getTime()) fail('The sign-in took too long. Start again from your coding agent.')
    const picks = JSON.parse(saved.value) as AgentConnectionPicks
    // The person and the agent come from the provider's own record of the
    // token. The picks were saved for that same person and agent at Allow;
    // anything else means the code is not the one Allow approved.
    const userId = facts.userId
    if (!userId || userId !== picks.userId || facts.clientId !== picks.clientId) {
      return fail('This sign-in does not match the approval. Start again from your coding agent.')
    }
    const created = await deps.createToken({
      userId,
      name: agentTokenName(picks.agentName),
      metadata: {
        source: AGENT_TOKEN_SOURCE,
        agentName: picks.agentName,
        returnAddress: picks.returnAddress,
        clientId: picks.clientId,
        workspaceIds: picks.workspaceIds,
      },
    })
    const expiresIn = created.expiresAt
      ? Math.max(0, Math.floor((created.expiresAt.getTime() - now.getTime()) / 1000))
      : AGENT_TOKEN_SECONDS
    return { access_token: created.key, token_type: 'Bearer', expires_in: expiresIn }
  } finally {
    // On every path, success or failure: the provider's own token never
    // outlives this step, and neither does its record of the Allow. Only
    // our token is handed out. The second runs even when the first fails.
    if (!keepProviderToken) {
      try {
        await deps.deleteProviderToken(accessToken)
      } finally {
        if (agentClientId && !deps.trustedClientIds.has(agentClientId)) await deps.deleteProviderConsent(agentClientId)
      }
    }
  }
}

/** The client id a token request names, in its body or its Basic
 * credentials. Read after the provider has accepted the request, so it is
 * the client the provider authenticated. */
function requestClientIdOf(body: unknown, headers: Headers | undefined): string | null {
  const fromBody = (body as { client_id?: unknown } | undefined)?.client_id
  if (typeof fromBody === 'string' && fromBody) return fromBody
  const auth = headers?.get('authorization') ?? ''
  const match = /^Basic\s+(\S+)$/i.exec(auth)
  if (!match) return null
  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8')
    return decodeURIComponent(decoded.split(':')[0] ?? '') || null
  } catch {
    return null
  }
}

/** The fields of a JWT's payload, read without checking its signature: the
 * provider signed it a moment ago, in this same request. */
function jwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * The token step for a coding agent (ADR 0042). The provider issues its
 * own token as usual, after every check it makes (the code, PKCE, the
 * client), and this swaps it for a personal access token before the reply
 * leaves (see `finishAgentTokenStep`). The OttoCloud handoff's sign-in,
 * a trusted client, passes through untouched.
 */
const swapAgentToken = createAuthMiddleware(async (ctx) => {
  const body = (ctx.body ?? {}) as { grant_type?: unknown; code?: unknown }
  if (body.grant_type !== 'authorization_code' || typeof body.code !== 'string' || !body.code) return
  const issued = ctx.context.returned
  if (!issued || typeof issued !== 'object' || issued instanceof Response || issued instanceof APIError) return
  const accessToken = (issued as { access_token?: unknown }).access_token
  if (typeof accessToken !== 'string') return

  const providerOptions = providerOptionsOf(ctx)
  if (!providerOptions) return
  const providerApi = getOAuthProviderApi(ctx, providerOptions)

  const reply = await finishAgentTokenStep(body.code, accessToken, {
    trustedClientIds: providerOptions.cachedTrustedClients ?? new Set(),
    requestClientId: requestClientIdOf(ctx.body, ctx.headers),
    readProviderToken: async (token) => {
      const claims = jwtPayload(token)
      if (claims) {
        const clientId =
          typeof claims.azp === 'string' ? claims.azp : typeof claims.client_id === 'string' ? claims.client_id : null
        return { userId: typeof claims.sub === 'string' ? claims.sub : null, clientId }
      }
      const row = (await ctx.context.adapter.findOne({
        model: 'oauthAccessToken',
        where: [{ field: 'token', value: await providerApi.hashToken(token, 'access_token') }],
      })) as { userId?: string; clientId?: string } | null
      return { userId: row?.userId ?? null, clientId: row?.clientId ?? null }
    },
    // A signed token (JWT) has no stored row; it lives a minute (the /mcp
    // resource's lifetime, in betterAuth.ts) and the API never accepts it.
    deleteProviderToken: async (token) => {
      if (jwtPayload(token)) return
      await ctx.context.adapter.delete({
        model: 'oauthAccessToken',
        where: [{ field: 'token', value: await providerApi.hashToken(token, 'access_token') }],
      })
    },
    deleteProviderConsent: async (clientId) => {
      await ctx.context.adapter.deleteMany({ model: 'oauthConsent', where: [{ field: 'clientId', value: clientId }] })
    },
    consumePicks: (code) => ctx.context.internalAdapter.consumeVerificationValue(picksIdentifier(code)),
    createToken: async ({ userId, name, metadata }) => {
      // Loaded here, not at the top, because betterAuth.ts imports this
      // file to install these hooks.
      const { getAuth } = await import('./betterAuth.js')
      const created = (await getAuth().api.createApiKey({
        body: { userId, name, expiresIn: AGENT_TOKEN_SECONDS, metadata },
      })) as { key?: unknown; expiresAt?: unknown }
      if (typeof created?.key !== 'string') {
        throw new APIError('INTERNAL_SERVER_ERROR', {
          error: 'server_error',
          error_description: 'Could not finish connecting. Start again from your coding agent.',
        })
      }
      const expiresAt = created.expiresAt ? new Date(created.expiresAt as string) : null
      return { key: created.key, expiresAt }
    },
  })
  if (reply === 'pass') return
  return ctx.json(reply)
})

/**
 * The hooks above, as a Better Auth plugin so each runs on its own path
 * only. Mounted beside the OAuth provider on every install.
 */
export function codingAgents(): BetterAuthPlugin {
  return {
    id: 'coding-agents',
    hooks: {
      before: [
        { matcher: ctx => ctx.path === '/oauth2/register', handler: refuseBadAgentRegistration },
        { matcher: ctx => ctx.path === '/oauth2/authorize', handler: showApproveScreenEveryTime },
      ],
      after: [{ matcher: ctx => ctx.path === '/oauth2/token', handler: swapAgentToken }],
    },
  }
}
