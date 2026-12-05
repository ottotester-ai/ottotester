/**
 * Types for the eval-harness study runner.
 *
 * A **study** is one run of (scenarios × configs × samples). Each
 * (scenario, config, sample) combination is a **trial**. Trials
 * execute sequentially, each in its own ephemeral workspace under the
 * caller's per-user "Research" org. After execution, every trial's
 * artifacts land on disk under `research/eval-studies/<timestamp>/`
 * and a single row joins `summary.csv`.
 *
 * The CLI flow:
 *   load corpus → expand matrix → preflight per cell (POST /api/eval/preflight)
 *   → find-or-create Research org → for each trial: create ws/app/variant
 *   (using cached scan when same siteUrl seen before), start run, poll
 *   until terminal (or timeout → cancel), fetch metrics + scripts +
 *   audit scores, write artifacts, soft-delete workspace → CSV writer.
 */

import type { Cell } from '../matrix/types.js'

/** A single trial — one (scenario, config, sample) tuple. The matrix
 * `Cell` carries scenario+config; we add the sample index so the
 * runner can identify each repetition. */
export interface Trial {
  cell: Cell
  /** 1-indexed sample number. Always 1 when --samples-per-trial=1. */
  sample: number
  /** Combined slug `<scenarioId>__<configId>__sample-N`. Used as the
   * directory name and the runId-namespacing slug for log lines. */
  slug: string
}

/** Cached scan result for a scenario's siteUrl. Populated by the
 * first trial that touches a given URL; reused by subsequent trials
 * targeting the same URL (no second scan, no second SCANNER_MODEL
 * cost). See `scanCache.ts`. */
export interface CachedScan {
  /** The `variant.scan` object — opaque shape from the server; the
   * runner only stores and replays it. */
  scan: unknown
  /** Auto-promoted application-context fields. We populate these into
   * the freshly-created Application doc on subsequent trials so the
   * orchestrator's lazy-backfill (in `pipeline/orchestrator.ts`)
   * doesn't fire a redundant LLM call. */
  appContext: {
    applicationSummary?: string
    applicationDomain?: string
    applicationUsageContext?: string
  }
}

/** Per-trial result row. One per `(scenario, config, sample)` —
 * persists to `summary.csv`. Failed / timed-out trials have partial
 * metrics; the `status` field disambiguates. */
export interface TrialResult {
  scenarioId: string
  configId: string
  sample: number
  status: 'completed' | 'failed' | 'timeout' | 'preflight-blocked'
  /** Server-assigned runId if the run started. Undefined for
   * preflight-blocked trials (we never started a run). */
  runId?: string
  /** Total tests in the run's persisted summary. */
  testCount?: number
  /** Tests that passed in the run's persisted summary. */
  passed?: number
  /** Pass rate = passed/testCount, in [0, 1]. Undefined when
   * testCount is 0 or the trial didn't complete. */
  passRate?: number
  /** Total LLM cost in integer cents. */
  costCents?: number
  /** Auditor composite score in [0, 1]. From
   * `GET /api/runs/:runId/scores`. */
  auditScore?: number
  /** Per-dimension auditor scores. Surfaced verbatim from the scores
   * endpoint; shape matches the orchestrator's scoresService. */
  auditPerDimension?: {
    robustness?: number
    assertionMateriality?: number
    oracleAlignment?: number
    flakinessRisk?: number
  }
  /** Wall-clock seconds from ws-create to soft-delete. */
  wallClockSeconds: number
  /** Composite = `audit_score × pass_rate × test_count / cost_cents`.
   * Undefined when any input is missing. See `composite.ts`. */
  composite?: number
  /** Filled when status is `preflight-blocked` or `failed`. */
  errorMessage?: string
}
