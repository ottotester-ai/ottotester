/**
 * Hybrid candidate-test retriever.
 *
 * Combines dense (cosine) and lexical (Mongo `$text` / BM25-style)
 * rankings via Reciprocal Rank Fusion. Each retriever produces an
 * independent ranked list; for every candidate id we sum
 * `1 / (RRF_K + rank)` across the lists that mention it. The
 * standard `k=60` constant dampens the contribution of low-ranked
 * items so a candidate needs to appear in BOTH rankings, or near
 * the top of one, to win.
 *
 * Mirrors the hints hybrid retriever's structure (`HybridHintRetriever`)
 * line-for-line; the rationale for RRF over a learned blend or
 * weighted sum is the same:
 *   - Score-free: dense cosine and `$text` scores live on different
 *     scales and aren't comparable. Rank-based fusion is robust
 *     without per-corpus calibration.
 *   - Zero-config: no weights to tune, no eval harness to maintain.
 *
 * Failure policy:
 *   - Dense failure propagates (matches MongoCandidateTestRetriever's
 *     contract). If the embedding API is down, retrieval should fail
 *     loud so the planner orchestrator's no-augmentation fallback
 *     fires explicitly.
 *   - Lexical failure is best-effort: `LexicalCandidateTestRetriever`
 *     swallows `$text` errors internally and returns []; the fusion
 *     then degrades cleanly to dense-only.
 *   - Empty query after hyphen cleanup → lexical returns []; fusion
 *     degrades to dense-only.
 *
 * The `rrfFuse` function below duplicates the fusion logic from
 * `domain/hints/retrieval/HybridHintRetriever.ts`. Genuinely the
 * same algorithm, but typed to `ScoredCandidateTest` (which carries
 * `candidate` not `hint`). Per the user's earlier sign-off on
 * "duplication is cheaper than abstraction" for the retriever
 * classes, the ~30 LOC fusion body lives here too rather than
 * forcing a generic abstraction that would rename `sh.hint` →
 * `sh.doc` across the hints codebase.
 */
import type { ICandidateTest } from '@server/db/models/CandidateTest.js'
import { MongoCandidateTestRetriever } from './MongoCandidateTestRetriever.js'
import { LexicalCandidateTestRetriever } from './LexicalCandidateTestRetriever.js'
import type {
  CandidateTestRetriever,
  CandidateTestQueryOpts,
  ScoredCandidateTest,
} from './types.js'

/** Standard RRF dampening constant from Cormack et al. 2009. Same
 * value the hints hybrid uses; matches the IR-literature default. */
const RRF_K = 60

/** Factor by which lexical pre-fetches over the requested `k`. Gives
 * RRF more candidates to re-rank against the dense side. The dense
 * retriever returns exactly `k`; we keep that ceiling rather than
 * over-fetching dense too, because the per-app candidate pool caps
 * at ~300 candidates in practice (per-doc proposer output × per-app
 * doc count) — over-fetching dense wouldn't add anything dense
 * doesn't already see. */
const LEXICAL_OVERFETCH = 4

export interface HybridCandidateTestRetrieverOptions {
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export class HybridCandidateTestRetriever implements CandidateTestRetriever {
  private readonly dense: MongoCandidateTestRetriever
  private readonly lexical: LexicalCandidateTestRetriever

  constructor(private readonly opts: HybridCandidateTestRetrieverOptions = {}) {
    this.dense = new MongoCandidateTestRetriever({ log: opts.log })
    this.lexical = new LexicalCandidateTestRetriever({ log: opts.log })
  }

  async query(queryOpts: CandidateTestQueryOpts): Promise<ScoredCandidateTest[]> {
    // Dense + lexical in parallel. Dense errors propagate; lexical
    // errors get caught inside the lexical retriever and surfaced as
    // an empty list + log warning so retrieval degrades to
    // dense-only.
    const dense = this.dense.query(queryOpts)
    const lexical = this.lexical.query({
      ...queryOpts,
      // Over-fetch lexical so RRF has more candidates to re-rank
      // against the dense side.
      k: queryOpts.k * LEXICAL_OVERFETCH,
    })

    // `await` dense FIRST so its error propagates synchronously
    // without first resolving the (also-pending) lexical promise.
    const denseResults = await dense
    const lexicalResults = await lexical

    return rrfFuse(denseResults, lexicalResults, queryOpts.k)
  }
}

/** Reciprocal Rank Fusion across two ranked lists of scored
 * candidates. Same algorithm as `domain/hints/retrieval/`'s
 * `rrfFuse`, typed to `ScoredCandidateTest` instead of `ScoredHint`.
 *
 *   finalScore(c) = Σ_i 1 / (RRF_K + rank_i(c))
 *
 * summed across each retriever `i` that ranked `c`. Sort desc,
 * assign 1-indexed ranks, slice to top `k`. When a candidate
 * appears in both lists we merge entries so the returned scored
 * row carries BOTH `denseScore` and `lexicalScore`.
 *
 * Exported (not just used internally) so a future inspector route
 * or eval harness can run dense + lexical once each and fuse the
 * results without paying the cost of the hybrid retriever's own
 * dense embedding round trip. */
export function rrfFuse(
  denseResults: ScoredCandidateTest[],
  lexicalResults: ScoredCandidateTest[],
  k: number,
): ScoredCandidateTest[] {
  // Keyed by candidate `_id`. Dense results seed the map; lexical
  // results either merge into an existing entry or add a new one.
  const fused = new Map<
    string,
    {
      candidate: ICandidateTest
      denseScore?: number
      lexicalScore?: number | null
      finalScore: number
    }
  >()

  for (const sc of denseResults) {
    fused.set(sc.candidate._id, {
      candidate: sc.candidate,
      denseScore: sc.denseScore,
      lexicalScore: sc.lexicalScore ?? null,
      finalScore: 1 / (RRF_K + sc.rank),
    })
  }

  for (const sc of lexicalResults) {
    const id = sc.candidate._id
    const existing = fused.get(id)
    const contribution = 1 / (RRF_K + sc.rank)
    if (existing) {
      // Candidate appears in BOTH rankings — merge: keep the dense
      // doc (already lean-loaded with vector), add the lexical
      // score, sum the RRF contribution.
      existing.lexicalScore = sc.lexicalScore ?? existing.lexicalScore
      existing.finalScore += contribution
    } else {
      fused.set(id, {
        candidate: sc.candidate,
        denseScore: undefined,
        lexicalScore: sc.lexicalScore ?? null,
        finalScore: contribution,
      })
    }
  }

  const sorted = Array.from(fused.values()).sort((a, b) => b.finalScore - a.finalScore)

  return sorted.slice(0, k).map((entry, idx): ScoredCandidateTest => ({
    candidate: entry.candidate,
    denseScore: entry.denseScore,
    lexicalScore: entry.lexicalScore,
    finalScore: entry.finalScore,
    rank: idx + 1,
  }))
}

/** RRF dampening constant exposed for callers that want to reason
 * about absolute fused-score scales (e.g. a future inspector's
 * display formatting). Same value `rrfFuse` uses internally. */
export const RRF_DAMPENING_K = RRF_K
