/**
 * The entitlement implementation that asks OttoCloud.
 *
 * Selected by `PLAN_ENTITLEMENT_SOURCE=remote`. Everything it does not answer
 * itself it inherits from {@link openBackedEntitlement} (it spreads it), so
 * the metering and always-writable behavior is shared with the self-hosted
 * impl and only the account-service questions are overridden here.
 *
 * **Which methods it takes over, and this is not the obvious list.**
 * `requireCredits` and `creditsExhausted` are the two named after credits.
 * Taking only those would have left every real run on local billing while
 * looking switched, because admission does not call them: it calls
 * `requireCapacity`, the local implementation forwards that to
 * `requirePlanCapacity`, and that calls `requireAiCredits` itself for
 * authoring runs. So `requireCapacity` is taken over too, for authoring
 * runs only, and the non-credit half of the local check is called directly
 * through `requireCostAndRunAllowance`.
 *
 * **Replay is not exempt, and an earlier draft said it was.**
 * Replay admission asks `creditsExhausted` and uses the answer differently:
 * the run is admitted whatever the answer, because replay is free, but an
 * exhausted organization's replay is stamped `billableLlmDisabled` so it
 * does no billable model work. So replay asks us too. It just never refuses
 * on what comes back.
 *
 * **What it does when the answer does not arrive** is in `lastAnswer.ts`.
 * Short version: act on a fresh refusal, otherwise proceed.
 */
import { spendingRefusal } from './refusal.js'
import { openBackedEntitlement } from './openBacked.js'
import { proceedWithoutAnAnswer, remember } from './lastAnswer.js'
import {
  askBillingState,
  askMaySpend,
  accountServiceUrl,
  accountScope,
  ACCOUNT_KEY_SETTING,
} from '@server/infrastructure/accounts/index.js'
import type { Entitlement } from './index.js'
import { gateApplies, gateStateFor, type BillingGateState } from './billingGate.js'

/**
 * The capacity guard and the account resolver, loaded when used rather than
 * imported.
 *
 * The resolver is lazy because it reaches the org-settings repository and its
 * Mongoose model, which the default self-hosted path never reads — a
 * top-level import registered that model twice in tests. The capacity guard
 * is lazy alongside it for symmetry.
 */
const capacity = () => import('@server/application/capacity/planCapacity.js')
const resolver = () => import('./accountResolver.js')
import type { RequireCapacityArgs } from '@server/application/capacity/planCapacity.js'
import { askOrgEntitlements } from '@server/infrastructure/accounts/index.js'
import { FEATURE_KEYS, type FeatureKey } from '@server/application/entitlement/features.js'
import { EntitlementsUnreachable, type EffectiveEntitlements } from './types.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'

/**
 * Read a hosted org's entitlements from the account service's `/entitlements`
 * endpoint, over the same deployment-note door the
 * spend gate uses. On a non-answer (outage, timeout, or a refused / bad note)
 * it logs once and THROWS `EntitlementsUnreachable` rather than fabricating a
 * fallback — so each caller decides: `requireCapacity` fails open (admits),
 * the feature gate lets it propagate (an async consumer retries rather than
 * dead-letters), and the model resolvers fall back to engine defaults.
 *
 * The engine stays authoritative over its own vocabularies: `features` is
 * filtered to the live `FEATURE_KEYS` catalog (document-not-enforce), and the
 * body's six caps become the engine's `IPlanLimits` with the credit-allowance
 * field — a billing concern served through the spend gate, not a cap — left
 * null.
 */
async function readOrgEntitlements(orgId: string): Promise<EffectiveEntitlements> {
  const outcome = await askOrgEntitlements(accountServiceUrl(), orgId)
  if (outcome.kind === 'answered') {
    const b = outcome.body
    return {
      limits: {
        maxApplications: b.limits.maxApplications,
        maxWorkspaces: b.limits.maxWorkspaces,
        maxUserAccounts: b.limits.maxUserAccounts,
        maxMonthlyRuns: b.limits.maxMonthlyRuns,
        maxMonthlyAgentCostCents: b.limits.maxMonthlyAgentCostCents,
        maxTestScripts: b.limits.maxTestScripts,
        aiCreditAllowanceCents: null,
      },
      features: new Set(
        b.features.filter((f): f is FeatureKey =>
          (FEATURE_KEYS as readonly string[]).includes(f),
        ),
      ),
      agentModels: (b.agentModels ?? {}) as IAgentModelDefaults,
    }
  }
  const because =
    outcome.kind === 'refused'
      ? 'the account service refused the entitlements request'
      : outcome.because
  console.warn(`[accounts] could not read entitlements for org ${orgId}: ${because}`)
  throw new EntitlementsUnreachable(because)
}

/** Whether this org may spend, and why not when it may not. */
interface SpendDecision {
  allowed: boolean
  /** The service's own word for what stopped it, when it said. Passed
   * through rather than interpreted here, so a reason nobody has seen
   * before reaches the message-picker instead of being dropped. */
  reason?: string
}

/**
 * Whether this organization may spend.
 *
 * Three things can happen and only one is an answer. No account means we
 * are not the authority and the honest response is yes, matching what the
 * port already returns for an install with no account. A refused credential
 * and an unreachable service are different problems for a person but the
 * same decision here, so they are logged apart and fall to the same policy.
 *
 * The reason comes back with the decision because a refusal that gives the
 * wrong advice is worse than one that gives none, and the reasons need
 * genuinely different things from a person: money, a click in an email, or
 * simply waiting.
 */
async function maySpend(orgId: string): Promise<SpendDecision> {
  const account = await (await resolver()).accountFor(orgId)
  if (!account) return { allowed: true }

  const outcome = await askMaySpend(accountServiceUrl(), account)

  if (outcome.kind === 'answered') {
    remember(orgId, outcome.maySpend)
    return { allowed: outcome.maySpend, ...(outcome.reason ? { reason: outcome.reason } : {}) }
  }

  if (outcome.kind === 'refused') {
    // Distinct from an outage on purpose. This is a credential the service
    // will not accept: a typo, or a rotation that was never finished on
    // this side. An operator reading "could not reach" while the network is
    // healthy would look in the wrong place. The credential is never
    // printed anywhere.
    // Names where the credential actually came from. Naming the install
    // setting is wrong under organization scope, where that
    // setting is deliberately ignored and the key lives on the
    // organization.
    const where = accountScope() === 'organization'
      ? `this organization's saved account key`
      : `the ${ACCOUNT_KEY_SETTING} setting`
    console.error(
      `[accounts] the account service did not accept the account credential. `
      + `Check ${where}, or finish the rotation that replaced it.`,
    )
  } else {
    console.warn(`[accounts] no answer about spending (${outcome.because}); using the last one if it is fresh.`)
  }

  return { allowed: proceedWithoutAnAnswer(orgId) }
}

/**
 * The gate's actual question, separated so its caller can be exactly one
 * `try` and read as one.
 *
 * Asked with a signed note naming the organization, not with a stored
 * credential. This design stores none: no per-customer secret exists on this
 * side, which is the property the whole note arrangement buys. An earlier
 * version asked through the stored-pair resolver, which would have answered
 * "nothing set up" for every hosted customer including the ones who had paid,
 * because that pair is never written.
 */
async function askGateState(orgId: string): Promise<BillingGateState> {
  return gateStateFor(await askBillingState(accountServiceUrl(), orgId))
}

export const remoteBackedEntitlement: Entitlement = {
  ...openBackedEntitlement,

  /**
   * Which onboarding screen this organization should see.
   *
   * Asks the same question run admission asks, and reads the answer for a
   * different reader. Never throws: the caller is a screen choosing what to
   * render, and an exception would give it nothing to render.
   *
   * An organization with no account is `none` rather than `fine`. That is the
   * opposite of what `maySpend` does with the same fact, and deliberately so:
   * there, no account means an install we have no relationship with, which
   * must not be refused. Here, the gate only runs where we DO bill the
   * customer, so no account means somebody who has not set billing up, and
   * letting them through would hand them a product whose AI calls will be
   * refused with no explanation.
   */
  billingGateState: async (orgId: string) => {
    if (!gateApplies()) return 'fine' as const

    // Everything below is wrapped, because this function promises never to
    // throw and one of the things it calls does: the service address is
    // validated when it is read, and a malformed one throws. Without this,
    // a typo in one setting turns the identity read into a 500 and the
    // customer gets the generic server error instead of the screen that says
    // we could not check.
    //
    // `unknown` rather than any other state, for the same reason it is used
    // for an outage: whatever went wrong is ours, and saying anything about
    // their plan would be a guess.
    try {
      return await askGateState(orgId)
    } catch {
      return 'unknown' as const
    }
  },

  requireCredits: async (orgId: string) => {
    const decision = await maySpend(orgId)
    if (!decision.allowed) throw spendingRefusal(decision.reason)
  },

  creditsExhausted: async (orgId: string) => !(await maySpend(orgId)).allowed,

  // Hosted caps, features and per-agent models all come from the account
  // service's `/entitlements`, not local plans. `effectiveFor` reads
  // them and THROWS `EntitlementsUnreachable` on a failed read; each caller
  // below handles that per its need.
  effectiveFor: (orgId: string) => readOrgEntitlements(orgId),

  requireCapacity: async (orgId: string, args: RequireCapacityArgs) => {
    let ent: EffectiveEntitlements
    try {
      ent = await readOrgEntitlements(orgId)
    } catch (err) {
      // FAIL-OPEN: a read failure admits (already logged), distinct from a
      // parsed `null` cap. The same outage takes the LLM gateway down, so an
      // authoring run dies at the model call anyway; a replay run — the only
      // work that survives — must not be blocked on a caps read.
      if (err instanceof EntitlementsUnreachable) return
      throw err
    }
    // The AI-credit gate for an authoring run is the account service's spend
    // answer, checked BEFORE capacity so a credit-exhausted org sees the
    // credit error rather than the cost-ceiling stop.
    if (args.kind === 'run' && args.runKind === 'authoring') {
      const decision = await maySpend(orgId)
      if (!decision.allowed) throw spendingRefusal(decision.reason)
    }
    await (await capacity()).requirePlanCapacity(orgId, args, ent.limits)
  },

  requireFeature: async (orgId: string, feature: FeatureKey) => {
    // Let `EntitlementsUnreachable` PROPAGATE: a feature read-failure is
    // retryable, not "feature off". An async consumer (the Slack outbox)
    // retries on a thrown error and dead-letters only a `PlanError` refusal —
    // so an entitlements outage does not permanently drop a notification.
    const { features } = await readOrgEntitlements(orgId)
    await (await capacity()).requirePlanFeature(features, feature)
  },

  // `allowedModelsForOrg` / `allowedModelsForWorkspace` are NOT overridden:
  // they inherit `openBacked` (empty overrides → engine-default models), so a
  // hosted org keeps engine-default model selection rather than reading
  // per-agent models from `/entitlements`. Routing hosted agent models is
  // deferred — the account endpoint's `agentModels` shape needs pinning
  // against the engine's runtime override shape first. A follow-up picks it
  // up. `effectiveFor` still returns `agentModels` for completeness; nothing
  // consumes it for hosted model selection yet.
}
