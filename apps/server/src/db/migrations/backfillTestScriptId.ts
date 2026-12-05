/**
 * Backfill `testScriptId` on TestExecution docs.
 *
 * `TestExecution` carries a (nullable-on-backfill) `testScriptId` FK so
 * the triage endpoint can join `TestExecution → TestScript` to reach the
 * stable `testCaseId` group key. Older docs lack the field.
 *
 * Strategy
 * ────────
 * For every TestExecution missing `testScriptId`, look up TestScript
 * docs matching `(variantId, name = testName)`:
 *
 *   - Exactly one match → stamp that script's `_id` as `testScriptId`.
 *   - Zero matches      → stamp `null` (no resolvable identity — the
 *                          triage endpoint falls back to
 *                          `(testFile, testName)` for these).
 *   - Multiple matches  → stamp `null` (ambiguous — we'd rather miss
 *                          the join than stamp the wrong script).
 *
 * In all three cases `schemaVersion` is bumped to 3 so a future
 * migration can target this generation specifically.
 *
 * Idempotency
 * ───────────
 * Filter is `{ testScriptId: { $exists: false } }`. Re-running after
 * the first pass reprocesses zero docs — even rows we stamped with
 * `null` have the field present, so `$exists: false` excludes them.
 *
 * Performance
 * ───────────
 * Per-`(variantId, testName)` lookup, with a cache keyed by
 * `${variantId}::${testName}`. Many TestExecutions in the same run
 * share both fields (multiple runs over the same script), so the
 * cache eliminates the bulk of the TestScript reads.
 *
 * Logging
 * ───────
 * Per-collection counts at end, plus a warn line summarizing how
 * many rows landed in 'null' due to zero / multi matches. Operators
 * scanning boot logs can confirm what got migrated.
 */
import mongoose from 'mongoose'

interface BackfillResult {
  /** TestExecution docs whose `testScriptId` field was stamped (any value, including null). */
  testExecutionsStamped: number
  /** Subset of `testExecutionsStamped` that resolved to a real TestScript._id. */
  testExecutionsResolved: number
  /** Subset of `testExecutionsStamped` that landed in `null` due to
   * zero or multiple TestScript matches. */
  testExecutionsOrphaned: number
}

interface ResolveResult {
  /** TestScript._id when exactly one match exists; null when zero or
   * multiple matches were found. */
  scriptId: string | null
  /** True when the `(variantId, name)` query returned zero docs. Used
   * for orphan-vs-ambiguous counters in the operator logs. */
  isZeroMatch: boolean
  /** True when the `(variantId, name)` query returned more than one
   * doc. Distinguishes "no such test" from "name collision". */
  isAmbiguous: boolean
}

/**
 * Look up `testScriptId` for a `(variantId, testName)` pair against the
 * TestScript collection. Cached on the cache map to amortize across
 * the many TestExecutions in a single run.
 */
async function resolveTestScriptIdForTest(
  testScriptsCol: ReturnType<NonNullable<typeof mongoose.connection.db>['collection']>,
  variantId: string,
  testName: string,
  cache: Map<string, ResolveResult>,
): Promise<ResolveResult> {
  const key = `${variantId}::${testName}`
  const cached = cache.get(key)
  if (cached) return cached

  // Project `_id` only — we don't need the full TestScript doc, just
  // the `_id` for the stamp. Limit to 2 docs: enough to detect ambiguity
  // (multi-match) but not enough to be wasteful for the common one-match
  // case.
  const docs = await testScriptsCol
    .find({ variantId, name: testName }, { projection: { _id: 1 } })
    .limit(2)
    .toArray()

  let result: ResolveResult
  if (docs.length === 1) {
    result = { scriptId: String(docs[0]?._id), isZeroMatch: false, isAmbiguous: false }
  } else if (docs.length === 0) {
    result = { scriptId: null, isZeroMatch: true, isAmbiguous: false }
  } else {
    result = { scriptId: null, isZeroMatch: false, isAmbiguous: true }
  }
  cache.set(key, result)
  return result
}

export async function backfillTestScriptId(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillTestScriptId] mongoose.connection.db is undefined')

  const testExecutions = db.collection('testexecutions')
  const testScripts = db.collection('testscripts')

  // Per-(variantId, testName) cache so we don't re-query TestScript
  // for each of the dozens-to-hundreds of TestExecution rows that
  // share the same logical test.
  const resolutionCache = new Map<string, ResolveResult>()

  let testExecutionsStamped = 0
  let testExecutionsResolved = 0
  let zeroMatchCount = 0
  let ambiguousCount = 0

  const teCursor = testExecutions.find(
    { testScriptId: { $exists: false } },
    { projection: { _id: 1, variantId: 1, testName: 1 } },
  )
  for await (const doc of teCursor) {
    const variantId = doc.variantId as string
    const testName = doc.testName as string
    const { scriptId, isZeroMatch, isAmbiguous } = await resolveTestScriptIdForTest(
      testScripts,
      variantId,
      testName,
      resolutionCache,
    )
    if (isZeroMatch) zeroMatchCount++
    if (isAmbiguous) ambiguousCount++
    await testExecutions.updateOne(
      { _id: doc._id },
      { $set: { testScriptId: scriptId, schemaVersion: 3 } },
    )
    testExecutionsStamped++
    if (scriptId !== null) testExecutionsResolved++
  }

  if (testExecutionsStamped > 0) {
    log('info', `Stamped testScriptId on ${testExecutionsStamped} TestExecution doc(s)` +
      ` (${testExecutionsResolved} resolved, ${testExecutionsStamped - testExecutionsResolved} null)`)
  }
  if (zeroMatchCount > 0) {
    log('warn', `${zeroMatchCount} TestExecution(s) had no TestScript matching (variantId, testName) — stamped null`)
  }
  if (ambiguousCount > 0) {
    log('warn', `${ambiguousCount} TestExecution(s) matched multiple TestScripts on (variantId, testName) — stamped null to avoid wrong join`)
  }

  return {
    testExecutionsStamped,
    testExecutionsResolved,
    testExecutionsOrphaned: testExecutionsStamped - testExecutionsResolved,
  }
}
