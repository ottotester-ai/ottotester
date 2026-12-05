/**
 * Auth + tenancy middleware — the seam every server route passes
 * through to acquire its caller identity, org context, and workspace
 * scope. Four layers:
 *
 *   - `requireSession`         — session exists, user resolved (401 on miss)
 *   - `requireWorkspaceMember` — session + workspace exists + user is a
 *                                member of the workspace's parent org
 *                                + org is not soft-deleted (401/403/404/410)
 *   - `requireOrgPermission(action)` — session + member of `:orgId`,
 *                                role in `PERMISSIONS[resource][op]`
 *                                from `@ottotester/permissions`
 *                                (401/403/404/410)
 *   - `requirePermission(action)` — pure matrix check on `req.role`;
 *                                use after a parent middleware that
 *                                has already populated `req.role`
 *                                (typically `requireWorkspaceMember`)
 *
 * Each middleware injects results onto `req` (typed via the
 * augmentation at the bottom of this file) so downstream handlers can
 * read `req.user`, `req.org`, `req.workspace`, `req.role` directly
 * without re-resolving. Per-request lookups are cached on `req` —
 * membership doesn't change mid-request, so repeated calls within the
 * same request are free.
 *
 * The session lookup goes through Better Auth's `auth.api.getSession`
 * with `fromNodeHeaders` translating Node's `IncomingHttpHeaders` into
 * the WHATWG `Headers` shape Better Auth expects.
 */
import type { Request, Response, NextFunction } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import { isAgentTokenMetadata, renewedAgentExpiry } from './agentConnections.js'
import {
  actionRoles,
  actionRolesWorkspace,
  type Action,
  type Role,
  type WorkspaceAction,
  type WorkspaceRole as PackageWorkspaceRole,
} from '@ottotester/permissions'
import { type IWorkspace } from '@server/domain/workspaces/index.js'
import type { OrgDoc, OrgRole } from '@server/domain/orgs/index.js'
import { getOrgById, getMemberRoleInActiveOrg } from '@server/domain/orgs/orgRepository.js'
import { getWorkspaceByIdIncludingDeleted } from '@server/domain/workspaces/workspaceRepository.js'
import {
  getDirectMembershipForUser,
  listTeamGrantsForWorkspace,
  maxRole,
  type WorkspaceRole,
} from '@server/domain/workspaces/memberships/index.js'
import { listTeamsForUser } from '@server/domain/teams/index.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { getRunWorkspaceId } from '@server/application/pipeline/orchestrator.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import {
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import { isSuperadminUser } from '@server/domain/superadminGrants/index.js'
import { getAuth } from './betterAuth.js'

// Compile-time check that @ottotester/permissions' Role union matches
// the server's OrgRole. If they ever drift (e.g. someone adds a role
// to one and forgets the other) `tsc` fails — _RolesMatch resolves to
// `false` and `const _rolesMatch: false = true` won't typecheck.
// Pure type-level assertion; no runtime cost.
type _RolesMatch = Role extends OrgRole ? (OrgRole extends Role ? true : false) : false

// Companion check for the workspace tier. The packages/
// permissions `WorkspaceRole` union and the server-side
// `WorkspaceRole` (from `domain/workspaces/memberships/`) must agree.
// Same shape as `_RolesMatch` — `tsc` catches drift; no runtime cost.
type _WorkspaceRolesMatch = PackageWorkspaceRole extends WorkspaceRole
  ? (WorkspaceRole extends PackageWorkspaceRole ? true : false)
  : false
const _rolesMatch: _RolesMatch = true
void _rolesMatch
const _workspaceRolesMatch: _WorkspaceRolesMatch = true
void _workspaceRolesMatch

interface SessionUser {
  id: string
  email: string
  name?: string
  emailVerified?: boolean
  /** Global superadmin flag,
   * orthogonal to org-membership roles. Carried on the session user
   * so the `requireSuperadmin` gate doesn't need a second DB hit per
   * request. Populated by `resolveSession` from the Better Auth user
   * doc — this is the **persisted flag**, NOT the escalated state.
   * Escalation requires BOTH this flag AND the opt-in
   * `x-superadmin-mode: on` header; the header check lives in
   * `isSuperadminEscalation()`, not here. Do not treat `req.user.isSuperadmin === true`
   * as authorization on its own — always route through `requireSuperadmin`
   * (or `isSuperadminEscalation` if you need the predicate in isolation). */
  isSuperadmin?: boolean
  /** Reserved. Currently unused;
   * no middleware behavior. Carved out in the User schema for the
   * post-v1 internal-support tier. */
  isInternalSupport?: boolean
  /** Preferred IANA timezone (e.g. `America/New_York`). Editable from
   * Account Settings → Profile and persisted on the Better Auth user
   * doc as an `additionalField`. Carried on the session user so
   * `/api/me` returns it — without this the Profile form reads back an
   * empty value on every load and silently reverts to the browser
   * default. */
  timezone?: string
}

/** Header that opts a superadmin user into platform-wide escalation.
 * Superadmins operate as normal users until they flip this on, so
 * everyday session use doesn't accidentally invoke superadmin powers.
 * The matrix check runs unchanged when the header
 * is absent. */
const SUPERADMIN_HEADER = 'x-superadmin-mode'

/** Returns true iff `req.user` is a superadmin AND the request opts
 * into escalation via the `x-superadmin-mode: on` header. Both
 * conditions are required.
 * Exported so admin-tier routes can consult the predicate directly
 * (e.g. for read-only "am I in admin mode" UI hints), and so tests
 * can pin its semantics. */
export function isSuperadminEscalation(req: Request): boolean {
  if (req.user?.isSuperadmin !== true) return false
  const raw = req.headers[SUPERADMIN_HEADER]
  // Express normalizes header names to lower-case; values can be
  // string or string[] (duplicates). Accept the literal 'on' only.
  const value = Array.isArray(raw) ? raw[0] : raw
  return value === 'on'
}

/** Record an audit row for a superadmin-mode access. Replaces an
 * earlier `console.info` stub — `auditRepo.record` is the canonical
 * store now. Best-effort: a record failure is
 * logged but does not block the request (matches `auditedAction`'s
 * safety contract — an infra failure on the audit path must not
 * fail the wrapped action).
 *
 * `via` names the enforcement point so the audit log distinguishes
 * interactive superadmin access from operator-token access (AU-3
 * attribution, the property ADR 0028 relies on). When the request
 * authed with an api-key (an operator token), `apiKeyId` is stamped too
 * so the row identifies WHICH token was used. */
function logSuperadminAccess(req: Request, via = 'requireSuperadmin'): void {
  const actorUserId = req.user?.id
  if (!actorUserId) return
  void auditRepo
    .record({
      action: AUDIT_ACTIONS.superadmin.access,
      actorUserId,
      // Target is the route path the request was reaching for —
      // `superadmin.access` rows are about "this route was reached
      // via escalation", not about a specific entity.
      targetType: AUDIT_TARGET_TYPES.route,
      targetId: req.path,
      meta: {
        method: req.method,
        via,
        ...(req._apiKeyId ? { apiKeyId: req._apiKeyId } : {}),
      },
      result: 'success',
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[audit] failed to record superadmin.access: ${msg}`)
    })
}

/** Resolves the current session via Better Auth, returning the user
 * shape callers care about. Returns `null` for unauthenticated requests
 * — middleware decides how to react.
 *
 * For Bearer / x-api-key auth the api-key plugin mocks a session
 * where `session.id === apiKey.id`. When that's the case we look up the
 * matching apikey doc and stash its metadata.workspaceIds whitelist on
 * `req` so `requireWorkspaceMember` can scope-check downstream. Tokens
 * created without an explicit scope (workspaceIds empty/undefined) act
 * as "all of the user's workspaces" — same authority as the cookie
 * session. */
async function resolveSession(req: Request): Promise<SessionUser | null> {
  if (req._sessionResolved) return req._sessionUser ?? null
  const auth = getAuth()
  // A malformed `Authorization: Bearer <token>` causes the api-key
  // plugin's verify to throw — we catch and treat as "no session" so
  // downstream `requireSession` cleanly returns 401 rather than 500.
  // We deliberately swallow only thrown errors here, not silently
  // hide them: anything that doesn't smell like a Better Auth APIError
  // (i.e. missing the 4xx-shaped `status` field) gets logged so DB /
  // adapter outages still surface in stderr — they just don't 500
  // every request. Caller still sees 401 either way.
  let result: Awaited<ReturnType<typeof auth.api.getSession>> | null = null
  try {
    result = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    })
  } catch (err) {
    const status = (err as { status?: number | string } | null)?.status
    const looksLikeAuthError =
      typeof status === 'number' ? status >= 400 && status < 500
      : typeof status === 'string' ? /^(UNAUTHORIZED|FORBIDDEN|BAD_REQUEST)$/i.test(status)
      : false
    if (!looksLikeAuthError) {
      console.warn(
        '[auth] getSession threw an unexpected error; treating as unauthenticated:',
        err instanceof Error ? err.message : String(err),
      )
    }
    result = null
  }
  req._sessionResolved = true
  // Cache the raw Better Auth session shape on req so /api/me (and
  // any other consumer that needs session-level fields like
  // `impersonatedBy`) can read without a second auth.api.getSession
  // round-trip. The User mapping below is still produced for the
  // common req.user path; this just adds the session-level companion.
  // (Surfacing impersonatedBy via a second getSession call risked
  // fail-open on the banner if the second call blipped.)
  req._sessionRaw =
    (result as { session?: { impersonatedBy?: string | null } } | null)?.session ?? null
  if (!result?.user) {
    req._sessionUser = null
    return null
  }
  // The Better Auth user shape is typed against the plugins/additional
  // fields known at the call site. The `additionalFields` we register
  // (isSuperadmin / isInternalSupport / timezone — see `betterAuth.ts`)
  // are present on the runtime doc but not on the imported types here,
  // so we narrow through `unknown` to read them. The boolean flags
  // default to false when absent (e.g. legacy users who pre-date the
  // field); `timezone` stays undefined when unset.
  const augmented = result.user as unknown as {
    id: string
    email: string
    name?: string
    emailVerified?: boolean
    isSuperadmin?: boolean
    isInternalSupport?: boolean
    timezone?: string
  }
  const user: SessionUser = {
    id: augmented.id,
    email: augmented.email,
    name: augmented.name,
    emailVerified: augmented.emailVerified,
    isSuperadmin: augmented.isSuperadmin === true,
    isInternalSupport: augmented.isInternalSupport === true,
    // Guarded like the boolean flags above — the `unknown` cast means
    // the runtime shape isn't type-checked, so only accept a string.
    timezone: typeof augmented.timezone === 'string' ? augmented.timezone : undefined,
  }
  req._sessionUser = user

  // If this request was authed via Bearer/x-api-key, the plugin populates
  // a virtual session whose `token` is the plaintext api-key value.
  // Cookie sessions also have a `token`, but it's the random session
  // token (no SHA-256 match in `apikeys.key`) — so a lookup by hashed
  // token cleanly distinguishes the two paths. Pull metadata to honor
  // the token's workspace scope.
  //
  // Why hash-the-token, not lookup-by-id: Better Auth's mongo-adapter
  // generates the on-disk `_id` independently of the id returned in
  // the create response (the value visible to callers as `body.id`),
  // so a `findOne({_id: session.id})` reliably misses. The api-key
  // plugin hashes its keys with SHA-256 before persisting in `key`
  // (an indexed field) — that lookup is deterministic.
  const sessionToken = (result as { session?: { token?: string } }).session?.token
  if (sessionToken) {
    const found = await findApiKeyByToken(sessionToken)
    // Fail closed (ADR 0042): a request that signs in with a token whose
    // stored settings can't be read is not signed in at all. Carrying on
    // would drop its workspace limit and, for a coding agent, the marker
    // that keeps it away from Global Admin. A browser session doesn't need
    // those settings, so it carries on.
    if (found === 'unreadable' && carriesToken(req)) {
      console.warn('[auth] token settings could not be read; refusing the request')
      req._sessionUser = null
      return null
    }
    const apiKeyDoc = found === 'unreadable' ? null : found
    if (apiKeyDoc) {
      // metadata may be stored as a JSON string or as an object depending
      // on plugin / adapter version. Tolerate both.
      const meta = parseApiKeyMetadata(apiKeyDoc.metadata)
      const ws = meta?.workspaceIds
      if (Array.isArray(ws) && ws.length > 0) {
        req._apiKeyScope = ws.filter((s): s is string => typeof s === 'string')
      } else {
        // No scope filter — token has full workspace authority of the user.
        req._apiKeyScope = null
      }
      req._apiKeyId = String(apiKeyDoc._id ?? apiKeyDoc.id ?? '')
      // Operator-token marker. `requireOperatorCapability` honors
      // it (anchored to the owner's live superadmin grant); every other
      // admin route's `requireSuperadmin` DENIES it, confining the token.
      const cap = meta?.capability
      req._apiKeyCapability = typeof cap === 'string' ? cap : undefined
      // A coding agent's token (ADR 0042). It never carries Global Admin:
      // the flag is cleared here, so nothing downstream that reads it can
      // escalate, and both admin gates refuse the token outright. Its
      // expiry moves forward on use, so it lapses only after 90 idle
      // days. The token plugin has already refused an expired token by
      // this point, so an idle one is never renewed.
      if (isAgentTokenMetadata(meta)) {
        req._apiKeyAgent = true
        user.isSuperadmin = false
        await renewAgentToken(apiKeyDoc)
      }
    }
  }
  return user
}

/** Move an agent token's expiry to 90 days from now, at most once a day.
 * Best-effort: a failed write leaves the old expiry, which is still at
 * least 89 days out, and never fails the request. */
async function renewAgentToken(apiKeyDoc: Record<string, unknown>): Promise<void> {
  const current = apiKeyDoc.expiresAt instanceof Date ? apiKeyDoc.expiresAt : null
  const next = renewedAgentExpiry(current)
  if (!next) return
  try {
    await mongoose.connection.db?.collection('apikeys').updateOne({ _id: apiKeyDoc._id as never }, { $set: { expiresAt: next } })
  } catch (err) {
    console.warn('[auth] could not renew a coding agent token:', err instanceof Error ? err.message : String(err))
  }
}

/** Look up the api-key document by the plaintext token from the
 * mocked session. The plugin stores api keys as their SHA-256 digest
 * encoded as unpadded base64url in the indexed `key` field — we hash
 * the session token the same way and probe. Cookie sessions miss
 * (their `token` is the random session token, not a hashed api-key),
 * which is exactly what we want. */
async function findApiKeyByToken(plaintext: string): Promise<Record<string, unknown> | null | 'unreadable'> {
  try {
    const coll = mongoose.connection.db?.collection('apikeys')
    if (!coll) return 'unreadable'
    const hashed = createHash('sha256').update(plaintext).digest('base64url')
    const doc = await coll.findOne<Record<string, unknown>>({ key: hashed })
    return doc ?? null
  } catch {
    // A miss is null; a failed read is not a miss, and the caller decides.
    return 'unreadable'
  }
}

/** True when a request carries a personal access token, in either of the
 * two headers the token plugin reads. */
function carriesToken(req: Request): boolean {
  const auth = req.headers.authorization
  return (typeof auth === 'string' && /^Bearer\s+\S/i.test(auth)) || req.headers['x-api-key'] !== undefined
}

/** The api-key plugin serializes `metadata` as a JSON string before
 * persisting. Tolerate both shapes (object or string) for robustness
 * across plugin versions. Carries `workspaceIds` (the API-token scope
 * whitelist) and `capability` (the operator-token marker). */
function parseApiKeyMetadata(
  raw: unknown,
): { workspaceIds?: unknown; capability?: unknown } | null {
  if (!raw) return null
  if (typeof raw === 'object') return raw as { workspaceIds?: unknown; capability?: unknown }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as { workspaceIds?: unknown; capability?: unknown }
    } catch {
      return null
    }
  }
  return null
}

/** Mounts before any route that needs the caller identity but doesn't
 * touch tenancy. Examples: `GET /api/me`, `POST /api/orgs` (create org). */
export async function requireSession(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const user = await resolveSession(req)
    if (!user) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    // Confine operator tokens to their two run routes.
    if (rejectOperatorToken(req, res)) return
    req.user = user
    next()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to resolve session',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Mounts on the admin-tier route group (`/api/admin/*` — added by
 * the Track C2 admin shell PR). The ONLY surface where the global
 * `isSuperadmin` flag grants access. Requires BOTH:
 *
 *   1. A valid session whose user has `isSuperadmin: true` on the
 *      Better Auth user doc.
 *   2. The opt-in `x-superadmin-mode: on` header on the request.
 *
 * Either alone is rejected with 403. Missing session is rejected with
 * 401. The opt-in header pattern matches NIST AC-6(2): privileged
 * users operate as normal users until they consciously escalate.
 *
 * Why this is a separate middleware from `requirePermission`:
 * workspace-scoped routes mount `requireWorkspaceMember` upstream,
 * which rejects non-org-members on membership grounds before
 * `requirePermission` runs — a bypass inside `requirePermission`
 * would be unreachable for those routes. Cross-org workspace data
 * access uses Better Auth's impersonation primitive (wired via
 * `/api/auth/admin/impersonate-user`). `requireSuperadmin`
 * exists for admin-tier routes that operate ABOVE workspace/org
 * scope: runtime config, audit log reads, pricing, cross-org
 * analytics, etc.
 *
 * Records a `superadmin.access` audit row per allowed request.
 *
 * **`requireSuperadminWithoutAccessLog`** is a sibling variant that
 * skips the `superadmin.access` audit-row write. It exists for ONE
 * use case: routes that READ from the audit log itself. If the
 * audit-log reader (`GET /api/admin/audit`) used the default
 * middleware, every page load would create new audit rows that the
 * page would then render — a recursion that bloats the actor's own
 * audit footprint with routine investigation activity. Use the
 * no-log variant ONLY for audit-read routes; every other admin
 * route MUST use `requireSuperadmin` so its access stays auditable.
 */
/** Confinement guard for operator tokens. Returns true (and
 * sends a 403) when the request authed with an operator-capability
 * api-key — meaning the caller is trying to use an operator
 * token on a route it has no business reaching.
 *
 * The ONLY gate that tolerates an operator token is
 * `requireOperatorCapability` (the two operator run routes). Every other
 * base gate — `requireSuperadmin`, the workspace-context factory,
 * `requireOrgPermission` (through `rejectLimitedToken`) and
 * `requireSession` — calls this right after resolving the session, so an
 * operator token is inert everywhere else BY CONSTRUCTION. Without this,
 * a token owned by a superadmin (no `workspaceIds` scope) would sail
 * through `requireWorkspaceMember` with the owner's full workspace
 * authority — far more than "launch a run". Centralized in one
 * helper so a newly-added gate can't silently forget the confinement.
 * See ADR 0028. */
function rejectOperatorToken(req: Request, res: Response): boolean {
  if (req._apiKeyCapability === 'operator') {
    res.status(403).json({ error: 'Operator token is not valid on this route' })
    return true
  }
  return false
}

/** Refuses a key that is limited, at a gate that works above workspaces:
 * the organization gate, the admin gates, and the auth library's own
 * organization endpoints. Returns true (and sends a 403) when it refused.
 *
 * Two kinds of limit: an operator key, confined to its two run routes, and
 * a workspace-limited key (`_apiKeyScope` is an array, including an empty
 * one left after bad entries were dropped; `null` is unrestricted, and
 * `undefined` is a browser session). Organization and admin routes act on
 * every workspace at once, so a workspace limit can't be honored there by
 * checking one workspace. The key is refused outright instead, which keeps
 * the workspace gate the only place that reads the list. One helper so a
 * new gate can't check one limit and forget the other. */
function rejectLimitedToken(req: Request, res: Response): boolean {
  if (rejectOperatorToken(req, res)) return true
  if (Array.isArray(req._apiKeyScope)) {
    res.status(403).json({ error: 'This API token is limited to certain workspaces, so it can’t be used for organization or admin actions.' })
    return true
  }
  return false
}

/** Refuses an operator key or a workspace-limited key in front of the auth
 * library's organization and single-sign-on endpoints. Those endpoints
 * accept any key as a full session of its owner and authorize by
 * organization role alone, so without this a key limited to one workspace
 * could change or delete its owner's organization there, around
 * `requireOrgPermission`. A browser session and an unrestricted key carry
 * on to the handler unchanged. */
export async function requireUnlimitedTokenForOrgAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // A request with no session and no key carries on, so the sign-in
    // steps behind these paths still work. A key that didn't resolve stops
    // here: one whose limits couldn't be read comes back as no session
    // (fail closed), and passing it on would let the handler sign it in
    // again with no limit checked.
    const user = await resolveSession(req)
    if (!user && carriesToken(req)) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    if (rejectLimitedToken(req, res)) return
    next()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to resolve session',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Refuses a request that signs in with a personal access token, for the
 * auth endpoints only a person in a browser may use (ADR 0042): making,
 * changing or deleting tokens (`/api/auth/api-key/*`) and the auth
 * library's admin actions (`/api/auth/admin/*`, impersonation).
 *
 * The token plugin treats a token as a full session of its owner, so
 * without this a token limited to one workspace, or a coding agent's,
 * could mint a new token without the limit, or rewrite its own limits and
 * markers, and an agent token owned by a Global Admin could impersonate
 * someone. Mounted ahead of Better Auth's handler, so nothing it does is
 * reached. A browser session is unaffected.
 */
export function requireBrowserSessionForAuthAdmin(req: Request, res: Response, next: NextFunction): void {
  if (carriesToken(req)) {
    res.status(403).json({ error: 'Manage tokens and admin actions from your browser, signed in to OttoTester.' })
    return
  }
  next()
}

/** Refuses a coding agent's token at an admin gate (ADR 0042). The agent
 * holds a real token it can send anywhere, not only through `/mcp`, so the
 * promise that it never reaches Global Admin is kept here, by the server,
 * whatever headers it sends. */
function rejectAgentToken(req: Request, res: Response): boolean {
  if (req._apiKeyAgent) {
    res.status(403).json({ error: 'Coding agents never get Global Admin.' })
    return true
  }
  return false
}

function buildRequireSuperadmin(opts: { recordAccess: boolean }) {
  return async function requireSuperadminMw(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const user = await resolveSession(req)
      if (!user) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      req.user = user
      // Operator tokens are confined to their two run
      // routes; deny here so one can never reach any other admin route.
      // Strict tightening (only ever rejects more), so requireSuperadmin's
      // blast radius is unchanged. A workspace-limited key is refused too:
      // admin routes reach every workspace. See `rejectLimitedToken`.
      if (rejectLimitedToken(req, res)) return
      if (rejectAgentToken(req, res)) return
      // The grant collection is the source of truth.
      // Read on EVERY request so a revoke takes effect on the next
      // request from the affected user — no in-memory cache. The
      // `user.isSuperadmin` flag on the session is no longer
      // authoritative; it's kept in sync as a projection for legacy
      // consumers (Better Auth admin plugin allowlist, future
      // session-flag readers) but the per-request authority check
      // sits here.
      //
      // Performance note: the lookup is a single indexed-by-userId
      // probe against a tiny collection (handful of rows). Every
      // admin-tier route already does at least one Mongo round-trip
      // in the handler, so the cost is negligible.
      const hasGrant = await isSuperadminUser(user.id)
      if (!hasGrant) {
        res.status(403).json({ error: 'Superadmin access required' })
        return
      }
      if (!isSuperadminEscalation(req)) {
        // User IS a superadmin, but hasn't opted in. Tell them which
        // header to set so legitimate admin tooling can self-correct;
        // a non-superadmin would have been rejected one branch above.
        res.status(403).json({
          error: `Superadmin escalation required — set "${SUPERADMIN_HEADER}: on" header to enter admin mode`,
        })
        return
      }
      if (opts.recordAccess) {
        logSuperadminAccess(req)
      }
      next()
    } catch (err) {
      res.status(500).json({
        error: 'Failed to authorize admin access',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

export const requireSuperadmin = buildRequireSuperadmin({ recordAccess: true })

/** Audit-log-read variant of `requireSuperadmin`. See the jsdoc on
 * `requireSuperadmin` above for the rationale. Use ONLY for routes
 * that read from `auditEvents` themselves; every other admin route
 * MUST stay on the default `requireSuperadmin`. */
export const requireSuperadminWithoutAccessLog = buildRequireSuperadmin({ recordAccess: false })

/** Gate for the operator-tier run routes. Mounted on ONLY
 * the two routes an outside tool reaches — `POST /api/admin/runs`
 * (launch a run with a per-agent model override) and
 * `GET /api/admin/runs/:runId` (poll its results). Accepts EITHER:
 *
 *   1. **An operator token** — a Bearer / x-api-key request whose api-key
 *      carries `metadata.capability === 'operator'` AND whose owner is a
 *      CURRENT superadmin per the grant collection (the same source of
 *      truth `requireSuperadmin` uses). The capability flag alone is NOT
 *      authority: Better Auth's api-key plugin lets any user self-stamp
 *      metadata, so a forged `capability:'operator'` is inert unless the
 *      owner actually holds a live superadmin grant. Revoking that grant
 *      (or the token) disables it on the very next request — the lookup
 *      is per-request, uncached.
 *   2. **A full superadmin session** — the same conditions as
 *      `requireSuperadmin` (grant + the interactive `x-superadmin-mode`
 *      header), so a superadmin can also reach these routes from the UI.
 *      A plain (non-operator) superadmin PAT can't satisfy the header
 *      branch, so only an explicit operator token works headlessly.
 *
 * This is the narrow, documented exception to interactive-only
 * escalation (automation can't toggle a header). `requireSuperadmin`
 * stays the gate for every other admin route and explicitly DENIES
 * operator tokens — so the capability is confined here by construction,
 * not by trusting the CLI to withhold a header. See ADR 0028. */
export async function requireOperatorCapability(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const user = await resolveSession(req)
    if (!user) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    req.user = user
    if (rejectAgentToken(req, res)) return

    // Operator-token path: the capability flag is only authority when
    // anchored to the owner's live superadmin grant.
    if (req._apiKeyCapability === 'operator') {
      if (await isSuperadminUser(user.id)) {
        // The token's USE rides the existing `superadmin.access` audit
        // row, tagged so it's distinguishable from interactive access
        // (and stamped with the token's apiKeyId via logSuperadminAccess).
        logSuperadminAccess(req, 'requireOperatorCapability:operator-token')
        next()
        return
      }
      // Capability stamped but the owner isn't (or is no longer) a
      // superadmin — inert. Reject; an api-key can't satisfy the
      // session/escalation branch below either.
      res.status(403).json({ error: 'Operator token is not authorized' })
      return
    }

    // Any other key: a workspace-limited one is refused, as at
    // `requireSuperadmin`. The run-results route reads across workspaces.
    if (rejectLimitedToken(req, res)) return

    // Session path — identical conditions to `requireSuperadmin`.
    if (!(await isSuperadminUser(user.id))) {
      res.status(403).json({ error: 'Superadmin access required' })
      return
    }
    if (!isSuperadminEscalation(req)) {
      res.status(403).json({
        error: `Superadmin escalation required — set "${SUPERADMIN_HEADER}: on" header to enter admin mode`,
      })
      return
    }
    logSuperadminAccess(req, 'requireOperatorCapability:session')
    next()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to authorize operator access',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Build a workspace-context middleware. Internal factory so the
 * two variants below share validation logic.
 *
 *   - `requireWorkspaceMember` (strict): used by every operational
 *     workspace-scoped route. Requires a non-null workspace role —
 *     the user must have a direct `WorkspaceMembership` row or be
 *     an org Owner (implicit Admin). Org Admin / Billing / Member
 *     without a grant get 403. This is the PR 2 enforcement flip.
 *
 *   - `requireWorkspaceContext` (loose): used by workspace-member-
 *     management routes where the gate is governance-flavored (org
 *     Owner / Admin should be able to manage members on any
 *     workspace, even without an operational grant; per ADR 0010
 *     §"Who can manage workspace members"). Populates `req.workspaceRole`
 *     as nullable; the route's own gate (typically a check on
 *     `req.role === 'owner' || req.role === 'admin'` OR
 *     `req.workspaceRole === 'admin'`) decides authorization.
 *
 * Both validate (in order):
 *   1. Session exists (401 if missing)
 *   2. workspaceId path param present (400 if missing)
 *   3. Workspace exists (404 if not)
 *   4. Workspace is not soft-deleted (410 if it is)
 *   5. Workspace's parent org exists and is not soft-deleted (410 if deleted)
 *   6. User is a member of that org (403 if not)
 *   7. API-key scope (if applicable) — workspace is in the token's whitelist
 *
 * On success both inject `req.user`, `req.workspace`, `req.org`,
 * `req.role`, and `req.workspaceId`. The strict variant additionally
 * populates `req.workspaceRole` as non-null (else 403). The loose
 * variant populates `req.workspaceRole` as nullable. */
function buildRequireWorkspace({
  enforceWorkspaceRole,
}: { enforceWorkspaceRole: boolean }) {
  return async function workspaceMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const user = await resolveSession(req)
      if (!user) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      // An operator token carries no workspace scope; without
      // this it would pass as a full-authority PAT for its superadmin
      // owner. Confine it to its two run routes.
      if (rejectOperatorToken(req, res)) return

      const raw = req.params.workspaceId
      const workspaceId = Array.isArray(raw) ? raw[0] : raw
      if (!workspaceId) {
        res.status(400).json({ error: 'workspaceId path param is required' })
        return
      }

      const workspace = await getWorkspaceByIdIncludingDeleted(workspaceId)
      if (!workspace) {
        res.status(404).json({ error: `Workspace '${workspaceId}' not found` })
        return
      }
      if (workspace.deletedAt) {
        res.status(410).json({ error: `Workspace '${workspaceId}' is in its 30-day recovery window` })
        return
      }

      const org = await getOrgById(workspace.orgId)
      if (!org) {
        res.status(410).json({ error: `Workspace '${workspaceId}' belongs to a deleted or missing org` })
        return
      }

      const role = await getMemberRoleInActiveOrg(org._id, user.id)
      if (!role) {
        res.status(403).json({ error: 'Not a member of this workspace' })
        return
      }

      // API-key scope narrowing. Same defense-in-
      // depth behavior in both variants.
      if (Array.isArray(req._apiKeyScope) && !req._apiKeyScope.includes(workspace._id)) {
        res.status(403).json({ error: 'API token is not scoped to this workspace' })
        return
      }

      req.user = user
      req.workspace = workspace
      req.org = org
      req.role = role
      req.workspaceId = workspace._id

      // Resolve the workspace-tier role per the full-replacement model
      // (ADR 0010). Multi-path resolution:
      //   1. Direct WorkspaceMembership row (subjectType: 'user')
      //   2. Team-mediated rows: for each team the user belongs to in
      //      this workspace's org, look up the team-keyed
      //      WorkspaceMembership rows on this workspace
      //   3. Org Owner → implicit `admin` (the break-glass path)
      // Effective role = MAX across (direct + team rows + implicit).
      // The grant chain is captured on `req` for downstream audit
      // rows so AC-6(7) reviewers can answer "how did this person
      // have access" without after-the-fact API archaeology.
      const directMembership = await getDirectMembershipForUser(workspace._id, user.id)
      const userTeamIds = await listTeamsForUser(user.id, org._id)
      const teamGrants = await listTeamGrantsForWorkspace(workspace._id, userTeamIds)

      const collectedRoles: WorkspaceRole[] = []
      const grantPath: string[] = []
      if (directMembership) {
        collectedRoles.push(directMembership.role)
        grantPath.push('direct')
      }
      for (const g of teamGrants) {
        collectedRoles.push(g.role)
        grantPath.push(`team:${g.subjectId}`)
      }
      if (role === 'owner') {
        // Org Owner break-glass: implicit `admin` regardless of any
        // explicit grants. The chain entry stays distinguishable so
        // audit reviewers see the path used.
        collectedRoles.push('admin')
        grantPath.push('org-owner-implicit')
      }
      let workspaceRole: WorkspaceRole | null = maxRole(collectedRoles)

      if (enforceWorkspaceRole && !workspaceRole) {
        // Strict variant: org membership alone is not sufficient
        // under the full-replacement model. Operator-friendly error
        // names both remediation paths.
        res.status(403).json({
          error: 'Not a member of this workspace',
          details:
            'Workspace access under the new model is grant-only — being a member of the ' +
            'workspace\'s parent org is not sufficient. Ask an org Owner/Admin or workspace ' +
            'Admin to add you.',
        })
        return
      }
      // Loose variant accepts a null workspaceRole; the field is set
      // either way (req.workspaceRole?: WorkspaceRole in the type
      // augmentation means consumers handle the undefined case).
      if (workspaceRole) {
        req.workspaceRole = workspaceRole
        // Pin the chain that led to this role for downstream audit
        // rows (ADR 0010 §"Audit grant-chain capture").
        // Shape: ['direct'|'team:<id>'|'org-owner-implicit', ...,
        // 'workspace:<workspaceId>:<role>']. The last element names
        // the resolved outcome so an audit reader can answer "what
        // role landed?" without re-running the resolution.
        req.workspaceGrantPath = [
          ...grantPath,
          `workspace:${workspace._id}:${workspaceRole}`,
        ]
      }

      next()
    } catch (err) {
      res.status(500).json({
        error: 'Failed to authorize workspace access',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/** Strict workspace gate. Use on every operational
 * workspace-scoped route — every test-artifact router, every read of
 * workspace-owned data. Returns 403 when the caller has no
 * `WorkspaceMembership` row AND is not the org Owner. Populates
 * `req.workspaceRole` as non-null on success. */
export const requireWorkspaceMember = buildRequireWorkspace({ enforceWorkspaceRole: true })

/** Loose workspace gate. Use on routes whose authz is
 * governance-flavored — primarily workspace-member-management
 * endpoints, where org Owner / Admin should be admitted even without
 * an operational grant. `req.workspaceRole` may be undefined on
 * success; the route's own gate decides. Same context resolution as
 * `requireWorkspaceMember` otherwise (org membership, soft-delete,
 * API-key scope all enforced). */
export const requireWorkspaceContext = buildRequireWorkspace({ enforceWorkspaceRole: false })

/** Pure matrix check on `req.role`. Drop after `requireWorkspaceMember`
 * (or any middleware that has already populated `req.role`) to gate a
 * workspace-scoped route by a typed action key from
 * `@ottotester/permissions`.
 *
 *   router.put('/:variantId/credentials',
 *     requirePermission('credentials.write'),
 *     handler)
 *
 * Reads from the matrix at request time so a runtime hot-swap of the
 * matrix (e.g. tests stubbing it) is honored without restart. Fails
 * closed if `req.role` is unset — typically a configuration bug
 * (someone forgot the parent membership middleware), and silently
 * allowing in that case would be a security hole. */
export function requirePermission(action: Action) {
  return function requirePermissionMw(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    // Note: a superadmin-mode bypass deliberately does
    // NOT live here. Workspace-scoped routes mount
    // `requireWorkspaceMember` upstream which rejects non-members on
    // membership grounds before this check runs — and downstream route
    // handlers further re-enter Better Auth org-plugin APIs that check
    // membership again against the caller's real identity, so a bypass
    // here would either be unreachable or partial. Admin-tier access
    // goes through `requireSuperadmin` on `/admin/*` routes (which do
    // NOT mount `requireWorkspaceMember`); cross-org data access uses
    // Better Auth impersonation.
    const role = req.role
    if (!role) {
      res.status(500).json({
        error: 'Permission check ran without a resolved role — missing parent membership middleware?',
      })
      return
    }
    if (!actionRoles(action).includes(role)) {
      res.status(403).json({
        error: `Role '${role}' cannot perform '${action}'`,
        action,
      })
      return
    }
    next()
  }
}

/** Matrix check on `req.workspaceRole`. Drop after
 * `requireWorkspaceMember` to gate a workspace-scoped route by a
 * typed workspace-tier action key from `@ottotester/permissions`.
 * Companion to `requirePermission` (which reads the org-tier matrix
 * and `req.role`).
 *
 *   router.put('/:variantId/credentials',
 *     requireWorkspacePermission('credentials.write'),
 *     handler)
 *
 * Fails closed if `req.workspaceRole` is unset — typically a
 * configuration bug (someone forgot the upstream
 * `requireWorkspaceMember`), and silently allowing in that case
 * would be a security hole.
 *
 * The org-tier `requirePermission` stays
 * for governance routes (`/api/orgs/*` member management, billing
 * surfaces, etc.). */
export function requireWorkspacePermission(action: WorkspaceAction) {
  return function requireWorkspacePermissionMw(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const workspaceRole = req.workspaceRole
    if (!workspaceRole) {
      res.status(500).json({
        error:
          'Workspace permission check ran without a resolved workspace role — ' +
          'missing parent requireWorkspaceMember middleware?',
      })
      return
    }
    if (!actionRolesWorkspace(action).includes(workspaceRole)) {
      res.status(403).json({
        error: `Workspace role '${workspaceRole}' cannot perform '${action}'`,
        action,
      })
      return
    }
    next()
  }
}

/** Combined org-membership lookup + matrix check. Use on top-level org
 * routes (`/api/orgs/:orgId/...`) where the membership isn't already
 * resolved by a parent mount. Replaces the old `requireOrgRole([roles])`
 * call sites:
 *
 *   // Before
 *   router.patch('/:orgId', requireOrgRole(['owner','admin']), handler)
 *   // After
 *   router.patch('/:orgId', requireOrgPermission('org.update'), handler)
 *
 * Same identity-resolution semantics as `requireOrgRole` (404 if org
 * missing, 410 if soft-deleted, 403 if not a member); differs only in
 * how the allowed-role list is sourced — from the matrix rather than
 * an inline literal. */
export function requireOrgPermission(action: Action) {
  const allowed = new Set<OrgRole>(actionRoles(action) as ReadonlyArray<OrgRole>)
  return async function requireOrgPermissionMw(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const user = await resolveSession(req)
      if (!user) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      // Organization routes act on every workspace in the org, so an
      // operator key or a workspace-limited key stops here.
      if (rejectLimitedToken(req, res)) return

      const rawId = req.params.orgId
      const orgId = Array.isArray(rawId) ? rawId[0] : rawId
      if (!orgId) {
        res.status(400).json({ error: 'orgId path param is required' })
        return
      }

      const org = await getOrgById(orgId)
      if (!org) {
        res.status(410).json({ error: `Org '${orgId}' is deleted or missing` })
        return
      }

      req.user = user
      req.org = org
      // Note: no superadmin-mode bypass here either.
      // Org route handlers re-enter Better Auth organization-plugin
      // APIs (createInvitation, listMembers, removeMember, etc.) that
      // check membership against the caller's real identity, so a
      // bypass would let an escalated non-member past the middleware
      // only to fail inside the handler. Admin-tier access goes
      // through `requireSuperadmin` on `/admin/*` routes; cross-org
      // org-data access uses Better Auth impersonation.
      const role = await getMemberRoleInActiveOrg(orgId, user.id)
      if (!role) {
        res.status(403).json({ error: 'Not a member of this org' })
        return
      }
      if (!allowed.has(role)) {
        res.status(403).json({
          error: `Role '${role}' cannot perform '${action}'`,
          action,
        })
        return
      }

      req.role = role
      next()
    } catch (err) {
      res.status(500).json({
        error: 'Failed to authorize org action',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/** Resolves the workspace a `:runId` URL param belongs to and rewrites
 * `req.params.workspaceId` so a downstream `requireWorkspaceMember`
 * does the membership check unchanged.
 *
 * Used to gate the flat-path /api/runs/:runId/... endpoints — those
 * endpoints have a runId in the URL but the workspace context lives
 * either in the testRunner's in-memory map (in-flight runs) or the
 * Mongo TestRun doc (completed runs). This middleware unifies the
 * lookup so route handlers don't repeat the dance.
 *
 *   app.get('/api/runs/:runId',
 *     resolveRunWorkspace,
 *     requireWorkspaceMember,
 *     requirePermission('testRuns.read'),
 *     handler)
 *
 * Returns 404 when neither in-memory nor Mongo know the run id —
 * the same shape an unauthenticated probe would have hit before
 * (no workspace = 404), so we don't leak run-existence to the
 * unauthenticated. This gate closed an earlier auth gap on these
 * endpoints. */
export async function resolveRunWorkspace(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const raw = req.params.runId
    const runId = Array.isArray(raw) ? raw[0] : raw
    if (!runId) {
      res.status(400).json({ error: 'runId path param is required' })
      return
    }

    // In-memory first (in-flight runs that haven't persisted yet),
    // then Mongo (completed runs whose RunningTest map entry is gone).
    let workspaceId = getRunWorkspaceId(runId)
    if (!workspaceId) {
      const auth = await runRepo.findRunForAuth(runId)
      workspaceId = auth?.workspaceId || null
    }
    if (!workspaceId) {
      res.status(404).json({ error: 'Run not found' })
      return
    }

    // Rewrite params so requireWorkspaceMember can read it as if the
    // workspace had been in the URL. Avoids forking a second
    // membership middleware that takes the id from a different field.
    req.params.workspaceId = workspaceId
    next()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to resolve run workspace',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Resolves the workspace a `:variantId` URL param belongs to and
 * rewrites `req.params.workspaceId` so a downstream
 * `requireWorkspaceMember` does the membership check unchanged.
 *
 * Used by the reporting aggregation endpoints where the URL
 * param is a variantId rather than a runId — `/api/runs/:variantId/
 * trends` and `/api/runs/:variantId/triage`. The variant's workspace
 * is the authoritative scope (a variant always belongs to exactly
 * one workspace; the runs that reference it inherit that scope).
 *
 *   app.get('/api/runs/:variantId/trends',
 *     resolveVariantWorkspace,
 *     requireWorkspaceMember,
 *     requirePermission('testRuns.read'),
 *     handler)
 *
 * Returns 404 when the variant doesn't exist — the same shape an
 * unauthenticated probe of a non-existent runId would have hit, so
 * we don't leak variant existence to the unauthenticated. */
export async function resolveVariantWorkspace(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const raw = req.params.variantId
    const variantId = Array.isArray(raw) ? raw[0] : raw
    if (!variantId) {
      res.status(400).json({ error: 'variantId path param is required' })
      return
    }

    const v = await variantRepo.findWorkspaceIdById(variantId)
    if (!v?.workspaceId) {
      res.status(404).json({ error: 'Variant not found' })
      return
    }

    req.params.workspaceId = v.workspaceId
    next()
  } catch (err) {
    res.status(500).json({
      error: 'Failed to resolve variant workspace',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Express type augmentation so handlers can read the values injected
 * by these middlewares without `as` casts. Pure type-level — no
 * runtime effect. */
declare module 'express-serve-static-core' {
  interface Request {
    user?: SessionUser
    org?: OrgDoc
    workspace?: IWorkspace
    role?: OrgRole
    /** Workspace-tier effective role for the user on
     * `req.workspace`. Populated by `requireWorkspaceMember` and
     * guaranteed non-null past that middleware (the 403 fires when
     * resolution returns null — see the full-replacement
     * enforcement block). Workspace-scoped routes gate on this
     * field via `requireWorkspacePermission`. ADR 0010. */
    workspaceRole?: WorkspaceRole
    /** The grant chain that resolved the user's
     * workspace role. Populated alongside `workspaceRole`; remains
     * unset when no role resolves (loose variant + non-member).
     * Shape: ['direct'|'team:<teamId>'|'org-owner-implicit', ...,
     * 'workspace:<workspaceId>:<role>']. Captured at decision time
     * so downstream `auditedAction` calls can attach it as
     * `meta.grantPath` without re-running the resolution. ADR 0010
     * §"Audit grant-chain capture from day 1". */
    workspaceGrantPath?: string[]
    /** Back-compat field: pre-Phase-5 routes read `req.workspaceId`
     * directly. The new middleware injects both `req.workspace` and
     * `req.workspaceId` so existing handlers keep working without an
     * audit pass. */
    workspaceId?: string
    /** Per-request session resolution cache — set by `resolveSession`
     * after the first call so multiple middlewares sharing a route
     * (e.g. requireSession + requireOrgPermission stacked) only hit Better
     * Auth once per request. */
    _sessionResolved?: boolean
    _sessionUser?: SessionUser | null
    /** Raw Better Auth session object cached on the first
     * resolveSession call. Currently consumed by /api/me to surface
     * `impersonatedBy` without a second getSession round-trip.
     * `null` when there's no session OR when the
     * session shape lacks `impersonatedBy` (non-impersonated session). */
    _sessionRaw?: { impersonatedBy?: string | null } | null
    /** Workspace whitelist parsed from an API token's metadata.
     * `undefined` means cookie auth; `null` means an API
     * token with no scope filter (full user authority); an array
     * means a narrowed scope and `requireWorkspaceMember` will 403
     * if the targeted workspace isn't in the list. Organization and
     * admin gates refuse any array outright (`rejectLimitedToken`). */
    _apiKeyScope?: string[] | null
    /** Id of the api-key doc that authed this request.
     * Populated only when the caller used Bearer / x-api-key.
     * Reserved for audit-log surfaces — not consulted by access
     * checks. */
    _apiKeyId?: string
    /** Capability stamped on an api-key's metadata. Populated
     * only for Bearer / x-api-key auth. `'operator'` marks an operator
     * operator token: `requireOperatorCapability` honors it (anchored to
     * the owner's live superadmin grant), and `requireSuperadmin`
     * DENIES it so the token stays confined to its two routes. */
    _apiKeyCapability?: string
    /** True when the request signed in with a coding agent's token (ADR
     * 0042). Both admin gates refuse it, and its session user carries no
     * Global Admin flag. */
    _apiKeyAgent?: boolean
  }
}
