/**
 * Retriever factory.
 *
 * Lifted out of the barrel `index.ts` to break a circular module
 * dependency: `index.ts` re-exports `fetchHintsForAgent` from
 * `fetchHints.ts`, and `fetchHints.ts` needs `getHintRetriever`. If
 * `getHintRetriever` lives in `index.ts`, the cycle becomes
 * `index ↔ fetchHints` — fragile in ESM and easy to break later if
 * either side gains top-level usage.
 *
 * `index.ts` re-exports the factory; `fetchHints.ts` imports it
 * directly from here.
 */
import type { HintRetriever } from './types.js'
import { MongoHintRetriever } from './MongoHintRetriever.js'
import { LexicalHintRetriever } from './LexicalHintRetriever.js'
import { HybridHintRetriever } from './HybridHintRetriever.js'

export type HintRetrieverKind = 'dense' | 'lexical' | 'hybrid' | 'pgvector'

/** Resolve the retriever kind from `HINT_RETRIEVER`. Defaults to
 * `hybrid` (dense + lexical via RRF) — the dense-only
 * and lexical-only retrievers are still available behind
 * `HINT_RETRIEVER=dense` / `HINT_RETRIEVER=lexical`. Unknown
 * values fall back to `hybrid` with a warning so a typo doesn't
 * crash retrieval.
 *
 * Exported so `fetchHintsForAgent` can stamp the same value onto
 * `RetrievalProvenance.retrieverKind` without re-implementing the
 * env parsing — keeps the source of truth singular. */
export function resolveRetrieverKind(
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: string) => void,
): HintRetrieverKind {
  const raw = process.env.HINT_RETRIEVER?.trim().toLowerCase()
  if (!raw) return 'hybrid'
  if (raw === 'dense' || raw === 'lexical' || raw === 'hybrid' || raw === 'pgvector') {
    return raw as HintRetrieverKind
  }
  log?.('debug', `Unknown HINT_RETRIEVER value "${raw}"; falling back to "hybrid"`)
  return 'hybrid'
}

/** Factory used by callers (healer/generator hint-fetch sites
 * via `fetchHintsForAgent`). Returns a retriever instance suitable
 * for the current environment.
 *
 * Throws synchronously when an unimplemented kind is requested by
 * env. Callers must construct the retriever *outside* any error-
 * swallowing boundary (e.g., dual-mode's `runRagPathSafe` calls
 * this synchronously before the try block) so misconfiguration
 * propagates rather than getting silently logged as a transient
 * `ragFailed`.
 *
 * `kind`: caller-supplied, pre-resolved retriever kind. Skips the
 * env parsing + warning so callers (`fetchHintsForAgent`) that
 * already resolved the kind for provenance stamping don't trigger
 * a duplicate "Unknown HINT_RETRIEVER" warning on misconfig. When
 * omitted, the factory resolves from env itself (back-compat path
 * for any callers that don't need the kind themselves). */
export function getHintRetriever(opts: {
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string, details?: string) => void
  kind?: HintRetrieverKind
} = {}): HintRetriever {
  const kind = opts.kind ?? resolveRetrieverKind(opts.log)
  switch (kind) {
    case 'dense':
      return new MongoHintRetriever({ log: opts.log })
    case 'lexical':
      return new LexicalHintRetriever({ log: opts.log })
    case 'hybrid':
      return new HybridHintRetriever({ log: opts.log })
    case 'pgvector':
      throw new Error(
        'HINT_RETRIEVER=pgvector is not implemented yet (planned for the Postgres migration).',
      )
  }
}
