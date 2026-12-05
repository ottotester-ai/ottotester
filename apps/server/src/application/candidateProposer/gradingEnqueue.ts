/**
 * Application-layer enqueue for the candidate-grading job.
 *
 * Called from both proposing transports, right after their upsert:
 * reference documents and imported issues. `buildGradingPayload` is
 * deliberately the ONLY place a grading payload is assembled. Two call
 * sites hand-building the same shape is how a field goes missing, and the
 * fields here are exactly the kind that vanish quietly: drop `passUsage`
 * and every score row simply carries no cost, with nothing failing
 * anywhere.
 *
 * Mirrors `enqueue.ts` next door, including its failure policy: this
 * function does NOT throw. By the time it runs, the candidates are
 * already saved and the source is already marked done, so a queue
 * write that fails must not undo a proposal that succeeded. The cost
 * of losing one grade is a gap in a reporting chart.
 */
import {
  enqueueCandidateGrading,
  hasPendingForProposal,
} from '@server/domain/candidateTests/candidateGradingOutboxRepository.js'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'
import type { ProposedCandidateRaw, RemovedBeforeSave } from './proposeCandidates.js'
import type { PassUsage } from './proposalScoring.js'

/**
 * Everything the grade needs, carried rather than looked up.
 *
 * The job must not re-read its inputs. The upsert dedupes by content
 * fingerprint, so re-reading the written candidates can return a
 * different set and mis-pair every score against its ordinal, and
 * re-reading the source text would grade against whatever a refresh or
 * a delete left behind. Carrying the inputs makes the job immune to
 * anything that happens to the source after it is queued.
 */
export interface CandidateGradingPayload {
  /** Frames the content type for the judge, exactly as it framed it
   * for the proposer. */
  filename: string
  /** The text the candidates were proposed FROM. Grading fidelity
   * against different text would score the wrong thing. */
  extractedText: string
  /** The pre-refine set. Ordinal is its index here, and that index is
   * the pairing key across both passes. */
  kept: ProposedCandidateRaw[]
  /** The post-refine set. */
  refined: ProposedCandidateRaw[]
  /** One source ordinal per survivor, in order. The alignment contract
   * `refineCandidates` produces; `scoreCandidatePasses` refuses to
   * score the refiner pass if it does not line up. */
  refinedSourceOrdinals: number[]
  /** Every ordinal the refiner kept, before duplicates of existing tests
   * were dropped. `refinedSourceOrdinals` is filtered after that drop to
   * line up with the saved ids, so it cannot say what the refiner itself
   * decided; the telemetry record reports that decision.
   * Optional because a grade queued before this field existed lacks it. */
  refinerKeptOrdinals?: number[]
  /** The tests the proposal removed before the save, and the step that
   * removed each. With `refinerKeptOrdinals`, it lets the grade
   * record why every test without an id was not saved: anything the
   * proposal kept and the save has no id for went to the duplicate check.
   * Optional because a grade queued before this field existed lacks it,
   * and its rows then record no reason. */
  removedBeforeSave?: RemovedBeforeSave[]
  /** The upsert's authoritative ids, positionally aligned with
   * `refinedSourceOrdinals`. Carried because re-deriving them later
   * would mis-pair, per the note above. */
  candidateIds: string[]
  /** Stamped on the score rows so the leaderboard can group by the
   * model that actually produced each pass. */
  proposerModel: string
  refinerModel: string
  /** Whether a refiner read the tests. When it didn't, no model is credited
   * with the second pass. Optional because a grade queued before this
   * existed lacks it, and is graded as if one had, as it was then. */
  refinerUsed?: boolean
  /** The proposer's and refiner's whole-proposal tokens and cost.
   * Computed by the proposing job because it reads token trackers that
   * exist only there; the grading job cannot rebuild them. */
  passUsage: { proposer: PassUsage; refiner: PassUsage }
}

/** What a proposing transport knows once its save is done, for
 * {@link buildGradingPayload}. */
export interface GradingPayloadInput {
  filename: string
  extractedText: string
  /** The proposal's own grading inputs (`proposeResult.grading`). */
  grading: { kept: ProposedCandidateRaw[]; refinedSourceOrdinals: number[]; removedBeforeSave: RemovedBeforeSave[]; refinerUsed: boolean }
  /** Every test the refiner kept (`proposeResult.output.candidates`),
   * index-parallel to `grading.refinedSourceOrdinals`. */
  refinedAll: ProposedCandidateRaw[]
  /** Indices into `refinedAll` of the tests the save was given, in the
   * order it was given them, so they line up with `candidateIds`. */
  savedIndices: number[]
  /** Indices into `refinedAll` the transport left out because a person
   * unticked their part after the read began. Document proposals only. */
  partExcludedIndices?: number[]
  /** The upsert's ids, one per saved index. */
  candidateIds: readonly string[]
  proposerModel: string
  refinerModel: string
  passUsage: CandidateGradingPayload['passUsage']
}

/**
 * The grading payload for one saved proposal.
 *
 * `refined` and `refinedSourceOrdinals` are filtered to what the save was
 * given, so they stay index-parallel to the upsert's `candidateIds`: the
 * ordinal contract the grade refuses a round without. `kept` is the
 * pre-refine set, so it stays whole. `refinerKeptOrdinals` is unfiltered:
 * what the refiner itself kept, duplicates and unticked parts included.
 * The proposal's own removals come first in `removedBeforeSave`, then any
 * test left out for its part, so the report does not read those as
 * duplicates.
 */
export function buildGradingPayload(input: GradingPayloadInput): CandidateGradingPayload {
  const { grading, refinedAll, savedIndices } = input
  return {
    filename: input.filename,
    extractedText: input.extractedText,
    kept: grading.kept,
    refined: savedIndices.map(i => refinedAll[i]!),
    refinedSourceOrdinals: savedIndices.map(i => grading.refinedSourceOrdinals[i]!),
    refinerKeptOrdinals: [...grading.refinedSourceOrdinals],
    removedBeforeSave: [
      ...grading.removedBeforeSave,
      ...(input.partExcludedIndices ?? []).map(i => ({
        ordinal: grading.refinedSourceOrdinals[i]!,
        by: 'partExcluded' as const,
      })),
    ],
    candidateIds: [...input.candidateIds],
    proposerModel: input.proposerModel,
    refinerModel: input.refinerModel,
    refinerUsed: grading.refinerUsed,
    passUsage: input.passUsage,
  }
}

export interface EnqueueGradingInput {
  workspaceId: string
  applicationId: string
  /** The proposing row's id. Becomes `proposalId` on every score. */
  proposalId: string
  /** Document-sourced proposals only, and diagnostics only. */
  referenceDocId?: string
  triggeredByUserId?: string
  payload: CandidateGradingPayload
}

export interface EnqueueGradingResult {
  /** `nothing-to-grade` is deliberately NOT folded into
   * `already-queued`: one means a grade is running and one means there
   * was never anything to grade, and a log that cannot tell them apart
   * is a log that hides an empty proposal. */
  kind: 'enqueued' | 'already-queued' | 'nothing-to-grade' | 'enqueue-failed'
  reason?: string
}

/** Queue the grade for a proposal that has just been saved. */
export async function enqueueGradingForProposal(
  input: EnqueueGradingInput,
): Promise<EnqueueGradingResult> {
  // Nothing to grade means no row. An empty proposal would otherwise
  // queue a job that resolves to zero score records and spends a
  // model call proving it.
  if (input.payload.kept.length === 0) {
    return { kind: 'nothing-to-grade' }
  }

  try {
    if (await hasPendingForProposal(input.proposalId)) {
      return { kind: 'already-queued' }
    }
  } catch (e) {
    // A predicate failure must not block the enqueue. The partial
    // unique index is the storage-layer last word if we are racing.
    console.warn(
      `[candidateGrading] hasPendingForProposal check failed for ` +
        `proposal=${input.proposalId}; pushing through:`,
      e,
    )
  }

  try {
    await enqueueCandidateGrading({
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      proposalId: input.proposalId,
      ...(input.referenceDocId ? { referenceDocId: input.referenceDocId } : {}),
      ...(input.triggeredByUserId ? { triggeredByUserId: input.triggeredByUserId } : {}),
      // Cast at the boundary: the repository keeps the payload opaque
      // so `domain/` does not import an application type, and this is
      // the layer that owns the shape.
      payload: input.payload as unknown as Record<string, unknown>,
    })
    return { kind: 'enqueued' }
  } catch (e) {
    // A duplicate key from the partial unique index means a concurrent
    // enqueue won the race, which is the same outcome the precheck would
    // have reported. Matched on the driver's error code rather than the
    // message text, via the shared outbox helper, so a driver that
    // rewords the message cannot turn a race into a reported failure.
    // Anything else is a real write failure, and the proposal still
    // succeeded either way.
    if (isDuplicateKeyError(e)) return { kind: 'already-queued' }
    const reason = e instanceof Error ? e.message : String(e)
    console.warn(
      `[candidateGrading] failed to enqueue grading for proposal=${input.proposalId}:`,
      e,
    )
    return { kind: 'enqueue-failed', reason }
  }
}
