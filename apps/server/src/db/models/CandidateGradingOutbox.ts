/**
 * CandidateGradingOutbox — channel binding of the generic outbox
 * primitive for grading proposed candidates after they are saved.
 *
 * Grading used to run inside the proposing job, before the candidates
 * were written. It is the slowest and most expensive stage and it
 * changes nothing: neither pass filters, reorders or edits a candidate,
 * and the scores are read only by the reporting dashboards. So the user
 * waited minutes on a spinner for tests that were already finished, and
 * the proposing queue stayed blocked behind work nobody was waiting on.
 * Now the proposing job saves, settles, and enqueues one of these; this
 * channel grades on its own poll loop.
 *
 * One row per proposal. Both proposing paths enqueue the same shape:
 * reference documents and imported issues. The grade does not care
 * where the text came from, so there is no source discriminator.
 *
 * **Channel-specific fields:**
 *   - `workspaceId` — scoping + cascade, same as every other channel.
 *   - `applicationId` — the scope the score rows are written under.
 *   - `proposalId` — the PROPOSING row's id, not this row's. It is the
 *     key `CandidateScore` pairs on, so every report that joins scores
 *     to proposals depends on it being carried through unchanged.
 *   - `referenceDocId` — optional, diagnostics only. Absent for
 *     issue-sourced proposals, and nothing reads it to do the work.
 *
 * **Everything the grade needs is in `payload`.** That is deliberate,
 * not laziness: the job must not re-read the source. The save dedupes
 * by content fingerprint, so re-reading the written candidates can
 * return a different set and mis-pair every score against its ordinal,
 * and re-reading the document text would grade against whatever a
 * refresh replaced it with. A row that carries its own inputs cannot
 * be corrupted by anything that happens after it is queued. The
 * payload's shape is owned by the application layer, per the base
 * schema's contract that only the channel's transport inspects it.
 *
 * **Channel-specific retention:** 7 days on `createdAt`, matching the
 * proposal outbox. A grading row is useful for short-window debugging
 * and nothing else; the scores it produces live in `candidateScore`.
 */
import mongoose, { Schema } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { applyOutboxBaseSchema, type OutboxRow } from '@server/domain/outbox/index.js'

/** The one transport this channel ships — grades a settled proposal. */
export const CANDIDATE_GRADING_TRANSPORTS = ['candidate-grading'] as const
export type CandidateGradingTransport = (typeof CANDIDATE_GRADING_TRANSPORTS)[number]

/** Candidate-grading outbox row — channel-specific overlay on the
 * generic `OutboxRow`. */
export interface CandidateGradingOutboxRow extends OutboxRow {
  transport: CandidateGradingTransport
  workspaceId: string
  applicationId: string
  /** The PROPOSING outbox row's id. Carried, never regenerated: it is
   * the `proposalId` stamped on every `CandidateScore` and the key the
   * BI reports join on. Also this channel's dedup key. */
  proposalId: string
  /** Diagnostics only, and only for document-sourced proposals. The
   * job reads nothing from the document, so a deleted document does
   * not fail or invalidate a queued grade. */
  referenceDocId?: string
  /** Stable id of the user whose action caused the proposal, threaded
   * through so the auditor's spend attributes to them rather than to
   * `system`. Absent for backfill-triggered work, same as the
   * proposal channel. */
  triggeredByUserId?: string
}


const CandidateGradingOutboxSchema = new Schema<CandidateGradingOutboxRow>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    applicationId: { type: String, required: true, index: true },
    proposalId: { type: String, required: true },
    // Not indexed: never queried by, carried so a human reading a stuck
    // row can tell which document it came from.
    referenceDocId: { type: String },
    triggeredByUserId: { type: String },
  },
  { timestamps: true },
)

// Generic outbox fields (status, attempts, retryAfter, leaseExpiresAt,
// sentAt, failureReason, payload, transport) + the dispatcher claim
// index. Schema-level transport is loose (string); the channel
// constrains via the validator below for a clean error on malformed
// inserts.
applyOutboxBaseSchema(CandidateGradingOutboxSchema)
CandidateGradingOutboxSchema.path('transport').validate(
  (value: string) => (CANDIDATE_GRADING_TRANSPORTS as readonly string[]).includes(value),
  `transport must be one of: ${CANDIDATE_GRADING_TRANSPORTS.join(', ')}`,
)

// UNIQUE partial dedup index on `proposalId` for non-terminal rows: one
// grading job per proposal at a time. The enqueue site's precheck is a
// read and so is not atomic with the insert that follows it, which is
// why the invariant lives at the storage layer too. A duplicate insert
// fails with E11000 and the enqueue site reads that as 'already-queued'.
//
// Terminal statuses (`sent`, `dead`) sit outside the filter on purpose,
// so a re-propose of the same source can grade again — the constraint
// targets duplicates of a CURRENTLY-RUNNING grade, nothing else. Same
// shape as the proposal channel's index, for the same reason.
CandidateGradingOutboxSchema.index(
  { proposalId: 1 },
  {
    name: 'proposal_unique_pending',
    unique: true,
    partialFilterExpression: { status: { $in: ['pending', 'inFlight'] } },
  },
)

// TTL on createdAt — 7 days, matching the proposal outbox. The scores
// are the durable output; the row is short-window debugging only. The
// channel's backoff curve terminates rows well inside a week, so the
// TTL never races a still-retrying row.
CandidateGradingOutboxSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 7 * 24 * 60 * 60 },
)

export const CandidateGradingOutbox = mongoose.model<CandidateGradingOutboxRow>(
  'CandidateGradingOutbox',
  CandidateGradingOutboxSchema,
)
