/**
 * TelemetryOutbox — the channel binding of the generic outbox primitive
 * for scrubbed run measurements.
 *
 * One row per record the pool should receive: one per agent per run,
 * plus a further row per extra part when a run has more scores than one
 * body holds, and one per graded pass of a proposal. The payload is the finished record, built by
 * `domain/telemetry/runRecord.ts` and never assembled again downstream,
 * so what is queued is exactly what is sent.
 *
 * **Why an outbox at all.** A run must not wait on us, must not fail
 * because of us, and must not slow down because of us. The sender's
 * tests check that with the receiver refusing connections and with it
 * hanging. Those are different failures and neither may reach a run. The
 * queue is what makes the send happen after the run rather than inside
 * it, and `CLAUDE.md` names the outbox as the pattern for exactly this.
 *
 * **This collection is deliberately NOT workspace-scoped.** Every other
 * collection holding tenant data registers with the scoping primitive,
 * and this one holds no tenant data at all: ADR 0031 forbids an install
 * we do not run from sending us a workspace, an org, an application or a
 * variant, so none of them is on the row. A record is a property of the
 * install. The absence is the point, and it is recorded here because the
 * new-collection checklist asks the question.
 *
 * **Channel-specific fields**, all of them safe to hold and none of them
 * sent except through `payload`:
 *   - `recordId` — the id the record carries. Unique, so the same record
 *     cannot be queued twice, and the receiver stores a retry of it once.
 *   - `kind` — which record the row holds, `run` or `proposal`. A row
 *     written before proposals were sent has none and is a run.
 *   - `runId`, `agentRole`, `partIndex` — on a run row: what the row is
 *     about, with the install's own run id, which the payload never carries, so an operator reading the collection can tell without
 *     opening a payload, and so the dedup index below has something to
 *     key on.
 *   - `proposalId`, `pass` — the same, on a proposal row, where the id is the
 *     install's own key for the proposal.
 *
 * **Retention: 7 days**, matching the webhook and candidate-proposal
 * channels. The row is operationally cold once it settles, and criterion
 * 8's readable record of what was sent is the sender's own log rather
 * than this collection.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'node:crypto'
import { applyOutboxBaseSchema, type OutboxRow } from '@server/domain/outbox/index.js'
import { AGENT_ROLES, type AgentRole } from '@server/domain/telemetry/runRecord.js'
import { PROPOSAL_PASSES, type ProposalPass } from '@server/domain/telemetry/proposalRecord.js'

/** The two kinds of record the channel carries. */
export const TELEMETRY_RECORD_KINDS = ['run', 'proposal'] as const
export type TelemetryRecordKind = (typeof TELEMETRY_RECORD_KINDS)[number]

/**
 * The one transport this channel ships.
 *
 * Named for what it delivers to rather than for who runs it. A supplier's
 * name in a stored value would be the same mistake `CLAUDE.md` names for
 * environment variables and control flow, and the receiver is one
 * deployment of a thing rather than the thing itself.
 */
export const TELEMETRY_TRANSPORTS = ['pool'] as const
export type TelemetryTransport = (typeof TELEMETRY_TRANSPORTS)[number]

export interface TelemetryOutboxRow extends OutboxRow {
  transport: TelemetryTransport
  /** The record's own id, as it appears in the payload. */
  recordId: string
  /** Which record the row holds. Absent on rows written before proposal
   * records existed, which are all runs. */
  kind?: TelemetryRecordKind
  /** Run rows: the install's id for the run these scores came from. Not in
   * the payload, which holds the random id. */
  runId?: string
  agentRole?: AgentRole
  /** Run rows: which part of this run and agent's records this is. Zero
   * is the one carrying the agent's spend and the run's outcome. */
  partIndex?: number
  /** Proposal rows: the install's own key for the proposal, not in the
   * payload, and the pass the grades are for. */
  proposalId?: string
  pass?: ProposalPass
}

export interface ITelemetryOutbox extends Document<string>, TelemetryOutboxRow {
  _id: string
}

/** Whether a row is a run row. A row with no kind predates proposal
 * records and is one. */
function isRunRow(this: { kind?: TelemetryRecordKind }): boolean {
  return (this.kind ?? 'run') === 'run'
}

function isProposalRow(this: { kind?: TelemetryRecordKind }): boolean {
  return this.kind === 'proposal'
}

const TelemetryOutboxSchema = new Schema<TelemetryOutboxRow>(
  {
    _id: { type: String, default: () => randomUUID() },
    recordId: { type: String, required: true },
    kind: { type: String, enum: TELEMETRY_RECORD_KINDS, default: 'run' },
    // Each kind's own fields are required on that kind only.
    runId: { type: String, required: isRunRow },
    agentRole: { type: String, required: isRunRow, enum: AGENT_ROLES },
    partIndex: { type: Number, required: isRunRow, min: 0 },
    proposalId: { type: String, required: isProposalRow },
    pass: { type: String, required: isProposalRow, enum: PROPOSAL_PASSES },
  },
  { collection: 'telemetryOutbox', timestamps: true },
)

// Generic outbox fields (status, attempts, retryAfter, leaseExpiresAt,
// sentAt, failureReason, payload, transport) plus the claim index.
applyOutboxBaseSchema(TelemetryOutboxSchema)
TelemetryOutboxSchema.path('transport').validate(
  (value: string) => (TELEMETRY_TRANSPORTS as readonly string[]).includes(value),
  `transport must be one of: ${TELEMETRY_TRANSPORTS.join(', ')}`,
)

// One row per record, forever. The id is generated when the record is
// built, so a second row carrying it is a bug rather than a race, and
// this index is what turns that bug into a caught duplicate-key error
// instead of the pool receiving the same measurement twice.
TelemetryOutboxSchema.index({ recordId: 1 }, { name: 'record_unique', unique: true })

// UNIQUE partial dedup on what the row is about, for rows not yet
// settled. The enqueue site checks before inserting, but that check is a
// read and is not atomic with the insert, so two pipeline paths finishing
// the same run at once would both pass it. Terminal rows sit outside the
// filter so this constrains work in flight rather than history.
//
// Limited to rows with a `runId`. A proposal row has none, and without
// the limit every pending proposal row would index as the same empty run
// and collide with the next. Renamed from `run_agent_part_unique_pending`
// because Mongo cannot change an index's filter in place: the boot index
// sync drops the old name and builds this one.
TelemetryOutboxSchema.index(
  { runId: 1, agentRole: 1, partIndex: 1 },
  {
    name: 'run_agent_part_unique_pending_runs',
    unique: true,
    partialFilterExpression: { status: { $in: ['pending', 'inFlight'] }, runId: { $exists: true } },
  },
)

// The same guard for proposal rows: one pending row per pass of a
// proposal, so a grade retried while its first rows are still queued does
// not queue them again.
TelemetryOutboxSchema.index(
  { proposalId: 1, pass: 1 },
  {
    name: 'proposal_pass_unique_pending',
    unique: true,
    partialFilterExpression: { status: { $in: ['pending', 'inFlight'] }, proposalId: { $exists: true } },
  },
)

// TTL on createdAt, 7 days. The delivery cap and the backoff curve
// settle a row well inside that, so the TTL never races one still
// retrying.
TelemetryOutboxSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })

export const TelemetryOutbox = mongoose.model<TelemetryOutboxRow>(
  'TelemetryOutbox',
  TelemetryOutboxSchema,
)
