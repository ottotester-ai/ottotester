/**
 * In-Mongo **dense** hint retriever.
 *
 * Despite the `Mongo*` prefix, this is the dense-vector retriever:
 * loads per-variant Hint documents via `Hint.find` (filtered to
 * active hints whose vector matches the current embedding model),
 * then ranks them by cosine similarity against the query embedding
 * in-process via `rankByCosine` (see "Why this is sufficient at our
 * scale" below — no `$vectorSearch` operator involved). The "Mongo"
 * prefix denotes the STORAGE backend, not the retrieval style — the
 * sibling lexical (BM25/`$text`) path lives in `LexicalHintRetriever`,
 * also backed by Mongo. `HybridHintRetriever` composes both and
 * fuses via RRF.
 *
 * At query time:
 *   1. Embed the query text using the same model the hint corpus was
 *      embedded with (env-resolved at call time).
 *   2. Pull all `{variantId, active: true, embeddingModel: currentModel}`
 *      candidates with vectors present.
 *   3. Compute cosine similarity in-process via AI SDK's helper.
 *   4. Sort descending, take top-k, build ScoredHints.
 *
 * Why this is sufficient at our scale: per-variant hint counts cap at
 * ~100 by default (`MAX_HINTS_PER_VARIANT`, env-tunable, raised from
 * the original 30), so the candidate set is tiny. Cosine over ~100
 * vectors is sub-millisecond; a vector DB would be pure ceremony. When
 * (if) volumes change, swap this impl behind the same interface — call
 * sites stay put.
 *
 * Model-mismatch handling: hints whose `embeddingModel` doesn't match
 * the current env-configured model are silently skipped. Mixed-corpus
 * is tolerated as a transient state during model swaps; the backfill
 * script re-embeds stragglers on demand. The retriever logs a count
 * of skipped-mismatch entries so the gap is visible.
 */
import { Hint, type IHint } from '@server/db/models/Hint.js'
import {
  embedHint,
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  type HintEmbedInput,
} from './embed.js'
import { rankByCosine } from './rank.js'
import type { HintRetriever, HintQueryOpts, ScoredHint } from './types.js'

export interface MongoHintRetrieverOptions {
  /** Optional logger — receives the skipped-mismatch count and any
   * non-fatal warnings. Falls back to silence when omitted. */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: string) => void
}

export class MongoHintRetriever implements HintRetriever {
  constructor(private readonly opts: MongoHintRetrieverOptions = {}) {}

  async query({ variantId, queryText, k, usageSink }: HintQueryOpts): Promise<ScoredHint[]> {
    const model = resolveEmbeddingModel()
    const dimensions = resolveEmbeddingDimensions()

    // Embed the query as a synthetic hint shape so the query and
    // document vectors land in the same conceptual space. The query
    // text is the entire embed input — there's no `category`/`element`
    // structure in a runtime query like a failure message, so we pass
    // it through `pattern` (the freeform-text slot) and let the embed
    // helper format it.
    const queryInput: HintEmbedInput = { pattern: queryText }
    // Metered like any other call. Spread-when-present so a
    // retriever driven outside a run behaves exactly as it did.
    const queryEmbedding = await embedHint(queryInput, usageSink ? { usageSink } : {})

    // Pre-filter at the DB layer: same variant, active, vectors
    // produced by the current model, and NOT marked pending re-embed.
    // The `pendingEmbed: { $ne: true }` clause guards against the
    // stale-vector hazard: if a hint's text changed but the re-embed
    // attempt failed, the writer marks it pending; serving its old
    // vector would mismatch the current document content. `$ne: true`
    // also matches docs where the field is absent (legacy hints).
    // Mongoose's `lean()` returns plain objects so the cosine pass
    // stays cheap.
    const candidates = (await Hint.find({
      variantId,
      active: true,
      embeddingModel: model,
      vector: { $exists: true, $ne: null },
      pendingEmbed: { $ne: true },
    })
      .lean<IHint[]>()
      .exec()) as IHint[]

    // Visibility into corpus health: how many hints exist for this
    // variant but were skipped because their vector is from a
    // different model, is missing, or is pending re-embed. A persistent
    // non-zero count signals "run the backfill script" or "model swap
    // is mid-flight". Gated on `opts.log` — the count is purely
    // diagnostic, no need to pay the round-trip when nobody's
    // listening.
    if (this.opts.log) {
      const totalActive = await Hint.countDocuments({ variantId, active: true })
      const skipped = totalActive - candidates.length
      if (skipped > 0) {
        this.opts.log(
          'debug',
          `MongoHintRetriever: ${skipped}/${totalActive} hints for variant ${variantId} ` +
            `skipped (missing vector, model mismatch, or pending re-embed; current model=${model})`,
        )
      }
    }

    if (candidates.length === 0) return []

    return rankByCosine(queryEmbedding.vector, candidates, k, dimensions)
  }
}
