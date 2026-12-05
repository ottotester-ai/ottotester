/**
 * targets — the canonical set of model targets the verification sweep
 * checks.
 *
 * Two flavors:
 *   - **Agent LLMs** — one per `AdminAgentName` (planner, generator,
 *     healer, analyzer, auditor, scanner, proposer). Resolution goes
 *     through `resolveAgentConfig`, which already implements the
 *     per-run → app-settings → per-agent env → default env cascade.
 *     We read the resolved spec here so the catalog reflects whichever
 *     tier currently wins.
 *
 *   - **Embedding model** — the single embed target whose resolution
 *     chain lives in `infrastructure/embed`. Distinct shape: includes
 *     `expectedDimensions` so the verifier can compare the embed
 *     response's vector length and flag the dim-mismatch error class.
 *
 * Each entry exposes:
 *   - `targetId` — stable key used by the persistence layer and the UI.
 *   - `displayName` — operator-readable label.
 *   - `provider` / `model` — resolved at call time (so admin doc edits
 *     show up in the next check without a restart).
 *   - `apiKeyEnvChain` / `baseUrlEnvChain` — the env-var fallback chain
 *     the error-to-fix-message mapper names when an auth/network error
 *     fires. Captured here so the catalog and the fix-message map both
 *     read the same source.
 *
 * Why a single function returning the full list (instead of one
 * function per target): the catalog page renders every target as a
 * row, and the scheduled sweep iterates every target. One snapshot
 * call serves both. Re-resolution per call (rather than caching) is
 * intentional — operator edits to AppSettings should appear on the
 * next snapshot.
 */
import {
  ADMIN_AGENT_NAMES,
  type AdminAgentName,
} from '@server/db/models/AppSettings.js'
import {
  resolveAgentModelEffective,
  type AgentName as RuntimeAgentName,
  type ResolvedAgentModelSource,
} from '@server/application/agents/resolveAgentConfig.js'
import {
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  resolveEmbeddingSupplier,
  resolveEmbeddingModelSpec,
  usingBundledModel,
  EMBEDDING_API_KEY_NAMES,
  EMBEDDING_BASE_URL_NAMES,
} from '@server/infrastructure/embed/index.js'
import { parseModelSpec } from '@server/infrastructure/llm/index.js'
import { apiKeyNames, baseUrlNames } from '@server/infrastructure/llm/supplierSettings.js'
import {
  knownSuppliers,
  embeddingReadsBaseUrl,
  type SupplierId,
} from '@server/infrastructure/llm/modelClients.js'
import { resolveApiKeyPreview } from './maskApiKey.js'

/** Plain-language label shown in the catalog for each agent. Capitalized
 * to read naturally; the runtime identifiers stay lower-case. The
 * analyzer label uses the same plain word ("Analyzer") instead of the
 * legacy env-var prefix `EXTRACTOR` — operators see the admin label,
 * not the env-var name. */
const AGENT_DISPLAY_NAMES: Record<AdminAgentName, string> = {
  planner: 'Planner',
  generator: 'Generator',
  healer: 'Healer',
  analyzer: 'Analyzer',
  auditor: 'Auditor',
  scanner: 'Scanner',
  proposer: 'Candidate proposer',
  refiner: 'Candidate refiner',
  dedupJudge: 'Deduper',
}

/** Mapping from agent name to its env-var prefix. Mirrors the resolver's
 * `AGENT_ENV_PREFIX` table (which is module-private over there) — keeping
 * the table here too is the price of presenting the resolution chain
 * cleanly to the UI without exposing the resolver's internals. If a new
 * agent is added, both this table and the resolver's must be updated. */
const AGENT_ENV_PREFIX: Record<AdminAgentName, string> = {
  planner: 'PLANNER',
  generator: 'GENERATOR',
  healer: 'HEALER',
  analyzer: 'EXTRACTOR',
  auditor: 'AUDITOR',
  scanner: 'SCANNER',
  proposer: 'CANDIDATE_PROPOSER',
  refiner: 'REFINER',
  dedupJudge: 'DEDUP_JUDGE',
}

/** Provider-level API-key env vars by AI-SDK provider. Used to name the
 * env var an operator should check when an auth error fires against a
 * given target. The agent resolver gives us `provider`; we look the env
 * var up here. Embedding has its own chain (it uses the embed
 * infrastructure module's resolution order). */
/**
 * Which settings name a supplier's key and address, derived rather than
 * listed.
 *
 * These were two hand-maintained tables, a third and fourth copy of the
 * supplier list. `supplierSettings` derives both names from the supplier
 * id, so a new supplier appears on this screen with no edit here, and the
 * screen can never name a setting the call does not read.
 *
 * Both the current name and any superseded ones are shown, so an operator
 * mid-migration sees the variable they actually set.
 */
function settingsChainFor(
  provider: string,
  which: 'apiKey' | 'baseUrl',
): readonly string[] {
  if (!(knownSuppliers() as readonly string[]).includes(provider)) return []
  const names = which === 'apiKey'
    ? apiKeyNames(provider as SupplierId)
    : baseUrlNames(provider as SupplierId)
  return [names.canonical, ...names.legacy]
}

/** Embedding-side env chains. Mirrors the resolution order documented
 * in `infrastructure/embed/index.ts`. Listed most-specific to
 * least-specific so the fix-message map can name the canonical name
 * first ("Check DEFAULT_EMBEDDING_API_KEY") with the legacy fallback
 * mentioned only when set. */
/** The embedding-only names, current then superseded, imported from the
 * module that reads them so the screen and the call cannot list different
 * ones. They were spelled out again here, which is how a screen
 * ends up naming a setting nothing reads. */
const EMBEDDING_ONLY_API_KEY_NAMES = [
  EMBEDDING_API_KEY_NAMES.canonical,
  ...EMBEDDING_API_KEY_NAMES.legacy,
] as const

const EMBEDDING_ONLY_BASE_URL_NAMES = [
  EMBEDDING_BASE_URL_NAMES.canonical,
  ...EMBEDDING_BASE_URL_NAMES.legacy,
] as const


/** The settings an embedding call to this supplier actually reads: the
 * embedding-specific names, then that supplier's own key. Derived, so the
 * screen and the call cannot disagree, and no supplier is named. */
function embeddingApiKeyChainFor(supplier: string, bundled: boolean): readonly string[] {
  // The bundled local model reads only the embedding-specific keys and
  // otherwise a built-in placeholder; it never reads the supplier's own key.
  // Listing the supplier chain would name a key the local call never uses.
  if (bundled) return [...EMBEDDING_ONLY_API_KEY_NAMES]
  return [...EMBEDDING_ONLY_API_KEY_NAMES, ...settingsChainFor(supplier, 'apiKey')]
}

/** The address chain, which is empty for a supplier whose embedding calls
 * do not fall back to its own address. Showing three names the call will
 * never read would send an operator to check the wrong thing. */
function embeddingBaseUrlChainFor(supplier: string, bundled: boolean): readonly string[] {
  // Same for the bundled model: it uses the local container's address unless
  // an embedding-specific one overrides it, so only those names apply.
  if (bundled) return [...EMBEDDING_ONLY_BASE_URL_NAMES]
  const readsOne = (knownSuppliers() as readonly string[]).includes(supplier)
    && embeddingReadsBaseUrl(supplier as SupplierId)
  if (!readsOne) return []
  return [...EMBEDDING_ONLY_BASE_URL_NAMES, ...settingsChainFor(supplier, 'baseUrl')]
}

/** A verification target. Either an agent LLM or the embedding model.
 * Discriminator is `kind`. */
export type VerificationTarget = AgentTarget | EmbeddingTarget

export interface AgentTarget {
  kind: 'agent'
  targetId: string
  displayName: string
  agentName: AdminAgentName
  provider: string
  model: string
  modelSpec: string
  /** Env-var fallback chain for the API key. Used by the fix-message
   * mapper to tell the operator which env var to look at. */
  apiKeyEnvChain: readonly string[]
  /** Masked preview of the resolved API key (first/last few chars), or
   * `null` when no key in the chain is set. Lets an operator confirm
   * which key is configured without exposing the secret. */
  apiKeyPreview: string | null
  /** The env var the preview was actually read from (first set entry in
   * `apiKeyEnvChain`), or `null` when none is set. The UI shows this
   * next to the preview so a fallback var isn't misattributed. */
  apiKeyEnvUsed: string | null
  /** Env-var name (chain) for the base URL. */
  baseUrlEnvChain: readonly string[]
  /** The env-var name the operator would set to override THIS agent's
   * model (e.g. `PLANNER_MODEL`). Surfaced to the catalog as the
   * "model env" fallback chain. */
  modelEnvChain: readonly string[]
  /** Where the model came from. A model picked on the Assignments page
   * (`app-settings`) gets a fix message that sends the admin back there,
   * not to a settings-file line they never set. An inheriting agent
   * carries its parent's source, since that is where its model is set. */
  modelSource: ResolvedAgentModelSource
}

export interface EmbeddingTarget {
  kind: 'embedding'
  targetId: 'embedding'
  displayName: string
  /** The supplier that will serve this embed. Widened from the literal
   * `'openai'`: it was pinned to one supplier's name
   * while the call path could already choose another, so the screen could
   * disagree with what ran. */
  provider: string
  model: string
  modelSpec: string
  /** True when this is the local bundled model served on the machine. It
   * needs no key or supplier address (the call uses a placeholder key and
   * the local container's URL), so the screen shows "served locally" rather
   * than a supplier key, and a missing key does not make the row untrusted. */
  servedLocally: boolean
  /** Vector length the embed configuration expects. The verifier
   * compares the embed call's actual response length and flags the
   * dim-mismatch class on disagreement. */
  expectedDimensions: number
  apiKeyEnvChain: readonly string[]
  /** Masked preview of the resolved embedding API key, or `null` when
   * unset. See AgentTarget.apiKeyPreview. */
  apiKeyPreview: string | null
  /** The env var the embedding preview was read from, or `null`. See
   * AgentTarget.apiKeyEnvUsed. */
  apiKeyEnvUsed: string | null
  baseUrlEnvChain: readonly string[]
  modelEnvChain: readonly string[]
}

/** Build the list of verification targets from the current resolved
 * configuration. Re-read on every call so admin doc edits + env-var
 * changes between checks are reflected. */
export function listVerificationTargets(): VerificationTarget[] {
  const out: VerificationTarget[] = ADMIN_AGENT_NAMES.map((agent) =>
    agentTarget(agent, resolveAgentModelEffective(runtimeAgentFor(agent))),
  )
  out.push(embeddingTarget())
  return out
}

/** resolveAgentModelEffective takes the RUNTIME agent name; for the admin
 * label `analyzer` the runtime name is `extractor` (the env var prefix that
 * backs it). The mapping is otherwise identity. */
function runtimeAgentFor(agent: AdminAgentName): RuntimeAgentName {
  return agent === 'analyzer' ? 'extractor' : agent
}

/**
 * The check target for an agent on a model that is not saved yet:
 * the given model, picked on the Assignments page, or, with `null`, the
 * default the agent would fall back to without a model of its own. Built by
 * the same `agentTarget` as the saved targets, so a check before saving and
 * the check after it name the same key, supplier and fix message.
 */
export function candidateAgentTarget(agent: AdminAgentName, modelSpec: string | null): AgentTarget {
  const resolved =
    modelSpec === null
      ? resolveAgentModelEffective(runtimeAgentFor(agent), undefined, { skipOwnSetting: true })
      : { model: modelSpec, modelSource: 'app-settings' as const }
  return agentTarget(agent, resolved)
}

/** One agent's check target, for whichever model it resolves to. */
function agentTarget(
  agent: AdminAgentName,
  resolved: { model: string; modelSource: ResolvedAgentModelSource },
): AgentTarget {
  let provider: string
  let model: string
  try {
    const parsed = parseModelSpec(resolved.model)
    provider = parsed.provider
    model = parsed.model
  } catch {
    // If the resolved spec is malformed, surface it as a bare model
    // id under an "unknown" provider — the verifier will still try
    // (it will fail with an unknown error class, which is correct).
    provider = 'unknown'
    model = resolved.model
  }
  const apiKeyEnvChain = settingsChainFor(provider, 'apiKey')
  const apiKey = resolveApiKeyPreview(apiKeyEnvChain)
  return {
    kind: 'agent',
    targetId: `agent:${agent}`,
    displayName: AGENT_DISPLAY_NAMES[agent],
    agentName: agent,
    provider,
    model,
    modelSpec: resolved.model,
    apiKeyEnvChain,
    apiKeyPreview: apiKey.preview,
    apiKeyEnvUsed: apiKey.envVar,
    baseUrlEnvChain: settingsChainFor(provider, 'baseUrl'),
    // The refiner inherits the proposer's model and the
    // Deduper inherits the planner's when their own `<AGENT>_MODEL` is unset,
    // so their fix-message chains name the parent's env var too — otherwise an
    // operator whose agent is inheriting a broken parent model is pointed at
    // the wrong knob.
    modelEnvChain:
      agent === 'refiner'
        ? ['REFINER_MODEL', `${AGENT_ENV_PREFIX.proposer}_MODEL`, 'DEFAULT_MODEL']
        : agent === 'dedupJudge'
          ? ['DEDUP_JUDGE_MODEL', `${AGENT_ENV_PREFIX.planner}_MODEL`, 'DEFAULT_MODEL']
          : [`${AGENT_ENV_PREFIX[agent]}_MODEL`, 'DEFAULT_MODEL'],
    modelSource: resolved.modelSource,
  }
}

/** The embedding model's check target. */
function embeddingTarget(): EmbeddingTarget {
  const embedModel = resolveEmbeddingModel()
  const embedDims = resolveEmbeddingDimensions()
  // The supplier that will actually serve the embed, and the settings it
  // will actually read. This used to say `openai` and list the direct
  // settings whatever the call path did, so a deployment holding one
  // aggregator key, which is a supported shape, saw a
  // screen naming a supplier it was not using and settings it was not
  // reading. The screen now asks the same resolver the embed call does.
  const embedSupplier = resolveEmbeddingSupplier()
  // Whether the local bundled model is what will serve embeddings. When it is,
  // the call uses a placeholder key and the local container URL, not the
  // supplier's key or address, so the screen must reflect that rather than a
  // key the local server never sees.
  const embedLocal = usingBundledModel()
  const embedKeyChain = embeddingApiKeyChainFor(embedSupplier, embedLocal)
  const embedApiKey = resolveApiKeyPreview(embedKeyChain)
  return {
    kind: 'embedding',
    targetId: 'embedding',
    displayName: 'Embedding model',
    provider: embedSupplier,
    model: embedModel,
    modelSpec: resolveEmbeddingModelSpec(),
    servedLocally: embedLocal,
    expectedDimensions: embedDims,
    apiKeyEnvChain: embedKeyChain,
    apiKeyPreview: embedApiKey.preview,
    apiKeyEnvUsed: embedApiKey.envVar,
    baseUrlEnvChain: embeddingBaseUrlChainFor(embedSupplier, embedLocal),
    modelEnvChain: ['EMBEDDING_MODEL', 'HINT_EMBEDDING_MODEL'],
  }
}

/** Find a single target by id. Returns `undefined` when the id is
 * unknown. Used by the per-row "Check now" route. */
export function findVerificationTarget(targetId: string): VerificationTarget | undefined {
  return listVerificationTargets().find((t) => t.targetId === targetId)
}
