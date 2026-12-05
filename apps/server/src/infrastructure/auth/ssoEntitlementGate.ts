/**
 * Holds the plan gate in front of the single-sign-on plugin's own
 * endpoints.
 *
 * **Why this exists at all.** Installing `@better-auth/sso` mounts
 * `/api/auth/sso/register`, `/sso/update-provider` and
 * `/sso/delete-provider` whether we want them or not, and the plugin
 * authorizes them by org role alone: any owner or admin of any
 * organization can call them directly. `sso` is a paid plan feature, so
 * gating only the screen we build would leave the capability free to
 * anyone who reads our API. The plugin exposes no hook for this, and
 * wrapping the endpoints ourselves would mean a second way to create a
 * connection — so the check goes in front of the handler instead.
 *
 * This mirrors `betterAuthAdminGate`, which sits in front of the admin
 * plugin's endpoints for the same structural reason.
 *
 * **Why it does not also enforce domain ownership.** It cannot: the
 * plugin's own DNS verification does that, and it is enabled. A
 * connection registered here is unusable for sign-in until the domain
 * check passes, so a request that gets through this gate still cannot
 * route anyone.
 *
 * Layer note: this reads a plan entitlement, which lives in
 * `application/billing`. That import direction (infrastructure →
 * application) would be backwards, so the check is injected by
 * `index.ts` rather than imported here.
 */
import type { RequestHandler } from 'express'

/** Every path under `/api/auth/sso/` that creates, changes, or removes a
 * connection. These are the ones worth an audit row: the connection
 * itself lives in a plugin-owned collection the plugin can delete, so
 * these rows are the only durable record of who did what.
 *
 * Read-only paths are absent, and `sign-in/sso` is not under this mount
 * at all. */
const AUDITED_ACTIONS: ReadonlyMap<string, 'created' | 'updated' | 'removed'> = new Map([
  ['/register', 'created'],
  ['/update-provider', 'updated'],
  ['/delete-provider', 'removed'],
])

/** The subset the plan gate refuses. Removal is deliberately NOT here: a
 * customer whose plan lapsed must still be able to take away a sign-in
 * method they can no longer manage, or their only route back is a
 * support ticket.
 *
 * Kept separate from the audit map on purpose. Folding the two together
 * is what made removals both unaudited and, when they were logged at
 * all, logged under the wrong action. */
const PLAN_GATED = new Set(['/register', '/update-provider'])

export interface SsoEntitlementGateDeps {
  /** Resolve the organization the request is acting on, or null when
   * the body names none. Async because the caller reads the session. */
  resolveOrgId: (req: Parameters<RequestHandler>[0]) => Promise<string | null>
  /** Throws when the org's plan lacks single sign-on. */
  assertEntitled: (orgId: string) => Promise<void>
  /** Record the attempt. Best-effort; a logging failure must not
   * change the answer. `action` says which of the three writes this was,
   * so the caller does not have to re-derive it from the path. */
  audit?: (args: {
    req: Parameters<RequestHandler>[0]
    orgId: string
    action: 'created' | 'updated' | 'removed'
  }) => Promise<void>
}

/**
 * Refuse a connection write when the target org's plan does not
 * include single sign-on.
 *
 * A request naming no organization is passed through: the plugin
 * supports connections bound to a user rather than an org, which this
 * product never creates, and refusing on an unresolvable org would
 * turn an unrelated plugin behavior into a confusing 403. The plugin
 * still requires org owner or admin for anything org-bound.
 */
export function ssoEntitlementGate(deps: SsoEntitlementGateDeps): RequestHandler {
  return async function ssoGateMw(req, res, next) {
    const action = AUDITED_ACTIONS.get(req.path)
    if (!action) {
      next()
      return
    }
    try {
      const orgId = await deps.resolveOrgId(req)
      if (!orgId) {
        next()
        return
      }
      // Removal skips the plan check but still gets its audit row.
      if (PLAN_GATED.has(req.path)) {
        await deps.assertEntitled(orgId)
      }
      if (deps.audit) {
        try {
          await deps.audit({ req, orgId, action })
        } catch (auditErr) {
          console.warn('[sso] gate audit write failed:', auditErr)
        }
      }
      next()
    } catch (err) {
      // The plan gate throws a typed error carrying its own status and
      // upgrade hint. Anything else is a genuine failure and must not
      // read as "not entitled", which would send a paying customer to
      // the billing page over a database blip.
      const status = (err as { status?: number } | null)?.status
      if (status === 403) {
        res.status(403).json({
          error: 'plan-feature-not-entitled',
          message:
            "Your plan doesn't include single sign-on. Change your plan to turn this on.",
        })
        return
      }
      next(err)
    }
  }
}
