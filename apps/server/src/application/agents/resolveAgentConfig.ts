/**
 * Per-agent model + temperature resolution.
 *
 * Six agents (`planner`, `generator`, `healer`, `extractor`, `scanner`,
 * `auditor`) used to share a single global `OPENAI_MODEL` env var.
 * There are now multiple layers of override so each agent can
 * be tuned independently at runtime + via the admin UI + via env
 * without forking the codebase:
 *
 *   1. **Per-run override** — `request.agentConfig.<agent>.{model,temperature}`
 *      on the `TestRunRequest`. Highest priority. Lets A/B testing
 *      drive different models per agent for the same run without
 *      restarting the server.
 *
 *   2. **AppSettings doc override** —
 *      `AppSettings.agentModels.<agent>.{provider,model,temperature}`.
 *      The admin UI writes this. Sync via `getCachedAppSettings()` so
 *      we don't take a Mongo round-trip per resolution. As of the
 *      Models-UI widening, ALL six agents (planner, generator, healer,
 *      analyzer, auditor, scanner) participate at this tier, AND the
 *      `temperature` field at this tier sits ahead of the per-agent
 *      `<AGENT>_TEMPERATURE` env var.
 *
 *   3. **Per-agent env var** — `<AGENT>_MODEL` / `<AGENT>_TEMPERATURE`
 *      (e.g. `PLANNER_MODEL=anthropic:claude-3-5-haiku`,
 *      `AUDITOR_TEMPERATURE=0`). Matches the older `AUDITOR_MODEL`
 *      pattern that was already in use.
 *
 *   4. **Global fallback** — `DEFAULT_MODEL` / `LLM_TEMPERATURE`. The
 *      deprecated `OPENAI_MODEL` is also consulted as a soft-fallback
 *      for the model (one-time startup warn fires the first time the
 *      deprecated path is taken). The model chain always resolves —
 *      ultimate hardcoded floor is `'gpt-5.4-mini'`. The temperature
 *      chain may return `undefined`, in which case the AI SDK uses the
 *      provider's own default (no hardcoded temperature is forced).
 *
 * This module is the **single source of truth** for the chain. Every
 * agent (including the auditor, which previously had its own resolver
 * in `application/agents/auditor/config.ts`) goes through here so the
 * resolution order can't drift per call site.
 *
 * Read-on-every-call discipline: env vars are read inside the function
 * body, not at module load. Matches the rest of this codebase's
 * convention — tests override `process.env` per suite and expect the
 * runtime to pick that up on every call. The AppSettings cache snapshot
 * is also re-read on every call (the cache itself is in-process and
 * refreshed by the admin PUT route).
 */
import type { TestRunRequest } from '@server/types/index.js'
import { ensureModelPriced } from '@server/infrastructure/bi/pricing.js'
import { assertModelOriginAllowed } from '@server/application/agents/modelOriginPolicy.js'
import { assertModelAvailable } from '@server/application/modelVerification/availability.js'
import {
  resolveAgentModelDefault,
  resolveAgentTemperatureDefault,
  resolveAgentRuntimeCaps,
  type IAgentModelDefaults,
} from '@server/db/models/AppSettings.js'
import { readSetting, DEFAULT_MODEL_NAMES } from '@server/infrastructure/llm/supplierSettings.js'

export type AgentName =
  | 'planner'
  | 'generator'
  | 'healer'
  | 'extractor'
  | 'scanner'
  | 'auditor'
  | 'proposer'
  | 'refiner'
  /** The Deduper (dedup judge) — promoted to a first-class
   * assignable agent. Its model defaults to inheriting the
   * planner's; its temperature stays deterministic (0) unless a
   * dedup-specific tier is set. Was previously a passenger on the
   * planner's resolved model with a hardcoded temperature of 0. */
  | 'dedupJudge'

/** Canonical enumeration of every runtime agent name. Single source of
 * truth for callers that need to iterate (pricing-coverage union,
 * preflight checks, etc.) — keeps them from re-listing the names and
 * silently omitting a future agent. Mirrors the `AgentName` union;
 * TypeScript can't derive the runtime array from a union, so the two
 * MUST be updated together when an agent is added or removed.
 *
 * Distinct from `ADMIN_AGENT_NAMES` in `db/models/AppSettings.ts` — the
 * admin list uses the admin label `analyzer` where this list uses the
 * runtime name `extractor` (env-var back-compat). The proposer is the
 * first entry that maps to a non-agent-loop runner (one-shot
 * `generateObject` extractor in `application/candidateProposer/`) —
 * the cascade is uniform across both operational shapes, the runtime
 * directory just differs. A new agent typically needs to land in
 * both lists. */
export const RUNTIME_AGENT_NAMES: readonly AgentName[] = [
  'planner', 'generator', 'healer', 'extractor', 'scanner', 'auditor', 'proposer', 'refiner', 'dedupJudge',
]

/** Which layer of the resolution chain produced the `model` value.
 * Exposed so callers can refuse to run when an agent silently
 * inherited from a shared fallback they didn't intend (see
 * `application/evalHarness/`'s pre-flight check — a matrix cell that
 * resolves any agent to `'default-env'` / `'legacy-env'` / `'hardcoded'`
 * means the operator forgot to wire an explicit model, and we'd rather
 * fail loudly than spend LLM cost on a misconfigured run). The same
 * field also lets diagnostic surfaces ("which model did this run
 * actually use, and where did the choice come from?") answer the
 * question without re-walking the chain. */
export type ResolvedAgentModelSource =
  | 'per-run'         // request.agentConfig.<agent>.model
  | 'org'             // effective org/plan agentModels (entitlements)
  | 'app-settings'    // AppSettings.agentModels.<agent> (admin UI)
  | 'per-agent-env'   // <AGENT>_MODEL env
  | 'default-env'     // DEFAULT_MODEL env
  | 'legacy-env'      // OPENAI_MODEL env (deprecated)
  | 'hardcoded'       // HARDCODED_FALLBACK_MODEL constant

/** Which layer of the resolution chain produced the `temperature`
 * value, or `'unset'` when every tier was empty (caller hands
 * `undefined` to the AI SDK and provider default applies). Exposed
 * for the admin UI's provenance display under the temperature input. */
export type ResolvedAgentTemperatureSource =
  | 'per-run'         // request.agentConfig.<agent>.temperature
  | 'org'             // effective org/plan agentModels temperature
  | 'app-settings'    // AppSettings.agentModels.<agent>.temperature (admin UI)
  | 'per-agent-env'   // <AGENT>_TEMPERATURE env
  | 'default-env'     // LLM_TEMPERATURE env
  | 'unset'           // every tier empty — AI SDK uses provider default

/** Resolution result for a single agent. `model` is always populated
 * — the chain falls through to the hardcoded `'gpt-5.4-mini'` floor
 * when every env var is unset. `temperature` may be `undefined` so
 * callers can omit it and let the AI SDK pick the provider's own
 * default; we never invent a temperature when the user didn't ask
 * for one. `modelSource` names which layer produced `model`. */
export interface ResolvedAgentConfig {
  model: string
  temperature?: number
  modelSource: ResolvedAgentModelSource
  /** Which tier of the temperature chain produced `temperature`. When
   * `temperature` is `undefined`, this is `'unset'`. */
  temperatureSource: ResolvedAgentTemperatureSource
}

/** Hardcoded model floor — the final fallback when every env var in
 * the resolution chain is also unset. Matches the user's current `.env`
 * value (`gpt-5.4-mini` is a custom proxy model that has been the
 * working default for some time); also matches the wrapper-internal
 * `defaultModelId()` in `infrastructure/llm/index.ts` so the two
 * resolvers can't disagree on the last-resort fallback. */
export const HARDCODED_FALLBACK_MODEL = 'gpt-5.4-mini'

/** Map agent → uppercase env-var prefix. Built once to avoid the
 * per-call `.toUpperCase()` allocation; the table also serves as the
 * canonical list of which agents are configurable via env.
 *
 * Two prefixes are intentionally NOT just the agent name uppercased:
 *
 *   - `extractor` → `EXTRACTOR_*` (admin label is `analyzer`; the
 *     env name was kept on the original agent name to preserve any
 *     deploy that already has `EXTRACTOR_MODEL` in its `.env`).
 *   - `proposer` → `CANDIDATE_PROPOSER_*` (the proposer's pre-cascade
 *     env var was `CANDIDATE_PROPOSER_MODEL`; preserving it avoids
 *     silently breaking any deploy that already set it). */
const AGENT_ENV_PREFIX: Record<AgentName, string> = {
  planner: 'PLANNER',
  generator: 'GENERATOR',
  healer: 'HEALER',
  extractor: 'EXTRACTOR',
  scanner: 'SCANNER',
  auditor: 'AUDITOR',
  proposer: 'CANDIDATE_PROPOSER',
  refiner: 'REFINER',
  dedupJudge: 'DEDUP_JUDGE',
}

/** Test-only reset, re-exported so this module's suites keep their import
 * path. The latch it used to own moved to `supplierSettings`.
 *
 * It had a comment defending the duplicate: "duplicating the latch is the
 * price of avoiding cross-module coupling for a transitional deprecation".
 * That price stopped needing to be paid when a module existed whose whole
 * job is the name pairs and their warnings, so the reasoning went with the
 * latch. */
export { __resetSettingWarnings as __resetResolverDeprecationWarn } from '@server/infrastructure/llm/supplierSettings.js'


/** Parse a temperature env-var value. `parseFloat` handles the common
 * `"0.5"` / `"0"` shapes; `Number.isFinite` filters out `NaN` and
 * `Infinity`. Returns `undefined` for unparseable input rather than
 * throwing — a malformed env var should degrade quietly (the chain
 * falls through to the next layer) instead of crashing the pipeline
 * at boot.
 *
 * Whitespace-only or empty input is treated as unset. */
function parseTemperatureEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const n = parseFloat(trimmed)
  return Number.isFinite(n) ? n : undefined
}

/** Pull a string env var, treating whitespace-only as unset. Trim
 * applied because env-var values frequently carry trailing newlines
 * (some shells, docker-compose's `:-` default expansion that lands as
 * literal `""`, etc.). Returns `undefined` for unset / empty so the
 * caller can `??` through the chain. */
function readStringEnv(name: string): string | undefined {
  const raw = process.env[name]
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed || undefined
}

/** Pull the per-agent model from the AppSettings cache snapshot. Sync
 * read via `resolveAgentModelDefault`. All six agents the admin Models
 * UI surfaces (planner/generator/healer/analyzer/auditor/scanner) have
 * AppSettings overrides.
 *
 * Naming wrinkle for analyzer: the AppSettings field is `analyzer`
 * (matches the prompt-management UI), but this agent's env vars retain
 * the legacy `EXTRACTOR_MODEL` / `EXTRACTOR_TEMPERATURE` names because
 * operators may already have those in their `.env` files. The agent was
 * renamed `analyzer` in prompt-management work; the env-var names
 * weren't migrated to avoid silently breaking existing deploys. The
 * `extractor` `AgentName` value below maps to the `analyzer` AppSettings
 * key — the call sites still pass `agent: 'extractor'` because that's
 * what `AGENT_ENV_PREFIX['extractor']` (= `'EXTRACTOR'`) keys on.
 *
 * Returns `undefined` for unset doc values so the caller falls through
 * to the env chain. */
function resolveAppSettingsModel(agent: AgentName): string | undefined {
  const adminKey = appSettingsKeyFor(agent)
  if (!adminKey) return undefined
  const { spec } = resolveAgentModelDefault(adminKey)
  return spec ?? undefined
}

/** Map a runtime `AgentName` to the AppSettings field key. Every
 * runtime agent maps today, but the function is kept narrow so a
 * future runtime-only agent doesn't accidentally inherit. The only
 * cross-name mapping is `extractor` (runtime) → `analyzer` (AppSettings
 * / prompt UI) — described in `resolveAppSettingsModel` above. */
function appSettingsKeyFor(agent: AgentName): import('@server/db/models/AppSettings.js').AdminAgentName | undefined {
  switch (agent) {
    case 'planner': return 'planner'
    case 'generator': return 'generator'
    case 'healer': return 'healer'
    case 'extractor': return 'analyzer'
    case 'auditor': return 'auditor'
    case 'scanner': return 'scanner'
    case 'proposer': return 'proposer'
    case 'refiner': return 'refiner'
    case 'dedupJudge': return 'dedupJudge'
    default: return undefined
  }
}

/** Pull the per-agent temperature from the AppSettings cache snapshot.
 * Sync read via `resolveAgentTemperatureDefault`. Same `extractor` →
 * `analyzer` mapping as the model resolver. Returns `undefined` for
 * unset / out-of-range doc values so the caller falls through to env. */
function resolveAppSettingsTemperature(agent: AgentName): number | undefined {
  const adminKey = appSettingsKeyFor(agent)
  if (!adminKey) return undefined
  const { value } = resolveAgentTemperatureDefault(adminKey)
  return value ?? undefined
}

/**
 * Resolve the org-tier-and-below portion of the model chain for an
 * agent — the injected `orgAgentModels` tier (when provided),
 * then AppSettings, env, and the hardcoded floor — WITHOUT consulting a
 * per-run request override and WITHOUT firing the `ensureModelPriced`
 * discovery side effect. Callers with no org context (pricing-coverage,
 * preflight) omit `orgAgentModels` and get the AppSettings-and-below
 * view unchanged. The deprecation
 * warn for `OPENAI_MODEL` still fires when the legacy tier is the one
 * selected — that's a correctness signal (the operator needs to know
 * they're on a deprecated env var), not an observability side effect we
 * can skip.
 *
 * Extracted from `resolveAgentConfig` so coverage / reporting surfaces
 * that want to know "what model would this agent resolve to right now,
 * absent any per-run override?" can answer the question without
 * duplicating the chain walk. The model field always resolves —
 * terminal fallback is `HARDCODED_FALLBACK_MODEL`.
 *
 * `resolveAgentConfig` calls this helper for the AppSettings-and-below
 * portion of its chain and then layers the per-run override on top, so
 * the two cannot drift on the layers they share. The pricing-coverage
 * report calls it directly per runtime agent to enumerate the effective
 * model set the system will actually charge for on the next run.
 */
export function resolveAgentModelEffective(
  agent: AgentName,
  orgAgentModels?: IAgentModelDefaults,
  /** `skipOwnSetting`: leave out this agent's own Assignments
   * model, to learn the default it would fall back to without one. An
   * inherited parent's own setting still counts, because that is what the
   * agent would actually run. */
  options: { skipOwnSetting?: boolean } = {},
): { model: string; modelSource: ResolvedAgentModelSource } {
  const prefix = AGENT_ENV_PREFIX[agent]

  // Org/plan tier, above AppSettings. `orgAgentModels` is the
  // effective (plan + per-org override) map resolved upstream at the
  // agent-work boundary and injected; it's `undefined` for callers with
  // no org context (pricing-coverage, preflight), so they see the global
  // view exactly as before. Keyed by the AppSettings admin-agent name.
  const orgKey = appSettingsKeyFor(agent)
  const orgOverride = orgKey ? orgAgentModels?.[orgKey] : undefined
  if (orgOverride?.model) {
    const spec = orgOverride.provider
      ? `${orgOverride.provider}:${orgOverride.model}`
      : orgOverride.model
    return { model: spec, modelSource: 'org' }
  }

  const appSettingsModel = options.skipOwnSetting ? undefined : resolveAppSettingsModel(agent)
  const envAgentModel = readStringEnv(`${prefix}_MODEL`)
  const envDefaultModel = readStringEnv('DEFAULT_MODEL')

  if (appSettingsModel) {
    return { model: appSettingsModel, modelSource: 'app-settings' }
  }
  if (envAgentModel) {
    return { model: envAgentModel, modelSource: 'per-agent-env' }
  }
  // The refiner has no independent floor: when none of its own tiers
  // (org / AppSettings.refiner / REFINER_MODEL) match, it inherits the
  // proposer's fully-resolved model. This preserves the older behavior
  // where the refiner reused the proposer's resolved model exactly, INCLUDING
  // a proposer overridden via env (CANDIDATE_PROPOSER_MODEL) or Admin — a
  // static floor would silently change the model for those deploys.
  if (agent === 'refiner') {
    return resolveAgentModelEffective('proposer', orgAgentModels)
  }
  // The Deduper has no independent model floor: when none of its own
  // tiers (org / AppSettings.dedupJudge / DEDUP_JUDGE_MODEL) match, it inherits
  // the planner's fully-resolved model, so an operator who never sets a dedup
  // model pays the planner's model — unchanged from before it was assignable.
  if (agent === 'dedupJudge') {
    return resolveAgentModelEffective('planner', orgAgentModels)
  }
  if (envDefaultModel) {
    return { model: envDefaultModel, modelSource: 'default-env' }
  }
  // Read HERE, not above with the others. Reading is what warns, so
  // consulting it eagerly would notify about a superseded name on every
  // resolve, including the ones whose chain stops long before it. The
  // boot sweep is what guarantees the notice happens at all.
  const envLegacyModel = readSetting(DEFAULT_MODEL_NAMES)
  if (envLegacyModel) {
    return { model: envLegacyModel, modelSource: 'legacy-env' }
  }
  return { model: HARDCODED_FALLBACK_MODEL, modelSource: 'hardcoded' }
}

/**
 * The AppSettings-and-below portion of the TEMPERATURE chain — the temperature
 * mirror of `resolveAgentModelEffective`. Walks org → AppSettings →
 * `<AGENT>_TEMPERATURE` env → `LLM_TEMPERATURE` env → unset. Extracted so
 * `resolveAgentConfig` (which layers per-run on top) and the refiner's
 * proposer-inherit both read one chain, rather than duplicating the tier order.
 *
 * Like the model chain, the refiner has no independent temperature floor:
 * when none of its own tiers match, it inherits the proposer's resolved
 * temperature — preserving the older behavior where the refiner reused the
 * proposer's temperature (env `CANDIDATE_PROPOSER_TEMPERATURE` or Admin
 * included). Returns `undefined` temperature (source `'unset'`) when every tier
 * is empty, so the AI SDK uses the provider's own default.
 */
export function resolveAgentTemperatureEffective(
  agent: AgentName,
  orgAgentModels?: IAgentModelDefaults,
): { temperature: number | undefined; temperatureSource: ResolvedAgentTemperatureSource } {
  const prefix = AGENT_ENV_PREFIX[agent]

  // Org/plan tier, range-guarded to [0, 2] (a bad DB value falls through).
  const orgKey = appSettingsKeyFor(agent)
  const orgTemp = orgKey ? orgAgentModels?.[orgKey]?.temperature : undefined
  if (orgTemp !== undefined && Number.isFinite(orgTemp) && orgTemp >= 0 && orgTemp <= 2) {
    return { temperature: orgTemp, temperatureSource: 'org' }
  }
  const appSettingsTemp = resolveAppSettingsTemperature(agent)
  if (appSettingsTemp !== undefined) {
    return { temperature: appSettingsTemp, temperatureSource: 'app-settings' }
  }
  const envAgentTemp = parseTemperatureEnv(process.env[`${prefix}_TEMPERATURE`])
  if (envAgentTemp !== undefined) {
    return { temperature: envAgentTemp, temperatureSource: 'per-agent-env' }
  }
  // The refiner inherits the proposer's resolved temperature (see above).
  if (agent === 'refiner') {
    return resolveAgentTemperatureEffective('proposer', orgAgentModels)
  }
  // The Deduper stays deterministic by default. When no dedup-specific
  // tier (org / AppSettings.dedupJudge / DEDUP_JUDGE_TEMPERATURE) is set it does
  // NOT fall through to the global LLM_TEMPERATURE and does NOT inherit the
  // planner — the consumer (buildDedupAdjudicator) coalesces this 'unset' to 0,
  // so a set planner/global temperature can never make a dedup verdict
  // non-reproducible.
  if (agent === 'dedupJudge') {
    return { temperature: undefined, temperatureSource: 'unset' }
  }
  const envGlobalTemp = parseTemperatureEnv(process.env.LLM_TEMPERATURE)
  if (envGlobalTemp !== undefined) {
    return { temperature: envGlobalTemp, temperatureSource: 'default-env' }
  }
  return { temperature: undefined, temperatureSource: 'unset' }
}

/**
 * Resolve the (model, temperature) tuple for a given agent. Walks the
 * three-layer chain described in the module docstring and returns the
 * first hit at each layer:
 *
 *   - **model**: `request.agentConfig.<agent>.model` →
 *     `AppSettings.agentModels.<agent>.{provider,model}` →
 *     `<AGENT>_MODEL` env → `DEFAULT_MODEL` env →
 *     `OPENAI_MODEL` env (one-time warn) → `'gpt-5.4-mini'`.
 *
 *   - **temperature**: `request.agentConfig.<agent>.temperature` →
 *     `AppSettings.agentModels.<agent>.temperature` →
 *     `<AGENT>_TEMPERATURE` env → `LLM_TEMPERATURE` env →
 *     `undefined` (AI SDK uses provider default).
 *
 * The function is pure-ish: it reads `process.env` on every call so
 * tests can override env per suite, and it has the deprecation-warn
 * side effect (latched, fires at most once per process).
 *
 * `request` is typed as a structural subset — anything carrying an
 * optional `agentConfig` field works. Most callers pass the full
 * `TestRunRequest`, but the type is loose so unit tests can supply a
 * minimal `{ agentConfig: ... }` literal.
 */
export function resolveAgentConfig(
  agent: AgentName,
  request: { agentConfig?: TestRunRequest['agentConfig'] },
  orgAgentModels?: IAgentModelDefaults,
): ResolvedAgentConfig {
  const perAgentOverride = request.agentConfig?.[agent]

  // ── Model chain ──
  // Per-run override is checked first. We treat empty / whitespace-only
  // strings on the request the same as unset — clients sending an empty
  // string from a half-filled form shouldn't surface as "use empty
  // model id" (which would throw at parseModelSpec time). Everything
  // below the per-run tier is delegated to `resolveAgentModelEffective`
  // so the chain logic lives in exactly one place.
  const requestModel = perAgentOverride?.model?.trim()

  let model: string
  let modelSource: ResolvedAgentModelSource
  if (requestModel) {
    model = requestModel
    modelSource = 'per-run'
  } else {
    const effective = resolveAgentModelEffective(agent, orgAgentModels)
    model = effective.model
    modelSource = effective.modelSource
  }

  // ── Temperature chain ──
  // No deprecation-warn step on this chain — the per-agent /
  // `LLM_TEMPERATURE` env names didn't change. `undefined` at every
  // step means "let AI SDK pick the provider's default". Chain order:
  //   per-run → org → AppSettings → <AGENT>_TEMPERATURE → LLM_TEMPERATURE → undefined.
  let temperature: number | undefined
  let temperatureSource: ResolvedAgentTemperatureSource = 'unset'
  if (perAgentOverride && typeof perAgentOverride.temperature === 'number' && Number.isFinite(perAgentOverride.temperature)) {
    temperature = perAgentOverride.temperature
    temperatureSource = 'per-run'
  } else {
    // Everything below the per-run tier — org → AppSettings →
    // `<AGENT>_TEMPERATURE` → `LLM_TEMPERATURE` → unset, plus the refiner's
    // proposer-inherit — lives in one place so the tier order can't drift.
    const effective = resolveAgentTemperatureEffective(agent, orgAgentModels)
    temperature = effective.temperature
    temperatureSource = effective.temperatureSource
  }

  // Fire-and-forget discovery. Any model spec that reaches
  // this function — whether from a per-run override, an env var, or
  // the hardcoded floor — gets a placeholder row in
  // `bi.modelPricing` if one doesn't already exist. The helper
  // de-dups in-process, so calling on every agent resolution adds
  // at most one Mongo round trip per process per unique spec.
  //
  // Floated as a microtask via `void` rather than awaited because
  // `resolveAgentConfig` is synchronous from every call site (it's
  // invoked at the top of agent runner construction where awaiting
  // would mean threading async through the entire agent stack). The
  // helper itself never throws — errors are logged and swallowed —
  // so dropping the promise is safe.
  // Refuse a model built somewhere this deployment does not allow.
  //
  // HERE, and not at each call site, because this function is the single
  // source of truth for every agent's model: all 35 resolution sites route
  // through it, including the scanner, the candidate proposer and every
  // auditor stage, and including the per-run `agentConfig` override tier
  // above. A check at the call sites would be one a new agent could forget;
  // this one it inherits.
  //
  // Synchronous, which is what makes this placement possible at all —
  // `isExcludedOrigin` is a pure lookup over a static map, so nothing needs
  // awaiting in a function whose whole design is that it does not.
  assertModelOriginAllowed(agent, model)
  // Then whether this install can use it at all: a supplier with no key or
  // a rejected key, or a model its supplier no longer lists. Here for the
  // same reason as the origin check: every agent's model passes through.
  assertModelAvailable(agent, model)

  // Discovery fires AFTER the refusal, not before. It used to run
  // fourteen lines earlier, which meant refusing a model still wrote it into
  // the catalog — every refusal grew the list of models the deployment is
  // supposed not to have.
  void ensureModelPriced(model, `resolveAgentConfig:${agent}`)


  return {
    model,
    modelSource,
    temperatureSource,
    ...(temperature !== undefined ? { temperature } : {}),
  }
}

// ── Agent runtime caps ─────────────────────────────────────────────────
//
// Three context/retry caps that drive resent-history token cost, plus the
// per-call time limit. Same cascade philosophy as the model/temperature
// chain above, minus the per-run override tier (these are system-level,
// not per-run): the AppSettings doc (superadmin, via the sync cache) wins
// over the matching env var, which wins over the built-in default. None has
// an org tier. Resolved here — the single place the cascade lives — and
// consumed by `agentRunner` (snapshot window, soft-trim threshold, time
// limit) and `generator` (retry budget).

/** Built-in defaults — the ultimate floor of each cap's cascade. Kept
 * here next to the resolvers so the default and the cascade can't drift. */
export const AGENT_RUNTIME_CAP_DEFAULTS = {
  snapshotWindow: 3,
  contextSoftTrimChars: 70000,
  generatorRetryBudget: 3,
  llmCallSeconds: 180,
} as const

/** Per-cap minimum a value must meet to be honored. The single source of
 * truth for the floors — the PUT validator imports this so the UI, the
 * env tier, and the doc tier all enforce the same minimum (defense in
 * depth: a value that slips past one layer — a hand-written Mongo doc, a
 * fat-fingered env var — is still rejected at read time and falls through
 * to the next tier rather than wedging a run). `contextSoftTrimChars` has
 * a real floor (1000) so trimming can't fire on the first tool result;
 * the retry and snapshot caps bottom out at 1.
 *
 * The time limit is the one exception to "every tier, same floor": 30 is
 * enforced on the saved value only. Under 30 seconds fails healthy calls,
 * and a typo like "3" in the admin page would fail every run. Its env var
 * keeps any positive whole number, because it is set by whoever runs the
 * deploy and the timeout tests rely on one-second values. */
export const AGENT_RUNTIME_CAP_MIN = {
  snapshotWindow: 1,
  contextSoftTrimChars: 1000,
  generatorRetryBudget: 1,
  llmCallSeconds: 30,
} as const

/** Per-cap maximum for a saved value. Only the time limit has one: the hang
 * the timeout was written for sat on one call for about seven minutes, and
 * a limit far above that stops catching it. Shared with the PUT validator. */
export const AGENT_RUNTIME_CAP_MAX = {
  llmCallSeconds: 600,
} as const

/** Parse a positive-integer env var that also meets `floor`; returns null
 * when unset, non-integer, or below the floor (so the cascade falls
 * through to the next tier rather than adopting a garbage value). */
function parseCapEnv(name: string, floor: number): number | null {
  const raw = process.env[name]?.trim()
  if (!raw) return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= floor ? n : null
}

/** A doc-tier value, honored only when it meets the floor (else null →
 * fall through). The doc-tier resolver already drops non-positive
 * integers; this adds the per-cap floor the route validator enforces. */
function docCapAtFloor(value: number | null, floor: number): number | null {
  return value != null && value >= floor ? value : null
}

/** Recent browser snapshots kept un-stubbed in agent history. Cascade:
 * AppSettings doc → `SNAPSHOT_WINDOW` env → built-in 3. */
export function resolveSnapshotWindow(): number {
  const floor = AGENT_RUNTIME_CAP_MIN.snapshotWindow
  return (
    docCapAtFloor(resolveAgentRuntimeCaps().snapshotWindow.value, floor) ??
    parseCapEnv('SNAPSHOT_WINDOW', floor) ??
    AGENT_RUNTIME_CAP_DEFAULTS.snapshotWindow
  )
}

/** Character size at which old non-snapshot tool results start trimming.
 * Cascade: AppSettings doc → `CONTEXT_SOFT_TRIM_CHARS` env → built-in
 * 70000. The 100K `MAX_CONTEXT_CHARS` hard cap stays the backstop. A
 * sub-floor value (< 1000) from either tier is ignored so trimming can't
 * fire on essentially every iteration. */
export function resolveContextSoftTrimChars(): number {
  const floor = AGENT_RUNTIME_CAP_MIN.contextSoftTrimChars
  return (
    docCapAtFloor(resolveAgentRuntimeCaps().contextSoftTrimChars.value, floor) ??
    parseCapEnv('CONTEXT_SOFT_TRIM_CHARS', floor) ??
    AGENT_RUNTIME_CAP_DEFAULTS.contextSoftTrimChars
  )
}

/** Generator silent-done / typecheck retry attempts per test case.
 * Cascade: AppSettings doc → `GENERATOR_RETRY_BUDGET` env → built-in 3. */
export function resolveGeneratorRetryBudget(): number {
  const floor = AGENT_RUNTIME_CAP_MIN.generatorRetryBudget
  return (
    docCapAtFloor(resolveAgentRuntimeCaps().generatorRetryBudget.value, floor) ??
    parseCapEnv('GENERATOR_RETRY_BUDGET', floor) ??
    AGENT_RUNTIME_CAP_DEFAULTS.generatorRetryBudget
  )
}

/** The per-call time limit in effect, with the tier that produced it. */
export interface ResolvedAgentLlmCallSeconds {
  value: number
  source: 'doc' | 'env' | 'builtIn'
}

/** Seconds the agent loop waits for one model call before aborting it.
 * Cascade: AppSettings doc (30–600) → `MAX_AGENT_LLM_CALL_SECONDS` env (any
 * positive whole number; see `AGENT_RUNTIME_CAP_MIN`) → built-in 180.
 *
 * Returns the source as well as the value because the admin page shows
 * both: on installs whose deploy settings pin the env var, the env value is
 * the one in effect, and an empty box marked "built-in" would hide it. The
 * runner calls this on every model call, so a saved value applies from the
 * next call with no restart. */
export function resolveAgentLlmCallSeconds(): ResolvedAgentLlmCallSeconds {
  const saved = resolveAgentRuntimeCaps().llmCallSeconds.value
  if (saved != null && saved >= AGENT_RUNTIME_CAP_MIN.llmCallSeconds && saved <= AGENT_RUNTIME_CAP_MAX.llmCallSeconds) {
    return { value: saved, source: 'doc' }
  }
  const env = parseCapEnv('MAX_AGENT_LLM_CALL_SECONDS', 1)
  if (env != null) return { value: env, source: 'env' }
  return { value: AGENT_RUNTIME_CAP_DEFAULTS.llmCallSeconds, source: 'builtIn' }
}

/** The longest tool reply text, in characters, kept before the rest is cut
 * (`truncateToolResult`). Snapshot sections are never cut by it. Cascade:
 * `MAX_TOOL_RESPONSE` env → built-in 16384. Env only: no Global Admin
 * field yet. */
export function resolveMaxToolResponse(): number {
  return parseCapEnv('MAX_TOOL_RESPONSE', 1000) ?? 16384
}

/** Whether a browser action's reply carries the page's snapshot, read from
 * the file the browser tool links, instead of only the link
 * (`PlaywrightMcpOptions.inlineActionSnapshots`). The generator's snapshot
 * instructions follow it. `INLINE_ACTION_SNAPSHOTS_ENABLED` env, on unless
 * set to `false`. On by default because a measured run on the demo app
 * wrote the same tests in about two thirds of the generator's steps, at
 * about half the cost per test. */
export function resolveInlineActionSnapshots(): boolean {
  return process.env.INLINE_ACTION_SNAPSHOTS_ENABLED?.trim().toLowerCase() !== 'false'
}
