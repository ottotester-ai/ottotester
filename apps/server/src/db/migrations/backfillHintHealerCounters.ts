/**
 * Backfill the per-phase HEAL efficacy counters on older `Hint`
 * rows: `injectedCountHealer`, `adoptedCountHealer`, `effectiveCountHealer`.
 *
 * The counters now split the flat `injectedCount`/`adoptedCount`/`effectiveCount`
 * counters by phase so adoption can be reported honestly per agent.
 * Before that split, adoption was judged ONLY during heals — so the existing
 * `adoptedCount` / `effectiveCount` ARE the heal numbers, and we copy
 * them into the heal-phase fields. The heal DENOMINATOR
 * (`injectedCountHealer`) was never recorded, so we approximate it from
 * the `hintRetrievals` BI log: the count of DISTINCT test cases for
 * which the hint was injected during a heal (`agentPhase='healer'`),
 * matching the forward auditor's per-(hint, healed test) unit.
 *
 * Approximation note: the log holds every healer retrieval, including
 * heals that never reached the adoption auditor (incomplete run, auditor
 * disabled). So the historical denominator may slightly OVER-count vs.
 * the forward audit-time count — making the historical rate marginally
 * conservative (a touch low), never inflated. Forward counting (the
 * auditor) is exact.
 *
 * Generator-phase counters are NOT touched here — they belong to the
 * generator adoption auditor, which backfills its own.
 *
 * Idempotency
 * ───────────
 * Cursor filters on `injectedCountHealer` ABSENT (`$exists: false`), so a
 * row the forward auditor already stamped (creating the field via
 * `$inc`) is skipped — the backfill never fights live counting. A row
 * with no heal injections still gets `injectedCountHealer: 0` so it
 * isn't re-attempted. Cross-connection: reads `hintRetrievals` off the
 * BI connection, writes `hints` off the OLTP connection.
 */
import mongoose from 'mongoose'
import { getBiConnection } from '@server/db/biConnection.js'

export interface BackfillHintHealerCountersResult {
  /** Hints that were missing the heal-phase fields and got stamped. */
  stamped: number
}

const PROGRESS_EVERY = 500

/** The hint ids actually injected into the prompt for a retrieval row —
 * `topkIds` when present (topk/dual inject those), else `ragIds`.
 * Mirrors `injectedHintIds` in the hint-retrieval repository. */
function injectedIdsOf(row: { topkIds?: string[]; ragIds?: string[] }): string[] {
  const topk = row.topkIds ?? []
  return topk.length > 0 ? topk : row.ragIds ?? []
}

export async function backfillHintHealerCounters(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillHintHealerCountersResult> {
  const biDb = getBiConnection().db
  if (!biDb) throw new Error('[backfillHintHealerCounters] BI connection has no db handle')
  const oltpDb = mongoose.connection.db
  if (!oltpDb) throw new Error('[backfillHintHealerCounters] OLTP connection.db is undefined')

  // `_id: string` — our hints use string UUIDs, not the driver's default
  // ObjectId, so the collection is typed to match.
  const hints = oltpDb.collection<{
    _id: string
    adoptedCount?: number
    effectiveCount?: number
    injectedCountHealer?: number
  }>('hints')

  // Short-circuit on a fully-backfilled DB: scanning the whole
  // `hintRetrievals` healer log into memory below is the expensive part,
  // so skip it entirely when no hint needs stamping ("boot writes only
  // when there's work to do").
  const needsWork = await hints.findOne(
    { injectedCountHealer: { $exists: false } },
    { projection: { _id: 1 } },
  )
  if (!needsWork) return { stamped: 0 }

  // Build hintId → set of distinct healer testCaseIds from the BI log.
  // One streamed pass; rows with a null testCaseId can't be attributed
  // to a test and are skipped (consistent with the auditor's join).
  const healerInjectionsByHint = new Map<string, Set<string>>()
  const retrievals = biDb.collection<{
    topkIds?: string[]
    ragIds?: string[]
    testCaseId?: string | null
  }>('hintRetrievals')
  const retrievalCursor = retrievals.find(
    { agentPhase: 'healer' },
    { projection: { _id: 0, topkIds: 1, ragIds: 1, testCaseId: 1 } },
  )
  for await (const row of retrievalCursor) {
    if (!row.testCaseId) continue
    for (const hintId of injectedIdsOf(row)) {
      let set = healerInjectionsByHint.get(hintId)
      if (!set) {
        set = new Set<string>()
        healerInjectionsByHint.set(hintId, set)
      }
      set.add(row.testCaseId)
    }
  }

  let stamped = 0
  const hintCursor = hints.find(
    { injectedCountHealer: { $exists: false } },
    { projection: { _id: 1, adoptedCount: 1, effectiveCount: 1 } },
  )
  for await (const hint of hintCursor) {
    const injectedCountHealer = healerInjectionsByHint.get(hint._id)?.size ?? 0
    await hints.updateOne(
      { _id: hint._id },
      {
        $set: {
          injectedCountHealer,
          // Before the split, adoption was heal-only — the existing totals ARE
          // the heal numbers.
          adoptedCountHealer: hint.adoptedCount ?? 0,
          effectiveCountHealer: hint.effectiveCount ?? 0,
        },
      },
    )
    stamped++
    if (stamped % PROGRESS_EVERY === 0) {
      log('info', `Stamped heal-phase counters on ${stamped} Hint doc(s) so far…`)
    }
  }

  if (stamped > 0) {
    log('info', `Stamped heal-phase counters on ${stamped} Hint doc(s)`)
  }
  return { stamped }
}
