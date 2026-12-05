/**
 * Hint retrieval interface.
 *
 * The contract every retrieval implementation conforms to. Designed
 * with the locked-in design assumption that hybrid retrieval (dense +
 * lexical + RRF) is the expected target architecture, not a speculative
 * future — so `ScoredHint` carries `denseScore` and `lexicalScore` from
 * day one. The v1 `MongoHintRetriever` populates only `denseScore` and
 * leaves `lexicalScore: null`; the Phase-2 hybrid retriever fills both.
 *
 * The retrieval log (`hintRetrievals` in `ottotester_bi`) records the
 * same shape (with `lexicalScore` slot reserved) so the comparison
 * harness doesn't need a schema migration when hybrid lands.
 */
import type { IHint } from '@server/db/models/Hint.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { HintRetrieverKind } from './retrieverFactory.js'

/** A retrieval result for a single hint, with all scoring signals
 * surfaced individually so observability + downstream blending logic
 * can introspect what drove the rank. */
export interface ScoredHint {
  hint: IHint

  /** Cosine similarity (or equivalent dense metric) between query and
   * hint vectors. Populated by every retriever that uses dense
   * embeddings. Range: [-1, 1] for cosine on unit-normalized vectors;
   * higher = more similar. */
  denseScore?: number

  /** BM25 / lexical score from the sparse retriever. v1: always null
   * (no lexical retriever yet). Phase-2 hybrid: populated. Reserved as
   * `null` rather than absent so the schema is stable across phases. */
  lexicalScore?: number | null

  /** The score used for final ranking — what `rank` is computed from.
   * v1: equals `denseScore`. Phase-2: blend of dense + lexical via RRF,
   * optionally weighted by `confirmationCount` / `effectiveCount`. */
  finalScore: number

  /** 1-indexed rank in the returned list. Populated by the retriever
   * after sorting by `finalScore` desc. */
  rank: number
}

/** Options for a single retrieval. */
export interface HintQueryOpts {
  /** Variant scope. The retriever filters to this variant + active
   * hints; cross-variant retrieval is intentionally out of scope for
   * now. */
  variantId: string

  /** Natural-language query — typically the failure context for the
   * healer or the step description for the generator. The retriever
   * embeds this with the same embed helper used at ingest so the
   * vectors land in the same space. */
  queryText: string

  /** Maximum results to return. */
  k: number

  /** The run's usage sink.
   *
   * A retrieval embeds its query, which costs money like any other call.
   * Optional because a retriever may be driven from outside a run (a
   * script, a test), and those have no run to bill. An in-run caller that
   * omits it is under-reporting. */
  usageSink?: LlmUsageSink
}

export interface HintRetriever {
  /** Run a retrieval. Returns up to `k` scored hints, sorted by
   * `finalScore` descending, ranks populated. May return fewer than
   * `k` when the candidate pool is small or all candidates fall below
   * the retriever's threshold (if any). Throws on infrastructure
   * failure (embedding API down, DB error) — callers decide how to
   * fall back. */
  query(opts: HintQueryOpts): Promise<ScoredHint[]>
}

/** Per-call metadata describing how a `fetchHintsForAgent` invocation
 * actually retrieved its hints.
 *
 * Returned alongside `hints` so debugging "where did this hint come
 * from?" doesn't require re-running locally with the matching env.
 * Per-hint scoring info (`denseScore`, `lexicalScore`, `finalScore`,
 * `rank`) is intentionally NOT duplicated here — that lives on
 * `ScoredHint` for the rag/dual paths and is persisted to the
 * retrieval log / Langfuse traces.
 *
 * Persistence is return-only: callers can choose to log this to
 * Langfuse trace metadata via existing OTel plumbing, but nothing in
 * this module writes provenance to Mongo. v1 fields are deliberately
 * minimal — additive growth (latency, cacheHit, tokensConsumed) waits
 * for the auditor to surface concrete needs. */
export interface RetrievalProvenance {
  /** Which retrieval mode fired. Mirrors `HINT_RETRIEVAL_MODE`. */
  mode: 'topk' | 'rag' | 'dual'

  /** Which retriever implementation backed the rag-side call. Only
   * set for `rag` and `dual` paths — `topk` doesn't go through a
   * retriever. References `HintRetrieverKind` so this stays in sync
   * when new retrievers land in the factory. */
  retrieverKind?: HintRetrieverKind

  /** Verbatim query the retriever was called with. For `topk` this
   * is still the caller-provided text even though it isn't used for
   * lookup, so traces line up across modes. */
  queryText: string

  /** Embedding model id resolved at call time. Only populated for
   * `rag` / `dual` paths (topk doesn't embed). */
  embeddingModel?: string

  /** Embedding dimension count resolved at call time. Only populated
   * for `rag` / `dual` paths. */
  embeddingDimensions?: number

  /** Whether the efficacy re-rank ordered this list.
   *
   * Recorded because the same query can return two different orders
   * depending on a flag, and an operator reading a run log has no other
   * way to tell which one produced it. Absent on rows written before
   * the field existed — read as unknown, not as false. */
  efficacyRerankEnabled?: boolean

  /** When the call ran. */
  retrievedAt: Date

  /** The `k` parameter passed in (defaulted upstream when omitted). */
  kRequested: number

  /** Actual hint count in the returned `hints` array. For `dual`
   * this reflects the topk-side count (what gets injected); the
   * rag-side count lives in the `hintRetrievals` collection. */
  kReturned: number

  /** Only set in `dual` mode and only `true` when the rag-side
   * query threw (and was swallowed so topk could still inject). */
  failed?: boolean

  /** Human-readable failure reason; populated when `failed` is true. */
  failureReason?: string
}

/** Return shape of `fetchHintsForAgent`. Agents pull `hints`
 * for prompt injection; `provenance` is informational metadata that
 * downstream observability (Langfuse trace metadata, the audit
 * tool) can consume without re-running retrieval. */
export interface RetrievalResult {
  hints: IHint[]
  provenance: RetrievalProvenance
}
