/**
 * The entitlement implementation for an install that does not bill its
 * customers — the default, and the only local one the open engine ships
 * (replacing the billing-backed local impl deleted with billing).
 *
 * A self-hoster runs their own copy and owns the keys: no plan restricts
 * them, so every capacity dimension is unbounded, every feature is on, and
 * there is no credit gate. It carries NO billing dependency — a set of "yes"
 * answers plus the two measuring calls (recording what a run cost), which
 * are engine concerns that outlive billing.
 *
 * The remote (hosted) implementation spreads this one and overrides only the
 * methods that ask the account service; the rest — recording spend,
 * always-writable, credits-not-enforced — it inherits unchanged.
 */
import {
  requirePlanCapacity,
  requirePlanFeature,
  type RequireCapacityArgs,
} from '@server/application/capacity/planCapacity.js'
import { recordRunSpend, type RunUsageInputs } from '@server/application/spend/recordRunSpend.js'
import {
  recordOutOfRunSpend,
  type OutOfRunUsageInputs,
} from '@server/application/spend/recordOutOfRunSpend.js'
import { FEATURE_KEYS, type FeatureKey } from './features.js'
import type { Entitlement } from './index.js'
import type { EffectiveEntitlements, IPlanLimits } from './types.js'

/** Every dimension unbounded — a self-hoster has no caps. */
const UNBOUNDED_LIMITS: IPlanLimits = {
  maxTestScripts: null,
  maxMonthlyAgentCostCents: null,
  maxMonthlyRuns: null,
  maxApplications: null,
  maxWorkspaces: null,
  maxUserAccounts: null,
  aiCreditAllowanceCents: null,
}

/** Every feature on — a self-hoster unlocks everything; there is no plan to
 * gate a capability behind. Built once from the engine's own catalog. */
const ALL_FEATURES: Set<FeatureKey> = new Set(FEATURE_KEYS)

export const openBackedEntitlement: Entitlement = {
  // Unbounded caps, every feature on, no per-agent model overrides (a
  // self-hoster picks their own models through settings).
  allowedModelsForOrg: async () => ({}),
  allowedModelsForWorkspace: async () => ({}),
  effectiveFor: async (): Promise<EffectiveEntitlements> => ({
    limits: UNBOUNDED_LIMITS,
    features: new Set(ALL_FEATURES),
    agentModels: {},
  }),
  // The guard is still exercised (one enforcement point), but unbounded
  // limits make it a no-op — no usage read, no throw. Likewise the feature
  // gate: every catalog key is present, so it always passes.
  requireCapacity: async (orgId: string, args: RequireCapacityArgs) =>
    requirePlanCapacity(orgId, args, UNBOUNDED_LIMITS),
  requireFeature: async (_orgId: string, feature: FeatureKey) =>
    requirePlanFeature(ALL_FEATURES, feature),
  requireCredits: async () => {},
  creditsExhausted: async () => false,
  creditsEnforced: () => false,
  assertWritable: async () => {},
  // Measuring only — no billing hooks. The credit-allowance snapshot and the
  // approaching-limit notifications were billing, and were removed with it.
  recordRunSpend: async (inputs: RunUsageInputs) => recordRunSpend(inputs),
  recordOutOfRunSpend: async (inputs: OutOfRunUsageInputs) => recordOutOfRunSpend(inputs),
  // No customer is billed through this install, so the onboarding gate is
  // always inert.
  billingGateState: async () => 'fine' as const,
}
