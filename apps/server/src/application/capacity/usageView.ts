/**
 * Usage view — the read-only visibility surface of the billing
 * subsystem.
 *
 * Phases 1–3 made the plan cap functional: a tier on `OrganizationSettings`,
 * the `OrgUsage` per-period counter, and `requirePlanCapacity` at the
 * shared run-creation seam. A hard cap with no visibility is hostile —
 * phase 4 surfaces, for an org, how much of each limit dimension it has
 * consumed this period. This module COMPOSES that read; it is read-only
 * and changes no enforcement.
 *
 * The view layers three already-built reads, none re-implemented here:
 *
 *   • `resolveEffectiveLimits` (tierLimits.ts) — the tier's
 *     `TIER_LIMITS` row layered with any superadmin `limitOverride`.
 *   • `orgUsageRepository.findByOrgPeriod` (domain/spend) — the
 *     `(orgId, period)` `OrgUsage` counter doc (cost + run counts).
 *   • `countTestScriptsForOrg` (scriptCount.ts) — the live test-script
 *     count, the customer-facing dimension.
 *
 * The period + reset date come from `usagePeriod.ts`: the current
 * `YYYY-MM` calendar month, and the exclusive end of that month (the
 * instant the next period's fresh zeroed counter takes over).
 *
 * Unbounded dimensions. Each limit is `number | null` — `null` is the
 * `unlimited` tier (or an override that lifted that dimension). The
 * composer passes `null` through verbatim; the route serializes it as
 * JSON `null` and the frontend renders the word "unlimited". A `null`
 * limit is NEVER coerced to a number — "unlimited" is a distinct state
 * from "a very large cap".
 *
 * Lives in `application/capacity/` because it orchestrates three
 * billing reads + the org-settings repository into one composed view —
 * application orchestration, not a single entity's persistence
 * concern. No new module: it is a sibling of `planCapacity.ts`; the
 * usage counter it reads and the recompute repair both now live in
 * `application/spend/`.
 */
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'
import * as orgUsageRepo from '@server/domain/spend/orgUsageRepository.js'
import type { IPlanLimits } from '@server/application/entitlement/types.js'
import { countTestScriptsForOrg } from './scriptCount.js'
import { countApplicationsForOrg } from './applicationCount.js'
import { countWorkspacesForOrg } from './workspaceCount.js'
import { countUserAccountsForOrg } from './userAccountCount.js'
import { composePerUserSpend, type PerUserSpend } from '@server/application/spend/perUserSpend.js'
import { currentPeriod, periodBounds } from '@server/application/spend/usagePeriod.js'
import { DEFAULT_ORG_TIER, type OrgTier } from '@server/domain/orgs/settings/orgSettingsRepository.js'

/** One limit dimension of the usage view: how much an org has used,
 * and the cap it counts against. `limit: null` means the dimension is
 * unbounded (the `unlimited` tier, or an override lifting it) — the
 * frontend renders that as "unlimited". `used` is always a concrete
 * number; usage is real regardless of whether a cap exists. */
export interface UsageDimension {
  used: number
  limit: number | null
}

/** The composed usage view for one org — what both the org-facing
 * usage tab and the superadmin cross-org table render.
 *
 * `tier` is the org's assigned tier (defaulting to `DEFAULT_ORG_TIER`
 * when the settings doc has none — the same fail-open default the
 * guard uses). The three dimensions mirror `TIER_LIMITS`:
 *
 *   • `scripts` — test scripts used vs the customer-facing cap.
 *   • `cost`    — period agent spend in integer cents vs the monthly
 *                 ceiling. Surfaced to the customer as *estimated
 *                 platform usage*, NOT an invoice figure.
 *   • `runs`    — runs this period vs the fair-use allowance.
 *
 * `period` is the `YYYY-MM` the cost + run counters cover;
 * `periodResetAt` is the ISO instant the period rolls over (the
 * exclusive end of the calendar month) — when the cost + run counters
 * reset to zero. The script count is a live stock and does NOT reset
 * with the period; only cost + runs do. */
export interface OrgUsageView {
  orgId: string
  /** The org's current plan id (the Plan document `_id`), or `null` when the
   * org is on no plan. This — not `tier` — is what the admin Billing UI reads
   * for the "Plan" column. */
  planId: string | null
  /** Display name of the org's current plan (`Plan.name`), or `null` when it
   * has no plan. Resolved via a join to the Plan document so the admin picker
   * renders current state without a second round-trip. */
  planName: string | null
  /** Whether the org is "OttoTester staff" (runs unbounded, not billed).
   * Drives the "OttoTester staff" pill in the admin Plan column and disables
   * the plan picker — the single lever for that state. */
  internal: boolean
  /** @deprecated — superseded by `planId`. Kept on the wire for
   * back-compat; the admin UI no longer reads it for "Plan". */
  tier: OrgTier
  scripts: UsageDimension
  cost: UsageDimension
  runs: UsageDimension
  /** Application-count dimension. Live count, not a period
   * counter — apps accumulate across periods and do not reset. */
  applications: UsageDimension
  /** Workspace-count dimension. Live count. */
  workspaces: UsageDimension
  /** Distinct user-account-count dimension. Counts
   * unique human subjects with direct workspace memberships across
   * the org's workspaces. Live count. */
  userAccounts: UsageDimension
  /** `YYYY-MM` period the cost + run counters cover. */
  period: string
  /** ISO-8601 instant the current period rolls over (cost + run
   * counters reset to a fresh zeroed doc). */
  periodResetAt: string
  /** Per-user breakdown of this period's AI spend — who drove
   * the `cost` dimension above, resolved to display labels via the
   * shared `composePerUserSpend`. Reconciles to `cost.used`. EMPTY
   * unless the caller opts in (`includePerUser`): the org-facing usage
   * route renders it; the superadmin cross-org fan-out does not, so it
   * skips the per-org user-name resolution (the fan-out shows totals
   * only). The `costCents` values are shown to the client as dollars. */
  perUser: PerUserSpend
}

/** Compose the usage view for one org.
 *
 * Resolves the org's effective limits, reads the current period's
 * `OrgUsage` doc (a missing doc means zero usage this period — a
 * brand-new org or one with no runs yet), and counts the org's test
 * scripts live. Three reads, all already built and tested by phases
 * 1–3; this function only stitches them.
 *
 * Read-only — it reads the settings doc, the usage doc, and the
 * scripts collection, and writes nothing. Safe to call for any org
 * regardless of tier (an unlimited org simply gets `null` limits).
 *
 * `includePerUser` opts into the per-user AI-spend breakdown,
 * which needs a user-name resolution (`resolveUsersByIds`). The
 * org-facing usage route passes `true` (it renders the rows); the
 * superadmin cross-org fan-out leaves it `false` (default) so it never
 * pays the per-org name resolution for rows it doesn't render. When
 * off, `perUser` is empty. */
export async function composeOrgUsageView(
  orgId: string,
  {
    limits,
    includePerUser = false,
    resolvePlanName,
  }: {
    /** The org's effective caps, resolved by the caller through the
     * entitlement port (locally, or from the account service's
     * `/entitlements` for a hosted org) and injected here — so this
     * composer imports no billing or plan source. */
    limits: IPlanLimits
    includePerUser?: boolean
    /** Inject a plan-name lookup so the admin cross-org fan-out can
     * resolve every org's plan name from ONE batch fetch. The org-facing
     * Usage screen passes none: it shows no plan name (billing has left
     * the engine, and `/entitlements` carries none). */
    resolvePlanName?: (planId: string) => string | null
  },
): Promise<OrgUsageView> {
  // Read settings to surface the (deprecated) tier label on the
  // view — kept on the wire shape for backwards compat with the
  // existing admin Billing UI. PR-A.3 will replace tier with a
  // plan name from the Plan document.
  const settings = await orgSettingsRepo.findByOrgId(orgId)
  const tier: OrgTier = settings?.tier ?? DEFAULT_ORG_TIER

  // planId + internal are already on the settings doc just read; the
  // plan display NAME needs a join to the Plan document. The admin Billing UI
  // reads planName (not the deprecated tier) for the "Plan" column, and
  // `internal` to show the "OttoTester staff" pill / disable the picker.
  // No plan → null name.
  const planId = settings?.planId ?? null
  const internal = settings?.internal === true
  // Plan name only from the injected lookup (the admin fan-out supplies it);
  // the org-facing screen passes none → null and shows no plan name. No
  // `domain/plans` read here — `limits` is injected by the caller.
  const planName = planId && resolvePlanName ? resolvePlanName(planId) : null

  const period = currentPeriod()
  // A missing usage doc = no run has been accounted for this org this
  // period yet. Zero usage, not an error.
  const usage = await orgUsageRepo.findByOrgPeriod(orgId, period)
  const scriptsUsed = await countTestScriptsForOrg(orgId)
  const appsUsed = await countApplicationsForOrg(orgId)
  const workspacesUsed = await countWorkspacesForOrg(orgId)
  const userAccountsUsed = await countUserAccountsForOrg(orgId)

  // The exclusive end of the calendar month — the instant the cost +
  // run counters roll over to a fresh zeroed `(orgId, nextPeriod)`
  // doc. Serialized as an ISO string so the client renders it without
  // re-deriving the month boundary.
  const { end } = periodBounds(period)

  // Per-user AI-spend breakdown, only when the caller renders it
  // — the same `usage.byUser` map the credit card resolves, through the
  // shared `composePerUserSpend` (one resolver, no duplicate). Reconciles
  // to `cost.used`. The cross-org fan-out passes `includePerUser: false`,
  // so it skips this per-org name resolution entirely.
  const perUser: PerUserSpend = includePerUser
    ? await composePerUserSpend(usage?.byUser, usage?.agentCostCents)
    : { rows: [], totalCents: 0 }

  return {
    orgId,
    planId,
    planName,
    internal,
    tier,
    scripts: { used: scriptsUsed, limit: limits.maxTestScripts },
    cost: {
      used: usage?.agentCostCents ?? 0,
      limit: limits.maxMonthlyAgentCostCents,
    },
    runs: { used: usage?.runCount ?? 0, limit: limits.maxMonthlyRuns },
    applications: { used: appsUsed, limit: limits.maxApplications },
    workspaces: { used: workspacesUsed, limit: limits.maxWorkspaces },
    userAccounts: { used: userAccountsUsed, limit: limits.maxUserAccounts },
    period,
    periodResetAt: end.toISOString(),
    perUser,
  }
}
