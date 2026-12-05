/**
 * Refusing to run models from excluded countries.
 *
 * The catalog shows each model's country of origin. That filter
 * hides rows; it stops nothing. This is what stops it.
 *
 * **Opt-in.** With no policy configured the system behaves exactly as before —
 * every resolution returns what it always did, and this module's only cost is
 * one `Set.has` per model resolution.
 *
 * **Configured outside the app.** A restriction that exists to satisfy an
 * external requirement should not be flippable by whoever holds a superadmin
 * session; living in deploy config means changing it leaves a trail in the
 * deploy rather than only in an audit row.
 *
 * **Synchronous, on purpose.** `resolveAgentConfig` is deliberately not async —
 * making it so would thread `await` through the entire agent stack.
 * `originOf` is a pure name-pattern lookup over a static map with no I/O, which
 * is exactly what makes the check placeable there. That constraint is
 * load-bearing, not stylistic.
 */
import { isExcludedOrigin, originOf, COUNTRY_LABEL } from '@server/infrastructure/bi/modelVendorOrigin.js'
// The config read moved to `infrastructure/` so the pricing
// repository can gate catalog writes on it without importing application
// code. Re-exported here because this module was the public face of the
// policy first, and every existing caller expects it.
import {
  EXCLUDE_ADVERSARY_MODELS_ENV,
  isOriginPolicyActive,
} from '@server/infrastructure/bi/originPolicyConfig.js'

export { EXCLUDE_ADVERSARY_MODELS_ENV, isOriginPolicyActive }


/**
 * Thrown when an agent is pointed at a model the policy refuses.
 *
 * A distinct type so callers can present it as a configuration problem rather
 * than an agent failure — the run did not fail, it was never allowed to start.
 */
export class ModelOriginRefusedError extends Error {
  constructor(
    readonly agent: string,
    readonly modelSpec: string,
    message: string,
  ) {
    super(message)
    this.name = 'ModelOriginRefusedError'
  }
}

/**
 * Refuse `modelSpec` if the configured policy excludes where it was built.
 *
 * Returns silently when no policy is configured, or when the model is allowed.
 *
 * The message names the agent, the model and the reason — the same granularity
 * already written to execution records — and deliberately says nothing about
 * the policy value or the environment it came from. An operator needs to know
 * which assignment to change, not how the deployment is configured.
 */
export function assertModelOriginAllowed(agent: string, modelSpec: string): void {
  if (!isOriginPolicyActive()) return
  if (!isExcludedOrigin(modelSpec)) return

  const { makerLabel, country } = originOf(modelSpec)
  const because = country === 'unknown'
    // Said plainly, because it is the case an operator is most likely to
    // dispute: we are not claiming the maker is in an excluded country, only
    // that we could not establish where they are, and the policy fails closed.
    ? 'we could not determine which country its maker is based in'
    : `its maker${makerLabel ? ` (${makerLabel})` : ''} is based in ` +
      `${COUNTRY_LABEL[country] ?? country}, which this deployment does not allow`

  throw new ModelOriginRefusedError(
    agent,
    modelSpec,
    `The ${agent} is set to use ${modelSpec}, but ${because}. ` +
    `An administrator needs to pick a different model for this agent.`,
  )
}
