/**
 * TelemetryId: the random id the pool knows a run or proposal by.
 *
 * A record sent to the pool never carries the install's own run or proposal
 * id, nor anything worked out from one. It carries an id made only for
 * telemetry, and this collection is what keeps that id the same for every
 * record of one run or proposal: each agent, each part, both passes, a
 * retry, and a second collection.
 *
 * `ownId` is the install's key for the run or proposal and never leaves
 * here. `_id` is the random id, which is the only part that is sent.
 *
 * **Why a collection of its own.** A field on the run would do for runs, but
 * a proposal has no row that lasts: its grading row and its queue rows both
 * expire in days, and a grade can be retried inside them.
 *
 * **Deliberately NOT workspace-scoped**, like `TelemetryOutbox`. It holds an
 * install's ids for its own runs and proposals and nothing of the tenant's.
 *
 * **Retention: 90 days.** A collection or a grade retried after its records
 * were sent has to find the same id, because the receiver refuses a second
 * set of totals by run id and proposal id. Nothing collects one that late.
 * The limit also means an install does not keep the link between its run and
 * the sent id for good.
 */
import mongoose, { Schema } from 'mongoose'
import { randomUUID } from 'node:crypto'
import { TELEMETRY_RECORD_KINDS, type TelemetryRecordKind } from '@server/db/models/TelemetryOutbox.js'

/** How long an id is kept. */
export const TELEMETRY_ID_TTL_SECONDS = 90 * 24 * 60 * 60

export interface ITelemetryId {
  /** The random id that is sent. A v4 UUID. */
  _id: string
  kind: TelemetryRecordKind
  /** The install's own key for the run or proposal. Never sent. */
  ownId: string
  createdAt: Date
}

const TelemetryIdSchema = new Schema<ITelemetryId>(
  {
    _id: { type: String, default: () => randomUUID() },
    kind: { type: String, enum: TELEMETRY_RECORD_KINDS, required: true },
    ownId: { type: String, required: true },
    createdAt: { type: Date, required: true, default: () => new Date() },
  },
  { collection: 'telemetryIds', versionKey: false },
)

// What makes two collections of one run at the same moment agree: the second
// insert fails, and the loser reads the winner's id.
TelemetryIdSchema.index({ kind: 1, ownId: 1 }, { name: 'telemetry_id_own_unique', unique: true })
TelemetryIdSchema.index(
  { createdAt: 1 },
  { name: 'telemetry_id_expiry', expireAfterSeconds: TELEMETRY_ID_TTL_SECONDS },
)

export const TelemetryId = mongoose.model<ITelemetryId>('TelemetryId', TelemetryIdSchema)
