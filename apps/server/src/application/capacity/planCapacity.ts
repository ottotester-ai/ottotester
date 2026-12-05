/**
 * Plan-capacity + plan-feature gates.
 *
 * These are ENGINE capacity enforcement, not billing: every install
 * counts and enforces its own caps, and OttoCloud only DEFINES a hosted
 * plan's caps. So the guard lives in `application/capacity/` and carries
 * no billing dependency — nothing here imports `application/billing` or
 * `domain/plans`. It never resolves entitlements itself; the entitlement
 * port (`application/entitlement/`) resolves them (locally, or from the
 * account service's `/entitlements` for a hosted org) and INJECTS the
 * `limits` (and, for the feature gate, the `features` set). The port also
 * owns the AI-credit check that used to sit inline here, because credits
 * are a billing concern.
 *
 * `requirePlanCapacity` is the pre-flight capacity guard: given the org's
 * effective limits, read current usage / counts, compare, and throw a 402
 * `PlanError` when the org is already at or over a bounded dimension. It
 * is wired at the shared create / run seams so every trigger path is
 * covered by one check. The check is coarse — "already at/over?" — so a
 * mid-run overshoot is tolerated and a trip blocks the NEXT unit.
 *
 * `requirePlanFeature` throws 403 when the plan does not include a named
 * feature. `requireCostAndRunAllowance` is the non-credit half of the run
 * check (cost ceiling + run allowance + script cap), which the remote
 * path calls directly.
 */
import * as orgUsageRepo from '@server/domain/spend/orgUsageRepository.js'
import type { IPlanLimits } from '@server/application/entitlement/types.js'
import { countTestScriptsForOrg } from './scriptCount.js'
import { countApplicationsForOrg } from './applicationCount.js'
import { countWorkspacesForOrg } from './workspaceCount.js'
import { countUserAccountsForOrg } from './userAccountCount.js'
import { currentPeriod } from '@server/application/spend/usagePeriod.js'
import type { FeatureKey } from '@server/application/entitlement/features.js'
import { PlanError } from '@server/application/entitlement/refusal.js'

// `PlanError`'s home is the entitlement port's `refusal` module. Re-exported
// here so every existing `import { PlanError } from '.../planCapacity.js'`
// (routes, the admission gate, the v1 run route) keeps resolving unchanged.
export { PlanError } from '@server/application/entitlement/refusal.js'

/** The kind of run being admitted — decides which limits apply.
 *
 *   - `authoring` — an AI planning/generation run (`runType:
 *     'discovery'`). Checks the test-script cap, the period cost
 *     ceiling, and the fair-use run allowance.
 *   - `replay` — a replay of existing scripts (`runType: 'replay'`).
 *     Checks the cost ceiling and the run allowance — NOT the script
 *     cap. The counting policy: replays do not consume the
 *     customer-facing test-script number; the whole value of a suite
 *     is re-running it, and capping replays on the headline metric
 *     punishes the usage you want.
 */
export type RunKind = 'authoring' | 'replay'

/** Discriminated union over the seams `requirePlanCapacity` covers.
 * The tagged-union shape started with `run` + `application-create`;
 * `workspace-create` and `member-invite` extend it for two more limit
 * dimensions.
 *
 *   - `{ kind: 'run', runKind }` — pre-flight check at the shared
 *     run-creation seam (`admitRun`). Authoring checks scripts +
 *     cost + runs; replay checks cost + runs.
 *   - `{ kind: 'application-create' }` — application-create seam.
 *     Tests `maxApplications`.
 *   - `{ kind: 'workspace-create' }` — workspace-create seam.
 *     Tests `maxWorkspaces`.
 *   - `{ kind: 'member-invite' }` — workspace-membership invite seam.
 *     Tests `maxUserAccounts`. */
export type RequireCapacityArgs =
  | { kind: 'run'; runKind: RunKind }
  | { kind: 'application-create' }
  | { kind: 'workspace-create' }
  | { kind: 'member-invite' }

/** True when every dimension of a limit set is `null` (unbounded) —
 * the `unlimited` / enterprise tier, or an org whose override lifted
 * every dimension. The guard short-circuits to a no-op here without
 * touching usage / scripts / applications / workspaces / users
 * counts. */
export function isUnbounded(limits: IPlanLimits): boolean {
  return (
    limits.maxTestScripts === null &&
    limits.maxMonthlyAgentCostCents === null &&
    limits.maxMonthlyRuns === null &&
    limits.maxApplications === null &&
    limits.maxWorkspaces === null &&
    limits.maxUserAccounts === null
  )
}

/** Pre-flight capacity guard at a billing-aware seam.
 *
 * Resolves the org's effective limits (`resolveEffectiveLimits` over
 * the tier's `TIER_LIMITS` row + any superadmin override), reads
 * current usage, and throws a 402 `PlanError` when the org is already
 * at or over a bounded dimension.
 *
 * The check is **coarse** — "is the org already at/over a limit?" A
 * run's own cost is not known in advance, so mid-run overshoot is
 * tolerated (no mid-run kill); a trip blocks the *next* run.
 *
 * Dimension coverage by seam:
 *
 *   | dimension                | run.authoring | run.replay | application-create |
 *   | ------------------------ | ------------- | ---------- | ------------------ |
 *   | maxTestScripts           |       ✓       |            |                    |
 *   | maxMonthlyAgentCostCents |       ✓       |     ✓      |                    |
 *   | maxMonthlyRuns           |       ✓       |     ✓      |                    |
 *   | maxApplications          |               |            |         ✓          |
 *
 * Fast no-op for unlimited / enterprise tiers (every dimension
 * unbounded) — returns without reading usage, counting scripts, or
 * counting applications.
 *
 * Comparison semantics — `>=` is the trip point: usage already
 * *equal* to the cap means the cap is reached, so the next unit would
 * exceed it. A `null` dimension is unbounded and never trips.
 *
 * The second argument is a discriminated union (`RequireCapacityArgs`)
 * — `{ kind: 'run', runKind }` for the run-creation seam and
 * `{ kind: 'application-create' }` for the application-create seam.
 * The tagged-union shape was chosen over a parallel
 * `requireAppCapacity` function because more dimensions /
 * more seams may follow the same pattern; one function, one error
 * shape, one set of tests.
 *
 * @param orgId — the org whose plan governs the operation.
 * @param args  — discriminator + per-kind context (see
 *                `RequireCapacityArgs`).
 * @throws PlanError(status=402) when a bounded dimension is at/over.
 */
export async function requirePlanCapacity(
  orgId: string,
  args: RequireCapacityArgs,
  limits: IPlanLimits,
): Promise<void> {
  // `limits` is injected by the entitlement port (resolved locally, or
  // from the account service for a hosted org), so this guard carries no
  // billing dependency and one read serves both this and the port's
  // credit check.

  // Fast path: an unbounded org is never rejected. Skips every usage
  // read and every count entirely — the common case stays cheap.
  if (isUnbounded(limits)) return

  if (args.kind === 'application-create') {
    // ── Application count cap. Apps consume no runs / no
    // agent cost on creation, so neither the period usage doc nor
    // the run / cost ceilings apply here.
    if (limits.maxApplications !== null) {
      const appsUsed = await countApplicationsForOrg(orgId)
      if (appsUsed >= limits.maxApplications) {
        throw new PlanError({
          status: 402,
          code: 'plan-application-cap-reached',
          message:
            `application cap reached for this org ` +
            `(${appsUsed} of ${limits.maxApplications}) — creating another ` +
            `application would put the org over its plan`,
          upgradeHint:
            'Upgrade the plan, or remove an unused application to free up capacity.',
          detail: {
            dimension: 'maxApplications',
            limit: limits.maxApplications,
            used: appsUsed,
          },
        })
      }
    }
    return
  }

  if (args.kind === 'workspace-create') {
    // ── Workspace count cap. The only dimension a
    // workspace create can trip.
    if (limits.maxWorkspaces !== null) {
      const workspacesUsed = await countWorkspacesForOrg(orgId)
      if (workspacesUsed >= limits.maxWorkspaces) {
        throw new PlanError({
          status: 402,
          code: 'plan-workspace-cap-reached',
          message:
            `workspace cap reached for this org ` +
            `(${workspacesUsed} of ${limits.maxWorkspaces}) — creating another ` +
            `workspace would put the org over its plan`,
          upgradeHint:
            'Upgrade the plan, or remove an unused workspace to free up capacity.',
          detail: {
            dimension: 'maxWorkspaces',
            limit: limits.maxWorkspaces,
            used: workspacesUsed,
          },
        })
      }
    }
    return
  }

  if (args.kind === 'member-invite') {
    // ── User-account cap. Counts DISTINCT human
    // subjects across the org's workspaces — one human counted once
    // regardless of how many workspaces they're in. Team-mediated
    // grants are excluded so a single team grant doesn't inflate
    // the count to the team's roster.
    if (limits.maxUserAccounts !== null) {
      const usersUsed = await countUserAccountsForOrg(orgId)
      if (usersUsed >= limits.maxUserAccounts) {
        throw new PlanError({
          status: 402,
          code: 'plan-user-account-cap-reached',
          message:
            `user-account cap reached for this org ` +
            `(${usersUsed} of ${limits.maxUserAccounts}) — inviting another ` +
            `user would put the org over its plan`,
          upgradeHint:
            'Upgrade the plan, or remove a member to free up capacity.',
          detail: {
            dimension: 'maxUserAccounts',
            limit: limits.maxUserAccounts,
            used: usersUsed,
          },
        })
      }
    }
    return
  }

  // args.kind === 'run'. The AI-credit gate for authoring runs is the
  // entitlement port's job now: the port checks credits BEFORE
  // this guard — its local path calls `requireAiCredits`, its remote path
  // asks the account service — so a credit-exhausted org still sees the
  // actionable credit error rather than the cost-ceiling stop, and this
  // guard stays free of billing.
  const runKind = args.runKind

  await requireCostAndRunAllowance(orgId, runKind, limits)
}

/** Asserts the org's plan entitles it to use the named feature.
 *
 * Checks set membership against the injected `features` (the port
 * resolves them). For defense in depth ("gate at both creation and
 * execution seams"), call this at BOTH the route
 * handler that creates / edits the gated resource AND the dispatcher /
 * executor that uses it at runtime — so a stale row from a downgraded
 * org stops firing at the dispatcher gate even if the route layer let
 * it through earlier.
 *
 * Throws `PlanError(status=403)` with an upgrade hint when not
 * entitled. The hint mirrors the upgrade copy of the capacity-gate
 * errors — the user-facing path is the same plan UI either way. */
export async function requirePlanFeature(
  features: Set<FeatureKey>,
  featureKey: FeatureKey,
): Promise<void> {
  if (!features.has(featureKey)) {
    throw new PlanError({
      status: 403,
      code: 'plan-feature-not-entitled',
      message:
        `the '${featureKey}' feature is not included in this org's plan`,
      upgradeHint:
        'Upgrade the plan to unlock this feature.',
      detail: {
        feature: featureKey,
      },
    })
  }
}


/**
 * The capacity checks that are NOT about credits: the monthly cost
 * ceiling, the run allowance, and the test-script cap.
 *
 * Extracted from `requirePlanCapacity` so two callers can each take the
 * half they own. Local capacity checks credits and then calls this. The
 * remote implementation asks the account service about credits and calls
 * this instead, because with billing moving to OttoCloud the credit
 * answer comes from there while these three still come from the plan.
 *
 * An extraction rather than a `skipCredits` flag on the original, so
 * neither caller can accidentally take the other's branch: there is no
 * branch. The AI-credit gate lives in the entitlement port, and this
 * non-credit half must never reach it.
 *
 * `limits` is injected by the port (resolved locally, or from the
 * account service's `/entitlements` for a hosted org), so this carries
 * no billing dependency of its own.
 */
export async function requireCostAndRunAllowance(
  orgId: string,
  runKind: RunKind,
  limits: IPlanLimits,
): Promise<void> {
  if (isUnbounded(limits)) return
  // ── Cost ceiling + run allowance — read the period usage doc once.
  // Both dimensions live on the same (orgId, period) counter, so one
  // read covers them. A missing doc means zero usage this period.
  if (
    limits.maxMonthlyAgentCostCents !== null ||
    limits.maxMonthlyRuns !== null
  ) {
    const period = currentPeriod()
    const usage = await orgUsageRepo.findByOrgPeriod(orgId, period)
    const costUsed = usage?.agentCostCents ?? 0
    const runsUsed = usage?.runCount ?? 0

    if (
      limits.maxMonthlyAgentCostCents !== null &&
      costUsed >= limits.maxMonthlyAgentCostCents
    ) {
      throw new PlanError({
        status: 402,
        code: 'plan-cost-ceiling-reached',
        message:
          `monthly platform-usage ceiling reached for this org ` +
          `(${costUsed}¢ of ${limits.maxMonthlyAgentCostCents}¢ for ${period})`,
        upgradeHint: 'Upgrade the plan or wait for the usage period to reset.',
        detail: {
          dimension: 'maxMonthlyAgentCostCents',
          limit: limits.maxMonthlyAgentCostCents,
          used: costUsed,
          period,
        },
      })
    }

    if (limits.maxMonthlyRuns !== null && runsUsed >= limits.maxMonthlyRuns) {
      throw new PlanError({
        status: 402,
        code: 'plan-run-allowance-reached',
        message:
          `monthly run allowance reached for this org ` +
          `(${runsUsed} of ${limits.maxMonthlyRuns} for ${period})`,
        upgradeHint: 'Upgrade the plan or wait for the usage period to reset.',
        detail: {
          dimension: 'maxMonthlyRuns',
          limit: limits.maxMonthlyRuns,
          used: runsUsed,
          period,
        },
      })
    }
  }

  // ── Test-script cap — authoring runs only. Replays re-run existing
  // scripts and do not consume the customer-facing script number
  // (the counting policy). The live count is two indexed reads, so
  // it is gated behind the authoring branch to keep replays cheap.
  if (runKind === 'authoring' && limits.maxTestScripts !== null) {
    const scriptsUsed = await countTestScriptsForOrg(orgId)
    if (scriptsUsed >= limits.maxTestScripts) {
      throw new PlanError({
        status: 402,
        code: 'plan-script-cap-reached',
        message:
          `test-script cap reached for this org ` +
          `(${scriptsUsed} of ${limits.maxTestScripts}) — an authoring run ` +
          `would add to the suite`,
        upgradeHint:
          'Upgrade the plan, or delete unused tests to free up capacity.',
        detail: {
          dimension: 'maxTestScripts',
          limit: limits.maxTestScripts,
          used: scriptsUsed,
        },
      })
    }
  }
}