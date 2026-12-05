/**
 * Repository for the `candidategradingoutboxes` collection.
 *
 * Thin per-channel binding of the generic outbox primitive from
 * `domain/outbox/`, and the exact shape its sibling
 * `candidateProposalOutboxRepository.ts` has. It lives here for the
 * same reason that one does: the work it queues produces
 * `CandidateScore` rows about `CandidateTest` rows, so it sits beside
 * the entity it is about.
 *
 * The generic mechanics (claim/lease/backoff/DLQ state machine,
 * dispatcher index, status taxonomy) live in `domain/outbox/`. This
 * file owns only the grading channel's specifics:
 *
 *   - Binds `createOutboxRepository` to this channel's row type.
 *   - A typed `enqueueCandidateGrading()` so the application layer
 *     never has to know the generic `enqueue(...)` shape.
 *   - A `hasPendingForProposal()` predicate the enqueue site uses to
 *     avoid a constraint-violation round trip in the common case.
 *
 * **The payload stays opaque here.** Its shape belongs to the
 * application layer, which is the only thing that builds or reads it,
 * per the base schema's contract. Typing it in this layer would mean
 * importing an application type into `domain/`, which is the wrong
 * direction.
 */
import {
  CandidateGradingOutbox,
  type CandidateGradingOutboxRow,
  type CandidateGradingTransport,
} from '@server/db/models/CandidateGradingOutbox.js'
import {
  createOutboxRepository,
  type OutboxRepository,
} from '@server/domain/outbox/index.js'

/** The channel's transport name. Exported so the dispatcher wiring and
 * the tests share one spelling rather than a magic string each. */
export const CANDIDATE_GRADING_TRANSPORT_NAME: CandidateGradingTransport = 'candidate-grading'

/** Generic-outbox-repo binding bound to this channel's row type. Use
 * the named exports below at the application layer; the bare
 * `repository` is exposed only for the dispatcher loop's
 * `claimOne` / `markSent` / `markFailed` / `markDead` calls. */
const repository: OutboxRepository<CandidateGradingOutboxRow> =
  createOutboxRepository<CandidateGradingOutboxRow>(CandidateGradingOutbox)

/** Re-export the bound repository for the dispatcher boot wiring. */
export const candidateGradingOutboxRepository = repository

// ── Typed enqueue ───────────────────────────────────────────

export interface EnqueueCandidateGradingInput {
  workspaceId: string
  applicationId: string
  /** The PROPOSING row's id. Carried onto the row and stamped on every
   * score as `proposalId`; regenerating it here would silently break
   * every report that joins scores to proposals. */
  proposalId: string
  /** Diagnostics only, and only for document-sourced proposals. */
  referenceDocId?: string
  triggeredByUserId?: string
  /** Everything the grade needs, built and read by the application
   * layer. Opaque to this module by design. */
  payload: Record<string, unknown>
}

/** Enqueue a row for the candidate-grading transport. */
export async function enqueueCandidateGrading(
  input: EnqueueCandidateGradingInput,
): Promise<CandidateGradingOutboxRow> {
  return repository.enqueue({
    transport: CANDIDATE_GRADING_TRANSPORT_NAME,
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    proposalId: input.proposalId,
    // Both optional fields are omitted rather than written as
    // undefined, so a row without them stays free of the key — the
    // same shape the proposal channel keeps for `triggeredByUserId`.
    ...(input.referenceDocId ? { referenceDocId: input.referenceDocId } : {}),
    ...(input.triggeredByUserId ? { triggeredByUserId: input.triggeredByUserId } : {}),
    payload: input.payload,
  })
}

/** Defense-in-depth predicate: true when a non-terminal (`pending` or
 * `inFlight`) row already grades this proposal. The partial unique
 * index enforces the same invariant at storage; this only saves the
 * round trip in the common case. */
export async function hasPendingForProposal(proposalId: string): Promise<boolean> {
  const existing = await CandidateGradingOutbox.findOne({
    proposalId,
    status: { $in: ['pending', 'inFlight'] },
  })
    .select({ _id: 1 })
    .lean<{ _id: string } | null>()
    .exec()
  return existing !== null
}
