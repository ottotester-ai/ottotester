/**
 * What each agent needs a model to be able to DO.
 *
 * **Why this file exists.** Nothing owned this before: `resolveAgentConfig`
 * picks a model, `getModelCapabilities` reports what a model can do, and
 * neither states the requirement between them. So a model that cannot drive an
 * agent loop was only discovered the expensive way — a real prod run
 * (`850a48a9`) spent 382 seconds and 50¢ to finish with 1 passed / 2 timed
 * out, and the error it produced advised raising the timeout, which would have
 * made the next attempt slower and dearer for the same result.
 *
 * **Keyed off the model-ASSIGNABLE agent set** (`ADMIN_AGENT_NAMES`), not
 * `RUN_AGENTS`. The two still diverge: `RUN_AGENTS` omits `scanner` and
 * `proposer` (both assignable) and uses the runtime label `extractor` where
 * the assignment surface says `analyzer`. (`dedupJudge` is now in both — it
 * became separately assignable.) Keying off the wrong list would
 * have silently skipped real agents.
 *
 * **Every assignable agent gets exactly one declaration, including the ones
 * with no hard requirement.** Declaring only the gated three would satisfy the
 * immediate need while leaving "this agent is intentionally ungated"
 * indistinguishable from "someone forgot to add it" — and the exhaustiveness
 * test could not tell them apart either.
 */
import type { AdminAgentName } from '@server/db/models/AppSettings.js'
import { ADMIN_TO_RUNTIME } from '@server/routes/admin/agentModelsAdmin.js'
import { getModelCapabilities } from './getModelCapabilities.js'

/** A capability an agent can require. Only tool calling is enforceable today.
 *
 * Structured output is deliberately absent: `callLlm` hands a `schema` call to
 * the AI SDK's `generateObject` without setting `mode`, so the SDK picks
 * native-schema, JSON-mode or tool-mode per provider — meaning
 * `structuredOutputUpstream` is not provably the capability our calls depend
 * on. It is deferred until an empirical check proves the mechanism. Reasoning
 * is absent because it was settled as advisory, never a gate. */
export type RequiredCapability = 'toolCalling'

/** A capability that is part of an agent's bar. Wider than
 * {@link RequiredCapability}: the bar only WARNS, so it can include things the
 * run-time gate deliberately never blocks on (reasoning, image input). */
export type BarCapability = 'toolCalling' | 'reasoning' | 'imageInput'

/** What a model should have to do an agent's job well, shown to the operator as
 * the "Fits the <Agent>" chip and as a warning when they assign a model that
 * misses it. Never a block: the operator can always save, because capability
 * data can be missing or stale.
 *
 * The context buckets come from measured input sizes per agent, rounded into
 * three sizes so the rule stays easy to remember. Vision is needed only by the
 * two agents that explore the live app and are given the screenshot tool; the
 * healer works from the page structure. */
export interface AgentModelBar {
  /** Smallest context window, in tokens, a model should accept. */
  minContextTokens: number
  needs: readonly BarCapability[]
}

/** Per-agent requirements. `required: []` is a deliberate assertion that the
 * agent is ungated in this slice, not an oversight. `bar` is the separate,
 * advisory standard described on {@link AgentModelBar}.
 *
 * Tool calling is required by the three agent LOOPS. That is provable from
 * first principles rather than inferred from metadata: an agent loop makes
 * progress only by calling tools, so a model that cannot call them cannot act
 * at all. The remaining four are one-shot or structured-output consumers —
 * notably the proposer, which is model-assignable and billable but is a single
 * `generateObject` call, not an `AgentRunner` loop. */
/** `Record<AdminAgentName, ...>` is the primary exhaustiveness guard: adding an
 * agent to the assignable union without a declaration here is a COMPILE error,
 * not a runtime surprise. The test asserting the same thing against
 * `ADMIN_AGENT_NAMES` is belt-and-braces for the case where someone widens the
 * type with an index signature. */
const LOOP_WITH_SCREENSHOTS: AgentModelBar = Object.freeze({
  minContextTokens: 200_000,
  needs: Object.freeze(['toolCalling', 'reasoning', 'imageInput'] as const),
})

export const AGENT_CAPABILITY_REQUIREMENTS: Readonly<
  Record<AdminAgentName, { required: readonly RequiredCapability[]; bar: AgentModelBar }>
> = Object.freeze({
  planner: { required: ['toolCalling'], bar: LOOP_WITH_SCREENSHOTS },
  generator: { required: ['toolCalling'], bar: LOOP_WITH_SCREENSHOTS },
  healer: { required: ['toolCalling'], bar: { minContextTokens: 128_000, needs: ['toolCalling', 'reasoning'] } },
  // Ungated in this slice — see the type doc above for why structured output
  // is not yet enforceable.
  analyzer: { required: [], bar: { minContextTokens: 64_000, needs: [] } },
  auditor: { required: [], bar: { minContextTokens: 128_000, needs: [] } },
  scanner: { required: [], bar: { minContextTokens: 64_000, needs: [] } },
  proposer: { required: [], bar: { minContextTokens: 128_000, needs: [] } },
  // Like the proposer, a single `generateObject` call (the refiner emits a
  // removal list), not an agent loop — ungated.
  refiner: { required: [], bar: { minContextTokens: 64_000, needs: [] } },
  // A single forced-tool judge call (the Deduper emits a
  // same/different/uncertain verdict), not an agent loop — ungated.
  dedupJudge: { required: [], bar: { minContextTokens: 64_000, needs: [] } },
})

/** What the gate decided. A structured result rather than a thrown string, so
 * "blocked" and "running on an override" stay separable in code while the
 * operator-facing text is composed once, at the call site. */
export type CapabilityGateResult =
  /** Nothing to check, or the model satisfies every requirement. Proceed. */
  | { outcome: 'allowed' }
  /** The model satisfies the requirement only because an operator overrode the
   * catalog. Proceed, but say so in the run log — an override is a deliberate
   * act, and months later whoever diagnoses a bad run needs to know one was in
   * play. */
  | { outcome: 'allowed-by-override'; capability: RequiredCapability; modelSpec: string }
  /** The catalog (or an operator) positively reports the model as unable to do
   * something the agent requires. Do not make the billable call. */
  | { outcome: 'blocked'; capability: RequiredCapability; modelSpec: string }

/** Look up an agent's declaration by its ADMIN name. */
export function requirementsForAdminAgent(agent: AdminAgentName): readonly RequiredCapability[] {
  return AGENT_CAPABILITY_REQUIREMENTS[agent].required
}

/** Reverse of `ADMIN_TO_RUNTIME` — resolve a runtime agent name back to the
 * admin label its requirements are declared under.
 *
 * Needed because the gate is called from runtime code (which says `extractor`)
 * while requirements are declared against the assignment surface (which says
 * `analyzer`). Built from the existing `ADMIN_TO_RUNTIME` record rather than
 * hand-maintained, so the two can never disagree. */
const RUNTIME_TO_ADMIN: Readonly<Record<string, AdminAgentName>> = Object.freeze(
  Object.fromEntries(
    (Object.keys(ADMIN_TO_RUNTIME) as AdminAgentName[]).map(a => [ADMIN_TO_RUNTIME[a], a]),
  ),
)

/**
 * Check one agent's resolved model against that agent's requirements,
 * immediately before its first billable call.
 *
 * **Called per agent, never at run start.** A run-start preflight over every
 * configured agent would abort a run because of an agent that never executes —
 * the healer is conditional, and most successful runs never invoke it, so
 * killing a passing run over an unused model is a worse failure than the one
 * this prevents.
 *
 * **Only a positively-reported `false` gates.** Unknown never blocks: the
 * catalog states a capability only when it knows it, and a model absent from
 * both upstream sources must keep running exactly as it does today.
 *
 * Returns quickly and without touching the catalog for an agent that declares
 * no requirements, so adding this call to every seam costs nothing.
 *
 * @param runtimeAgent the runtime agent name (e.g. `extractor`), as used by
 *   `resolveAgentConfig`. Mapped back to its admin label internally.
 */
export async function checkAgentModelCapabilities(
  runtimeAgent: string,
  modelSpec: string,
): Promise<CapabilityGateResult> {
  const adminAgent = RUNTIME_TO_ADMIN[runtimeAgent]
  // An agent with no admin mapping is not model-assignable, so it has no
  // declaration to check against. Proceed rather than throwing — this gate
  // must never be the reason a run fails to start.
  if (!adminAgent) return { outcome: 'allowed' }

  const required = requirementsForAdminAgent(adminAgent)
  if (required.length === 0) return { outcome: 'allowed' }

  const caps = await getModelCapabilities(modelSpec)
  for (const capability of required) {
    // `caps.toolCalling` is already the effective value (override ?? upstream),
    // resolved by `getModelCapabilities` through the one shared resolver. The
    // allow/deny decision reads ONLY this.
    const effective = caps[capability]
    if (effective === false) return { outcome: 'blocked', capability, modelSpec }
    // Report the case where an override is what let this through: the catalog
    // said no and an operator said proceed. `undefined` upstream is NOT this
    // case — unknown never blocks, so no override was needed to pass.
    if (effective === true && caps.toolCallingUpstream === false) {
      return { outcome: 'allowed-by-override', capability, modelSpec }
    }
  }
  return { outcome: 'allowed' }
}

/** The two operator-facing run-log lines, written down in advance so nobody
 * invents the wording at implementation time.
 *
 * Deliberately plain: they name the agent, the resolved model and what it
 * cannot do, and they point at where to fix it. They never mention field
 * names, "capability", or a flag — and they never advise raising a timeout or
 * a token cap, because a capability problem is fixed by changing the model.
 * (Advising the clock is a known wrong instinct: once, an apparent timeout
 * was really TOTP reuse and raising it was actively harmful.) */
export function capabilityBlockedMessage(agent: string, modelSpec: string): string {
  return (
    `Skipped the ${agent}: its model (${modelSpec}) can't use tools, and the ${agent} ` +
    `can't work without them. Pick a different model for the ${agent} under ` +
    `Global Admin → AI Models → Models.`
  )
}

/** Logged at `info`, never `warn` — an override is a deliberate operator
 * decision, and dressing it as a warning trains operators to ignore warnings.
 * The closing clause is the whole reason the line exists: without it, a run
 * proceeding on an override looks entirely normal in hindsight. */
export function capabilityOverrideInUseMessage(agent: string, modelSpec: string): string {
  return (
    `Running the ${agent} on ${modelSpec} even though our records say it can't use tools ` +
    `— an admin marked it as able to. If the ${agent} behaves oddly, check that setting first.`
  )
}
