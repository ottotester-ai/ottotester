/**
 * In-Mongo **dense** candidate-test retriever.
 *
 * Mirrors `MongoHintRetriever`: the `Mongo*` prefix denotes the
 * STORAGE backend, not the retrieval style. This is the dense-vector
 * retriever — loads per-application candidate docs via
 * `CandidateTest.find` (filtered to active candidates whose vector
 * matches the current embedding model), then ranks them by cosine
 * similarity in-process via `rankByCosine`. The sibling lexical
 * (BM25/`$text`) path lives in `LexicalCandidateTestRetriever`, also
 * backed by Mongo; `HybridCandidateTestRetriever` composes both via
 * RRF.
 *
 * At query time:
 *   1. Embed the query text using the same model the candidate
 *      corpus was embedded with (env-resolved at call time).
 *   2. Pull all `{applicationId, active: true, embeddingModel: currentModel}`
 *      candidates with vectors present.
 *   3. Compute cosine in-process.
 *   4. Sort desc, take top-k, build ScoredCandidateTests.
 *
 * Why this is sufficient at our scale: candidate counts per app cap
 * at the proposer's per-doc output (~5–30 per reference doc) times
 * the ref-doc count per app (~5–10 docs). 50–300 candidates per app
 * is the expected range; cosine over 300 vectors is sub-millisecond.
 * If volumes grow past where in-process cosine pays its way, swap
 * this impl behind the same interface — call sites stay put.
 *
 * Model-mismatch handling: candidates whose `embeddingModel` doesn't
 * match the current env-configured model are silently skipped (same
 * tolerance the hints retriever uses for mixed-corpus during model
 * swaps).
 */
import { CandidateTest, type ICandidateTest } from '@server/db/models/CandidateTest.js'
import { NOT_FROM_EXISTING_TESTS } from '../candidateTestRepository.js'
import {
  embedCandidate,
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
} from './embed.js'
import { rankByCosine } from './rank.js'
import type {
  CandidateTestRetriever,
  CandidateTestQueryOpts,
  ScoredCandidateTest,
} from './types.js'

export interface MongoCandidateTestRetrieverOptions {
  /** Optional logger — receives the skipped-mismatch count and any
   * non-fatal warnings. Falls back to silence when omitted. */
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export class MongoCandidateTestRetriever implements CandidateTestRetriever {
  constructor(private readonly opts: MongoCandidateTestRetrieverOptions = {}) {}

  async query({
    applicationId,
    queryText,
    k,
    usageSink,
  }: CandidateTestQueryOpts): Promise<ScoredCandidateTest[]> {
    const model = resolveEmbeddingModel()
    const dimensions = resolveEmbeddingDimensions()

    // Embed the query as a synthetic candidate shape so the query and
    // document vectors land in the same conceptual space. The query
    // text goes through `name` because that's the most prominent
    // signal in the document-side build (the candidate's title); the
    // remaining fields stay empty. The run's usage sink
    // is forwarded so this query embed's tokens land in the run's
    // per-model accounting; absent, embedding behaves exactly as before.
    const queryEmbedding = await embedCandidate({ name: queryText }, { usageSink })

    // Pre-filter at the DB layer: same application, active, vectors
    // produced by the current model, NOT marked pending re-embed.
    // `pendingEmbed: { $ne: true }` guards against the stale-vector
    // hazard AND matches docs where the field is absent (legacy).
    const candidates = (await CandidateTest.find({
      applicationId,
      active: true,
      embeddingModel: model,
      vector: { $exists: true, $ne: null },
      pendingEmbed: { $ne: true },
      ...NOT_FROM_EXISTING_TESTS,
    })
      .lean<ICandidateTest[]>()
      .exec()) as ICandidateTest[]

    // Visibility into corpus health: how many candidates exist for
    // this app but were skipped because their vector is from a
    // different model, is missing, or is pending re-embed. A
    // persistent non-zero count signals a model swap is mid-flight
    // or the proposer transport keeps failing. Gated on `opts.log`.
    if (this.opts.log) {
      const totalActive = await CandidateTest.countDocuments({ applicationId, active: true, ...NOT_FROM_EXISTING_TESTS })
      const skipped = totalActive - candidates.length
      if (skipped > 0) {
        this.opts.log(
          'info',
          `MongoCandidateTestRetriever: ${skipped}/${totalActive} candidates for application ` +
            `${applicationId} skipped (missing vector, model mismatch, or pending re-embed; ` +
            `current model=${model})`,
        )
      }
    }

    if (candidates.length === 0) return []

    return rankByCosine(queryEmbedding.vector, candidates, k, dimensions)
  }
}
