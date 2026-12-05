/**
 * Feature-stability healing bias.
 *
 * The Test Authoring Template carries a `stabilityExpectation`, chosen
 * by the template author via the "Feature Status" radio:
 *
 *   - `established` — the feature already works in production, so a
 *     failing test is assumed brittle. This is the BASELINE: no
 *     directive is composed; the healer's stock prompt already repairs
 *     aggressively. A missing value (legacy templates) is treated the
 *     same way — zero behavior change.
 *   - `volatile` — the feature is new or recently changed, so a
 *     failure may be a genuine product behavior change. A conservative
 *     directive is appended to the healer system prompt, biasing it
 *     toward `done(fixed: false)` when the failure plausibly reflects
 *     intended new behavior.
 *
 * Threaded template -> TestRunRequest -> buildHealerSystemPrompt. Same
 * code-side composition rail as `agentPrompt.ts`: the stable
 * prompt body lives in Mongo, per-run directives are composed here.
 */

import type { StabilityExpectation } from '@server/types/index.js'

export type { StabilityExpectation }

/** Conservative-healing directive for a `volatile` feature. Appended
 * after the healer system-prompt body. Phrasing mirrors the healer's
 * existing decline paths so the model treats it as a real constraint,
 * not decoration. */
const VOLATILE_DIRECTIVE =
  '**Feature stability — heal conservatively.** This test covers a NEW or ' +
  'recently changed feature, so a failure may be a genuine product behavior ' +
  'change rather than a brittle test. Before repairing, weigh that: if the ' +
  'failure plausibly reflects intended new behavior (a renamed label, a ' +
  'reworked flow, a different success surface), prefer `done(fixed: false)` ' +
  'with a `reason` naming the suspected behavior change over an edit that ' +
  'forces the stale assertion to pass. Still apply confident mechanical fixes ' +
  '— hallucinated matchers, and stale selectors with an unambiguous snapshot ' +
  'replacement. Do not paper over a possible regression to keep the run green.'

/** Healer system-prompt directive for the given stability expectation.
 * Returns `''` for `established` / undefined — the healer's baseline
 * (aggressive) behavior, no directive added. Only `volatile` composes
 * a directive. */
export function healerStabilityDirective(
  value: StabilityExpectation | undefined,
): string {
  return value === 'volatile' ? VOLATILE_DIRECTIVE : ''
}
