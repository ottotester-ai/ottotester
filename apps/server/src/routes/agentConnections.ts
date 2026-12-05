/**
 * `/api/agent-connections`: the approve screen's two calls, when a coding
 * agent asks to connect by signing in through the browser (ADR 0042).
 *
 *   GET  /request?query=…   What the screen shows: the agent's name and
 *                           where the sign-in returns to.
 *   POST /decision          Allow (with the workspaces picked) or Cancel.
 *
 * Both take the sign-in request exactly as the OAuth provider handed it to
 * the approve screen: its query string, signed by the provider. The
 * provider checks that signature again when the decision is passed on to
 * it, so nothing here can approve a request the provider did not make.
 *
 * A browser sign-in only. A request signed in with a token is refused, so
 * no token (an agent's own included) can approve an agent.
 *
 * In `routes/` because checking the picked workspaces needs the access
 * rules in `application/access`; the rest of the flow is auth plumbing in
 * `infrastructure/auth/agentConnections.ts`.
 */
import { Router, type Request, type Response } from 'express'
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { requireSession } from '@server/infrastructure/auth/middleware.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import {
  agentReturnAddressProblem,
  codeFromRedirect,
  picksIdentifier,
  shownReturnAddress,
  type AgentConnectionPicks,
} from '@server/infrastructure/auth/agentConnections.js'
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'

const router = Router()

/** How long the picks wait for the token step: the provider's own code
 * lifetime (its default, which this install does not change). */
const PICKS_LIFETIME_MS = 10 * 60 * 1000

const BROWSER_ONLY = 'Approve a coding agent from your browser, signed in to OttoTester.'

/** The parts of a sign-in request the screen needs, or null when the
 * request is missing, malformed, or not signed by this install. */
async function readRequest(query: unknown): Promise<{ query: string; clientId: string; redirectUri: string } | null> {
  if (typeof query !== 'string' || !query || query.length > 8_000) return null
  const ctx = await getAuth().$context
  if (!(await verifyOAuthQueryParams(query, ctx.secret))) return null
  const params = new URLSearchParams(query)
  const clientId = params.get('client_id')
  const redirectUri = params.get('redirect_uri')
  if (!clientId || !redirectUri) return null
  return { query, clientId, redirectUri }
}

/** The name the agent registered under, or a plain fallback. Read from
 * the provider's own endpoint over HTTP with the person's cookie, the same
 * way as the decision below. */
async function agentNameFor(req: Request, clientId: string): Promise<string> {
  try {
    const res = await fetch(
      `http://127.0.0.1:${req.socket.localPort}/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
      { headers: { accept: 'application/json', cookie: req.headers.cookie ?? '' }, redirect: 'manual' },
    )
    const client = res.ok ? ((await res.json().catch(() => null)) as { client_name?: unknown } | null) : null
    const name = typeof client?.client_name === 'string' ? client.client_name.trim() : ''
    return name ? name.slice(0, 80) : 'A coding agent'
  } catch {
    return 'A coding agent'
  }
}

/** Every workspace this person can open, by id. The same list the
 * workspace picker shows (`GET /api/workspaces`). */
async function workspacesTheyCanOpen(userId: string): Promise<Map<string, string>> {
  const orgs = await listOrgsForUser(userId)
  if (orgs.length === 0) return new Map()
  const all = await listWorkspacesInOrgs(orgs.map(o => o._id))
  const roles = await resolveWorkspaceRolesForUser(userId, orgs, all)
  return new Map(all.filter(w => roles[w._id]).map(w => [w._id, w.name]))
}

/**
 * Hands the decision to the provider's own consent endpoint, over HTTP on
 * this server's own port, as the person's browser would, with their
 * sign-in cookie. Not the server-side API call: the provider resumes the
 * sign-in request from inside that endpoint and needs the real request it
 * came in on, which a server-side call does not carry. Returns where to
 * send the agent its reply, or null when the provider refused.
 */
async function passDecisionToProvider(req: Request, allow: boolean, query: string): Promise<string | null> {
  const res = await fetch(`http://127.0.0.1:${req.socket.localPort}/api/auth/oauth2/consent`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      cookie: req.headers.cookie ?? '',
      origin: frontendBaseUrl(),
    },
    body: JSON.stringify({ accept: allow, oauth_query: query }),
    redirect: 'manual',
  })
  if (!res.ok) return null
  const body = (await res.json().catch(() => null)) as { url?: unknown } | null
  return typeof body?.url === 'string' ? body.url : null
}

function refuseTokens(req: Request, res: Response): boolean {
  if (req._apiKeyId) {
    res.status(403).json({ error: BROWSER_ONLY })
    return true
  }
  return false
}

router.get('/request', requireSession, async (req, res) => {
  if (refuseTokens(req, res)) return
  try {
    const request = await readRequest(req.query.query)
    if (!request) {
      return res.status(400).json({ error: 'This sign-in link is not valid or has expired. Start again from your coding agent.' })
    }
    const problem = agentReturnAddressProblem(request.redirectUri)
    if (problem) return res.status(400).json({ error: problem })
    res.json({
      agentName: await agentNameFor(req, request.clientId),
      returnAddress: shownReturnAddress(request.redirectUri),
    })
  } catch (err) {
    console.error('[agent-connections] reading a sign-in request failed:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: "Couldn't read this sign-in request. Start again from your coding agent." })
  }
})

router.post('/decision', requireSession, async (req, res) => {
  if (refuseTokens(req, res)) return
  try {
    const body = (req.body ?? {}) as { query?: unknown; allow?: unknown; workspaces?: unknown }
    const request = await readRequest(body.query)
    if (!request) {
      return res.status(400).json({ error: 'This sign-in link is not valid or has expired. Start again from your coding agent.' })
    }
    const problem = agentReturnAddressProblem(request.redirectUri)
    if (problem) return res.status(400).json({ error: problem })
    const allow = body.allow === true
    const agentName = await agentNameFor(req, request.clientId)

    // Which workspaces: every one of theirs, or a list that must be non-empty
    // and hold only workspaces they can open. An empty list would mean "no
    // limit" on the token, so it is refused rather than read as "all".
    let workspaceIds: string[] = []
    let workspaceNames: string[] | null = null
    if (allow) {
      const open = await workspacesTheyCanOpen(req.user!.id)
      if (body.workspaces === 'all') {
        workspaceNames = null
      } else if (Array.isArray(body.workspaces) && body.workspaces.length > 0) {
        const picked = [...new Set(body.workspaces.filter((w): w is string => typeof w === 'string'))]
        if (picked.length !== body.workspaces.length || picked.some(id => !open.has(id))) {
          return res.status(400).json({ error: 'Pick only workspaces you can open.' })
        }
        workspaceIds = picked
        workspaceNames = picked.map(id => open.get(id)!)
      } else {
        return res.status(400).json({ error: 'Pick at least one workspace, or choose All of my workspaces.' })
      }
    }

    // The provider checks the request's signature again, then answers with
    // where to send the person: back to the agent with a code on Allow, or
    // with an "access denied" on Cancel.
    const redirectUrl = await passDecisionToProvider(req, allow, request.query)
    if (!redirectUrl) {
      return res.status(400).json({ error: 'This sign-in link is not valid or has expired. Start again from your coding agent.' })
    }

    if (allow) {
      const code = codeFromRedirect(redirectUrl)
      if (!code) return res.status(500).json({ error: "Couldn't finish connecting. Start again from your coding agent." })
      const picks: AgentConnectionPicks = {
        userId: req.user!.id,
        clientId: request.clientId,
        agentName,
        returnAddress: shownReturnAddress(request.redirectUri),
        workspaceIds,
      }
      const ctx = await getAuth().$context
      await ctx.internalAdapter.createVerificationValue({
        identifier: picksIdentifier(code),
        value: JSON.stringify(picks),
        expiresAt: new Date(Date.now() + PICKS_LIFETIME_MS),
      })
    }
    res.json({ redirectUrl, agentName, workspaceNames })
  } catch (err) {
    const status = (err as { statusCode?: unknown })?.statusCode
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return res.status(400).json({ error: 'This sign-in link is not valid or has expired. Start again from your coding agent.' })
    }
    console.error('[agent-connections] decision failed:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: "Couldn't finish connecting. Start again from your coding agent." })
  }
})

export default router
