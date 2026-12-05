/**
 * Close an agent span AND account for how long it was open.
 *
 * **Why this exists.** Those are two separate actions today, done at
 * twelve different sites, and only two of them did the second half — which
 * is why the run drill-down showed the generator at 460s beside a healer,
 * auditor and extractor all reporting `0.0s`. A zero there reads as
 * *instant*, not *not measured*, so the table stated a duration it had
 * never taken.
 *
 * Pairing them in one call is the point: a site cannot do half of it. Any
 * agent span closed through here is timed, including agents added later by
 * someone who never read this file.
 *
 * **Layer note.** This lives in `application/` rather than beside the span
 * helpers because it writes to the run's `TokenTracker`, which is an
 * application concern. `infrastructure/observability/` reports the elapsed
 * time and knows nothing about where it is recorded — the alternative would
 * have infrastructure importing application, inverting the layering.
 */
import type { TokenTracker } from '@server/application/agents/tokenTracker.js'
import type { AgentSpanOutput, StartedSpan } from '@server/infrastructure/observability/provider.js'
import { getProvider } from '@server/infrastructure/observability/index.js'

/**
 * End `started`'s agent span and record its wall time against `agent` in
 * the run's token tracker.
 *
 * `agent` is the tracker key, which must match the key the LLM calls are
 * recorded under — otherwise the duration lands on a row of its own and the
 * table gains a phantom agent instead of a timed one.
 *
 * Best-effort on the recording side only: the span always closes, even if
 * the tracker is absent (unit tests, callers outside a run).
 */
export function endAndRecordAgentSpan(
  started: StartedSpan,
  agent: string,
  result: AgentSpanOutput,
  tokenTracker?: TokenTracker,
): void {
  const elapsedMs = getProvider().endAgentSpan(started.span, result, started.startedAtMs)
  if (tokenTracker && elapsedMs !== undefined) {
    tokenTracker.recordAgentDuration(agent, elapsedMs)
  }
}
