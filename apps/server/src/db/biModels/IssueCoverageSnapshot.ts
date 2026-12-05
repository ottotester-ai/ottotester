/**
 * IssueCoverageSnapshot — one document per finalized run capturing that
 * run's requirements/defect coverage for a variant.
 *
 * Mirrors `CandidateCoverageSnapshot`, with a `dimension` discriminator so
 * requirement and defect trends live in ONE collection (each row is
 * `'requirement'` or `'defect'` — no rename, no migration).
 * Powers the "Requirements covered over time" trend beside the existing
 * candidate-coverage trend.
 *
 * On the BI connection (`ottotester_bi`). Reached only via
 * `application/testReporting/coverage/issueCoverageSnapshot.ts` (single-module ownership).
 * Lazy registration (defers `getBiConnection()` until after
 * `connectBiDB()` resolves) + append-only, exactly like the candidate
 * snapshot beside it.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'

export type IssueCoverageSnapshotDimension = 'requirement' | 'defect'

export interface IIssueCoverageSnapshot extends Document<string> {
  _id: string
  workspaceId: string
  applicationId: string
  variantId: string
  runId: string
  /** Which coverage dimension this row trends (requirement vs defect). */
  dimension: IssueCoverageSnapshotDimension
  capturedAt: Date
  /** Imported issues of this dimension — the denominator. */
  total: number
  coveredCount: number
  noTestCount: number
  hasCandidateCount: number
  failingCount: number
  /** Integer 0-100, rounded at compute time. */
  coveredPct: number
  /** v1 = issue state rolled up from the old coverage measure (passing by
   * the latest run of a same-named test). v2 = rolled up from the one Test
   * Coverage calculation (passing by a linked script's stored health). The
   * trend reads only the current version (`ISSUE_COVERAGE_SNAPSHOT_VERSION`). */
  schemaVersion: number
  createdAt: Date
}

const IssueCoverageSnapshotSchema = new Schema<IIssueCoverageSnapshot>(
  {
    _id: { type: String, required: true },
    workspaceId: { type: String, required: true, index: true },
    applicationId: { type: String, required: true },
    variantId: { type: String, required: true },
    runId: { type: String, required: true },
    dimension: {
      type: String,
      enum: ['requirement', 'defect'],
      required: true,
    },
    capturedAt: { type: Date, required: true },
    total: { type: Number, required: true, default: 0 },
    coveredCount: { type: Number, required: true, default: 0 },
    noTestCount: { type: Number, required: true, default: 0 },
    hasCandidateCount: { type: Number, required: true, default: 0 },
    failingCount: { type: Number, required: true, default: 0 },
    coveredPct: { type: Number, required: true, default: 0 },
    schemaVersion: { type: Number, required: true, default: 1 },
    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'issueCoverageSnapshots' },
)

// The trend's only query shape: (workspaceId, variantId, dimension)
// equality + a capturedAt range, sorted ascending — the `dimension` in the
// prefix keeps requirement and defect trends as separate index scans.
IssueCoverageSnapshotSchema.index({
  workspaceId: 1,
  variantId: 1,
  dimension: 1,
  capturedAt: 1,
})

let _model: Model<IIssueCoverageSnapshot> | null = null

export function getIssueCoverageSnapshotModel(): Model<IIssueCoverageSnapshot> {
  if (!_model) {
    _model = getBiConnection().model<IIssueCoverageSnapshot>(
      'IssueCoverageSnapshot',
      IssueCoverageSnapshotSchema,
    )
  }
  return _model
}
