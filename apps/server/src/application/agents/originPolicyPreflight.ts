/**
 * Which agents a country-of-origin policy would refuse.
 *
 * The policy lives in deploy config, so it arrives with a deploy and applies
 * immediately. An operator therefore needs a way to see the damage BEFORE
 * that, rather than discovering it when the next run stops at model
 * resolution — as shipped, five of the seven default assignments route through
 * excluded-country makers, so switching it on blind halts most of the
 * pipeline.
 *
 * **Scope: the effective GLOBAL assignments** — what the admin doc, the env
 * vars and the built-in defaults resolve to per agent. It deliberately does
 * NOT claim to cover per-run `modelOverrides`, which are arbitrary payloads
 * built at request time and cannot be enumerated in advance. Those are caught
 * at run time by the resolver check, which sees them because the launcher
 * merges them into `agentConfig` before resolution.
 *
 * Reports rather than throws: this answers "what would happen", so a refused
 * agent is data, not an error.
 */
import { ADMIN_AGENT_NAMES } from '@server/db/models/AppSettings.js'
import { resolveAgentModelEffective, type AgentName } from '@server/application/agents/resolveAgentConfig.js'
import { isExcludedOrigin, originOf, COUNTRY_LABEL } from '@server/infrastructure/bi/modelVendorOrigin.js'
import { isOriginPolicyActive } from '@server/application/agents/modelOriginPolicy.js'

/** One agent the configured policy would refuse. */
export interface RefusedAssignment {
  agent: string
  modelSpec: string
  /** The maker as an operator would name it, when we could place them. */
  maker: string | null
  /** Their country, spelled out — or "Unknown" when that is the reason. */
  country: string
}

export interface OriginPolicyPreflight {
  /** Whether the exclusion is on. False when it is not — in which case
   * `refused` is empty because nothing is being enforced. */
  policy: boolean
  refused: RefusedAssignment[]
}

/**
 * Check every effective global assignment against the configured policy.
 *
 * With no policy configured this reports nothing refused, which is accurate:
 * an unset policy refuses nothing.
 */
export function preflightOriginPolicy(): OriginPolicyPreflight {
  if (!isOriginPolicyActive()) return { policy: false, refused: [] }

  const refused: RefusedAssignment[] = []
  for (const adminAgent of ADMIN_AGENT_NAMES) {
    // The admin label `analyzer` is the runtime agent `extractor`; the mapping
    // is identity otherwise. Same translation `listVerificationTargets` makes.
    const runtimeAgent = (adminAgent === 'analyzer' ? 'extractor' : adminAgent) as AgentName
    const { model } = resolveAgentModelEffective(runtimeAgent)
    if (!isExcludedOrigin(model)) continue

    const { makerLabel, country } = originOf(model)
    refused.push({
      agent: adminAgent,
      modelSpec: model,
      maker: makerLabel,
      country: COUNTRY_LABEL[country] ?? country,
    })
  }
  return { policy: true, refused }
}
