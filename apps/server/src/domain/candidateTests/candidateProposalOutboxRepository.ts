/**
 * Repository for the `candidateProposalOutboxes` collection.
 *
 * Thin per-channel binding of the generic outbox primitive from
 * `domain/outbox/`. Lives inside `domain/candidateTests/` because
 * the outbox produces `CandidateTest` rows — colocating it with the
 * entity it produces matches the precedent set by notifications
 * (`domain/notifications/notificationOutboxRepository.ts`).
 *
 * The generic mechanics (claim/lease/backoff/DLQ state machine,
 * dispatcher index, status taxonomy) live in `domain/outbox/`. This
 * file owns only the candidate-proposal-channel specifics:
 *
 *   - Wraps `createOutboxRepository(CandidateProposalOutbox)` to bind
 *     the row type — every consumer (the dispatcher, the enqueue
 *     site in the application layer, the backfill) goes through this
 *     module.
 *   - Layers a typed `enqueueCandidateProposal()` helper on top so
 *     the application layer doesn't reach into the generic
 *     `repo.enqueue(...)` shape (which takes an opaque payload).
 *   - Exposes a `hasPendingForReferenceDoc()` predicate the enqueue
 *     site uses as defense-in-depth against double-enqueue (the
 *     partial dedup index on the outbox collection enforces the
 *     same invariant at the storage layer; this predicate avoids a
 *     constraint-violation round trip in the common case).
 */
import {
  CandidateProposalOutbox,
  type CandidateProposalOutboxRow,
  type CandidateProposalTransport,
} from '@server/db/models/CandidateProposalOutbox.js'
import {
  createOutboxRepository,
  type OutboxRepository,
} from '@server/domain/outbox/index.js'

/** The channel's transport name — there's exactly one (the LLM
 * proposer) today. Exported for the application-layer dispatcher
 * + tests so the magic-string lives in one place. */
export const CANDIDATE_PROPOSER_TRANSPORT_NAME: CandidateProposalTransport = 'candidate-proposer'

/** A document read gets this many tries in all. Someone is usually
 * watching the read, and five tries spread over 40 minutes only kept
 * them waiting on a failure. Read by the transport too, so the screen
 * can tell a try that will be repeated from the last one. */
export const CANDIDATE_PROPOSER_MAX_ATTEMPTS = 2

/** Seconds to wait before each retry, indexed by tries already failed.
 * One entry: the second try starts 2 minutes after the first fails.
 * Here rather than beside the dispatcher because the transport, which the
 * dispatcher imports, needs it to say when the next try is. */
export const CANDIDATE_PROPOSER_RETRY_SECONDS: readonly number[] = [120]

/** Generic-outbox-repo binding bound to this channel's row type. Use
 * the named exports below (`enqueueCandidateProposal`,
 * `hasPendingForReferenceDoc`) at the application layer; the bare
 * `repository` is exposed only for the dispatcher loop's
 * `claimOne` / `markSent` / `markFailed` / `markDead` calls. */
const repository: OutboxRepository<CandidateProposalOutboxRow> =
  createOutboxRepository<CandidateProposalOutboxRow>(CandidateProposalOutbox, {
    maxAttempts: CANDIDATE_PROPOSER_MAX_ATTEMPTS,
  })

/** Re-export the bound repository for the dispatcher boot wiring. */
export const candidateProposalOutboxRepository = repository

// ── Typed enqueue ───────────────────────────────────────────

export interface EnqueueCandidateProposalInput {
  workspaceId: string
  applicationId: string
  referenceDocId: string
  /** Stable id of the user who triggered this proposal. Set
   * by the upload + re-propose routes; omitted by the boot-backfill.
   * Persisted on the outbox row and read by the transport to attribute
   * the proposal's out-of-run LLM spend. */
  triggeredByUserId?: string
}

/** Enqueue a row for the candidate-proposer transport. The generic
 * `enqueue` takes an opaque payload + transport name; this helper
 * fills both in correctly so the application layer can call
 * `enqueueCandidateProposal({...})` without having to know the
 * channel internals. */
export async function enqueueCandidateProposal(
  input: EnqueueCandidateProposalInput,
): Promise<CandidateProposalOutboxRow> {
  return repository.enqueue({
    transport: CANDIDATE_PROPOSER_TRANSPORT_NAME,
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    referenceDocId: input.referenceDocId,
    // Stamp the triggering user only when present, so backfill
    // + legacy rows stay free of the field (→ the `system` bucket).
    ...(input.triggeredByUserId
      ? { triggeredByUserId: input.triggeredByUserId }
      : {}),
    // No per-row options today. Reserved for future "re-propose
    // with model X" / "re-propose only section Y" knobs surfaced by
    // the re-propose UI.
    payload: {},
  })
}

/** Defense-in-depth predicate: returns true when there's already a
 * non-terminal (`pending` or `inFlight`) outbox row for this
 * (applicationId, referenceDocId). The partial dedup index on the
 * outbox collection enforces the same invariant at storage; this
 * predicate lets the enqueue site avoid the constraint-violation
 * round trip in the common case. */
export async function hasPendingForReferenceDoc(
  applicationId: string,
  referenceDocId: string,
): Promise<boolean> {
  const existing = await CandidateProposalOutbox.findOne({
    applicationId,
    referenceDocId,
    status: { $in: ['pending', 'inFlight'] },
  })
    .select({ _id: 1 })
    .lean<{ _id: string } | null>()
    .exec()
  return existing !== null
}
