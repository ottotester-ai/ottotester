/**
 * In-Mongo lexical (BM25-style) hint retriever — peer to
 * `MongoHintRetriever` (dense/vector) and `HybridHintRetriever`
 * (RRF blend of both).
 *
 * Backed by MongoDB's `$text` index defined on the Hint model over
 * five fields (`element`, `selector`, `pattern`, `antipattern`,
 * `category`) — see `db/models/Hint.ts`. Score returned is the
 * Mongo `textScore` meta value (effectively a BM25-style relevance
 * score; absolute scale is corpus-dependent and not directly
 * comparable to cosine).
 *
 * Lifted out of `HybridHintRetriever`'s private `queryLexical` method
 * so lexical-only retrieval is a first-class operation usable by the
 * RAG inspector (`/admin/rag`) and any future eval-harness sweep that
 * wants a third axis alongside dense and hybrid. Behavior of the
 * hybrid retriever is unchanged — it now composes this class instead
 * of inlining the lexical mechanics.
 *
 * Failure policy:
 *   - Empty query after sanitization (operator stripping, HTML strip,
 *     token-length filtering — see `sanitizeMongoTextQuery`) → return [].
 *     `$text` rejects empty searches outright, so the check up front is
 *     cheaper than a thrown error. Single-character queries and
 *     operator-only inputs both reach this branch under the broader
 *     sanitizer.
 *   - `$text` errors (text index missing on a fresh deployment, etc.)
 *     → log warn, return []. Best-effort by design: matches how the
 *     hybrid retriever previously handled the same failure when this
 *     code lived as its private method, and lets callers (notably the
 *     hybrid retriever) degrade to dense-only without an extra
 *     try/catch at the call site.
 */
import { Hint, type IHint } from '@server/db/models/Hint.js'
import { sanitizeMongoTextQuery } from '@server/db/mongoTextQuery.js'
import type { HintRetriever, HintQueryOpts, ScoredHint } from './types.js'

export interface LexicalHintRetrieverOptions {
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: string) => void
}

export class LexicalHintRetriever implements HintRetriever {
  constructor(private readonly opts: LexicalHintRetrieverOptions = {}) {}

  async query(queryOpts: HintQueryOpts): Promise<ScoredHint[]> {
    // Sanitize via the shared helper — historically this was an inline
    // hyphen-only cleanup, but the inline version turned out to miss
    // double quotes (Mongo $text's required-phrase delimiter), HTML
    // attribute hashes, and other operator characters that arrive in
    // queries built from raw Playwright errors. The shared helper closes
    // the whole operator surface in one whitelist pass and bounds query
    // cost via token-length filtering.
    const { cleaned: cleanedQuery, changed } = sanitizeMongoTextQuery(queryOpts.queryText)
    if (!cleanedQuery) return []
    if (changed) {
      this.opts.log?.(
        'debug',
        `LexicalHintRetriever: query sanitized (${queryOpts.queryText.length} → ${cleanedQuery.length} chars)`,
      )
    }

    try {
      const docs = (await Hint.find(
        {
          variantId: queryOpts.variantId,
          active: true,
          $text: { $search: cleanedQuery },
        },
        { score: { $meta: 'textScore' } },
      )
        .sort({ score: { $meta: 'textScore' } })
        .limit(queryOpts.k)
        .lean()
        .exec()) as Array<IHint & { score?: number }>

      // Map each doc to a ScoredHint. `finalScore` mirrors `lexicalScore`
      // when this retriever is used standalone (no fusion downstream to
      // overwrite it); when composed inside `HybridHintRetriever`, the
      // fusion pass overwrites `finalScore` with the RRF result anyway.
      return docs.map((doc, i) => ({
        hint: doc as IHint,
        lexicalScore: doc.score,
        finalScore: doc.score ?? 0,
        rank: i + 1,
      }))
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      this.opts.log?.(
        'debug',
        'LexicalHintRetriever: $text query failed; returning empty result',
        String(reason),
      )
      return []
    }
  }
}
