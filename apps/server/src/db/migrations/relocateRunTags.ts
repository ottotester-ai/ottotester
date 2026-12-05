/**
 * Relocate run tagging from RunExecutionSummary to TestRun.tags.
 *
 * `buildTag` / `environmentTag` used to live only on the
 * `RunExecutionSummary` projection — written by the Playwright reporter
 * from env vars, with no authoritative copy. Run tagging now lives
 * on the authoritative `TestRun` document as a `tags` map. This
 * migration carries the legacy values across and clears them off the
 * summary so the projection stops holding source-of-truth data.
 *
 * For each RunExecutionSummary carrying `buildTag` and/or
 * `environmentTag`:
 *   - `buildTag`       → `TestRun.tags.release`
 *   - `environmentTag` → `TestRun.tags.environment`
 * then `$unset` both off the summary doc.
 *
 * Idempotency
 * ───────────
 * The cursor filters on `{ $or: [buildTag exists, environmentTag exists] }`.
 * Because the migration `$unset`s those fields once copied, a second
 * run matches zero docs. A summary whose TestRun was deleted has its
 * stale fields cleared anyway (the copy is skipped, logged as orphan).
 *
 * Raw-collection access (no Mongoose model) so it can read the legacy
 * fields after they've been dropped from the schema, and write
 * `tags.release` as the plain-object shape a Mongoose `Map` expects.
 */
import mongoose from 'mongoose'

interface RelocateResult {
  runsTagged: number
  summariesCleared: number
  orphanSummaries: number
}

export async function relocateRunTags(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<RelocateResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[relocateRunTags] mongoose.connection.db is undefined')

  const runSummaries = db.collection('runexecutionsummaries')
  const testRuns = db.collection('testruns')

  let runsTagged = 0
  let summariesCleared = 0
  let orphanSummaries = 0

  const cursor = runSummaries.find(
    { $or: [{ buildTag: { $exists: true } }, { environmentTag: { $exists: true } }] },
    { projection: { _id: 1, runId: 1, buildTag: 1, environmentTag: 1 } },
  )
  for await (const doc of cursor) {
    // `_id` and `runId` are the same value on a summary doc; prefer
    // `runId`, fall back to `_id` for any legacy doc missing it.
    const runId = (doc.runId ?? doc._id) as string

    const tagSet: Record<string, string> = {}
    if (typeof doc.buildTag === 'string' && doc.buildTag.trim()) {
      tagSet['tags.release'] = doc.buildTag.trim()
    }
    if (typeof doc.environmentTag === 'string' && doc.environmentTag.trim()) {
      tagSet['tags.environment'] = doc.environmentTag.trim()
    }

    if (Object.keys(tagSet).length > 0) {
      const res = await testRuns.updateOne(
        { _id: runId as unknown as never },
        { $set: tagSet },
      )
      if (res.matchedCount > 0) runsTagged++
      else orphanSummaries++
    }

    // Clear the legacy fields regardless — even an orphan summary
    // shouldn't keep carrying the retired shape.
    await runSummaries.updateOne(
      { _id: doc._id },
      { $unset: { buildTag: '', environmentTag: '' } },
    )
    summariesCleared++
  }

  if (summariesCleared > 0) {
    log('info', `Relocated tags from ${summariesCleared} RunExecutionSummary doc(s) → ${runsTagged} TestRun(s) tagged`)
  }
  if (orphanSummaries > 0) {
    log('warn', `${orphanSummaries} summary doc(s) had tags but no matching TestRun — fields cleared, tags not relocated`)
  }

  return { runsTagged, summariesCleared, orphanSummaries }
}
