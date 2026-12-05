/**
 * /api/orgs/:orgId/usage — the org-facing plan-usage view.
 *
 * The plan cap is enforced elsewhere. This view makes it visible: an
 * org member sees their own org's usage against its tier limits and
 * the period reset date — "a hard cap with no visibility is hostile."
 *
 * One endpoint:
 *
 *   - `GET /api/orgs/:orgId/usage` — the composed usage view for the
 *     org named in the path: test-scripts used vs limit, period
 *     agent-cost used vs limit (labeled to the customer as
 *     *estimated platform usage*, not an invoice figure), run count
 *     vs the fair-use allowance, and the period reset date. Limits
 *     are `number | null` — `null` means the dimension is unbounded
 *     (the `unlimited` tier) and the frontend renders "unlimited".
 *
 * Trust boundary — this is a WORKSPACE/ORG-MEMBER-scoped route, NOT a
 * superadmin one, so it lives at `routes/` top-level and NOT under
 * `routes/admin/` (see CLAUDE.md §"routes/admin/"). It is gated by
 * `requireOrgPermission('billing.read')` — the existing matrix
 * permission whose allowed roles are `[owner, admin, billing]`. That
 * gate also pins the request to the org in the path: the middleware
 * resolves `:orgId`, confirms the caller is a member with a
 * billing-reading role, and 403s otherwise — so a member of org A
 * cannot read org B's usage by editing the URL.
 *
 * The cross-org superadmin view is a SEPARATE surface
 * (`GET /api/admin/billing/usage`, behind the superadmin gate) — see
 * `routes/admin/billing.ts`.
 *
 * Why a separate file rather than another handler in `routes/orgs.ts`:
 * `routes/orgs.ts` wraps Better Auth's Organization plugin (org CRUD,
 * members, invitations). Plan usage is a distinct billing concern with
 * its own composer (`application/billing/usageView.ts`) and its own
 * matrix permission (`billing.read`, the finance-persona namespace).
 * Keeping it in its own router mirrors how `routes/admin/billing.ts`
 * is a sibling of `routes/admin/orgs.ts` rather than folded in. Both
 * mount on the same `/api/orgs` base, so the URL convention is
 * unchanged.
 */
import { Router } from 'express'
import { requireOrgPermission } from '@server/infrastructure/auth/middleware.js'
import { composeOrgUsageView } from '@server/application/capacity/usageView.js'
import { entitlement } from '@server/application/entitlement/index.js'
import { EntitlementsUnreachable } from '@server/application/entitlement/types.js'
import type { IPlanLimits } from '@server/application/entitlement/types.js'

/** All-unbounded caps — the display fail-open when the account service can't
 * be reached: the Usage screen stays visible with "unlimited" gauges
 * rather than blanking, matching the fail-open admission policy. */
const UNBOUNDED_LIMITS: IPlanLimits = {
  maxTestScripts: null,
  maxMonthlyAgentCostCents: null,
  maxMonthlyRuns: null,
  maxApplications: null,
  maxWorkspaces: null,
  maxUserAccounts: null,
  aiCreditAllowanceCents: null,
}

const router = Router()

/** Read the calling org's plan-usage view. Any org member with a
 * billing-reading role (owner / admin / billing) can read it. The
 * `requireOrgPermission` gate resolves `:orgId`, enforces membership +
 * role, and scopes the request to that org — a caller cannot read
 * another org's usage. */
router.get(
  '/:orgId/usage',
  requireOrgPermission('billing.read'),
  async (req, res) => {
    try {
      // `req.org` is populated by `requireOrgPermission` after it has
      // validated the org exists, is active, and the caller is a
      // member — read the id from there rather than the raw param so
      // the usage view is always for the org the gate authorized.
      // Opt into the per-user AI-spend breakdown — this org-facing
      // tab renders it. The superadmin cross-org table omits it to avoid
      // per-org user-name resolution it wouldn't display.
      // Caps come from the entitlement port — locally, or from the account
      // service's /entitlements for a hosted org — and are injected
      // into the composer so it stays free of billing / plan sources. If the
      // account service is unreachable, the screen stays visible with
      // unbounded gauges (display fail-open) rather than erroring.
      let limits: IPlanLimits
      try {
        limits = (await entitlement().effectiveFor(req.org!._id)).limits
      } catch (err) {
        if (!(err instanceof EntitlementsUnreachable)) throw err
        limits = UNBOUNDED_LIMITS
      }
      const view = await composeOrgUsageView(req.org!._id, { limits, includePerUser: true })
      res.json(view)
    } catch (err) {
      res.status(500).json({
        error: 'Failed to read usage',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

export default router
