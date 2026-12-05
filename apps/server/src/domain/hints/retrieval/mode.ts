/**
 * Hint retrieval mode resolution.
 *
 * Three modes:
 *   - `topk`    legacy popularity ranking only. RAG never runs.
 *   - `rag`     RAG retrieval only. Topk-ranked list isn't computed.
 *   - `dual`    run BOTH rankings in parallel, persist both in the
 *               retrieval log, but inject `topk` into the prompt.
 *               Same prompt behavior as `topk`; the parallel RAG run
 *               is observation-only and powers the cross-ranker
 *               comparison views.
 *
 * Defaults:
 *   - production: `rag` (relevance — hints selected by how well they
 *     match the failure, via the hybrid retriever; this replaced
 *     the legacy `topk` popularity default after the dual-mode
 *     comparison showed topk and relevance overlap only ~18% and the
 *     single most-relevant hint was absent from the popularity set 72%
 *     of the time). `HINT_RETRIEVAL_MODE=topk` is the revert (effective
 *     on the next process start after the env change deploys).
 *   - everywhere else: `dual` (collect comparison data; still injects
 *     topk, so flipping to it is observation-only)
 *
 * Backward compatibility: the legacy `shadow` env value is accepted
 * as an alias for `dual` for one release so existing dev envs don't
 * break, with a one-time warning. Remove after the deprecation
 * window.
 *
 * The value is resolved per call (not cached at module load), so it
 * always reflects the process's current env. This is NOT a live toggle,
 * though: changing the DEPLOYED value (SSM / Terraform / `.env`) takes
 * effect when the process next restarts — not on a running container.
 */
export type HintRetrievalMode = 'topk' | 'rag' | 'dual'

// Relevance is the production default — popularity-ranked topk
// never even ran the (configured) hybrid retriever, leaving ~80% of the
// corpus un-injectable and getting worse as it grew. `HINT_RETRIEVAL_MODE`
// is the kill switch back to `topk`.
const DEFAULT_PROD: HintRetrievalMode = 'rag'
const DEFAULT_NON_PROD: HintRetrievalMode = 'dual'

let _legacyWarned = false

export function resolveRetrievalMode(): HintRetrievalMode {
  const raw = process.env.HINT_RETRIEVAL_MODE?.trim().toLowerCase()
  if (raw === 'topk' || raw === 'rag' || raw === 'dual') return raw
  if (raw === 'shadow') {
    if (!_legacyWarned) {
      _legacyWarned = true
      // eslint-disable-next-line no-console
      console.warn(
        "HINT_RETRIEVAL_MODE='shadow' is deprecated; use 'dual' instead. " +
          'The legacy value will be removed after one release.',
      )
    }
    return 'dual'
  }
  return process.env.NODE_ENV === 'production' ? DEFAULT_PROD : DEFAULT_NON_PROD
}
