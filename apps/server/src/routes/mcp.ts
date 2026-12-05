/**
 * `/mcp`: the door a coding agent (Claude Code, Cursor and the like) uses
 * to reach OttoTester's tools over MCP, the standard way such an agent
 * calls outside tools.
 *
 * Lives in `routes/` because it is a way in, with its own protocol, and
 * nothing else in the server answers that protocol. The tools behind it
 * live in the `@ottotester/mcp-server` package, and every one of them calls
 * the server's own API with the caller's token (ADR 0034). So this door decides
 * only who may knock; what they may then do is the API's call, made per
 * request by the same middleware the screens go through.
 *
 * Three rules, each checked on every request:
 *
 * 1. **A personal access token, and only that.** A request with no
 *    `Authorization: Bearer` or `x-api-key` header is refused, even if it
 *    carries a valid browser sign-in cookie. An agent has no business riding
 *    a browser session, and a cookie would let any web page the person has
 *    open try its luck here.
 * 2. **The API's own sign-in.** `requireSession` resolves the token exactly
 *    as for any API route: an expired or revoked token fails, and an operator
 *    token (ADR 0028) is refused. After it, the session must have come from
 *    the token, not from a cookie sent alongside a bad one.
 * 3. **Nothing kept between requests.** Each request gets its own MCP server
 *    and transport, closed when the reply is sent. There is no session for a
 *    revoked token to live on in, so revoking it stops the agent on its next
 *    call.
 *
 * A refused request says where to sign in (ADR 0042): its
 * `WWW-Authenticate` header points at this endpoint's protected-resource
 * document, which names the install's OAuth provider. An agent that can
 * sign in through the browser starts there; one that can't is told to send
 * a token. Either way the token that reaches this door is a personal access
 * token.
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { requireSession } from '@server/infrastructure/auth/middleware.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import { AGENT_SCOPES, codingAgentResource } from '@server/infrastructure/auth/agentConnections.js'
import { createMcpServer } from '@ottotester/mcp-server'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'

const router = Router()

/** The personal access token a request carries, or null when it carries
 * none. Same two headers the API accepts (`betterAuth.ts`). */
export function tokenFromRequest(req: Request): string | null {
  const auth = req.headers.authorization
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(auth)
    if (match) return match[1]
  }
  const raw = req.headers['x-api-key']
  const key = Array.isArray(raw) ? raw[0] : raw
  return typeof key === 'string' && key.trim().length > 0 ? key.trim() : null
}

/** A refusal in the shape an MCP client reads: a JSON-RPC error. The id is
 * null because the request was never read. */
function refuse(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null })
}

const NEEDS_TOKEN =
  'Sign in to OttoTester. A coding agent that can open your browser does this for you; ' +
  'otherwise send a personal access token as "Authorization: Bearer <token>". ' +
  'Make one in OttoTester under Settings, Account, Personal access tokens.'

/** Where this endpoint's protected-resource document is (RFC 9728), on
 * the install's public address. */
export function protectedResourceMetadataUrl(): string {
  return `${frontendBaseUrl().replace(/\/+$/, '')}/.well-known/oauth-protected-resource/mcp`
}

/**
 * The protected-resource document an agent reads to find where to sign in
 * (RFC 9728). Served at `/.well-known/oauth-protected-resource` and its
 * `/mcp` form. The provider named here is Better Auth's own base address,
 * whose metadata the provider serves.
 */
export function protectedResourceMetadata(_req: Request, res: Response): void {
  const options = getAuth().options as { baseURL?: string; basePath?: string }
  const authBase = `${String(options.baseURL ?? '').replace(/\/+$/, '')}${options.basePath ?? '/api/auth'}`
  res.setHeader('Cache-Control', 'public, max-age=300')
  res.json({
    resource: codingAgentResource(),
    authorization_servers: [authBase],
    scopes_supported: [...AGENT_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'OttoTester',
  })
}

/** Every refused request carries the header that says where to sign in;
 * the header comes off once the request is signed in. */
function announceSignIn(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${protectedResourceMetadataUrl()}"`)
  next()
}

function requireTokenHeader(req: Request, res: Response, next: NextFunction): void {
  if (!tokenFromRequest(req)) return refuse(res, 401, NEEDS_TOKEN)
  next()
}

/** Runs after `requireSession`. Its result came from the token only when
 * the token matched a stored one, which is what sets `_apiKeyId`. A request
 * that sent a cookie and a token that matched nothing would otherwise be
 * signed in by the cookie. */
function requireSessionFromToken(req: Request, res: Response, next: NextFunction): void {
  if (!req._apiKeyId) return refuse(res, 401, NEEDS_TOKEN)
  res.removeHeader('WWW-Authenticate')
  next()
}

router.post('/', announceSignIn, requireTokenHeader, requireSession, requireSessionFromToken, async (req, res) => {
  const token = tokenFromRequest(req)!
  // The server calls itself on the port this request arrived on, which is
  // the port it listens on whatever the install's settings say.
  const server = createMcpServer({
    apiUrl: `http://127.0.0.1:${req.socket.localPort}`,
    token,
    appUrl: frontendBaseUrl(),
    version: process.env.BUILD_VERSION,
  })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  try {
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (err) {
    console.error('[mcp] request failed:', err instanceof Error ? err.message : String(err))
    if (!res.headersSent) refuse(res, 500, 'OttoTester could not answer that request. Try again.')
  }
})

/** Nothing is kept between requests, so there is no stream to open with GET
 * and no session to end with DELETE. */
function notUsed(_req: Request, res: Response): void {
  res.setHeader('Allow', 'POST')
  refuse(res, 405, 'Send MCP requests with POST.')
}
router.get('/', notUsed)
router.delete('/', notUsed)

export default router
