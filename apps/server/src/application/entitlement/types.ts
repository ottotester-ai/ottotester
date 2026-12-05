/**
 * The entitlement contract's shared types.
 *
 * `EffectiveEntitlements` is what every gate compares against — the
 * resolved limits, feature set, and per-agent model defaults for an
 * org. It used to live in `application/billing/entitlements.ts`, but
 * the entitlement port (`effectiveFor`) returns it and the capacity
 * subsystem reads it, and neither may depend on billing (which has
 * been deleted). So the type lives here, in the surviving port.
 *
 * `IPlanLimits` (the six-cap limits shape) lives here too, moved from
 * the Plan model when billing deleted that model.
 */
import type { FeatureKey } from './features.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'

/** The per-org capacity limits the engine enforces. Each cap is
 * `number | null`, where `null` means the dimension is unbounded. Rehomed
 * here from the (now-deleted) Plan model — the limits shape is an
 * engine-entitlement concept, and the entitlement port is its owner.
 *
 * `aiCreditAllowanceCents` is a vestigial credit-allowance field that no
 * engine code reads any more (its consumer was the deleted billing credit
 * ledger); kept optional so the wire/override shapes are unchanged. */
export interface IPlanLimits {
  maxTestScripts: number | null
  maxMonthlyAgentCostCents: number | null
  maxMonthlyRuns: number | null
  maxApplications: number | null
  maxWorkspaces: number | null
  maxUserAccounts: number | null
  aiCreditAllowanceCents?: number | null
}

/** Resolved entitlements — what every gate compares against. */
export interface EffectiveEntitlements {
  limits: IPlanLimits
  features: Set<FeatureKey>
  /** Effective per-agent model selection: the plan's
   * `agentModels` with any per-org override merged on top. Threaded
   * into `resolveAgentConfig` as the `'org'` tier at each agent-work
   * boundary. `{}` when nothing is configured. */
  agentModels: IAgentModelDefaults
}

/** The per-org override layer that sits on top of the Plan document.
 * Each sub-field is optional and uses a layered
 * fall-through: an absent `limits.<dim>` means the plan's value
 * applies; a set one wins (including `null` for explicit-unbounded);
 * `features.forceOn` / `forceOff` add or remove keys (force-off wins
 * on conflict — restrict-wins); `agentModels` is a sparse per-agent
 * override that wins per-agent, per-field. */
export interface IEntitlementOverride {
  limits?: Partial<IPlanLimits>
  features?: {
    /** Feature keys to add on top of the plan's set. Typed `string[]`
     * (not `FeatureKey[]`) because this shape is also the schema-layer
     * shape on `OrganizationSettings`; the resolver filters against the
     * live catalog at read time. */
    forceOn?: string[]
    /** Feature keys to remove. Wins over `forceOn` on conflict. */
    forceOff?: string[]
  }
  /** Per-org agent-model override. Sparse; wins over the
   * plan's `agentModels` per-agent, per-field. */
  agentModels?: IAgentModelDefaults
}

/** Thrown by `remoteBacked.effectiveFor` when the account service's
 * `/entitlements` read does not return an answer (unreachable, a
 * timeout, or a refusal such as a bad deployment note). It is
 * deliberately NOT a `PlanError` refusal: a failed read is transient,
 * so callers treat it as retryable, not as "the org has nothing."
 * `requireCapacity` catches it and fails OPEN (admits); the feature
 * gate lets it propagate so an async consumer (the Slack outbox)
 * retries rather than permanently dead-lettering a notification. */
export class EntitlementsUnreachable extends Error {
  constructor(because: string) {
    super(`could not read entitlements: ${because}`)
    this.name = 'EntitlementsUnreachable'
  }
}
