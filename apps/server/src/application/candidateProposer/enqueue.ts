/**
 * Application-layer enqueue for the candidate-proposer job.
 *
 * Called from two sites:
 *   - The ref-doc upload route, right after `pushReferenceDoc`
 *     succeeds (new uploads kick off proposer immediately).
 *   - The boot-time backfill, for pre-3A reference docs that
 *     pre-date this slice.
 *
 * Wraps the domain-layer `enqueueCandidateProposal` with two
 * application-layer concerns:
 *
 *   1. **Defense-in-depth dedup.** The outbox model has a partial
 *      unique-ish index on `(applicationId, referenceDocId,
 *      status:{pending,inFlight})` so a race can't queue the
 *      proposer twice for the same doc. The pre-flight
 *      `hasPendingForReferenceDoc` check avoids the
 *      constraint-violation round trip in the common case (and is
 *      what the upload route relies on — the route's response is
 *      201 even when this returns "already queued").
 *   2. **Status-bootstrap.** Before enqueueing, flip the ref doc's
 *      `extractionStatus` from `undefined` (or `'failed'`) to
 *      `'pending'` so the UI shows the new state immediately. The
 *      transport itself moves status from `'pending'` →
 *      `'extracting'` → `'done'`/`'failed'`; this enqueue site is
 *      the only place `'pending'` gets set.
 *
 * Failure policy: this function does NOT throw. Both the upload
 * route and the backfill treat a failure here as soft (the upload
 * succeeded; the proposer didn't fire; the next backfill pass will
 * retry). Errors are logged via console.warn — the dispatcher
 * doesn't take a logger and adding one for this single call site
 * would introduce a new pattern.
 */
import {
  enqueueCandidateProposal,
  hasPendingForReferenceDoc,
} from '@server/domain/candidateTests/candidateProposalOutboxRepository.js'
import { setReferenceDocExtractionStatus } from '@server/domain/applications/applicationRepository.js'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'

export interface EnqueueProposerInput {
  workspaceId: string
  applicationId: string
  referenceDocId: string
  /** Stable id of the user who triggered this proposal.
   * Supplied by the upload + re-propose routes (`req.user?.id`); the
   * boot-backfill omits it. Threaded onto the outbox row so the
   * transport can attribute the proposal's out-of-run LLM spend. */
  triggeredByUserId?: string
}

export interface EnqueueProposerResult {
  kind: 'enqueued' | 'already-queued' | 'enqueue-failed'
  reason?: string
}

/** Enqueue a candidate-proposer job for a single ref doc, idempotently.
 * See module docstring for the soft-failure policy. */
/** Whether a read of this document is queued or running. A read in
 * rounds keeps its job queued between rounds, so this is true from the
 * first round to the last. Starting over in that window would delete
 * tests the running read then writes its old progress over, so the
 * re-read routes refuse it. A document left showing "Extracting…" with
 * no job is not being read and can be started over. */
export async function isReferenceDocBeingRead(applicationId: string, referenceDocId: string): Promise<boolean> {
  return hasPendingForReferenceDoc(applicationId, referenceDocId)
}

export async function enqueueProposerForReferenceDoc(
  input: EnqueueProposerInput,
): Promise<EnqueueProposerResult> {
  // Skip when a non-terminal outbox row already targets this doc.
  // Two paths through this function for the same (app, doc) racing
  // would hit the dedup check; the partial index on the outbox
  // collection is the storage-layer last word.
  try {
    if (await hasPendingForReferenceDoc(input.applicationId, input.referenceDocId)) {
      return { kind: 'already-queued' }
    }
  } catch (e) {
    // A predicate failure shouldn't block the enqueue — log + push
    // through. The outbox dedup index will catch the duplicate if
    // we end up racing.
    console.warn(
      `[candidateProposer] hasPendingForReferenceDoc check failed for ` +
        `app=${input.applicationId} doc=${input.referenceDocId}; pushing through:`,
      e,
    )
  }

  // Set status='pending' before enqueueing so the UI shows the
  // user-visible transition (especially on the upload route where
  // the upload response carries no proposer status; the next list
  // refresh sees `'pending'`).
  try {
    await setReferenceDocExtractionStatus(input.applicationId, input.referenceDocId, 'pending')
  } catch (e) {
    // Status-write failures are non-fatal (the UI just shows stale
    // state). Log + push through; the transport will eventually
    // flip status to 'extracting' anyway.
    console.warn(
      `[candidateProposer] failed to set extractionStatus='pending' for ` +
        `app=${input.applicationId} doc=${input.referenceDocId}:`,
      e,
    )
  }

  try {
    await enqueueCandidateProposal({
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      referenceDocId: input.referenceDocId,
      // Forward the triggering user (undefined for backfill).
      triggeredByUserId: input.triggeredByUserId,
    })
    return { kind: 'enqueued' }
  } catch (e) {
    // Storage-layer E11000 from the outbox's unique partial index
    // means a concurrent enqueue beat this one to the constraint —
    // semantically the same outcome as the precheck's
    // `'already-queued'` (just one less round trip). Map it
    // explicitly so the application caller doesn't treat the
    // collision as a real enqueue failure.
    if (isDuplicateKeyError(e)) {
      return { kind: 'already-queued' }
    }
    const reason = e instanceof Error ? e.message : String(e)
    // Don't unwind the status — it stays at 'pending' so a future
    // backfill pass picks it up. Log so a persistent enqueue failure
    // (e.g. Mongo down) is visible in operator logs.
    console.warn(
      `[candidateProposer] failed to enqueue proposer for ` +
        `app=${input.applicationId} doc=${input.referenceDocId}:`,
      e,
    )
    return { kind: 'enqueue-failed', reason }
  }
}
