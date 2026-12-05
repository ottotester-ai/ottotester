/**
 * Auditor env-var parsing.
 *
 * This module once owned three knobs: `AUDITOR_ENABLED`,
 * `AUDITOR_MODEL`, and `AUDITOR_TEMPERATURE`. The model +
 * temperature resolution has since moved to the shared
 * `application/agents/resolveAgentConfig.ts` so every configurable
 * agent flows through one chain — `AUDITOR_MODEL` and
 * `AUDITOR_TEMPERATURE` are now consumed there alongside
 * `PLANNER_MODEL`, `GENERATOR_TEMPERATURE`, etc. This module retains
 * only `parseAuditorEnabled`, which is a separate concern (gate the
 * auditor entirely vs. tune its model) and has its own asymmetric
 * default that doesn't fit the model-resolution chain.
 *
 * Read-on-call discipline: lazy at call time (not at module load) to
 * match the env-read pattern in `infrastructure/llm/index.ts` — tests
 * override `process.env` per suite and expect the runtime to pick that
 * up on every call.
 *
 *   - `AUDITOR_ENABLED` — permissive boolean with an asymmetric
 *     default. Unset → enabled (the auditor is intended to be
 *     always-on). `'true'` / `'1'` (case-insensitive, whitespace-
 *     trimmed) → enabled. Anything else — empty string, `'false'`,
 *     `'0'`, `'yes'`, typos, etc. → disabled. The asymmetric default
 *     (unset = enabled, malformed = disabled) is the typo-friendly
 *     fail mode: an accidentally-renamed env var leaves the pipeline
 *     running with the auditor off and an obvious symptom rather than
 *     silently re-enabling against the operator's intent.
 */

/** Parse `AUDITOR_ENABLED`. Three rules:
 *
 *   - Unset (`undefined`) → enabled. This is the "always-on by
 *     default" contract from the issue's Phase 1 design.
 *   - `'true'` or `'1'` (case-insensitive, whitespace-trimmed) →
 *     enabled.
 *   - Anything else (empty string, `'false'`, `'0'`, `'yes'`, `'foo'`)
 *     → disabled.
 *
 * The asymmetric default (unset → enabled, malformed → disabled) is
 * deliberate: a typo like `AUDITOR_ENABLE=true` should leave the
 * pipeline running with the auditor disabled and an obvious "I asked
 * for it but didn't get it" symptom, not silently default to on and
 * paper over the misconfiguration. */
export function parseAuditorEnabled(raw: string | undefined): boolean {
  if (raw === undefined) return true
  const trimmed = raw.trim().toLowerCase()
  return trimmed === 'true' || trimmed === '1'
}
