/**
 * Hybrid hint retriever.
 *
 * Combines dense (cosine) and lexical (MongoDB `$text` / BM25-style)
 * rankings via Reciprocal Rank Fusion. Each retriever produces an
 * independent ranked list; for every hint id we sum `1 / (RRF_K + rank)`
 * across the lists that mention it. The standard `k=60` constant
 * dampens the contribution of low-ranked items so a hint needs to
 * appear in BOTH rankings, or near the top of one, to win.
 *
 * Why RRF (not a learned blend or weighted-sum):
 *   - Score-free: dense cosine and `$text` scores live on different
 *     scales and aren't comparable. Rank-based fusion is robust to
 *     that without any per-corpus calibration.
 *   - Zero-config: no weights to tune, no eval harness to maintain.
 *     Easy to swap for a learned blend later if eval signal warrants.
 *
 * Failure policy:
 *   - Dense failure propagates (matches MongoHintRetriever's contract).
 *     If the embedding API is down, retrieval should fail loud so the
 *     calling agent's path-resolution surfaces it.
 *   - Lexical failure is best-effort: the composed `LexicalHintRetriever`
 *     swallows `$text` errors internally and returns []; the fusion
 *     then degrades cleanly to dense-only.
 *   - Empty query after hyphen cleanup → lexical returns []; fusion
 *     degrades to dense-only.
 */
import type { IHint } from '@server/db/models/Hint.js'
import { MongoHintRetriever } from './MongoHintRetriever.js'
import { LexicalHintRetriever } from './LexicalHintRetriever.js'
import type { HintRetriever, HintQueryOpts, ScoredHint } from './types.js'

/** Standard RRF dampening constant from Cormack et al. 2009. Higher
 * values flatten the contribution of top ranks; 60 is the de facto
 * default across the IR literature and we have no reason to deviate. */
const RRF_K = 60

/** Factor by which lexical pre-fetches over the requested `k`. Gives
 * RRF more candidates to re-rank against the dense side. The dense
 * retriever returns exactly `k` (capped inside `rankByCosine`); we
 * keep that ceiling rather than over-fetching dense too, because the
 * per-variant candidate pool caps at ~100 hints by default
 * (`MAX_HINTS_PER_VARIANT`, env-tunable) — over-fetching
 * wouldn't add anything dense doesn't already see.
 *
 * The constant lives here (the fusion site) rather than in the
 * `LexicalHintRetriever` because over-fetch is a fusion concern: a
 * caller that uses `LexicalHintRetriever` standalone wants exactly the
 * `k` they asked for, not 4× that. Hybrid inflates `k` only inside
 * its own composed call so the lexical retriever returns enough
 * candidates for RRF to re-rank against the dense side. */
const LEXICAL_OVERFETCH = 4

export interface HybridHintRetrieverOptions {
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: string) => void
}

export class HybridHintRetriever implements HintRetriever {
  private readonly dense: MongoHintRetriever
  private readonly lexical: LexicalHintRetriever

  constructor(private readonly opts: HybridHintRetrieverOptions = {}) {
    this.dense = new MongoHintRetriever({ log: opts.log })
    this.lexical = new LexicalHintRetriever({ log: opts.log })
  }

  async query(queryOpts: HintQueryOpts): Promise<ScoredHint[]> {
    // Dense + lexical in parallel. Dense errors propagate; lexical
    // errors get caught inside `LexicalHintRetriever.query` and
    // surfaced as an empty list + log warning so retrieval degrades
    // to dense-only.
    const dense = this.dense.query(queryOpts)
    const lexical = this.lexical.query({
      ...queryOpts,
      // Over-fetch lexical so RRF has more candidates to re-rank against
      // the dense side. The lexical retriever is asked for `k * 4` —
      // see LEXICAL_OVERFETCH comment for the rationale.
      k: queryOpts.k * LEXICAL_OVERFETCH,
    })

    // `await` dense FIRST so its error propagates synchronously without
    // first resolving the (also-pending) lexical promise — keeps the
    // error path identical to MongoHintRetriever's.
    const denseResults = await dense
    const lexicalResults = await lexical

    return this.fuse(denseResults, lexicalResults, queryOpts.k)
  }

  /** Instance forwarder — the actual fusion logic lives in the
   * exported `rrfFuse` helper below so the inspector route can
   * call it directly with precomputed dense + lexical results, avoiding
   * a redundant dense-embedding round trip when running all four
   * retriever views side-by-side. */
  private fuse(
    denseResults: ScoredHint[],
    lexicalResults: ScoredHint[],
    k: number,
  ): ScoredHint[] {
    return rrfFuse(denseResults, lexicalResults, k)
  }
}

/** Reciprocal Rank Fusion across two ranked lists.
 *
 *   finalScore(h) = Σ_i 1 / (RRF_K + rank_i(h))
 *
 * summed across each retriever `i` that ranked `h`. Sort desc,
 * assign 1-indexed ranks, slice to top `k`. When a hint appears in
 * both lists we merge the entries so the returned ScoredHint
 * carries BOTH `denseScore` and `lexicalScore`.
 *
 * Exported (not just used internally by `HybridHintRetriever`) so the
 * RAG inspector can run dense + lexical once each and fuse the
 * results without paying the cost of HybridHintRetriever's own dense
 * embedding round trip. Hybrid still composes the same logic
 * end-to-end via the private `fuse` forwarder — behavior unchanged. */
export function rrfFuse(
  denseResults: ScoredHint[],
  lexicalResults: ScoredHint[],
  k: number,
): ScoredHint[] {
  // Keyed by hint `_id`. Dense results seed the map; lexical
  // results either merge into an existing entry or add a new one.
  // Using `_id` (Mongo string id) is correct here — both retrievers
  // load Hint documents from the same collection so ids align.
  const fused = new Map<
    string,
    { hint: IHint; denseScore?: number; lexicalScore?: number | null; finalScore: number }
  >()

  for (const sh of denseResults) {
    fused.set(sh.hint._id, {
      hint: sh.hint,
      denseScore: sh.denseScore,
      lexicalScore: sh.lexicalScore ?? null,
      finalScore: 1 / (RRF_K + sh.rank),
    })
  }

  for (const sh of lexicalResults) {
    const id = sh.hint._id
    const existing = fused.get(id)
    const contribution = 1 / (RRF_K + sh.rank)
    if (existing) {
      // Hint appears in BOTH rankings — merge: keep the dense doc
      // (already lean-loaded with vectors), add the lexical score,
      // and sum the RRF contribution.
      existing.lexicalScore = sh.lexicalScore ?? existing.lexicalScore
      existing.finalScore += contribution
    } else {
      fused.set(id, {
        hint: sh.hint,
        denseScore: undefined,
        lexicalScore: sh.lexicalScore ?? null,
        finalScore: contribution,
      })
    }
  }

  const sorted = Array.from(fused.values()).sort((a, b) => b.finalScore - a.finalScore)

  return sorted.slice(0, k).map((entry, idx): ScoredHint => ({
    hint: entry.hint,
    denseScore: entry.denseScore,
    lexicalScore: entry.lexicalScore,
    finalScore: entry.finalScore,
    rank: idx + 1,
  }))
}

/** RRF dampening constant exposed for callers that want to reason
 * about absolute fused-score scales (e.g. the inspector's display
 * formatting). Same value `rrfFuse` uses internally; do not
 * redefine — read this. */
export const RRF_DAMPENING_K = RRF_K
