/**
 * Repository for the `candidateRetrievals` analytics collection.
 *
 * Write-only at the call site — every planner kickoff records one
 * row. Reads are deferred to a future BI surface (analytics
 * dashboard, threshold-tuning sweeps) and aren't exposed here yet.
 *
 * Lives in `domain/candidateTests/` because the log row is an
 * artifact of the candidate-tests domain (it records what got
 * retrieved + how it was scored + what was injected). Same
 * single-ownership rule the rest of this module follows.
 *
 * Failure policy: best-effort. A log write failing (Mongo down,
 * connection blip) MUST NOT crash the planner — the augmentation
 * call site catches + logs + proceeds. Analytics rows are
 * recoverable (you can re-run with verbose logging to reconstruct
 * a missing window); a crashed planner is not.
 */
import {
  CandidateRetrieval,
  type ICandidateRetrieval,
  type CandidateRetrievalResultRow,
} from '@server/db/models/CandidateRetrieval.js'
import { randomUUID } from 'crypto'

/** Shape the augmentation orchestrator passes — every field
 * required (no implicit defaults at this layer; the orchestrator
 * computed them). The repo's job is to persist verbatim. */
export interface RecordCandidateRetrievalInput {
  workspaceId: string
  applicationId: string
  runId?: string
  testCaseId?: string

  queryText: string
  embeddingModel: string
  embeddingDimensions: number

  threshold: number
  kRequested: number
  results: CandidateRetrievalResultRow[]
  injectedCount: number
  backgroundContextBytesInjected: number

  augmentationEnabled: boolean
  failureReason?: string
  durationMs: number
}

/** Insert one log row. Best-effort: catches + logs internally so
 * the planner's caller doesn't have to wrap this in another
 * try/catch. Returns the row's id on success, `null` on failure
 * (caller may ignore the return). */
export async function recordCandidateRetrieval(
  input: RecordCandidateRetrievalInput,
): Promise<string | null> {
  try {
    const id = randomUUID()
    const doc: Partial<ICandidateRetrieval> = {
      _id: id,
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      runId: input.runId,
      testCaseId: input.testCaseId,
      queryText: input.queryText,
      embeddingModel: input.embeddingModel,
      embeddingDimensions: input.embeddingDimensions,
      threshold: input.threshold,
      kRequested: input.kRequested,
      results: input.results,
      injectedCount: input.injectedCount,
      backgroundContextBytesInjected: input.backgroundContextBytesInjected,
      augmentationEnabled: input.augmentationEnabled,
      // Cap at 500 chars (matches the model's docstring + the
      // generic outbox primitive's failureReason cap). A giant
      // stack trace would otherwise bloat the log row.
      failureReason: input.failureReason !== undefined
        ? input.failureReason.slice(0, 500)
        : undefined,
      durationMs: input.durationMs,
    }
    await CandidateRetrieval.create(doc)
    return id
  } catch (e) {
    // Analytics-only collection — log + swallow. The planner run
    // continues with its augmentation decision regardless of
    // whether the log row landed.
    console.warn(
      `[candidateAugmentation] failed to record candidateRetrieval log for ` +
        `app=${input.applicationId} run=${input.runId ?? '<none>'}:`,
      e,
    )
    return null
  }
}
