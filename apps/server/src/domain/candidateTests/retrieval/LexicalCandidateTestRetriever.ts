/**
 * In-Mongo lexical (BM25-style) candidate-test retriever — peer to
 * `MongoCandidateTestRetriever` (dense) and
 * `HybridCandidateTestRetriever` (RRF blend).
 *
 * Backed by MongoDB's `$text` index defined on `CandidateTest` over
 * `name` + `description`. Score returned is the Mongo `textScore`
 * meta value (BM25-style relevance; absolute scale corpus-dependent
 * and not directly comparable to cosine — that's what RRF fuses
 * for).
 *
 * Mirrors `LexicalHintRetriever`'s shape: standalone (so a future
 * inspector or eval harness can use it as a third axis alongside
 * dense and hybrid) and best-effort on `$text` failure (logs warn,
 * returns empty so the hybrid retriever degrades to dense-only).
 *
 * Failure policy:
 *   - Empty query after sanitization (operator stripping, HTML strip,
 *     token-length filtering — see `sanitizeMongoTextQuery`) → return [].
 *     `$text` rejects empty searches outright; the check up front is
 *     cheaper than a thrown error. Single-character queries and
 *     operator-only inputs both reach this branch under the broader
 *     sanitizer.
 *   - `$text` errors (text index missing on a fresh deployment,
 *     transient Mongo issue) → log warn, return []. Hybrid then
 *     degrades to dense-only without callers needing extra
 *     try/catch.
 */
import { CandidateTest, type ICandidateTest } from '@server/db/models/CandidateTest.js'
import { NOT_FROM_EXISTING_TESTS } from '../candidateTestRepository.js'
import { sanitizeMongoTextQuery } from '@server/db/mongoTextQuery.js'
import type {
  CandidateTestRetriever,
  CandidateTestQueryOpts,
  ScoredCandidateTest,
} from './types.js'

export interface LexicalCandidateTestRetrieverOptions {
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export class LexicalCandidateTestRetriever implements CandidateTestRetriever {
  constructor(private readonly opts: LexicalCandidateTestRetrieverOptions = {}) {}

  async query(queryOpts: CandidateTestQueryOpts): Promise<ScoredCandidateTest[]> {
    // Sanitize via the shared helper. Was previously an inline
    // hyphen-only cleanup, but the same operator-character surface that
    // bit `LexicalHintRetriever` bites here too — queries built from
    // raw text (test names with quoted strings, descriptions with HTML
    // fragments) can silently empty the result set via Mongo $text's
    // required-phrase semantics.
    const { cleaned: cleanedQuery, changed } = sanitizeMongoTextQuery(queryOpts.queryText)
    if (!cleanedQuery) return []
    if (changed) {
      this.opts.log?.(
        'info',
        `LexicalCandidateTestRetriever: query sanitized (${queryOpts.queryText.length} → ${cleanedQuery.length} chars)`,
      )
    }

    try {
      const docs = (await CandidateTest.find(
        {
          applicationId: queryOpts.applicationId,
          active: true,
          ...NOT_FROM_EXISTING_TESTS,
          $text: { $search: cleanedQuery },
        },
        { score: { $meta: 'textScore' } },
      )
        .sort({ score: { $meta: 'textScore' } })
        .limit(queryOpts.k)
        .lean()
        .exec()) as Array<ICandidateTest & { score?: number }>

      // Map each doc to a ScoredCandidateTest. `finalScore` mirrors
      // `lexicalScore` here; when this retriever is composed inside
      // `HybridCandidateTestRetriever`, the fusion pass overwrites
      // `finalScore` with the RRF result.
      return docs.map((doc, i) => ({
        candidate: doc as ICandidateTest,
        lexicalScore: doc.score,
        finalScore: doc.score ?? 0,
        rank: i + 1,
      }))
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      this.opts.log?.(
        'warn',
        `LexicalCandidateTestRetriever: $text query failed (${reason}); returning empty result`,
      )
      return []
    }
  }
}
