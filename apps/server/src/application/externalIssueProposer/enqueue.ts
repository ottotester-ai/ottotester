/**
 * Application-layer enqueue for the external-issue ingest job.
 *
 * `enqueueIssueIngest` is the trigger- and provider-agnostic seam: the
 * manual "import selected issues" action and a future continuous sync
 * (epic Slice 5) call it identically. It takes the external IDENTITY the
 * caller already has (from the Slice 1b browser or a sync's `listIssues`),
 * so enqueue does NO Jira fetch and returns immediately — the dispatcher
 * re-fetches the CURRENT content later (never replaying stored content).
 *
 * Soft-failure like the proposer enqueue: never throws; a raced
 * double-enqueue (E11000 on the partial-unique index) maps to
 * `already-queued`, the same outcome the pre-flight dedup produces.
 */
import {
  enqueueExternalIssueProposal,
  hasPendingForIssue,
} from '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'

export interface EnqueueIssueIngestInput {
  workspaceId: string
  applicationId: string
  provider: string
  connectionId: string
  projectId: string
  /** Stable per-provider issue identity (the dedup key) — NOT the display
   * key. */
  externalId: string
  /** Display key (`PROJ-123`) — the dispatcher's re-fetch handle. */
  displayKey: string
  /** Raw provider type discriminator (`type.id`). */
  issueType: string
  /** The issue's label ids as listed; the job replaces them with what it
   * reads. */
  issueLabelIds?: string[]
  /** Finds the issue after a rename, when the tracker gives one. */
  readHandle?: string
  /** OBSERVED revision at enqueue (the dispatcher re-fetches the current). */
  revisionToken: string
  /** Issue summary snapshot at import (for the Slice 3 coverage gap list). */
  summary?: string
  triggeredByUserId?: string
}

export interface EnqueueIssueIngestResult {
  kind: 'enqueued' | 'already-queued' | 'enqueue-failed'
  reason?: string
}

/** Enqueue an ingest job for a single external issue, idempotently. */
export async function enqueueIssueIngest(
  input: EnqueueIssueIngestInput,
): Promise<EnqueueIssueIngestResult> {
  try {
    if (await hasPendingForIssue(input.applicationId, input.provider, input.connectionId, input.externalId)) {
      return { kind: 'already-queued' }
    }
  } catch (e) {
    console.warn(
      '[externalIssueProposer] hasPendingForIssue check failed for app=%s issue=%s; pushing through:', input.applicationId, input.displayKey,
      e,
    )
  }

  try {
    await enqueueExternalIssueProposal({
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      provider: input.provider,
      connectionId: input.connectionId,
      projectId: input.projectId,
      externalId: input.externalId,
      displayKey: input.displayKey,
      issueType: input.issueType,
      issueLabelIds: input.issueLabelIds,
      readHandle: input.readHandle,
      revisionToken: input.revisionToken,
      summary: input.summary,
      triggeredByUserId: input.triggeredByUserId,
    })
    return { kind: 'enqueued' }
  } catch (e) {
    // A concurrent enqueue beat this one to the partial-unique index —
    // semantically the same as the precheck's `already-queued`.
    if (isDuplicateKeyError(e)) return { kind: 'already-queued' }
    const reason = e instanceof Error ? e.message : String(e)
    console.warn(
      '[externalIssueProposer] failed to enqueue ingest for app=%s issue=%s:', input.applicationId, input.displayKey,
      e,
    )
    return { kind: 'enqueue-failed', reason }
  }
}
