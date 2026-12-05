/**
 * `LlmUsageSink` — the persistence port for the LLM gate.
 *
 * The gate (`callLlm`) lives in `infrastructure/`; the run-level
 * `TokenTracker` lives in `application/`. Passing the tracker into the
 * gate directly would make infrastructure import application — a
 * one-directional-layering violation. So the gate depends on THIS port,
 * which `TokenTracker` implements in the application layer (dependency
 * inversion): the gate persists through the port without knowing what a
 * "run" is.
 *
 * Emit-vs-persist contract: the gate ALWAYS normalizes a call's usage
 * (and emits its span); it PERSISTS only when a sink is injected.
 * In-run callers inject the run's sink (→ `RunMetrics`); out-of-run
 * callers (scanner, proposer) inject one that rolls their spend into
 * `OrgUsage`. A call with no sink is still normalized; it just isn't
 * persisted.
 *
 * Recording is once per usage-bearing provider response:
 * a call that throws before returning usage never reaches `record`.
 * It may reach `recordAbandoned` instead, when the supplier can be asked
 * afterwards what the call cost.
 */
import type { NormalizedUsage } from './usage.js'

/** A call that failed after reaching a supplier that charges it anyway and
 * can be asked about it later. No usage came back, so all we hold
 * is our own id for each request that never got an answer. */
export interface LlmAbandonedCallEntry {
  /** Our ids for the requests that left and never got an error answer, in
   * the order they were sent. Usually one; more when the SDK retried. */
  callIds: string[]
  /** Call-site identifier (the `agent:*` convention), when known. */
  agent?: string
  /** `provider:model` spec. Present only when the caller passed a string
   * model spec, which is also what says which supplier to ask. */
  modelSpec?: string
  /** When the call started, which decides the month its late charge is
   * counted in. Optional for a sink written before it was recorded. */
  startedAt?: Date
  /** When the gate gave up. */
  abandonedAt: Date
}

export interface LlmUsageEntry {
  /** The normalized usage of one completed LLM call. */
  usage: NormalizedUsage
  /** Call-site identifier (the `agent:*` convention), when known. */
  agent?: string
  /** `provider:model` spec, for per-(agent, model) attribution in the
   * rollup. Present only when the caller passed a string model spec. */
  modelSpec?: string
  /** Our own id for the request that answered, and the supplier's own id
   * for the call, when there are any (see `LlmCallResult`). Saved per
   * call for the token count check. */
  callId?: string
  supplierCallId?: string
  /** How long this call took, for callers whose work is NOT bracketed by
   * an agent span. Embedding is the case: it consumes tokens and
   * time like an agent, but has no agent phase to open and close, so
   * without this its row would render `0.0s` — claiming instant.
   *
   * The agent gate deliberately leaves this unset. An agent's wall time
   * is measured at its span, because the generator spends most of its
   * time driving a browser BETWEEN calls; summing call durations would
   * understate it badly and mix two meanings in one column. */
  durationMs?: number
}

export interface LlmUsageSink {
  /** Persist one call's usage. Implementations must not throw — usage
   * accounting is best-effort and must never fail an LLM call. */
  record(entry: LlmUsageEntry): void
  /** Note a call the gate gave up on whose charge can be asked for later.
   * Optional: a sink that cannot follow one up leaves it out. Must not
   * throw, the same as `record`. */
  recordAbandoned?(entry: LlmAbandonedCallEntry): void
}
