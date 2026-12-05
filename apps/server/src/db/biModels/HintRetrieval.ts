/**
 * HintRetrieval — per hint-fetch audit row written by
 * `domain/hints/retrieval/fetchHints.ts` on every retrieval the
 * healer or generator performs.
 *
 * Rows are emitted in `topk`, `rag`, and `dual` modes alike. The
 * collection is the canonical retrieval audit log, not a mode-
 * specific artifact — `ragSkipped` distinguishes "the active mode
 * didn't try RAG" from `ragFailed` ("RAG was attempted and threw").
 *
 * Lives on the BI connection (`getBiConnection()`), so it sits in the
 * `ottotester_bi` database alongside `runMetrics` and `runScore`.
 * Callers go through `hintRetrievalRepository`; they do NOT import
 * this model directly.
 *
 * Lazy registration: see `RunMetrics.ts` for the rationale.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'

export type HintRetrievalAgentPhase = 'healer' | 'generator'

/** Per-hint score metadata captured for the RAG side of the
 * retrieval. Mirrors `ScoredHint` from
 * `domain/hints/retrieval/types.ts` minus the full `IHint` — we keep
 * just the id and resolve hints later via `hydrateHintsById`. */
export interface RetrievalScoreEntry {
  hintId: string
  denseScore?: number
  /** v1: always null. Phase-2 hybrid: populated. */
  lexicalScore: number | null
  finalScore: number
  rank: number
}

export interface IHintRetrieval extends Document<string> {
  _id: string

  /** Identity / scope — denormalized at write time for BI filter
   * queries. Same shape as `runScore` / `runMetrics` so the
   * aggregator can filter on the same workspace/application/variant
   * dimensions without joining out. */
  runId: string
  workspaceId: string
  applicationId?: string
  variantId: string

  /** Test scope. Nullable because healer derives these from a script
   * header that may be missing or unparseable, and generator does
   * not yet have a `testScriptId` to attach. */
  testCaseId: string | null
  testScriptId: string | null

  agentPhase: HintRetrievalAgentPhase

  /** The text the retriever embedded. Persisted verbatim so analysis
   * can correlate query shape with retrieval quality. */
  queryText: string

  /** Hint ids returned by the legacy popularity ranking, in topk
   * order. Empty when the active mode skipped this ranking. */
  topkIds: string[]

  /** Hint ids returned by the RAG ranking, in rank order. Empty when
   * the active mode skipped this ranking or RAG failed. */
  ragIds: string[]

  /** Per-hint score metadata for the RAG ranking. Aligned positionally
   * with `ragIds`. Empty when RAG didn't run. */
  ragScores: RetrievalScoreEntry[]

  /** Count of ids present in both `topkIds` and `ragIds`. The simplest
   * similarity signal between the two rankings. */
  overlap: number

  /** True when the active mode didn't attempt RAG retrieval at all
   * (e.g., `topk` mode). Distinguishes "we didn't try" from
   * `ragFailed: true` ("we tried and it threw"). */
  ragSkipped: boolean

  /** True when RAG retrieval was attempted and threw. Implies
   * `ragIds` and `ragScores` are empty. */
  ragFailed: boolean
  ragFailureReason?: string

  createdAt: Date
}

const RetrievalScoreEntrySchema = new Schema<RetrievalScoreEntry>(
  {
    hintId: { type: String, required: true },
    denseScore: { type: Number },
    lexicalScore: { type: Number, default: null },
    finalScore: { type: Number, required: true },
    rank: { type: Number, required: true },
  },
  { _id: false },
)

const HintRetrievalSchema = new Schema<IHintRetrieval>(
  {
    _id: { type: String, required: true },

    runId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    applicationId: String,
    variantId: { type: String, required: true },

    testCaseId: { type: String, default: null },
    testScriptId: { type: String, default: null },

    agentPhase: { type: String, required: true, enum: ['healer', 'generator'] },
    queryText: { type: String, required: true },

    topkIds: { type: [String], default: [] },
    ragIds: { type: [String], default: [] },
    ragScores: { type: [RetrievalScoreEntrySchema], default: [] },

    overlap: { type: Number, default: 0 },
    ragSkipped: { type: Boolean, default: false },
    ragFailed: { type: Boolean, default: false },
    ragFailureReason: { type: String },

    // Kept as long as the rest of the BI data, with no expiry. This log
    // once expired after 30 days as short-term debugging data, but the
    // Agent Memory analytics tab reads it, and an expiry left that tab
    // blank for any window older than 30 days. One row per agent step
    // keeps growth small. `connectBiDB` syncs indexes, which drops the
    // old expiry index on installs that still carry it.
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'hintRetrievals' },
)

// Compound indexes for the read paths this collection serves.
//   - per-run drill-down: { runId, agentPhase }
//   - per-variant cross-run analysis: { variantId, agentPhase, createdAt }
//   - per-test-case effectiveness: { testCaseId, agentPhase, createdAt }
//     (sparse — many rows have null testCaseId from the legacy era)
//
// Single-field indexes on the prefix columns are omitted: MongoDB
// serves leading-prefix queries from the compound, so adding them
// would double write amplification on this high-write collection.
HintRetrievalSchema.index({ runId: 1, agentPhase: 1 })
HintRetrievalSchema.index({ variantId: 1, agentPhase: 1, createdAt: -1 })
HintRetrievalSchema.index({ testCaseId: 1, agentPhase: 1, createdAt: -1 }, { sparse: true })
HintRetrievalSchema.index({ workspaceId: 1, createdAt: -1 })

let _model: Model<IHintRetrieval> | null = null

export function getHintRetrievalModel(): Model<IHintRetrieval> {
  if (!_model) {
    _model = getBiConnection().model<IHintRetrieval>('HintRetrieval', HintRetrievalSchema)
  }
  return _model
}
