/**
 * Per-run model overrides for `POST /api/runs`.
 *
 * Eval-harness prereq. Callers pass an optional `modelOverrides` object
 * at the request-body root to override the model used by individual
 * agents for a single run, without touching server env vars. The
 * eval harness sets these per-cell to A/B model variants.
 *
 * Shape: `{ planner?, generator?, healer?, auditor? }` where each
 * value is a model identifier string (`provider:model` or bare
 * `model` — same format the env vars accept).
 *
 * Relationship to existing `request.agentConfig`:
 *   - `agentConfig` is the rich internal shape — per-agent
 *     `{ model?, temperature? }` for all six agents (planner,
 *     generator, healer, extractor, scanner, auditor).
 *   - `modelOverrides` is the narrower wire shape the eval harness
 *     needs — four agents, model-only.
 *   - The route merges `modelOverrides` into `request.agentConfig`
 *     before calling the orchestrator, so the existing per-call
 *     `resolveAgentConfig(agent, request)` chain picks them up
 *     unchanged. The whole `agentConfig` plumbing (orchestrator → planner /
 *     generator / healer / scanner / auditor) keeps working without
 *     modification.
 *
 * Resolution precedence (already enforced by `resolveAgentConfig`):
 *   1. `modelOverrides.<agent>` (merged into `agentConfig.<agent>.model`)
 *   2. `<AGENT>_MODEL` env var
 *   3. `DEFAULT_MODEL` env var
 *   4. `OPENAI_MODEL` env var (deprecated, warn-once)
 *   5. Hardcoded `'gpt-5.4-mini'` floor
 *
 * Authorization:
 *   `modelOverrides` is a powerful knob — it lets a caller swap the
 *   model used to plan / generate / heal / audit tests, which has cost
 *   and quality implications. `isModelOverridesAllowed` gates it: only
 *   api-token-authed requests (the eval harness PAT, an operator
 *   operator token) or superadmin sessions may use it; regular UI
 *   sessions get a 403. The temporary `ALLOW_RUN_MODEL_OVERRIDES` env
 *   flag that once gated it is retired.
 */

import type { TestRunRequest } from '@server/types/index.js'

/** Agents that the eval harness wants to override per-cell. The
 * existing `agentConfig` shape supports six agents; this narrows the
 * wire surface to these four because they're what the eval cells
 * vary. `extractor` and `scanner` stay env-driven for now — extend
 * this list (and the type union below) if a future ask requires it. */
export const MODEL_OVERRIDE_AGENTS = ['planner', 'generator', 'healer', 'auditor'] as const

export type ModelOverrideAgent = (typeof MODEL_OVERRIDE_AGENTS)[number]

/** Wire shape accepted at the `POST /api/runs` body root. Every field
 * is optional independently — a caller can override just the planner
 * and let the other three fall through to env. */
export interface ModelOverrides {
  planner?: string
  generator?: string
  healer?: string
  auditor?: string
}

/** Maximum length of a model identifier string. Defensive — real model
 * IDs are well under 100 chars; this is a sanity floor against a
 * caller pasting a URL or a JSON blob into the field. */
const MAX_MODEL_ID_LENGTH = 256

/**
 * Validate a `modelOverrides` value from the request body.
 *
 * Rules (string format check — actual model existence is verified
 * downstream when the agent constructs its provider client):
 *   - Must be a plain object (or `null`/`undefined`, meaning "no
 *     overrides" — returns `{ ok: true, value: undefined }`).
 *   - Allowed keys: `planner`, `generator`, `healer`, `auditor`.
 *     Unknown keys are rejected — silently dropping them would mask
 *     typos like `auditer` that the caller meant to use.
 *   - Each present value must be a non-empty trimmed string,
 *     ≤ `MAX_MODEL_ID_LENGTH` chars, no whitespace inside (model IDs
 *     never contain spaces), no control characters / newlines.
 *
 * Returns a discriminated union so the route layer can branch on
 * `ok` without try/catch — validation errors are not exceptional,
 * they're a 400 response.
 */
export type ValidateResult =
  | { ok: true; value: ModelOverrides | undefined }
  | { ok: false; error: string }

export function validateModelOverrides(input: unknown): ValidateResult {
  if (input === undefined || input === null) {
    return { ok: true, value: undefined }
  }

  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'modelOverrides must be an object' }
  }

  const allowedKeys = new Set<string>(MODEL_OVERRIDE_AGENTS)
  const out: ModelOverrides = {}

  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!allowedKeys.has(key)) {
      return {
        ok: false,
        error: `modelOverrides has unknown agent '${key}'. Allowed: ${MODEL_OVERRIDE_AGENTS.join(', ')}`,
      }
    }
    if (raw === undefined) continue // explicit undefined treated as absent
    if (typeof raw !== 'string') {
      return { ok: false, error: `modelOverrides.${key} must be a string (got ${typeof raw})` }
    }
    // Reject control characters anywhere in the raw value — including the
    // edges, which a later `.trim()` would silently strip. Real model IDs
    // (`openai:gpt-4o`, `anthropic:claude-3-5-haiku-20241022`) never contain
    // newlines or control chars, so trim-then-accept would mask
    // `'openai:gpt-4o\n'` from a corrupted source.
    if (/[\x00-\x1f\x7f]/.test(raw)) {
      return {
        ok: false,
        error: `modelOverrides.${key} contains control characters`,
      }
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      return { ok: false, error: `modelOverrides.${key} must be a non-empty string` }
    }
    if (trimmed.length > MAX_MODEL_ID_LENGTH) {
      return {
        ok: false,
        error: `modelOverrides.${key} exceeds maximum length of ${MAX_MODEL_ID_LENGTH} characters`,
      }
    }
    // Reject internal whitespace (spaces, tabs) in the trimmed value. Real
    // model IDs are single tokens — never contain spaces.
    if (/\s/.test(trimmed)) {
      return {
        ok: false,
        error: `modelOverrides.${key} contains internal whitespace`,
      }
    }
    out[key as ModelOverrideAgent] = trimmed
  }

  // If the caller sent `{}` (no agents set), treat as no overrides so
  // downstream code can short-circuit cleanly. Returning `undefined`
  // signals the route layer to skip the auth gate entirely — there's
  // nothing to override, no privilege escalation possible, so gating
  // an empty object is meaningless. A caller that actually wants the
  // override surface must include at least one agent key.
  if (Object.keys(out).length === 0) {
    return { ok: true, value: undefined }
  }

  return { ok: true, value: out }
}

/**
 * Decide whether the current request is allowed to use
 * `modelOverrides` — swapping the model used to plan / generate / heal /
 * audit a run, a powerful knob with cost + quality implications.
 *
 * The real predicates the original scaffolding anticipated, now that
 * both have landed:
 *   - **API-token auth.** Any api-key-authed request — the eval
 *     harness's workspace PAT, and (on the operator route) an operator
 *     CLI's operator token. `req._apiKeyId` is set by `resolveSession`
 *     for Bearer / x-api-key auth.
 *   - **Superadmin.** A superadmin session.
 *
 * Regular interactive UI sessions get a 403. This retires the temporary
 * `ALLOW_RUN_MODEL_OVERRIDES` env flag (deleted; removed from
 * `.env.example`).
 *
 * Note: the operator-tier `POST /api/admin/runs` route does NOT call
 * this — `requireOperatorCapability` is the authorization there, so by
 * the time the handler runs the override is already allowed.
 */
export function isModelOverridesAllowed(req: {
  _apiKeyId?: string
  user?: { isSuperadmin?: boolean }
}): boolean {
  // API-token auth — any api-key-authed request.
  if (req._apiKeyId) return true
  // Superadmin session.
  if (req.user?.isSuperadmin === true) return true
  return false
}

/**
 * Merge `modelOverrides` into a `TestRunRequest.agentConfig` so the
 * existing `resolveAgentConfig(agent, request)` chain picks them up
 * without further plumbing.
 *
 * Behavior:
 *   - If `overrides` is undefined / empty, returns `existing` unchanged
 *     (including `undefined`). Preserves backward compat — runs that
 *     don't send `modelOverrides` keep their previous `agentConfig`
 *     intact, and runs that send neither stay free of an empty
 *     `agentConfig: {}` object.
 *   - When merging, `modelOverrides.<agent>` overwrites
 *     `existing.<agent>.model` but preserves `existing.<agent>.temperature`.
 *     A caller that sends both `modelOverrides.planner` and
 *     `request.agentConfig.planner.temperature` gets the merged
 *     `{ model: <from modelOverrides>, temperature: <from agentConfig> }`.
 *     This matches the principle that `modelOverrides` is a narrower,
 *     model-only surface layered over the richer `agentConfig`.
 *   - Other agents in `existing.agentConfig` (extractor, scanner, or
 *     any not present in `MODEL_OVERRIDE_AGENTS`) pass through
 *     unchanged.
 */
export function mergeIntoAgentConfig(
  existing: TestRunRequest['agentConfig'] | undefined,
  overrides: ModelOverrides | undefined,
): TestRunRequest['agentConfig'] | undefined {
  if (!overrides || Object.keys(overrides).length === 0) {
    return existing
  }

  const merged: NonNullable<TestRunRequest['agentConfig']> = { ...(existing ?? {}) }

  for (const agent of MODEL_OVERRIDE_AGENTS) {
    const model = overrides[agent]
    if (model === undefined) continue
    const prev = merged[agent]
    merged[agent] = { ...(prev ?? {}), model }
  }

  return merged
}
