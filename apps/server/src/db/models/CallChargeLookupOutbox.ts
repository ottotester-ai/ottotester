/**
 * CallChargeLookupOutbox — channel binding of the generic outbox primitive
 * for asking a supplier what a call cost after the run gave up on it.
 *
 * OttoCloud finishes and charges a call even when OttoTester stops waiting
 * for it, and answers what such a call cost by our own id
 * for it. One row per id. The orchestrator queues them when
 * the run ends, after its cost is saved and billed, so a charge found here
 * is always added to a run that is already finished.
 *
 * New because no channel asks a supplier about a past call; the others
 * deliver something or grade something.
 *
 * **Channel-specific fields:** everything the job needs to add the charge,
 * carried on the row so the job reads nothing that can change under it.
 *   - `workspaceId` — scoping + cascade, same as every other channel.
 *   - `runId`, `orgId` — where the charge is added.
 *   - `callId` — our id for the request, the question asked. Unique.
 *   - `agent`, `modelSpec` — the rows the charge is added to. `modelSpec`
 *     also says which supplier to ask.
 *   - `runCompletedAt`, `triggeredByUserId` — the month and the user the
 *     organization's spend is added under when the run has no
 *     `RunMetrics` to read them from.
 *   - `chargeCents`, `usageAddedAt` — what was found, and the one-time
 *     claim taken just before it is added to the organization's spend.
 *
 * **The payload is empty.** The base schema requires one; the fields
 * above are typed instead because the domain layer reads them.
 *
 * **Retention:** 30 days on `createdAt`. A row that ends "charge unknown"
 * is the only record of that outcome, and a month leaves room to notice
 * it on an invoice.
 */
import mongoose, { Schema } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { applyOutboxBaseSchema, type OutboxRow } from '@server/domain/outbox/index.js'

/** The one transport this channel ships. */
export const CALL_CHARGE_LOOKUP_TRANSPORTS = ['call-charge-lookup'] as const
export type CallChargeLookupTransport = (typeof CALL_CHARGE_LOOKUP_TRANSPORTS)[number]

/** Where a charge is added. `run`: to that run's cost, then the
 * organization's spend, as at finalize. `org`: a call given up outside a
 * run, added to the organization's spend and its out-of-run ledger. */
export const CALL_CHARGE_TARGETS = ['run', 'org'] as const
export type CallChargeTarget = (typeof CALL_CHARGE_TARGETS)[number]

export interface CallChargeLookupOutboxRow extends OutboxRow {
  transport: CallChargeLookupTransport
  /** Absent on rows queued before out-of-run lookups, which are all runs. */
  target?: CallChargeTarget
  /** Required for a run. Optional for `org`: some out-of-run work, such
   * as a scan when a variant is created, has no workspace. */
  workspaceId: string
  /** A run's lookup only. */
  runId?: string
  orgId: string
  /** Our own id for the request. The dedup key: a call is looked up once. */
  callId: string
  /** Canonical agent name, the `byAgent` key the charge is added under. */
  agent: string
  /** `provider:model` spec, the `byModel` key and the supplier to ask. */
  modelSpec: string
  /** A run's lookup only: the run's completion, the month its charge counts in. */
  runCompletedAt?: Date
  /** An `org` lookup only: the out-of-run source the charge is counted under. */
  source?: string
  /** An `org` lookup only: when the call started, the month its charge counts in. */
  calledAt?: Date
  triggeredByUserId?: string
  /** The supplier's figure, set once the answer is `charged`. */
  chargeCents?: number
  /** Set just before the charge is added to the organization's spend, and
   * never cleared, so a retry can never add it a second time. */
  usageAddedAt?: Date
}

const CallChargeLookupOutboxSchema = new Schema<CallChargeLookupOutboxRow>(
  {
    _id: { type: String, default: () => randomUUID() },
    target: { type: String, enum: CALL_CHARGE_TARGETS },
    // A run's lookup always has a workspace; an `org` lookup may not.
    workspaceId: { ...WORKSPACE_ID_FIELD, required(this: CallChargeLookupOutboxRow) { return this.target !== 'org' } },
    runId: { type: String, index: true },
    orgId: { type: String, required: true },
    callId: { type: String, required: true },
    agent: { type: String, required: true },
    modelSpec: { type: String, required: true },
    runCompletedAt: { type: Date },
    source: { type: String },
    calledAt: { type: Date },
    triggeredByUserId: { type: String },
    chargeCents: { type: Number },
    usageAddedAt: { type: Date },
  },
  { timestamps: true },
)

applyOutboxBaseSchema(CallChargeLookupOutboxSchema)

/** Exactly one target per row, complete: a run's `runId` and
 * `runCompletedAt`, or an `org` lookup's `source` and `calledAt`, never a
 * mix. A row with no `target` is a run's, as every row was before. */
CallChargeLookupOutboxSchema.pre('validate', function () {
  const row = this as unknown as CallChargeLookupOutboxRow
  const run = row.runId !== undefined || row.runCompletedAt !== undefined
  const org = row.source !== undefined || row.calledAt !== undefined
  if (row.target === 'org') {
    if (run || !row.source || !row.calledAt) throw new Error('an organization lookup needs a source and a call time, and no run')
  } else if (org || !row.runId || !row.runCompletedAt) {
    throw new Error("a run's lookup needs a run and its completion time, and no source")
  }
})
CallChargeLookupOutboxSchema.path('transport').validate(
  (value: string) => (CALL_CHARGE_LOOKUP_TRANSPORTS as readonly string[]).includes(value),
  `transport must be one of: ${CALL_CHARGE_LOOKUP_TRANSPORTS.join(', ')}`,
)

// Unique on the call id across every status, unlike the partial indexes on
// the other channels. An id names one request forever, so a second row for
// it is never new work: it is a duplicate enqueue, and the enqueue site
// reads the E11000 as "already queued".
CallChargeLookupOutboxSchema.index({ callId: 1 }, { name: 'call_id_unique', unique: true })

CallChargeLookupOutboxSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 30 * 24 * 60 * 60 },
)

export const CallChargeLookupOutbox = mongoose.model<CallChargeLookupOutboxRow>(
  'CallChargeLookupOutbox',
  CallChargeLookupOutboxSchema,
)
