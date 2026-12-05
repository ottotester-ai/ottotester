/**
 * Backfill the queryable `modelSpecs[]` / `runAgents[]` arrays on
 * older `RunMetrics` docs.
 *
 * These arrays back the Analytics "runs that used model X" / "runs where agent
 * Y fired" filters. Filtering on the `byModel` / `byAgent` Mixed maps'
 * dynamic keys can't be indexed, so the materializer now also stamps two
 * flat, indexed arrays (the map KEY SETS). Rows written before that lack
 * them — this backfill derives them from each row's OWN stored
 * `byModel` / `byAgent` keys (no recompute, no LLM, no cross-collection
 * read), minus `unknown` / empty.
 *
 * Idempotency
 * ───────────
 * The cursor filters on EITHER array missing (`$or`), so a doc that ended
 * up with only one of the two (a partial/manual fix, a future schema
 * change) is still completed rather than skipped. Both arrays are
 * (re)stamped together — re-deriving from the same `byModel`/`byAgent`
 * keys is harmless. A row with no models still gets `modelSpecs: []` (the
 * field exists), so a fully-stamped doc isn't re-attempted.
 *
 * Operational bounds
 * ──────────────────
 * Streams a cursor in batches and logs progress; the per-doc work is a
 * tiny `Object.keys` + one targeted `updateOne`. Safe to run at boot;
 * until it finishes the new filters simply degrade to "rows already
 * stamped" (never wrong). Raw-collection access on the BI connection,
 * consistent with the other boot migrations.
 */
import { getBiConnection } from '@server/db/biConnection.js'

export interface BackfillRunMetricsModelAgentArraysResult {
  /** Docs that were missing the arrays and got stamped. */
  stamped: number
}

const PROGRESS_EVERY = 500

/** Distinct, real keys of a `byX` Mixed map — drops falsy + `unknown`. */
function keysOf(map: unknown): string[] {
  if (!map || typeof map !== 'object') return []
  return Object.keys(map as Record<string, unknown>).filter(k => k && k !== 'unknown')
}

export async function backfillRunMetricsModelAgentArrays(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillRunMetricsModelAgentArraysResult> {
  const biDb = getBiConnection().db
  if (!biDb) throw new Error('[backfillRunMetricsModelAgentArrays] BI connection has no db handle')

  const runMetrics = biDb.collection('runMetrics')

  let stamped = 0
  const cursor = runMetrics.find(
    { $or: [{ modelSpecs: { $exists: false } }, { runAgents: { $exists: false } }] },
    { projection: { _id: 1, byModel: 1, byAgent: 1 } },
  )
  for await (const doc of cursor) {
    await runMetrics.updateOne(
      { _id: doc._id },
      { $set: { modelSpecs: keysOf(doc.byModel), runAgents: keysOf(doc.byAgent) } },
    )
    stamped++
    if (stamped % PROGRESS_EVERY === 0) {
      log('info', `Stamped modelSpecs/runAgents on ${stamped} RunMetrics doc(s) so far…`)
    }
  }

  if (stamped > 0) {
    log('info', `Stamped modelSpecs/runAgents on ${stamped} RunMetrics doc(s)`)
  }
  return { stamped }
}
