/**
 * Compose-side helpers shared across every agent that fetches its
 * system prompt from `promptRepo.getActive(name)`. Three exports, all of which are the canonical home —
 * agent prompt modules MUST import from here rather than duplicating:
 *
 *   - `interpolate(body, tokens)` — token substitution with strict-
 *     missing + malformed-marker throws.
 *   - `ComposedPrompt` — the return shape every async build function
 *     gives back: composed body + name + version + versionId so the
 *     runner can stamp the agent span for trace ↔ prompt-version joins.
 *   - `composedFrom(active, body)` — the one-line helper that bundles
 *     an `ActivePrompt` from the repo with the agent's fully composed
 *     body (after interpolation + prefixes/suffixes) into a
 *     `ComposedPrompt`. Trivial, but in one place so re-implementing
 *     it per agent doesn't sprawl.
 *
 * The repo's `ActivePrompt` is re-exported here so consumers can
 * import every type and helper they need from one path.
 *
 * `interpolate` design notes:
 *   - The shape is fixed and tiny — `{{word}}` only, no expressions,
 *     no loops, no conditionals. Anything beyond literal substitution
 *     belongs in the agent's compose function, not the prompt body.
 *   - Strict-missing: an unbound token throws. The alternative (silent
 *     leave-as-literal) would let an operator edit out a token name by
 *     accident and the agent would ship `{{setupPageInvocation}}` to
 *     the LLM as a literal string. Loud failure forces the operator
 *     to fix the body OR the agent to add the missing token.
 *   - Unused-token tolerance: tokens passed in but not referenced in
 *     the body are silently ignored. That lets the agent over-supply
 *     the dict without coupling the body's token set to the call site.
 */
import type { Span } from '@opentelemetry/api'
import type { ActivePrompt } from '@server/domain/prompts/promptRepository.js'

export type { ActivePrompt }

/** Identifying triple for one prompt chunk that contributed to a
 * composed body. Subset of `ActivePrompt` — drops `body` because the
 * composer's caller already has the assembled output string and the
 * chunk's individual body isn't needed once it's been mixed in. */
export interface PromptSource {
  name: string
  version: number
  versionId: string | null
}

/** What every agent's async prompt builder returns. Wraps an
 * `ActivePrompt` from the repo and replaces `body` with the FULLY
 * composed string (token interpolation + applicationContext prefix +
 * any agent-specific wrapping).
 *
 * Single-source builders (the common case) leave `additionalSources`
 * undefined — the `name` / `version` / `versionId` fields ARE the
 * source. Callers stamp `prompt.name` / `prompt.version` /
 * `prompt.version.id` on the agent span and that's the full picture.
 *
 * Multi-source builders (e.g. the scanner's retry user prompt, which
 * concatenates `scanner.classify.user` + `scanner.classify_with_search.user`)
 * MUST also populate `additionalSources` with the secondary chunks'
 * metadata. The runner then stamps one prompt event per source — the
 * primary triple plus one event per `additionalSources` entry — so
 * the Phoenix trace records every chunk version that contributed to
 * the composed body. Without this, an operator viewing the trace can
 * only join back to the "primary" chunk and the secondary chunk's
 * version is lost. */
export interface ComposedPrompt extends PromptSource {
  body: string
  /** Secondary chunks whose bodies were concatenated/interpolated
   * into `body` alongside the primary source. Undefined for the
   * single-source common case. */
  additionalSources?: readonly PromptSource[]
}

/** Build a `ComposedPrompt` from the repo's `ActivePrompt` (carries
 * the name + version metadata) plus the agent's fully composed body
 * (after interpolation + any prefixes/suffixes the agent layers in
 * code-side). One-line transform — exists so the agent prompt
 * modules don't each re-implement the field-by-field copy and so any
 * future addition to `ComposedPrompt` (e.g. a span attribute the
 * runner should also stamp) is a single edit, not many.
 *
 * Pass `additionalSources` when the composed body mixed in more than
 * one chunk — see the `ComposedPrompt` doc-comment. */
export function composedFrom(
  active: ActivePrompt,
  body: string,
  additionalSources?: readonly PromptSource[],
): ComposedPrompt {
  const out: ComposedPrompt = {
    body,
    name: active.name,
    version: active.version,
    versionId: active.versionId,
  }
  if (additionalSources && additionalSources.length > 0) out.additionalSources = additionalSources
  return out
}


/** Stamp `prompt.name` / `prompt.version` / `prompt.version.id` on
 * the supplied OTel span (or no-op when the span is absent). Centralises
 * the 4-line attribute-set pattern every prompt-fetching call site
 * needs so a Phoenix trace viewer can answer "which prompt version
 * produced this output?" by reading the span alone.
 *
 * `versionId` is only stamped when non-null — fallback paths (Mongo
 * unavailable, prompt not seeded) leave it null and we don't want a
 * literal "null" attribute on the span polluting trace filters.
 *
 * Two flavours of caller:
 *   - Agent runners: pass the explicit `agentSpan` they opened via
 *     `observability.startAgentSpan(...)`.
 *   - Auditor stages (via `auditor/promptFallback.ts`): pass the
 *     currently-active OTel context span (`trace.getActiveSpan()`),
 *     which is the `agent:auditor` span the orchestrator opens
 *     before calling the stage's batch function.
 *
 * Both paths converge on this primitive — extracted after a sweep
 * found 4 verbatim copies of the same 4-line block. */
export function stampPromptOnSpan(
  span: Span | null | undefined,
  source: Pick<ComposedPrompt, 'name' | 'version' | 'versionId'>,
): void {
  if (!span) return
  span.setAttribute('prompt.name', source.name)
  span.setAttribute('prompt.version', source.version)
  if (source.versionId) {
    span.setAttribute('prompt.version.id', source.versionId)
  }
}

/** Replace every `{{tokenName}}` in `body` with the corresponding
 * value from `tokens`.
 *
 * Two throw conditions, both load-bearing for the strict-missing
 * contract documented above:
 *
 *   - **Missing token**: marker is well-formed (`{{\w+}}`) but the
 *     name isn't in the dict.
 *   - **Malformed marker**: any `{{...}}` whose interior isn't a clean
 *     `[a-zA-Z0-9_]+` — e.g. `{{ name }}` (whitespace), `{{kebab-case}}`,
 *     `{{name.dotted}}`, `{{}}`. Without this check the original
 *     `\{\{(\w+)\}\}` regex would silently leave these literals in the
 *     body so the LLM saw `{{ name }}` as user-visible text — exactly
 *     the failure mode the strict-missing contract was meant to
 *     prevent.
 *
 * Single-pass regex `\{\{([^}]*)\}\}` matches every `{{...}}` block
 * with no `}` inside; the replacer fork decides clean-or-malformed
 * per match. Nested `{{` / `}}` aren't a real prompt-body shape so
 * we don't try to handle them. */
export function interpolate(body: string, tokens: Record<string, string>): string {
  return body.replace(/\{\{([^}]*)\}\}/g, (match, inner: string) => {
    if (!/^\w+$/.test(inner)) {
      throw new Error(
        `promptComposer.interpolate: malformed token marker '${match}' in prompt body — ` +
        `expected {{name}} with [a-zA-Z0-9_] only (no whitespace, no hyphens, no dots). ` +
        `Edit the prompt body via the admin UI to fix the marker, or remove it entirely.`,
      )
    }
    const value = tokens[inner]
    if (value === undefined) {
      throw new Error(
        `promptComposer.interpolate: prompt body references {{${inner}}} but no value was supplied. ` +
        `Either pass '${inner}' in the tokens dict at the call site, or remove the token from the prompt body.`,
      )
    }
    return value
  })
}
