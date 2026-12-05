/**
 * Which model to recommend for each agent, asked of OttoCloud when an admin
 * presses "Show recommendations".
 *
 * **OttoCloud customers only.** Recommendations are part of the OttoCloud
 * service, so an install asks only when OttoCloud is one of its suppliers:
 * an inference install with its OttoCloud key, or our hosted install on
 * behalf of one organization. Anyone else gets `notSetUp` and nothing is
 * sent. Whether score sharing is on does not decide who may ask; it decides
 * only whether the pass goes along.
 *
 * **The pass goes only with sharing on.** With sharing on and a valid pass
 * saved, the request presents it, and OttoCloud adds community picks. With
 * sharing off, or no valid pass yet, the request carries none and the
 * answer is lab-tested picks only.
 *
 * One pick per agent, and only from the supplier of the model the agent
 * uses now: recommendations are never compared across suppliers. In order,
 * the first one this install can use wins:
 *
 *   1. the community pick for that agent
 *   2. the lab-tested (seeded) pick for that agent
 *   3. the supplier's lab-tested `default`
 *
 * "Can use" is `modelAvailability` plus the deployment's origin rule, the
 * same checks a run's start applies, so a recommendation is never a model a
 * run would refuse.
 *
 * **Each supplier stands on its own.** OttoCloud is asked once per supplier
 * in use. When one supplier's request fails and another's succeeds, the
 * picks that arrived are kept and the agents on the failed supplier are
 * marked `unavailable`, which is different from `none` (OttoCloud answered
 * with nothing usable for that agent). Only when every request fails is the
 * whole answer `unreachable`.
 *
 * **No shipped fallback.** An answer that does not arrive is reported, not
 * replaced by a list typed into the engine.
 *
 * It never changes a model. The page shows the picks; a person applies them.
 *
 * Layer: `application/`. It joins the supplier settings, the telemetry
 * setting, the OttoCloud client and the availability rule, none of which
 * owns the decision.
 */
import { parseModelSpec } from '@server/infrastructure/llm/index.js'
import { billsOurAccount } from '@server/infrastructure/llm/modelClients.js'
import { configuredSuppliers } from '@server/infrastructure/llm/supplierSettings.js'
import {
  accountScope,
  askRecommendations,
  installAccount,
  type ModelRecommendation,
  type RecommendationBasis,
  type RecommendationCredential,
  type RecommendationsAnswer,
} from '@server/infrastructure/accounts/index.js'
import { candidatesFor } from '@ottotester/shared-types'
import { readPass } from '@server/infrastructure/telemetry/pass.js'
import { resolveTelemetry } from '@server/domain/telemetry/enabled.js'
import { isOriginPolicyActive } from '@server/infrastructure/bi/originPolicyConfig.js'
import { isExcludedOrigin } from '@server/infrastructure/bi/modelVendorOrigin.js'
import { modelAvailability } from './availability.js'
import { listVerificationTargets } from './targets.js'

/** What OttoCloud said about one agent. */
export type AgentRecommendation =
  | { status: 'recommended'; model: string; basis: RecommendationBasis; runs: number }
  /** OttoCloud answered for this agent's supplier with nothing usable. */
  | { status: 'none' }
  /** The request for this agent's supplier failed. */
  | { status: 'unavailable' }

/** The whole answer to one press of "Show recommendations". */
export type RecommendationsResult =
  /** This install is not an OttoCloud customer; nothing was asked. */
  | { kind: 'notSetUp' }
  /** The organization has no OttoCloud account linked. */
  | { kind: 'noAccount' }
  /** No supplier's request got an answer. */
  | { kind: 'unreachable' }
  | { kind: 'answered'; recommendations: Record<string, AgentRecommendation> }

/**
 * Whether the install may run a model: available on it, and not built
 * somewhere the deployment's origin rule excludes. The same two checks a
 * run's start makes (`assertModelOriginAllowed`, `assertModelAvailable`).
 */
function usable(spec: string): boolean {
  if (isOriginPolicyActive() && isExcludedOrigin(spec)) return false
  return modelAvailability(spec).available
}

/** The supplier a spec belongs to, or null when it cannot be parsed. */
function supplierOf(spec: string): string | null {
  try {
    return parseModelSpec(spec).provider
  } catch {
    return null
  }
}

/** The order of candidates for one role lives with the reply's shape, so
 * the setup wizard orders OttoCloud's picks the same way. */
export { candidatesFor }

/**
 * How this install shows OttoCloud it is a customer, or null when it is not
 * one. A customer is an install with the supplier that bills an account we
 * hold set up; asked through the adapter table rather than by name, so the
 * supplier's name stays out of this decision. Hosted asks per organization,
 * so it needs the organization the admin is looking at; an inference install
 * uses its one OttoCloud key.
 */
function customerCredential(orgId: string | undefined): RecommendationCredential | null {
  if (!configuredSuppliers().some(billsOurAccount)) return null
  if (accountScope() === 'organization') {
    return orgId?.trim() ? { kind: 'organization', orgId: orgId.trim() } : null
  }
  const account = installAccount()
  return account ? { kind: 'key', key: account.credential } : null
}

/**
 * OttoCloud's recommendation for each agent, given the model each uses now
 * (agent name → spec). `orgId` is the organization to ask for on a hosted
 * install and is ignored otherwise.
 */
export async function recommendedModels(
  assigned: Readonly<Record<string, string>>,
  orgId?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RecommendationsResult> {
  const credential = customerCredential(orgId)
  if (!credential) return { kind: 'notSetUp' }

  const pass = resolveTelemetry(env).enabled ? await readPass() : null

  const suppliers = new Set<string>()
  for (const spec of Object.values(assigned)) {
    const s = supplierOf(spec)
    if (s) suppliers.add(s)
  }
  const answers = new Map<string, RecommendationsAnswer>()
  await Promise.all(
    [...suppliers].map(async (s) => {
      answers.set(s, await askRecommendations(s, credential, pass, env))
    }),
  )

  // "No account" is about the organization, not one supplier, so any
  // supplier reporting it settles the whole answer.
  const all = [...answers.values()]
  if (all.some((a) => a.kind === 'noAccount')) return { kind: 'noAccount' }
  if (all.length > 0 && all.every((a) => a.kind === 'unreachable')) return { kind: 'unreachable' }

  const recommendations: Record<string, AgentRecommendation> = {}
  for (const [role, spec] of Object.entries(assigned)) {
    const supplier = supplierOf(spec)
    const answer = supplier ? answers.get(supplier) : undefined
    if (!answer || answer.kind !== 'answered') {
      recommendations[role] = { status: 'unavailable' }
      continue
    }
    const best = candidatesFor(role, answer.recommendations).find((c) => usable(c.model))
    recommendations[role] = best
      ? { status: 'recommended', model: best.model, basis: best.basis, runs: best.runs }
      : { status: 'none' }
  }
  return { kind: 'answered', recommendations }
}

/** The model each agent uses now, as the Models page shows it: the same
 * resolved spec the health check uses. */
export function assignedAgentModels(): Record<string, string> {
  const assigned: Record<string, string> = {}
  for (const t of listVerificationTargets()) {
    if (t.kind === 'agent') assigned[t.agentName] = t.modelSpec
  }
  return assigned
}
