/**
 * CoverageCaptureRecord: one per finalized run, saying the run's coverage
 * units were all saved and how many there were.
 *
 * Written only after every `CoverageUnitSnapshot` row of the run is in.
 * The trend draws a run only when this record exists and its `unitCount`
 * matches the rows it finds, so a capture that failed part-way is skipped
 * rather than drawn with whatever rows survived. A run with no units at
 * all still gets a record with `unitCount: 0`, which is how an empty run
 * is told apart from a failed one. Runs from before per-unit capture have
 * no record and are never drawn.
 *
 * On the BI connection (`ottotester_bi`). Reached only via
 * `application/testReporting/coverage/issueCoverageSnapshot.ts`. Lazy registration, the same
 * as the other BI snapshots. Append-only.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'

export interface ICoverageCaptureRecord extends Document<string> {
  _id: string
  workspaceId: string
  /** The app whose settings recount this run's units. */
  applicationId: string
  variantId: string
  runId: string
  capturedAt: Date
  /** How many unit rows the run saved, zero included. */
  unitCount: number
}

const CoverageCaptureRecordSchema = new Schema<ICoverageCaptureRecord>(
  {
    _id: { type: String, required: true },
    workspaceId: { type: String, required: true },
    applicationId: { type: String, required: true },
    variantId: { type: String, required: true },
    runId: { type: String, required: true },
    capturedAt: { type: Date, required: true },
    unitCount: { type: Number, required: true },
  },
  { collection: 'coverageCaptureRecords' },
)

// One record per run.
CoverageCaptureRecordSchema.index({ runId: 1 }, { unique: true })
// The trend's window read: one variant, oldest first.
CoverageCaptureRecordSchema.index({ workspaceId: 1, variantId: 1, capturedAt: 1 })

let _model: Model<ICoverageCaptureRecord> | null = null

export function getCoverageCaptureRecordModel(): Model<ICoverageCaptureRecord> {
  if (!_model) {
    _model = getBiConnection().model<ICoverageCaptureRecord>(
      'CoverageCaptureRecord',
      CoverageCaptureRecordSchema,
    )
  }
  return _model
}
