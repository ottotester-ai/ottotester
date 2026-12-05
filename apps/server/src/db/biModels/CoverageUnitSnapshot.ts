/**
 * CoverageUnitSnapshot: one row per finalized run per coverage unit,
 * saving that unit's state in the run's variant.
 *
 * A unit is one part of a reference document, whatever the document's
 * kind (Reference included), or one imported tracker issue, whatever its
 * type (unmapped included). Saving every unit, not only today's
 * requirements and defects, is what lets the trend recount a past run
 * after a document is relabeled or an issue type is remapped: the trend
 * applies the app's settings as they are when it is shown.
 *
 * The per-run totals in `issueCoverageSnapshots` cannot do this, because
 * a total already has one classification baked in. They stay for their
 * other readers.
 *
 * A run's rows are trusted only when its `CoverageCaptureRecord` exists
 * and names the same row count; rows on their own cannot tell a finished
 * capture from one that failed part-way.
 *
 * On the BI connection (`ottotester_bi`). Reached only via
 * `application/testReporting/coverage/issueCoverageSnapshot.ts`. Lazy registration, the same
 * as the other BI snapshots. Append-only.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'

export type CoverageUnitKind = 'part' | 'issue'
export type CoverageUnitSnapshotState = 'no-test' | 'has-candidate' | 'failing' | 'covered'

export interface ICoverageUnitSnapshot extends Document<string> {
  _id: string
  /** Scope, denormalized so reads filter without joining the main database. */
  workspaceId: string
  applicationId: string
  variantId: string
  runId: string
  /** The run's finalize time; the same for every row of a run. */
  capturedAt: Date
  unitKind: CoverageUnitKind
  /** The part id, or the issue's external id. */
  unitId: string
  /** For a part: its document. */
  documentId?: string
  /** For an issue: the tracker connection it was imported through. */
  connectionId?: string
  /** For an issue: its type, which today's mapping turns into a
   * requirement, a defect, or neither. */
  issueTypeId?: string
  /** For an issue: its label ids, which a label tracker's mapping sorts
   * the same way. Absent on rows saved before labels were kept. */
  issueLabelIds?: string[]
  /** For an issue: it was closed as not to be built when the run was
   * saved. A recount leaves it out of that run, whatever its status now. */
  notPlanned?: boolean
  state: CoverageUnitSnapshotState
}

const CoverageUnitSnapshotSchema = new Schema<ICoverageUnitSnapshot>(
  {
    _id: { type: String, required: true },
    workspaceId: { type: String, required: true },
    applicationId: { type: String, required: true },
    variantId: { type: String, required: true },
    runId: { type: String, required: true },
    capturedAt: { type: Date, required: true },
    unitKind: { type: String, enum: ['part', 'issue'], required: true },
    unitId: { type: String, required: true },
    documentId: { type: String },
    connectionId: { type: String },
    issueTypeId: { type: String },
    issueLabelIds: { type: [String], default: undefined },
    notPlanned: { type: Boolean },
    state: {
      type: String,
      enum: ['no-test', 'has-candidate', 'failing', 'covered'],
      required: true,
    },
  },
  { collection: 'coverageUnitSnapshots' },
)

// One row per unit per run. A repeated capture of the same run cannot
// add a second copy of a unit and inflate the count.
CoverageUnitSnapshotSchema.index({ runId: 1, unitKind: 1, unitId: 1 }, { unique: true })
// The trend reads a window of runs for one workspace by run id.
CoverageUnitSnapshotSchema.index({ workspaceId: 1, runId: 1 })

let _model: Model<ICoverageUnitSnapshot> | null = null

export function getCoverageUnitSnapshotModel(): Model<ICoverageUnitSnapshot> {
  if (!_model) {
    _model = getBiConnection().model<ICoverageUnitSnapshot>(
      'CoverageUnitSnapshot',
      CoverageUnitSnapshotSchema,
    )
  }
  return _model
}
