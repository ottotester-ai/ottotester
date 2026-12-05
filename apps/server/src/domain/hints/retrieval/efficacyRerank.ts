/**
 * Efficacy re-rank stage (shadow-gated by `HINT_EFFICACY_RERANK`).
 *
 * A pure POST-fusion transform over a retriever's `ScoredHint[]`. It
 * runs AFTER the retriever has produced its final ranked list — after
 * RRF for the hybrid retriever, after cosine for the dense retriever,
 * after BM25 for the lexical one. It does NOT touch any of those
 * internals: RRF, cosine and BM25 are untouched. It only multiplies
 * the already-computed `finalScore` by a bounded efficacy multiplier
 * and re-sorts.
 *
 *     newFinalScore(h) = finalScore(h) × efficacyMultiplier(h)
 *
 * The multiplier lives in (0.5, 1.5), centered on 1.0 for a neutral
 * cold-start hint (see `efficacyMultiplier` in `../efficacy.ts`). A
 * proven-effective hint floats up, a proven-ineffective one sinks, and
 * an unproven hint is a no-op — new hints are never penalized.
 *
 * Placement rationale: this lives in the retrieval module because it
 * transforms the retrieval output type (`ScoredHint`) and is a
 * retrieval-ranking concern. It is applied at the single
 * `fetchHintsForAgent` seam (`runRagPath` / `runRagPathSafe`) so it
 * covers every retriever kind uniformly — dense, lexical, hybrid —
 * without each retriever needing to know about efficacy. Keeping it
 * out of the retriever implementations themselves also keeps the
 * RAG-inspector's per-retriever views showing the raw,
 * un-re-ranked retriever output.
 *
 * SHADOW MODE: the whole stage is gated on `HINT_EFFICACY_RERANK`
 * (`resolveEfficacyRerankEnabled`). With the flag OFF — the default —
 * `applyEfficacyRerank` returns the input array UNTOUCHED: same
 * elements, same order, same `finalScore`s, same `rank`s. The retriever
 * ranking is then byte-for-byte identical to the retriever's own order.
 * Turning the flag on is a later operator decision once the shadow-mode
 * efficacy data is validated.
 */
import {
  efficacyMultiplier,
  resolveEfficacyPriorAlpha,
  resolveEfficacyPriorBeta,
  resolveEfficacyRerankEnabled,
} from '../efficacy.js'
import type { ScoredHint } from './types.js'

/**
 * Re-rank a retriever's scored hints by efficacy when the
 * `HINT_EFFICACY_RERANK` flag is on; otherwise a pass-through.
 *
 * Flag OFF (default): returns `scored` unchanged — the SAME array
 * reference, untouched. This is the load-bearing shadow-mode guarantee.
 *
 * Flag ON: returns a NEW array whose entries carry an updated
 * `finalScore` (original × efficacy multiplier) and a fresh 1-indexed
 * `rank` reflecting the new order. `denseScore` / `lexicalScore` /
 * `hint` are copied through verbatim — efficacy re-rank is a fusion-
 * level concern and never rewrites the per-retriever signals. The
 * input array is not mutated.
 */
/**
 * Apply the multiplier so it always moves the score in the intended
 * direction, including when the score is negative.
 *
 * Plain multiplication reverses the meaning below zero: a proven hint's
 * multiplier above 1 makes a negative score MORE negative and sinks it,
 * while a proven-ineffective hint's multiplier below 1 makes it LESS
 * negative and floats it up — the opposite of the whole stage.
 *
 * Negative scores are reachable. The dense retriever sets `finalScore`
 * to raw cosine similarity, which lives in [-1, 1]. The hybrid default
 * uses RRF and is always positive, so the ordinary path never sees this,
 * but the dense path is selectable and the guard costs nothing.
 *
 * Dividing below zero preserves the direction: a multiplier above 1
 * moves a negative score toward zero, which is up. Order is all that
 * matters here — the absolute value is never read.
 */
function applyMultiplier(score: number, multiplier: number): number {
  if (score < 0) return score / multiplier
  return score * multiplier
}

export function applyEfficacyRerank(scored: ScoredHint[]): ScoredHint[] {
  // Shadow-mode gate. Flag off → exact pass-through, same reference.
  if (!resolveEfficacyRerankEnabled()) return scored

  // Resolve the Beta prior ONCE per call and thread it into every
  // `efficacyMultiplier` call — the whole list shares one prior, so
  // letting each call re-read env would be a redundant per-hint parse.
  const alpha = resolveEfficacyPriorAlpha()
  const beta = resolveEfficacyPriorBeta()
  const reweighted = scored.map(sh => ({
    sh,
    finalScore: applyMultiplier(sh.finalScore, efficacyMultiplier(sh.hint, alpha, beta)),
  }))

  // Stable-enough sort: descending by the efficacy-weighted score.
  // Ties keep input order (the retriever's original relative order),
  // which `Array.prototype.sort` preserves for equal comparands.
  reweighted.sort((a, b) => b.finalScore - a.finalScore)

  return reweighted.map((entry, idx): ScoredHint => ({
    hint: entry.sh.hint,
    denseScore: entry.sh.denseScore,
    lexicalScore: entry.sh.lexicalScore,
    finalScore: entry.finalScore,
    rank: idx + 1,
  }))
}
