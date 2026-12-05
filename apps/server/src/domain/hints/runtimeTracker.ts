/**
 * HintRuntimeTracker — small stateful class that lives on `AgentContext`
 * and accumulates per-run hint-extraction state across phases.
 *
 * Owns two things and nothing else:
 *   1. A dedup `Set<string>` of error fingerprints, so the same failure
 *      reported by multiple phases (or multiple iterations of the same
 *      phase) only enters the queue once.
 *   2. A pending-failures queue (`FailureItem[]`) that the orchestrator
 *      drains at end of pipeline and feeds to `HintExtractor.extractFromFailures`.
 *
 * Stateless extraction (the LLM-call discipline) lives in `HintExtractor`.
 * Runtime state (this dedup set + queue) lives here. The split keeps the
 * extractor testable as a pure function and the tracker testable as a
 * small state machine. See ADR-0007 for the boundary.
 *
 * Lifecycle: constructed once per run by the orchestrator and threaded
 * to every phase via `ctx.hintTracker`. Phases call `recordFailure(...)`
 * on hard failures; the orchestrator calls `drainPending()` once at the
 * end to retrieve everything queued so far.
 */
import type { Phase } from './types.js'
import { fingerprint } from './deduplicator.js'
import type { FailureArtifacts, FailureScreenshot } from '@server/infrastructure/playwright/failureGrounding.js'
import type { TraceAction } from '@server/infrastructure/playwright/traceNeighborhood.js'
import type { NetworkLog } from '@server/infrastructure/playwright/networkLog.js'
import type { ConsoleLog } from '@server/infrastructure/playwright/consoleLog.js'
import type { SiblingSummary } from './siblingCorrelation.js'

/** A single failure observation queued for end-of-pipeline extraction.
 * Phase tells the extractor which kind of failure this was so it can
 * weigh the prompt and downstream `source` correctly. The extractor
 * also gets `testName` so the analyzer's `sourceTest` field on the
 * resulting hint candidate has a real label, not a placeholder.
 *
 * `pageSnapshot` and `testSource` are grounding fields populated by
 * the orchestrator (or generator) at drain time via
 * `loadFailureGrounding` — they're absent when the failure occurs
 * before there's anything to load (e.g. generator-phase failures
 * where the script doesn't yet exist) or when the artifacts can't be
 * located on disk. The analyzer prompt renders them when present;
 * absence falls back to the legacy error-only prompt.
 *
 * `screenshot` and `traceNeighborhood` are additional grounding
 * fields populated by the SAME `loadFailureGrounding` +
 * `loadTraceNeighborhood` calls the snapshot/source fields go
 * through. Same per-piece kill switches govern population; the
 * analyzer prompt renders each independently when present.
 *
 * `siblings` is populated by the extractor (NOT the loader path) at
 * extraction time after the runtime tracker drains its full batch —
 * see {@link import('./siblingCorrelation').computeSiblings}. Carrying
 * it on `FailureItem` (vs constructing it inline in the extractor)
 * keeps the threading uniform with the other optional grounding
 * fields and lets mid-run + end-of-pipeline call sites compute it
 * the same way. */
export interface FailureItem {
  phase: Phase
  error: string
  context?: string
  testName?: string
  file?: string
  /** The failing copy's own evidence, for a test that ran in more than one
   * copy of a chain (ADR 0041), so its grounding is read from that copy
   * alone rather than found by the name its other copies share. */
  artifacts?: FailureArtifacts
  pageSnapshot?: string
  testSource?: string
  screenshot?: FailureScreenshot
  traceNeighborhood?: TraceAction[]
  /** Compact DevTools-style network-log slice. Populated by
   * `loadFailureGrounding` from the SAME trace zip the
   * `traceNeighborhood` field is read from. Carries the structured
   * row data (method, url, status, duration, relative-ms, pending)
   * plus an `isGap` flag for "no requests in the W-second window
   * before failure". Surfaced whenever the loader returned either
   * non-empty entries OR `isGap: true` — the gap one-liner is a
   * meaningful signal on its own (the page went quiet right before
   * the failure), so the field is kept rather than collapsed to
   * undefined in that case. Absent only when the kill switch is
   * off, the trace is missing, no failure anchor can be located,
   * OR the loader returned a result with both empty entries and
   * `isGap: false` (genuinely no signal to surface). */
  networkLog?: NetworkLog
  /** Compact console-log slice for this failure. Populated by
   * `loadFailureGrounding` from the SAME
   * trace.trace stream the `traceNeighborhood` field is read from —
   * the events live on the main JSONL alongside `before`/`after`
   * action records. Carries pageError + console.error + console.warn
   * events under the same filter discipline as the network log
   * (all pageError + console.error for the test duration, plus the
   * last N within W seconds of failure regardless of severity).
   * Surfaced whenever the loader returned non-empty entries OR
   * `isGap: true`; absent on older failures OR when the
   * kill switch is off OR when the trace had no console activity.
   *
   * Must be passed through to the analyzer prompt context in
   * `extractor.ts`'s `buildAnalyzerUserPrompt` call — without that
   * pass-through the data plumbed here never reaches the prompt
   * builder. A review once caught exactly this gap; the
   * pass-through pairs with the field declaration here. */
  consoleLog?: ConsoleLog
  siblings?: SiblingSummary
}

/**
 * Per-run tracker for hint extraction. Lives on `AgentContext`.
 *
 * Construct once per run. `recordFailure` is safe to call from any
 * phase (generator/executor/healer); duplicates are filtered by the
 * fingerprint of `error`. `drainPending` returns everything queued so
 * far and clears the queue — calling it twice in a row returns the
 * second time's pending set (typically empty) without re-emitting
 * already-drained failures.
 */
export class HintRuntimeTracker {
  private readonly seen = new Set<string>()
  private pending: FailureItem[] = []

  /** Record a failure for end-of-pipeline extraction. Same-fingerprint
   * failures (normalized error text — see `deduplicator.fingerprint`)
   * are dropped silently; the first call wins. Returns `true` when the
   * item was added, `false` when it was a duplicate — useful for tests
   * but not load-bearing for callers, which can ignore the return. */
  recordFailure(item: FailureItem): boolean {
    const fp = fingerprint(item.error)
    if (this.seen.has(fp)) return false
    this.seen.add(fp)
    this.pending.push(item)
    return true
  }

  /** Return everything currently queued and clear the queue. The
   * fingerprint set is intentionally NOT cleared — a failure already
   * drained should still be considered "seen" if it shows up again
   * later in the same run, so the extractor doesn't process it twice. */
  drainPending(): FailureItem[] {
    const out = this.pending
    this.pending = []
    return out
  }

  /** Number of failures currently queued (for tests + run-summary
   * logging). Reads cleanly from outside without exposing the queue
   * itself for mutation. */
  get pendingCount(): number {
    return this.pending.length
  }

  /** Number of unique fingerprints seen across the run's lifetime,
   * including drained ones. Useful for run-summary logging. */
  get seenCount(): number {
    return this.seen.size
  }
}
