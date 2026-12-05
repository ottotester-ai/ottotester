/**
 * CandidateProposalOutbox — channel binding of the generic outbox
 * primitive for the candidate-proposer LLM job.
 *
 * One row per `(application × reference-doc)` that needs the LLM
 * proposer to run. Enqueued by:
 *   - The ref-doc upload route after successful persistence (new
 *     uploads).
 *   - The boot-time backfill (pre-Slice-3 reference docs missing an
 *     `extractionStatus === 'done'` marker).
 *   - Future per-doc "re-propose" / section-level "re-propose all"
 *     actions from the Candidates UI (Slice 3C).
 *
 * The proposer transport reads the row, calls `proposeCandidates`
 * with the doc's extracted text, upserts the resulting
 * `CandidateTest` rows under the same applicationId, persists a
 * per-doc `backgroundContext` summary back onto the ref-doc subdoc,
 * and flips the subdoc's `extractionStatus` to `done` (or `failed`).
 *
 * **Channel-specific fields:**
 *   - `workspaceId` — for cascade + scoping. Rows under a hard-
 *     deleted workspace are cleaned up alongside the rest.
 *   - `applicationId` + `referenceDocId` — the row's job target.
 *     Cascade-delete keys when an Application or its individual ref
 *     doc is deleted; the dispatcher tolerates a missing target
 *     gracefully by marking the row `dead`.
 *
 * **Channel-specific retention:** 7 days (matches WebhookOutbox). A
 * proposer job that doesn't settle within ~hours has either
 * succeeded (terminal `sent` row, useful only for debugging in the
 * short window after upload) or hit DLQ via MAX_DELIVERY_ATTEMPTS;
 * either way the row is operationally cold past a week.
 */
import mongoose, { Schema } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { applyOutboxBaseSchema, type OutboxRow } from '@server/domain/outbox/index.js'

/** The one transport this channel ships today — calls the proposer
 * LLM job. Future transports under the same outbox (e.g. a
 * pure-rules-based "fast path" extractor) would set their own value. */
export const CANDIDATE_PROPOSAL_TRANSPORTS = ['candidate-proposer'] as const
export type CandidateProposalTransport = (typeof CANDIDATE_PROPOSAL_TRANSPORTS)[number]

/** Candidate-proposal outbox row — channel-specific overlay on the
 * generic `OutboxRow`. The `payload` field carries any per-row
 * options the proposer needs (currently unused; reserved for future
 * "re-propose with model X" / "re-propose section Y" knobs). */
export interface CandidateProposalOutboxRow extends OutboxRow {
  transport: CandidateProposalTransport
  workspaceId: string
  applicationId: string
  /** FK to the embedded ref-doc subdoc on `Application`. The row's
   * job target. The transport tolerates a missing target gracefully
   * (the ref doc could have been deleted between enqueue and
   * dispatch) by marking the row `dead`. */
  referenceDocId: string
  /** Stable id of the user who triggered this proposal.
   * Set at enqueue time when a user is present (the upload + re-propose
   * routes); the transport threads it into out-of-run spend accounting
   * so the proposal's LLM cost attributes to that user. Absent on the
   * boot-backfill enqueue (no user context) and on existing rows —
   * those resolve to the reserved `system` bucket. Optional/
   * additive; no migration. Holds the regex-safe user id, never an
   * email (see `TestRun.triggeredByUserId`). */
  triggeredByUserId?: string
}


const CandidateProposalOutboxSchema = new Schema<CandidateProposalOutboxRow>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    applicationId: { type: String, required: true, index: true },
    referenceDocId: { type: String, required: true, index: true },
    // Triggering user id. Optional; absent on backfill + legacy
    // rows, which spend accounting buckets under `system`. Not indexed — read
    // off the claimed row, never queried by user.
    triggeredByUserId: { type: String },
  },
  { timestamps: true },
)

// Generic outbox fields (status, attempts, retryAfter, leaseExpiresAt,
// sentAt, failureReason, payload, transport) + the dispatcher claim
// index. Schema-level transport is loose (string); the channel
// constrains via the validator below for a clean error on malformed
// inserts.
applyOutboxBaseSchema(CandidateProposalOutboxSchema)
CandidateProposalOutboxSchema.path('transport').validate(
  (value: string) => (CANDIDATE_PROPOSAL_TRANSPORTS as readonly string[]).includes(value),
  `transport must be one of: ${CANDIDATE_PROPOSAL_TRANSPORTS.join(', ')}`,
)

// UNIQUE partial dedup index on (applicationId, referenceDocId) for
// non-terminal rows. Two concurrent enqueue paths racing on the same
// doc would both pass the application-layer `hasPendingForReferenceDoc`
// predicate (it's a read; not atomic with the subsequent insert), so
// the dedup invariant has to live at the storage layer. Marking the
// index UNIQUE — combined with the partial filter scoped to
// non-terminal statuses — makes the second insert fail with
// E11000 / DuplicateKeyError; the enqueue site catches that and
// returns 'already-queued' (the same outcome the precheck would
// have produced in the un-raced case).
//
// Terminal statuses (`sent`, `dead`) are intentionally outside the
// partial filter so a legitimate re-propose action (3C) can enqueue
// fresh proposer jobs for a doc whose prior job already settled —
// the constraint targets duplicates of CURRENTLY-RUNNING jobs only.
CandidateProposalOutboxSchema.index(
  { applicationId: 1, referenceDocId: 1 },
  {
    name: 'app_doc_unique_pending',
    unique: true,
    partialFilterExpression: { status: { $in: ['pending', 'inFlight'] } },
  },
)

// TTL on createdAt — 7 days. Tighter than notifications (30) because
// the row is only useful for short-window debugging post-upload; the
// candidate write outcome is already reflected in the
// `applicationCandidateTests` collection. The dispatcher's
// MAX_DELIVERY_ATTEMPTS=5 with the proposer-channel backoff curve
// terminates rows well inside the 7-day window so the TTL never
// races a still-retrying row.
CandidateProposalOutboxSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 7 * 24 * 60 * 60 },
)

export const CandidateProposalOutbox = mongoose.model<CandidateProposalOutboxRow>(
  'CandidateProposalOutbox',
  CandidateProposalOutboxSchema,
)
