/**
 * Per-agent pre-flight check.
 *
 * Walks the six pipeline agents through `resolveAgentConfig` against
 * (a) a caller-supplied `agentConfig` and (b) the current process env,
 * then classifies each agent's `modelSource`:
 *
 *   - `per-run` / `per-agent-env`  → ok (explicit, intentional)
 *   - anything else                 → fail (the agent would inherit
 *                                     from a shared fallback)
 *
 * Whitelist semantics — fail-closed. If a future `ResolvedAgentModelSource`
 * value is added to the union but not added to `ALLOWED_SOURCES`, it's
 * treated as untrusted. The matrix-runner (study runner in
 * `tools/eval-harness/`) reaches this logic via the
 * `POST /api/eval/preflight` route at `routes/eval.ts` and refuses to
 * spend LLM cost on any trial that fails.
 *
 * Lives next to `resolveAgentConfig.ts` because the two are tightly
 * coupled — preflight is just a multi-agent walk over the resolver +
 * an interpretation of the source label. Belonged together rather
 * than under a separate evalHarness module, which would imply
 * research-tool coupling that isn't real (the resolver and its
 * preflight are server-internal mechanics; only the route surface
 * is downstream of the eval-harness tool).
 */
import {
  resolveAgentConfig,
  type AgentName,
  type ResolvedAgentConfig,
  type ResolvedAgentModelSource,
} from './resolveAgentConfig.js'
import type { TestRunRequest } from '@server/types/index.js'

/** Sources that pass pre-flight. Whitelist — fail-closed. */
export const ALLOWED_SOURCES: ReadonlySet<ResolvedAgentModelSource> = new Set([
  'per-run',
  'per-agent-env',
])

/** Every agent the pipeline touches. Order matches `AgentName` so a
 * `for (const agent of AGENTS)` is exhaustive without `as const`
 * gymnastics. */
export const AGENTS: readonly AgentName[] = [
  'planner',
  'generator',
  'healer',
  'extractor',
  'scanner',
  'auditor',
]

/** One agent's pre-flight result. `ok = false` when the agent's
 * `modelSource` is not in `ALLOWED_SOURCES`. The full resolution is
 * always included so callers can render diagnostic tables without
 * re-walking the chain. */
export interface AgentPreflight {
  agent: AgentName
  ok: boolean
  resolved: ResolvedAgentConfig
}

/** Whole-call result. `ok = false` when ANY agent failed. The
 * `failures` array is empty when `ok = true`. */
export interface AgentsPreflightResult {
  ok: boolean
  perAgent: AgentPreflight[]
  failures: Array<{
    agent: AgentName
    source: ResolvedAgentModelSource
    reason: string
  }>
}

/** Run the pre-flight check given an optional per-run `agentConfig`.
 * Pure — reads `process.env` at call time via `resolveAgentConfig` but
 * does no other I/O. */
export function preflightAgents(
  agentConfig: TestRunRequest['agentConfig'] | undefined,
): AgentsPreflightResult {
  const perAgent: AgentPreflight[] = []
  const failures: AgentsPreflightResult['failures'] = []

  for (const agent of AGENTS) {
    const resolved = resolveAgentConfig(agent, { agentConfig })
    const ok = ALLOWED_SOURCES.has(resolved.modelSource)
    perAgent.push({ agent, ok, resolved })
    if (!ok) {
      failures.push({
        agent,
        source: resolved.modelSource,
        reason: explainFailure(agent, resolved.modelSource),
      })
    }
  }

  return { ok: failures.length === 0, perAgent, failures }
}

/** Human-readable explanation for a failure source. Surfaced verbatim
 * via the route so the operator knows what env var to set without
 * consulting docs. The fall-through case is deliberate — any future
 * `ResolvedAgentModelSource` value lands here with an honest-but-
 * generic message until someone explicitly adds it to `ALLOWED_SOURCES`
 * + a tailored reason. */
function explainFailure(agent: AgentName, source: ResolvedAgentModelSource): string {
  const envName = `${agent.toUpperCase()}_MODEL`
  switch (source) {
    case 'default-env':
      return `agent '${agent}' would inherit from DEFAULT_MODEL — set ${envName} explicitly (or supply per-run override in the trial's config)`
    case 'legacy-env':
      return `agent '${agent}' would inherit from the deprecated OPENAI_MODEL — rename to ${envName} (or supply per-run override)`
    case 'hardcoded':
      return `agent '${agent}' would fall through to the hardcoded floor — set ${envName} (or supply per-run override)`
    default:
      return `agent '${agent}' resolved to source '${source}' which is not on the pre-flight allowlist — add it to ALLOWED_SOURCES if intentional, or supply a per-run override`
  }
}
