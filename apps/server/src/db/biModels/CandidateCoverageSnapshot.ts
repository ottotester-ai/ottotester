/**
 * CandidateCoverageSnapshot — one document per finalized run capturing
 * that run's Test Coverage for a variant.
 *
 * Powers the "Test Coverage over time" trend chart on the variant
 * dashboard: each finalized run writes one snapshot, so the line moves
 * one point per run. The card (Slice 3) reads coverage live; this
 * collection is the historical record the trend reads back.
 *
 * Lives on the BI connection (`getBiConnection()`), so it sits in the
 * `ottotester_bi` database (already in PROTECTED_DATABASES) rather than
 * the OLTP one — analytics reads don't compete with the runtime path.
 * Callers go through `application/testReporting/coverage/candidateCoverageSnapshot.ts`; they
 * do NOT import this model directly (single-module ownership, mirrors
 * how `RunMetrics` is reached only via `MetricsRepository`).
 *
 * Lazy registration: the model is materialized on first call to
 * `getCandidateCoverageSnapshotModel()`, deferring `getBiConnection()`
 * until after `connectBiDB()` resolves at startup — same trap-avoidance
 * `RunMetrics` uses.
 *
 * Append-only: written exactly once per run, never updated. No
 * migration for historical runs — they simply have no snapshot, which
 * the chart's empty/window read handles (renders "no data in window").
 *
 * "candidateCoverage" survives as the code identifier here even though
 * the user-facing label is "Test Coverage" (brand rule: only displayed
 * strings change). See `lib/testCoverage.ts` on the frontend.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'

export interface ICandidateCoverageSnapshot extends Document<string> {
  _id: string

  /** Scope — denormalized so window reads filter without joining OLTP. */
  workspaceId: string
  applicationId: string
  variantId: string
  /** The run whose finalize produced this snapshot. Links the point to
   * its run report in the chart's hover tooltip. */
  runId: string

  /** When the snapshot was taken (run finalize time). The x-axis of the
   * trend; window reads filter and sort on this. */
  capturedAt: Date

  /** Coverage figures, same shape as the live compute
   * (`CandidateCoverageResult`). Denominator is the app-wide active
   * corpus; numerators are variant-scoped. */
  totalActiveCandidates: number
  authoredCount: number
  passingCount: number
  /** Integer 0-100, rounded at compute time. */
  authoredPct: number
  passingPct: number

  /** Schema version — bump on shape or meaning changes dashboards fork on.
   * v1 = initial shape: covered meant any linked test, passing meant the
   * latest run of a test with the same name.
   * v2 = covered means scripted + ready, passing means a linked script's
   * stored health is passing. The trend reads only the current version
   * (`CANDIDATE_COVERAGE_SNAPSHOT_VERSION`); v1 rows are kept, not drawn. */
  schemaVersion: number

  createdAt: Date
}

const CandidateCoverageSnapshotSchema = new Schema<ICandidateCoverageSnapshot>(
  {
    _id: { type: String, required: true },

    workspaceId: { type: String, required: true, index: true },
    applicationId: { type: String, required: true },
    variantId: { type: String, required: true },
    runId: { type: String, required: true },

    capturedAt: { type: Date, required: true },

    totalActiveCandidates: { type: Number, required: true, default: 0 },
    authoredCount: { type: Number, required: true, default: 0 },
    passingCount: { type: Number, required: true, default: 0 },
    authoredPct: { type: Number, required: true, default: 0 },
    passingPct: { type: Number, required: true, default: 0 },

    schemaVersion: { type: Number, required: true, default: 1 },

    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'candidateCoverageSnapshots' },
)

// The trend's only query shape: `getCoverageTrend` filters on
// (workspaceId, variantId) equality + a capturedAt range, sorted
// ascending. The compound index leads with the two equality fields in
// that exact order so the whole query — filter + range + sort — is a
// single index scan, and the workspace prefix keeps the scan inside the
// caller's tenant even as the collection grows. capturedAt is ascending
// so it serves both the range and the oldest-first order.
CandidateCoverageSnapshotSchema.index({ workspaceId: 1, variantId: 1, capturedAt: 1 })

let _model: Model<ICandidateCoverageSnapshot> | null = null

/** Lazy model accessor. Calls `getBiConnection()` on first invocation,
 * which throws if the boot path hasn't awaited `connectBiDB()` yet.
 * Mongoose caches model registrations per connection. */
export function getCandidateCoverageSnapshotModel(): Model<ICandidateCoverageSnapshot> {
  if (!_model) {
    _model = getBiConnection().model<ICandidateCoverageSnapshot>(
      'CandidateCoverageSnapshot',
      CandidateCoverageSnapshotSchema,
    )
  }
  return _model
}
