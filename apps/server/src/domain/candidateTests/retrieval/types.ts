/**
 * Candidate-test retrieval interface.
 *
 * Contract every retrieval implementation conforms to. Mirrors the
 * hints retrieval-types shape so the RAG observability surface
 * (Langfuse trace metadata, future inspector route) sees the same
 * dense/lexical/final triad regardless of entity. Field names
 * intentionally diverge from `ScoredHint` (`candidate` here vs
 * `hint` there) so callers can't accidentally pass one to the
 * wrong retriever — the type system surfaces the mistake.
 */
import type { ICandidateTest } from '@server/db/models/CandidateTest.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'

/** A retrieval result for a single candidate, with all scoring
 * signals surfaced individually so observability + downstream
 * blending logic can introspect what drove the rank. */
export interface ScoredCandidateTest {
  candidate: ICandidateTest

  /** Cosine similarity between query and candidate vectors. Populated
   * by every retriever that uses dense embeddings. Range: [-1, 1] for
   * cosine on unit-normalized vectors; higher = more similar. */
  denseScore?: number

  /** BM25 / lexical score from the sparse retriever (Mongo `$text`
   * `textScore` meta). Corpus-dependent scale — comparable WITHIN a
   * single retrieval, NOT comparable to `denseScore`. Reserved as
   * `null` rather than absent for retrievers that don't populate it
   * (e.g. dense-only) so the schema is stable. */
  lexicalScore?: number | null

  /** The score used for final ranking — what `rank` is computed
   * from. For the hybrid retriever, this is the RRF-fused score
   * (1 / (RRF_K + rank) summed across retrievers that ranked the
   * candidate). For a single-retriever path, this equals
   * `denseScore` (or `lexicalScore`). */
  finalScore: number

  /** 1-indexed rank in the returned list. Populated by the retriever
   * after sorting by `finalScore` desc. */
  rank: number
}

/** Options for a single candidate-test retrieval. */
export interface CandidateTestQueryOpts {
  /** Application scope. The retriever filters to this app + active
   * candidates; cross-app retrieval is intentionally out of scope
   * (each Application is a sovereign tenant of candidate space). */
  applicationId: string

  /** Natural-language query — typically the test name + Agent Prompt
   * textarea content (concatenated by the planner orchestrator at run
   * kickoff). The retriever embeds this with the same
   * helper used at write time so the query and document vectors land
   * in the same space. */
  queryText: string

  /** Maximum results to return. */
  k: number

  /** Run-level usage sink. When present, the DENSE
   * retriever's query-embed call records its `usage.tokens` into the
   * run's `RunMetrics.byModel[embeddingModel]`. Optional — omitting it
   * disables retrieval-embed accounting with no change to results. The
   * lexical retriever ignores it (it embeds nothing). */
  usageSink?: LlmUsageSink
}

/** Common interface every candidate-test retriever implements. */
export interface CandidateTestRetriever {
  /** Run a retrieval. Returns up to `k` scored candidates, sorted by
   * `finalScore` desc, ranks populated. May return fewer than `k`
   * when the candidate pool is small. Throws on infrastructure
   * failure (embedding API down, DB error) — callers decide how to
   * fall back; the planner orchestrator (3B) treats "no augmentation"
   * as a recoverable outcome via a try/catch around the retrieval
   * call, not a propagated error. */
  query(opts: CandidateTestQueryOpts): Promise<ScoredCandidateTest[]>
}
