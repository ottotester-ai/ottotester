/**
 * Backfill `candidateTestId` on TestCases.
 *
 * The planner stamps the field on every NEW TestCase it adopts from an
 * injected retrieved candidate. This migration closes the historical
 * gap — every TestCase persisted before that stamping landed
 * (and every TestCase the planner couldn't match
 * because the retrieval log wasn't in scope at write time) is
 * re-examined and stamped where a confident attribution is recoverable.
 *
 * Strategy
 * ────────
 * Per-application (NOT global — cross-app name collisions are a
 * real false-positive risk):
 *   1. Build a `name → candidateId` map from every `candidateretrievals`
 *      row for runs against this application. Only candidates with
 *      `injected: true` contribute (same gate the planner's
 *      `inferCandidateId` uses — below-threshold candidates were
 *      never visible to the planner, so a same-name TestCase can't
 *      have been adopted from them).
 *   2. For every TestCase in the app missing `candidateTestId`,
 *      look up the trimmed-lowercase name against the map.
 *   3. Exact match → stamp the candidate id. Miss → leave unstamped
 *      (operator sees "Not scripted" in the Candidates tab for that
 *      candidate, honest from their perspective: we can't prove the
 *      link).
 *
 * Idempotency
 * ───────────
 * Filter is `{ candidateTestId: { $exists: false } }`. Re-running:
 *   - stamped rows are excluded (the field exists post-update)
 *   - unstamped rows ARE re-processed — opportunistic, since fresh
 *     retrieval logs may have landed between runs and could now
 *     resolve previously-missed attributions
 * No row ever gets a SECOND stamp from the migration; once a row
 * has the field set, it's outside the filter forever.
 *
 * Performance
 * ───────────
 * One name-map build per APPLICATION, cached for the rest of the
 * cursor's pass through that app's TestCases. The retrieval log
 * for a typical app is small (tens to low hundreds of rows); the
 * map fits in memory comfortably. The TestCase cursor projects
 * only `_id`, `applicationId`, `name` — no big payload reads.
 *
 * Logging
 * ───────
 * End-of-run summary names stamped / missed counts so an operator
 * scanning boot logs can confirm the backfill's yield. A per-app
 * trace would be noisy in workspaces with many apps; if a per-app
 * breakdown ever becomes useful, a dedicated CLI invocation is the
 * right surface (not boot-time logs).
 */
import mongoose from 'mongoose'

interface BackfillResult {
  /** TestCases whose `candidateTestId` was successfully stamped via
   * exact-name match against an injected retrieval log entry. */
  stamped: number
  /** TestCases that were missing the field but no confident match
   * could be resolved. Stay unstamped; a future re-run with fresher
   * retrieval data may pick them up. */
  missed: number
  /** Applications inspected. One name-map build per app; if this is
   * unexpectedly low and `missed` is high, the workspace likely has
   * orphan TestCases on apps whose retrieval log was pruned (TTL'd
   * out of the `candidateretrievals` collection). */
  applicationsScanned: number
}

/** Build the `name → candidateId` map for one application by
 * scanning every retrieval log row tied to this app, filtering to
 * injected results only, and normalizing names the same way the planner's
 * `inferCandidateId` does (trim + lower-case). First-insertion-wins
 * on name collision — re-retrieval can't flip an attribution that
 * was already recorded. */
async function buildNameMapForApp(
  candidateRetrievalsCol: ReturnType<NonNullable<typeof mongoose.connection.db>['collection']>,
  candidatesCol: ReturnType<NonNullable<typeof mongoose.connection.db>['collection']>,
  applicationId: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const cursor = candidateRetrievalsCol.find(
    { applicationId },
    { projection: { results: 1 } },
  )
  for await (const log of cursor) {
    const results = (log.results as Array<{ candidateId: string; candidateName: string; injected: boolean }>) ?? []
    for (const r of results) {
      if (!r.injected) continue
      const key = (r.candidateName ?? '').trim().toLowerCase()
      if (key && !map.has(key)) {
        map.set(key, r.candidateId)
      }
    }
  }
  // Retrieval logs outlive the suggestions they name: a re-read of a
  // document replaces its suggestions under new ids. Stamping one of those
  // old ids would link a test to nothing and drop it from coverage, so
  // only ids that still exist are kept.
  const existing = new Set(
    (await candidatesCol
      .find({ _id: { $in: [...new Set(map.values())] } as never }, { projection: { _id: 1 } })
      .toArray()).map(d => String(d._id)),
  )
  for (const [key, id] of map) if (!existing.has(id)) map.delete(key)
  return map
}

export async function backfillCandidateTestId(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillCandidateTestId] mongoose.connection.db is undefined')

  const testCasesCol = db.collection('testcases')
  const candidateRetrievalsCol = db.collection('candidateretrievals')
  const candidatesCol = db.collection('candidatetests')

  // Per-app name map cache built lazily on first sight of each app.
  const nameMapByApp = new Map<string, Map<string, string>>()

  let stamped = 0
  let missed = 0

  const cursor = testCasesCol.find(
    { candidateTestId: { $exists: false } },
    { projection: { _id: 1, applicationId: 1, name: 1 } },
  )
  for await (const tc of cursor) {
    const applicationId = tc.applicationId as string | undefined
    const name = tc.name as string | undefined
    if (!applicationId || !name) {
      // Malformed row — shouldn't happen per the schema's `required`
      // constraints, but skip rather than crash the boot path.
      missed++
      continue
    }

    let nameMap = nameMapByApp.get(applicationId)
    if (!nameMap) {
      nameMap = await buildNameMapForApp(candidateRetrievalsCol, candidatesCol, applicationId)
      nameMapByApp.set(applicationId, nameMap)
    }

    const candidateId = nameMap.get(name.trim().toLowerCase())
    if (!candidateId) {
      missed++
      continue
    }
    // Concurrency-safe write. The cursor read
    // and this update aren't atomic — another process (the live planner
    // running mid-boot, an admin script) could stamp the field between
    // the two operations. Re-asserting `$exists: false` in the update
    // filter preserves the "no second stamp from this migration"
    // guarantee even under concurrent writes. Count `stamped` only on
    // `modifiedCount > 0` so a missed race doesn't inflate the tally.
    const res = await testCasesCol.updateOne(
      { _id: tc._id, candidateTestId: { $exists: false } },
      { $set: { candidateTestId: candidateId } },
    )
    if (res.modifiedCount > 0) {
      stamped++
    } else {
      // Field appeared between read and write — the concurrent write
      // wins. Count as a miss for this migration's purposes (the
      // attribution was made by the other writer; we didn't contribute).
      missed++
    }
  }

  if (stamped > 0 || missed > 0) {
    // No `[backfillCandidateTestId]` prefix in the message — the caller
    // in `index.ts` already wraps with that prefix. Matches the
    // convention every other backfill migration follows.
    log('info', `stamped=${stamped} missed=${missed} apps=${nameMapByApp.size}`)
  }
  if (missed > 0) {
    log('warn',
      `${missed} TestCase(s) had no candidate matching name in their app's retrieval log — ` +
      'left unstamped. Common causes: hand-authored tests (legitimately no source candidate); source candidate ' +
      'deleted; planner-side name divergence too large for exact match. Re-run is safe + opportunistic — fresh ' +
      'retrieval logs may resolve more on the next pass.',
    )
  }

  return { stamped, missed, applicationsScanned: nameMapByApp.size }
}
