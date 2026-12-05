/**
 * Shared per-agent model admin helpers.
 *
 * Two admin write surfaces now persist a per-agent `agentModels` map:
 * the global tier on `AppSettings` (`routes/admin/appSettings.ts`) and
 * the plan/tier tier on `Plan` (`routes/admin/plans.ts`). Both must
 * validate the incoming map the SAME way — shape + a `parseModelSpec`
 * gate so an operator typo (`opnai:gpt-4o`) can't persist, win the
 * cascade, and crash agent runs at parse time. This module owns that
 * validation in one place so the two boundaries cannot drift (the
 * defense-in-depth seam the CLAUDE.md "one builder per domain object"
 * rule is about — here, one validator per write shape).
 *
 * It also owns `ADMIN_TO_RUNTIME` (admin label → runtime agent name)
 * and `buildInheritedAgentDefaults`, which resolves what each agent
 * would run with NO plan/org tier set — i.e. the AppSettings → env →
 * hardcoded floor. The Plan editor shows that as the "inherited system
 * default" on a row left on Inherit, so the operator always sees what
 * an org on the plan actually runs even when the plan pins nothing.
 */
import {
  ADMIN_AGENT_NAMES,
  type AdminAgentName,
  type IAgentModelDefaults,
  type IAgentModelOverride,
} from '@server/db/models/AppSettings.js'
import {
  resolveAgentModelEffective,
  resolveAgentTemperatureEffective,
  type AgentName,
} from '@server/application/agents/resolveAgentConfig.js'
import { parseModelSpec } from '@server/infrastructure/llm/index.js'
import { modelAvailability, unavailableReasonText } from '@server/application/modelVerification/index.js'

/** Admin-key → runtime AgentName for the full-chain resolver call. The
 * only cross-name mapping is `analyzer` (admin / AppSettings) →
 * `extractor` (runtime / env-var prefix) — see the rename history in
 * `resolveAgentConfig.ts`. */
export const ADMIN_TO_RUNTIME: Record<AdminAgentName, AgentName> = {
  planner: 'planner',
  generator: 'generator',
  healer: 'healer',
  analyzer: 'extractor',
  auditor: 'auditor',
  scanner: 'scanner',
  proposer: 'proposer',
  refiner: 'refiner',
  dedupJudge: 'dedupJudge',
}

/** Validate a request-body `agentModels` map. Per-agent, per-field
 * (`provider` / `model` / `temperature`); every populated `model`
 * composes a spec and is run through `parseModelSpec` so a bad provider
 * prefix is rejected at the write boundary rather than at agent-run
 * time. Sparse: an absent or all-empty agent key is dropped so the
 * cascade falls through. Empty strings and out-of-range temperatures
 * are treated as unset. Identical contract to the prior AppSettings-
 * only validator (extracted here for reuse by the Plan editor). */
export function validateAgentModelsInput(
  input: unknown,
): { ok: true; value: IAgentModelDefaults } | { ok: false; error: string } {
  if (input == null) return { ok: true, value: {} }
  if (typeof input !== 'object') return { ok: false, error: 'agentModels must be an object' }
  const src = input as Record<string, unknown>
  const out: IAgentModelDefaults = {}
  for (const agent of ADMIN_AGENT_NAMES) {
    if (!(agent in src)) continue
    const val = src[agent]
    if (val == null) continue
    if (typeof val !== 'object') return { ok: false, error: `agentModels.${agent} must be an object` }
    const v = val as Record<string, unknown>
    const override: IAgentModelOverride = {}
    if (v.provider !== undefined) {
      if (typeof v.provider !== 'string') return { ok: false, error: `agentModels.${agent}.provider must be a string` }
      const trimmed = v.provider.trim()
      if (trimmed) override.provider = trimmed
    }
    if (v.model !== undefined) {
      if (typeof v.model !== 'string') return { ok: false, error: `agentModels.${agent}.model must be a string` }
      const trimmed = v.model.trim()
      if (trimmed) override.model = trimmed
    }
    // Temperature: optional, must be a finite number in [0, 2]. NaN /
    // Infinity / out-of-range get rejected here so operator typos can't
    // silently break agent runs. `undefined` / `null` clears the field
    // and falls through (handled by omitting it).
    if (v.temperature !== undefined && v.temperature !== null) {
      if (typeof v.temperature !== 'number' || !Number.isFinite(v.temperature)) {
        return { ok: false, error: `agentModels.${agent}.temperature must be a finite number in [0, 2]` }
      }
      if (v.temperature < 0 || v.temperature > 2) {
        return { ok: false, error: `agentModels.${agent}.temperature must be in [0, 2] (got ${v.temperature})` }
      }
      override.temperature = v.temperature
    }
    // Only persist when at least one field is populated; otherwise leave
    // the agent key absent so the cascade falls through.
    if (override.provider || override.model || override.temperature !== undefined) {
      if (override.model) {
        const spec = override.provider
          ? `${override.provider}:${override.model}`
          : override.model
        try {
          parseModelSpec(spec)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return {
            ok: false,
            error: `agentModels.${agent}: invalid model spec '${spec}' — ${msg}`,
          }
        }
        // The same rule the picker and the run check use, so a model the
        // screen would not offer cannot be saved by calling the API.
        const availability = modelAvailability(spec)
        if (!availability.available) {
          return {
            ok: false,
            error:
              `The ${agent}'s model, ${spec}, isn't available on this install. ` +
              `${unavailableReasonText(availability.reason, availability.supplier)} ` +
              'Pick another model. Nothing was saved.',
          }
        }
      }
      out[agent] = override
    }
  }
  return { ok: true, value: out }
}

/** Per-agent inherited default: what each agent resolves to with NO
 * plan/org tier set (the AppSettings → env → hardcoded floor). Drives
 * the Plan editor's muted "system default — <spec>" line on rows left
 * on Inherit.
 *
 * Uses `resolveAgentModelEffective` (the AppSettings-and-below chain
 * walk) rather than the full `resolveAgentConfig` ON PURPOSE: the full
 * resolver fires the `ensureModelPriced` discovery side effect, which
 * would turn this read-only GET into a background Mongo write whenever
 * the plans page opens. The effective-only
 * helper has no such side effect. No `orgAgentModels` is passed, so
 * plan/org tiers are excluded — exactly the floor we want to show. */
export interface InheritedAgentDefault {
  model: string
  temperature: number | null
}

export function buildInheritedAgentDefaults(): Record<AdminAgentName, InheritedAgentDefault> {
  const out = {} as Record<AdminAgentName, InheritedAgentDefault>
  for (const agent of ADMIN_AGENT_NAMES) {
    const runtime = ADMIN_TO_RUNTIME[agent]
    // Both fields use the EFFECTIVE chain (AppSettings → env → floor, plus
    // the refiner's proposer-inherit) so the Plan editor's "inherited
    // default" matches what the agent actually runs — including a refiner
    // that inherits a proposer temperature set only via env. The model
    // already did this; the temperature previously read
    // only the AppSettings doc, so an env-set temperature showed as unset.
    const { model } = resolveAgentModelEffective(runtime)
    const { temperature } = resolveAgentTemperatureEffective(runtime)
    out[agent] = { model, temperature: temperature ?? null }
  }
  return out
}
