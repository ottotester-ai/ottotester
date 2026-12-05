/**
 * Candidate-coverage snapshot writer + trend reader.
 *
 * Owns the `candidateCoverageSnapshots` BI collection: the orchestrator
 * writes one snapshot per finalized run, and the variant dashboard's
 * trend chart reads the windowed series back. The model itself
 * (`getCandidateCoverageSnapshotModel`) is reached only from here —
 * routes + orchestrator call these functions, never the model directly
 * (single-module ownership).
 *
 * The write is BEST-EFFORT: it logs and swallows on failure so a BI
 * write can never fail the run pipeline — same posture as
 * `materializeRunMetrics`. It runs AFTER the run's RunMetrics
 * materialize so the figures reflect this run's outcome (the ordering
 * is asserted by a pipeline-ordering test).
 */
import { randomUUID } from 'crypto'
import {
  getCandidateCoverageSnapshotModel,
  type ICandidateCoverageSnapshot,
} from '@server/db/biModels/CandidateCoverageSnapshot.js'
import { getCandidateCoverage } from './candidateCoverage.js'

/** The measure the snapshots written today use. Version 1 counted a
 * suggestion as covered when any test was linked to it, even one with no
 * script, and judged passing by the latest run of a test with the same
 * name. Version 2 counts scripted + ready and reads the linked script's
 * stored health. The trend draws only points of the current version, so
 * no line mixes the two measures; old points are kept, not rewritten,
 * because the data behind them is gone. */
export const CANDIDATE_COVERAGE_SNAPSHOT_VERSION = 2

export interface WriteCandidateCoverageSnapshotInput {
  runId: string
  workspaceId: string
  applicationId: string
  variantId: string
  /** Run finalize time — becomes the snapshot's `capturedAt`. */
  capturedAt: Date
  /** Best-effort logger, threaded from the orchestrator. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

/** One point of the trend series the chart consumes. */
export interface CandidateCoverageTrendPoint {
  runId: string
  capturedAt: string // ISO
  totalActiveCandidates: number
  authoredCount: number
  passingCount: number
  authoredPct: number
  passingPct: number
}

/** Compute the run's current coverage and persist a snapshot.
 *
 * Best-effort: any failure (coverage compute OR BI write) is logged at
 * `warn` and swallowed — the run has already succeeded by the time this
 * is called, so a snapshot failure must not surface as a run failure.
 * Mirrors `materializeRunMetrics`'s swallow-internally contract. */
export async function writeCandidateCoverageSnapshot(
  input: WriteCandidateCoverageSnapshotInput,
): Promise<void> {
  const { runId, workspaceId, applicationId, variantId, capturedAt, log } = input
  try {
    const coverage = await getCandidateCoverage({ workspaceId, applicationId, variantId })
    const doc: Partial<ICandidateCoverageSnapshot> = {
      _id: randomUUID(),
      workspaceId,
      applicationId,
      variantId,
      runId,
      capturedAt,
      totalActiveCandidates: coverage.totalActiveCandidates,
      authoredCount: coverage.authoredCount,
      passingCount: coverage.passingCount,
      authoredPct: coverage.authoredPct,
      passingPct: coverage.passingPct,
      schemaVersion: CANDIDATE_COVERAGE_SNAPSHOT_VERSION,
    }
    await getCandidateCoverageSnapshotModel().create(doc)
  } catch (err) {
    log?.(
      'warn',
      `Failed to write candidate coverage snapshot for run ${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
}

/** Read the snapshot series for a variant within a window, oldest-first
 * (the chart plots left→right by time). `sinceMs` is the lower bound on
 * `capturedAt`; pass the window start. Workspace-scoped for tenancy —
 * a mismatched workspace returns []. Only points measured the current
 * way are returned, so the trend restarts after the measure changes. */
export async function getCoverageTrend(
  workspaceId: string,
  variantId: string,
  sinceMs: number,
): Promise<CandidateCoverageTrendPoint[]> {
  const rows = await getCandidateCoverageSnapshotModel()
    .find({
      workspaceId,
      variantId,
      schemaVersion: CANDIDATE_COVERAGE_SNAPSHOT_VERSION,
      capturedAt: { $gte: new Date(sinceMs) },
    })
    .sort({ capturedAt: 1 })
    .lean<ICandidateCoverageSnapshot[]>()
    .exec()
  return rows.map(r => ({
    runId: r.runId,
    capturedAt: r.capturedAt.toISOString(),
    totalActiveCandidates: r.totalActiveCandidates,
    authoredCount: r.authoredCount,
    passingCount: r.passingCount,
    authoredPct: r.authoredPct,
    passingPct: r.passingPct,
  }))
}
