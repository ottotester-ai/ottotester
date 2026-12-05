/**
 * Periodic signal-extraction sweeper (Stage 1 of 5F).
 *
 * Runs hourly. For each variant with at least one wasConsumed
 * marker (from the Slice 5D healer fast-path), reads existing
 * hints + observations and calls `extractSignals`. Persists
 * evidence attachments to existing operator hints; logs new
 * signals for observability.
 *
 * ## Why hourly
 *
 * The extractor's lookback windows are 14 and 30 days. A signal
 * that qualifies "right now" is one that has been recurring
 * across multiple runs; an hour of latency to surface it is
 * acceptable. Running more frequently would just thrash Mongo
 * without changing the operator's experience.
 *
 * ## What's persisted in this slice
 *
 * - **Evidence attachments** on existing operator hints — yes,
 *   persisted via `appendHintEvidence`. This is the cross-cutting
 *   value Stage 1 delivers without Stage 2.
 * - **New StateSignals** — NOT persisted in this slice. Without
 *   Stage 2's LLM synthesis the signal isn't ready to become a
 *   Hint row. The sweeper logs the signal count so operators
 *   can see Stage-1 is producing input; Stage 2's PR (5F.2)
 *   will wire signals to the analyzer prompt and produce
 *   `proposalStatus: 'proposed'` hints.
 *
 * ## Idempotency
 *
 * Re-running the sweep produces zero net change: evidence
 * attachments are deduplicated by fingerprint at the repository
 * layer, signals aren't persisted yet, and the input
 * observations are read fresh each time. Multi-process leader
 * election is NOT handled here — production deployments
 * running >1 instance would have two sweepers fire on the same
 * interval; both would race to attach the same evidence and
 * Mongo's `$ne` guard makes the loser a no-op. Same shape as
 * the existing scheduled sweeps.
 */

import { TestCase } from '@server/db/models/TestCase.js'
import { TestRun } from '@server/db/models/TestRun.js'
import {
  findHintsForMatching,
  appendHintEvidence,
} from '@server/domain/hints/hintRepository.js'
import { parseStateId } from '@server/domain/testCases/stateId.js'
import { extractSignals } from './signalExtraction/index.js'
import type { FailureObservation } from './signalExtraction/index.js'

const SWEEP_INTERVAL_MS = 60 * 60 * 1000 // 1 hour

let running = false
let timer: NodeJS.Timeout | null = null

export interface SignalExtractionSweepResult {
  /** Variants the sweeper scanned in this pass. */
  variantsScanned: number
  /** Evidence attachments successfully appended to existing hints
   * (deduped by fingerprint at the repo). */
  evidenceAttached: number
  /** Signals that qualified but weren't persisted (Stage 2
   * needed to turn them into Hint rows; until 5F.2 ships, they
   * are observed-only). Tracked for the sweep log so operators
   * can see Stage 1 is producing useful input. */
  signalsObserved: number
  /** Fingerprints suppressed by dismissed hints — operator's
   * dismissals catching new occurrences of the same pattern. */
  suppressionsApplied: number
}

/** Run the sweep once. Safe to call manually (e.g. from a
 * debug route or a test). */
export async function runSignalExtractionSweep(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<SignalExtractionSweepResult> {
  if (running) {
    log('warn', 'signal-extraction sweep already running — skipping overlapping invocation')
    return { variantsScanned: 0, evidenceAttached: 0, signalsObserved: 0, suppressionsApplied: 0 }
  }
  running = true
  try {
    return await runSignalExtractionSweepUnchecked(log)
  } catch (err) {
    log('warn', `signal-extraction sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    return { variantsScanned: 0, evidenceAttached: 0, signalsObserved: 0, suppressionsApplied: 0 }
  } finally {
    running = false
  }
}

/** Implementation split out so tests can call it without the
 * mutex (which is global module state). */
export async function runSignalExtractionSweepUnchecked(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<SignalExtractionSweepResult> {
  const now = new Date()
  // Per-variant: find all wasConsumed TestCases whose flagged
  // time is within the wider (30-day) lookback. Group by
  // variantId; the extractor processes each variant independently.
  const recentlyFlagged = await TestCase.find(
    {
      wasConsumed: true,
      wasConsumedFlaggedAt: {
        $gte: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
      },
    },
    { _id: 1, variantId: 1, wasConsumedDiagnosis: 1, wasConsumedFlaggedAt: 1, stateRequires: 1, stateId: 1 },
  ).lean<Array<{
    _id: string
    variantId: string
    wasConsumedDiagnosis?: string
    wasConsumedFlaggedAt?: Date
    stateRequires?: string[]
    stateId?: string
  }>>()

  if (recentlyFlagged.length === 0) {
    log('info', 'signal-extraction sweep: no wasConsumed markers in lookback window')
    return { variantsScanned: 0, evidenceAttached: 0, signalsObserved: 0, suppressionsApplied: 0 }
  }

  // Group by variantId.
  const byVariant = new Map<string, typeof recentlyFlagged>()
  for (const tc of recentlyFlagged) {
    const bucket = byVariant.get(tc.variantId) ?? []
    bucket.push(tc)
    byVariant.set(tc.variantId, bucket)
  }

  let totalEvidence = 0
  let totalSignals = 0
  let totalSuppressions = 0

  // Look up TestRuns once per sweep — same 30-day window as the
  // TestCase scan above. The map lets us assign each TestCase's
  // wasConsumedFlaggedAt to a real runId by matching against
  // [startedAt, completedAt]. Using real runIds is load-bearing
  // for the threshold semantics: the original implementation
  // synthesized a per-test-case "runId" that inflated
  // recurring-across-runs and disabled cross-test-within-run.
  const lookbackStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
  const runWindowsByVariant = await loadRunWindowsByVariant(
    Array.from(byVariant.keys()),
    lookbackStart,
  )

  for (const [variantId, testCases] of byVariant) {
    const runWindows = runWindowsByVariant.get(variantId) ?? []
    const observations: FailureObservation[] = []
    for (const tc of testCases) {
      const flaggedAt = tc.wasConsumedFlaggedAt ?? now
      const runId = findRunIdForTime(runWindows, flaggedAt)
      if (!runId) {
        // No run window contains this flag time — likely a
        // wasConsumed marker from a run older than the lookback,
        // or a marker written when run-window data is incomplete
        // (e.g. the run is still in flight). Skip rather than
        // synthesize; threshold semantics depend on real runIds.
        continue
      }
      // entity/state come from stateId if available, else from
      // the first stateRequires entry — both are 'entity:state'
      // strings parseable by parseStateId.
      const stateIdRef = tc.stateId ?? tc.stateRequires?.[0]
      let entity: string | undefined
      let state: string | undefined
      if (stateIdRef) {
        try {
          // parseStateId throws on malformed input. DB writes go
          // through the validator, but defense-in-depth: skip
          // observations whose stateId can't be parsed rather
          // than crashing the whole sweep.
          const parsed = parseStateId(stateIdRef)
          entity = parsed.entity
          state = parsed.state
        } catch {
          // leave entity/state undefined; the extractor still
          // matches by fingerprint (no overlap-scope match).
        }
      }
      observations.push({
        variantId: tc.variantId,
        runId,
        runFinishedAt: flaggedAt,
        testCaseId: tc._id,
        // wasConsumed observations are always the healer's
        // remediation surface, so intent is non-negative by
        // construction (the healer skips negative-intent tests).
        intent: 'happy-path',
        errorText: tc.wasConsumedDiagnosis ?? 'precondition consumed',
        entity,
        state,
        wasConsumed: true,
      })
    }

    const existingHints = await findHintsForMatching(variantId)
    const result = extractSignals({
      variantId,
      observations,
      existingHints,
      now,
    })

    // Persist evidence attachments.
    for (const attachment of result.attachments) {
      const { appended } = await appendHintEvidence(attachment.hintId, {
        attachedAt: now,
        basisRunIds: attachment.basisRunIds,
        fingerprint: attachment.fingerprint,
        hintKind: attachment.hintKind,
        matchReason:
          attachment.matchReason === 'exact-fingerprint'
            ? 'Matched existing hint by exact fingerprint'
            : 'Matched existing hint by overlapping scope (variantId+entity+state+hintKind)',
      })
      if (appended) totalEvidence++
    }

    totalSignals += result.signals.length
    totalSuppressions += result.suppressedFingerprints.length

    if (result.signals.length > 0) {
      log(
        'info',
        `signal-extraction: variant=${variantId} produced ${result.signals.length} new signal(s) — pending Stage 2 to synthesize as proposed hints. ` +
          `Below-threshold patterns: ${result.belowThresholdFingerprints.length}.`,
      )
    }
  }

  return {
    variantsScanned: byVariant.size,
    evidenceAttached: totalEvidence,
    signalsObserved: totalSignals,
    suppressionsApplied: totalSuppressions,
  }
}

/** Start the periodic sweeper. Idempotent — second call is a
 * no-op. Called from `index.ts` at boot alongside the other
 * `start<Foo>()` jobs. */
export function startSignalExtractionSweep(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): void {
  if (timer) return
  timer = setInterval(() => void runSignalExtractionSweep(log), SWEEP_INTERVAL_MS)
}

/** Stop the sweeper. Tests use this to ensure no rogue timer
 * survives between cases. */
export function stopSignalExtractionSweep(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/** One TestRun's time window, for matching wasConsumedFlaggedAt
 * to a real runId. */
interface RunWindow {
  runId: string
  startedAt: Date
  /** When the run finished. For in-flight runs, `now` is used
   * as the effective upper bound — a wasConsumed marker
   * written DURING a still-running run should map back to that
   * run, not be dropped. */
  endedAt: Date
}

/** Load TestRun windows for the given variants, in the
 * `startedAt >= lookbackStart` range. Returned grouped by
 * variantId so the caller can do per-variant work without
 * filtering the whole list each time. */
export async function loadRunWindowsByVariant(
  variantIds: string[],
  lookbackStart: Date,
): Promise<Map<string, RunWindow[]>> {
  if (variantIds.length === 0) return new Map()
  const docs = await TestRun.find(
    {
      variantId: { $in: variantIds },
      startedAt: { $gte: lookbackStart },
    },
    { _id: 1, variantId: 1, startedAt: 1, completedAt: 1 },
  ).lean<Array<{ _id: string; variantId: string; startedAt?: Date; completedAt?: Date }>>()

  const now = new Date()
  const byVariant = new Map<string, RunWindow[]>()
  for (const d of docs) {
    if (!d.startedAt) continue
    const window: RunWindow = {
      runId: d._id,
      startedAt: d.startedAt,
      // In-flight runs: treat `now` as the effective upper
      // bound so wasConsumed markers written during the run
      // still map back to it.
      endedAt: d.completedAt ?? now,
    }
    const bucket = byVariant.get(d.variantId) ?? []
    bucket.push(window)
    byVariant.set(d.variantId, bucket)
  }
  // Sort each bucket by startedAt — makes the lookup
  // deterministic and easier to reason about for overlapping
  // windows.
  for (const bucket of byVariant.values()) {
    bucket.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
  }
  return byVariant
}

/** Find the runId whose [startedAt, endedAt] window contains
 * `t`. Returns null if no run window matches.
 *
 * When multiple runs overlap (e.g. a long-running run started
 * before a shorter one began), prefer the run that STARTED
 * MOST RECENTLY before `t` — the healer's wasConsumed marker
 * was written by the currently-executing run, which is the
 * latest start. Exported for unit-test reach. */
export function findRunIdForTime(
  windows: RunWindow[],
  t: Date,
): string | null {
  const tMs = t.getTime()
  let best: RunWindow | null = null
  for (const w of windows) {
    if (w.startedAt.getTime() > tMs) continue
    if (w.endedAt.getTime() < tMs) continue
    if (!best || w.startedAt.getTime() > best.startedAt.getTime()) {
      best = w
    }
  }
  return best ? best.runId : null
}
