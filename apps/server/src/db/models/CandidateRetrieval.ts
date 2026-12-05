import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

/**
 * CandidateRetrieval — analytics log row for one planner-kickoff
 * retrieval call.
 *
 * One row per planner run that goes through `candidateAugmentation`,
 * regardless of whether retrieval surfaced matches, returned empty,
 * or the kill-switch (`PLANNER_RAG_AUGMENTATION_ENABLED=false`)
 * routed around it entirely. The point is to make every decision
 * observable so we can:
 *
 *   1. **Tune the threshold** (PLANNER_RAG_SIMILARITY_THRESHOLD,
 *      default 0.55). Looking at the `results[].finalScore`
 *      distribution across last week's runs tells us whether 0.55
 *      is letting good matches through or leaving them on the table.
 *   2. **Audit a specific run.** "Why did the planner emit
 *      candidate X but not Y?" — look up the row by `runId` and
 *      see the top-K + threshold-cut.
 *   3. **A/B knob comparison.** Side-by-side score distributions
 *      before vs. after a prompt change to `proposeCandidates`.
 *
 * Companion to (not replacement for) Phoenix span metadata. Phoenix
 * is the operator debug surface; this collection is the
 * OttoTester-internal analytics surface that helps us tune knobs
 * and ship improvements.
 *
 * **Lifecycle.** Workspace-scoped for cascade; TTL of 90 days so
 * the table doesn't grow indefinitely. Analytics queries are
 * typically over the last 7–30 days; 90 gives slack for
 * comparison sweeps without bloating the storage footprint.
 *
 * **NOT a generic retrieval log.** Hints have their own
 * `hintRetrievals` collection with similar shape but different
 * fields. They stay separate because the column sets diverge
 * (hint retrieval is variant-scoped + carries failure context;
 * candidate retrieval is app-scoped + carries the planner
 * augmentation decision). Two unrelated concerns in one
 * collection is the smell the project layering rule flags;
 * keeping them separate per the same precedent that gave us
 * `hintRetrievals`.
 */

// ── Per-result scoring row ──────────────────────────────────

/** One scored candidate from the retrieval call's top-K result.
 * `injected: true` means this candidate's payload was rendered
 * into the planner prompt; `false` means it scored below the
 * threshold and was filtered out.
 *
 * Note on K-cap visibility: retrieval is called with K already
 * derived (`min(maxTestCases, hardKCap)`), so K-cap exclusions
 * never reach this collection — they're invisible by design.
 * `injected: false` here is purely the threshold cut. A future
 * change that wants to record K-cap exclusions would have to
 * overfetch from the retriever (returning more than K, then
 * marking the K+1..N items `injected: false`). */
export interface CandidateRetrievalResultRow {
  candidateId: string
  /** Name copied at retrieval time so a deleted candidate still
   * shows up readably in old log rows (the candidate-test row
   * itself might be cascade-deleted before this log row's TTL). */
  candidateName: string
  denseScore?: number
  lexicalScore?: number | null
  finalScore: number
  rank: number
  injected: boolean
}

// ── Row type ────────────────────────────────────────────────

export interface ICandidateRetrieval extends Document<string> {
  _id: string
  workspaceId: string
  applicationId: string
  /** Run / test-case identifiers for correlating with the run's
   * trace + audit. Both optional so a future use case that runs
   * retrieval outside a TestRun (e.g. eval harness) still works. */
  runId?: string
  testCaseId?: string

  /** The exact text passed to the embedding call. Recorded for
   * reproducibility — "what was the query?" needs to be answerable
   * from this row alone. */
  queryText: string
  /** Embedding model id that produced the query vector (matches the
   * stored candidates' `embeddingModel` for the dense leg to even
   * run). Pinned per row so a future model swap doesn't make old
   * logs unreadable. */
  embeddingModel: string
  embeddingDimensions: number

  /** Threshold the cut was applied at. Stored per-row so an env
   * change between runs is visible in the log. */
  threshold: number
  /** K passed to the retriever — `min(maxTestCases, HARD_K_CAP)`. */
  kRequested: number
  /** Top-K results, including those that were filtered out by
   * threshold (with `injected: false`). Lets a tuning sweep
   * compute alt-threshold scenarios from existing logs. */
  results: CandidateRetrievalResultRow[]
  /** Count of `results` where `injected === true`. Convenience for
   * the "how often does retrieval contribute?" analytics — avoids
   * a per-query `.filter()` step in dashboard queries. */
  injectedCount: number

  /** Total bytes of `backgroundContext` strings concatenated and
   * injected into the planner prompt. Bounded by the 5000-char cap
   * per design; recorded as bytes for token-budget reasoning.
   * Zero when no reference docs carry background context, or when
   * the kill-switch routed around augmentation. */
  backgroundContextBytesInjected: number

  /** Was the env-gated augmentation pathway taken (`true`) or did
   * the kill-switch (`PLANNER_RAG_AUGMENTATION_ENABLED=false`)
   * route to legacy raw-text injection (`false`)? Recorded so the
   * analytics surface can split runs by which code path served
   * them. When `false`, `results` will be empty and the threshold
   * / K fields reflect the configured defaults (not what
   * happened, because nothing happened on the RAG side). */
  augmentationEnabled: boolean

  /** When retrieval threw — embedding API down, Mongo connection,
   * `$text` index missing — the orchestrator catches + logs the
   * error here + proceeds with no augmentation. Absent on success
   * paths. Capped at 500 chars to bound row size. */
  failureReason?: string

  /** Wall-clock duration of the retrieval call (excluding the
   * surrounding prompt build). Helps the tuning sweep correlate
   * retrieval cost with planner output quality. */
  durationMs: number

  createdAt: Date
}

// ── Schema ──────────────────────────────────────────────────

const CandidateRetrievalResultSchema = new Schema<CandidateRetrievalResultRow>(
  {
    candidateId: { type: String, required: true },
    candidateName: { type: String, required: true },
    denseScore: { type: Number },
    lexicalScore: { type: Number, default: null },
    finalScore: { type: Number, required: true },
    rank: { type: Number, required: true },
    injected: { type: Boolean, required: true },
  },
  { _id: false },
)

const CandidateRetrievalSchema = new Schema<ICandidateRetrieval>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    applicationId: { type: String, required: true, index: true },
    runId: { type: String, index: true },
    testCaseId: { type: String, index: true },

    queryText: { type: String, required: true },
    embeddingModel: { type: String, required: true },
    embeddingDimensions: { type: Number, required: true },

    threshold: { type: Number, required: true },
    kRequested: { type: Number, required: true },
    results: { type: [CandidateRetrievalResultSchema], default: [] },
    injectedCount: { type: Number, required: true, default: 0 },

    backgroundContextBytesInjected: { type: Number, required: true, default: 0 },

    augmentationEnabled: { type: Boolean, required: true },
    failureReason: { type: String },

    durationMs: { type: Number, required: true },
  },
  // `timestamps: true` would create both createdAt + updatedAt; we
  // only need createdAt since rows are immutable after write. The
  // schema-level `createdAt` default below is what we use.
  { timestamps: { createdAt: true, updatedAt: false } },
)

// ── Indexes ──────────────────────────────────────────────────

// Primary analytics scope: rows for an app, time-ordered. Covers
// the "score distribution for app X last week" query shape.
CandidateRetrievalSchema.index({ applicationId: 1, createdAt: -1 })

// TTL on createdAt — 90-day retention. Analytics queries typically
// span 7–30 days; 90 gives slack for comparison sweeps without
// the collection growing indefinitely.
CandidateRetrievalSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 90 * 24 * 60 * 60 },
)

export const CandidateRetrieval = mongoose.model<ICandidateRetrieval>(
  'CandidateRetrieval',
  CandidateRetrievalSchema,
)
