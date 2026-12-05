/**
 * The engine's boundary with whoever authorizes and bills it.
 *
 * **Why this exists.** Eight files in the engine used to talk straight to
 * billing, and billing has moved out to OttoCloud, so those eight had
 * nothing left to talk to. They talk to this instead, and this talks to
 * whoever is answering.
 *
 * **What it is, in one line:** the engine asks permission and reports
 * usage. Four questions, and the fourth is the one that made this a port
 * rather than an import alias.
 *
 *  - Which models am I entitled to use?
 *  - May I run this?
 *  - Here is what it cost.
 *  - How do I say no?
 *
 * **Who answers depends on whether the install has an account**, and there
 * are exactly two states because an account IS the intent to buy inference.
 * An install that does not buy inference from us
 * never talks to us at all.
 *
 *  - **No account.** The authority is the install's own provider. Which
 *    models it can reach, its rate limit and what it has spent are facts
 *    about a key its owner holds. We answer "not ours to say", and the
 *    provider's own refusal surfaces with the provider's own message. We
 *    must never manufacture one, because telling someone to upgrade a plan
 *    they do not have with us is worse than saying nothing.
 *  - **Account.** The authority is us, and {@link PlanError} is the right
 *    way to say no.
 *
 * Metering happens in both. Knowing what a run cost is useful whoever sold
 * the inference.
 *
 * **Why not `application/billing/`**: that folder is deleted. **Why not
 * `application/runs/`**: the callers span the pipeline, variants, the
 * candidate proposer and the external issue proposer, so filing it under
 * runs would misname it for one caller. **Why `entitlement` and not
 * `spend`**: spend is one of the four questions, and a module named for a
 * quarter of its contents is the drift `CLAUDE.md` rule 3 warns about.
 *
 * Two implementations: {@link openBackedEntitlement} (the default,
 * self-hosted — unbounded, every feature on, no billing) and
 * {@link remoteBackedEntitlement} (hosted — asks OttoCloud). Billing was
 * deleted; there is no local billing-backed impl any more.
 */
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import type { RunKind, RequireCapacityArgs } from '@server/application/capacity/planCapacity.js'
import type { FeatureKey } from '@server/application/entitlement/features.js'
import type { EffectiveEntitlements } from './types.js'
import type { RunUsageInputs, RunUsageResult } from '@server/application/spend/recordRunSpend.js'
import type {
  OutOfRunUsageInputs,
  OutOfRunUsageResult,
} from '@server/application/spend/recordOutOfRunSpend.js'

export { PlanError } from './refusal.js'
export { gateApplies, billingHandoffGapWarning, type BillingGateState } from './billingGate.js'
import type { BillingGateState } from './billingGate.js'
export type { RunKind, RequireCapacityArgs, FeatureKey }

/**
 * What the engine may do, and what it reports back.
 *
 * Every method is named for what a caller wants rather than what billing
 * calls it, because the caller is the part that stays.
 */
export interface Entitlement {
  /**
   * The agent models this org is entitled to, or an empty object meaning
   * no restriction from us.
   *
   * Empty is deliberately NOT "nothing permitted": with no account we are
   * not the authority, and an empty list read as a deny would block every
   * run on an install we have no relationship with.
   */
  allowedModelsForOrg(orgId: string): Promise<IAgentModelDefaults>

  /**
   * The same question keyed by workspace.
   *
   * Two shapes rather than one because the orchestrator has already
   * resolved the workspace to an org by the time it asks, and folding both
   * into the workspace form would make it do that lookup twice.
   */
  allowedModelsForWorkspace(workspaceId: string): Promise<IAgentModelDefaults>

  /**
   * Throws {@link PlanError} when this org is at a plan limit.
   *
   * Not only runs. Creating an application, creating a workspace and
   * inviting a member are all capacity-limited, which the first draft of
   * this port missed by listing only the callers that ask about runs.
   */
  requireCapacity(orgId: string, args: RequireCapacityArgs): Promise<void>

  /**
   * Throws {@link PlanError} when this org's plan does not include a
   * feature.
   *
   * A fifth question the first draft of this port did not list. It found the
   * callers that ask about models, runs and cost, and missed the ones
   * asking whether a capability is included at all: single sign-on, the
   * Slack integration, configurable run budgets.
   */
  requireFeature(orgId: string, feature: FeatureKey): Promise<void>

  /** Everything this org is entitled to, limits and features together.
   * Read by the surface that shows an org its own plan. */
  effectiveFor(orgId: string): Promise<EffectiveEntitlements>

  /** Throws {@link PlanError} when this org has no AI credit left. */
  requireCredits(orgId: string): Promise<void>

  /** Whether this org is out of credit, without throwing. Used where the
   * caller wants to report rather than refuse. */
  creditsExhausted(orgId: string): Promise<boolean>

  /** Whether credit enforcement is on at all. */
  creditsEnforced(): boolean

  /** Throws when this org's billing record cannot currently be written.
   * Already a no-op wherever billing is off. */
  assertWritable(orgId: string): Promise<void>

  /** Record what a run cost. */
  recordRunSpend(inputs: RunUsageInputs): Promise<RunUsageResult>

  /** Record what something outside a run cost: a scan, a proposal, an
   * embedding batch. */
  recordOutOfRunSpend(inputs: OutOfRunUsageInputs): Promise<OutOfRunUsageResult>

  /**
   * Which onboarding screen this organization should see, on a deployment
   * that bills its customers.
   *
   * A question rather than a refusal: it never throws, because the caller is
   * a screen deciding what to render rather than work asking permission. On
   * every install that does not bill its customers the answer is always
   * `fine`, so the gate cannot fire where there is nothing to gate.
   *
   * Answered here rather than read from a field on the organization. Every
   * local place that might have held one was removed with billing, so a gate
   * built on any of them would have nothing to read.
   */
  billingGateState(orgId: string): Promise<BillingGateState>
}

/**
 * The active implementation.
 *
 * A function rather than a constant so the choice can be made without every
 * caller learning how it is made, and so a test can change the setting
 * between cases rather than reloading the module.
 *
 * `local` is the default and anything unrecognized is `local` too.
 * A typo falling back to today's billing code costs nothing; falling back
 * the other way would send traffic to a service the operator never enabled.
 */
export function entitlement(): Entitlement {
  return entitlementSource() === 'remote' ? remoteBackedEntitlement : openBackedEntitlement
}

// Imported last, so the interface above reads before its implementations.
/* eslint-disable import/first */
import { openBackedEntitlement } from './openBacked.js'
import { remoteBackedEntitlement } from './remoteBacked.js'
import { entitlementSource } from '@server/infrastructure/accounts/index.js'
/* eslint-enable import/first */
