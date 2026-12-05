/**
 * Backfill `mcpSteps` on TestCase docs from legacy `steps` + `expectedResult`.
 *
 * The legacy `steps: string[]` + `expectedResult: string` fields are gone
 * from the TestCase schema; the canonical step representation is now
 * `mcpSteps: IMcpStep[]`. Older docs that already had a populated
 * `mcpSteps` are untouched here — every planner-driven case from any
 * 2024+ run already carries mcpSteps. Only the older "legacy-only" rows
 * (planner before mcpSteps existed, or library-fixture docs created
 * without an explicit empty array) need the backfill.
 *
 * Strategy
 * ────────
 * 1. For every TestCase whose `mcpSteps` is missing/empty: build mcpSteps
 *    from the legacy fields. Each `steps[]` entry becomes a step with
 *    `perform=<text>`; `expectedResult` is appended to the LAST step's
 *    `expect[]`. This is lossy (only the final step gets the assertion)
 *    but matches the inverse of the lossy derivation the legacy code
 *    used — the data has always carried no more fidelity than this.
 * 2. `$unset` the legacy `steps` and `expectedResult` fields from every
 *    TestCase doc. Required for the migration to be one-shot — without
 *    the unset, future writes would still pick up legacy values on
 *    `findOneAndUpdate`-style reads.
 * 3. Post-state verification: refuse to boot if any TestCase doc still
 *    lacks `mcpSteps`. The schema makes the field required, but Mongo
 *    enforcement is best-effort (pre-existing docs bypass validation
 *    until they're touched); the explicit verify is defense-in-depth.
 *
 * Idempotency
 * ───────────
 * - Backfill filter is `{$or: [{mcpSteps: {$exists: false}}, {mcpSteps: []}]}`
 *   ∩ `{steps: {$exists: true, $not: {$size: 0}}}` — re-running after
 *   the first pass matches zero docs (mcpSteps is populated for every
 *   doc that had legacy steps; docs with neither stay untouched).
 * - The legacy-field $unset filter is `{$or: [{steps: {$exists: true}},
 *   {expectedResult: {$exists: true}}]}` — re-running after the first
 *   pass updates zero docs.
 *
 * Logging
 * ───────
 * - Per-pass counts at INFO. A WARN line is emitted if the post-state
 *   verification finds any orphans (it then throws to abort boot — the
 *   WARN gives operators visibility before the failure).
 */
import mongoose from 'mongoose'
import { MCP_STEP_SCHEMA_VERSION } from '@server/db/models/mcpStep.js'

export interface BackfillMcpStepsResult {
  /** Docs whose mcpSteps was populated from legacy steps in this run. */
  mcpStepsBackfilled: number
  /** Docs from which legacy `steps` / `expectedResult` were $unset. */
  legacyFieldsUnset: number
}

/** Freeform typed assertion. The backfill never has more
 * fidelity than a prose string, so every assertion it produces is a
 * `freeform` clause. */
type FreeformAssertion = { kind: 'freeform'; text: string }

interface LegacyTestCaseDoc {
  _id: unknown
  steps?: string[]
  expectedResult?: string
  mcpSteps?: Array<{ perform?: string; expect?: FreeformAssertion[] }>
}

/** Pure conversion: legacy steps + expectedResult → IMcpStep[].
 *
 * Inlined here (rather than imported) because the legacy `helpers.ts`
 * version was deleted alongside the rip. The migration is the only
 * caller; co-locating the conversion keeps the rip a true one-shot.
 *
 * `expect` is typed — `expectedResult` lands as a
 * single `freeform` clause (the backfill has no kind-level fidelity).
 */
export function legacyStepsToMcpSteps(
  steps: string[] | undefined,
  expectedResult: string | undefined,
): Array<{ perform: string; expect: FreeformAssertion[]; schemaVersion: number }> {
  if (!steps || steps.length === 0) return []
  const mcpSteps = steps.map(s => ({
    perform: s,
    expect: [] as FreeformAssertion[],
    schemaVersion: MCP_STEP_SCHEMA_VERSION,
  }))
  if (expectedResult && expectedResult.trim()) {
    mcpSteps[mcpSteps.length - 1].expect = [{ kind: 'freeform', text: expectedResult }]
  }
  return mcpSteps
}

export async function backfillMcpSteps(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillMcpStepsResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillMcpSteps] mongoose.connection.db is undefined')

  const testCases = db.collection<LegacyTestCaseDoc>('testcases')

  // Pass 1: backfill mcpSteps from legacy steps.
  //
  // Filter: mcpSteps is missing OR is an empty array, AND legacy steps
  // exist and are non-empty. We don't want to touch docs that already
  // have a populated mcpSteps (those carry strictly richer data — the
  // legacy fields are derived/lossy) and we don't want to touch docs
  // that have neither (no source data to backfill from — they'll get
  // `mcpSteps: []` set in pass 1.5 below to satisfy the required
  // schema invariant).
  let mcpStepsBackfilled = 0
  const backfillCursor = testCases.find(
    {
      $and: [
        { $or: [{ mcpSteps: { $exists: false } }, { mcpSteps: { $size: 0 } }] },
        { steps: { $exists: true, $not: { $size: 0 } } },
      ],
    },
    { projection: { _id: 1, steps: 1, expectedResult: 1 } },
  )
  for await (const doc of backfillCursor) {
    const mcpSteps = legacyStepsToMcpSteps(doc.steps, doc.expectedResult)
    if (mcpSteps.length === 0) continue
    await testCases.updateOne({ _id: doc._id }, { $set: { mcpSteps } })
    mcpStepsBackfilled++
  }

  // Pass 1.5: ensure every TestCase doc has at LEAST an empty `mcpSteps`
  // array so the now-required field invariant is satisfied. Docs whose
  // mcpSteps was already populated (or just got populated by pass 1)
  // are skipped via the `$exists: false` filter.
  await testCases.updateMany(
    { mcpSteps: { $exists: false } },
    { $set: { mcpSteps: [] } },
  )

  // Pass 2: drop legacy `steps` + `expectedResult` from every doc that
  // still carries them. Mongo's $unset is a no-op on docs that don't
  // have the field, so the count is the union (any doc with either
  // field).
  const unsetResult = await testCases.updateMany(
    { $or: [{ steps: { $exists: true } }, { expectedResult: { $exists: true } }] },
    { $unset: { steps: '', expectedResult: '' } },
  )
  const legacyFieldsUnset = unsetResult.modifiedCount ?? 0

  // Post-state verification: every TestCase doc MUST carry a non-null
  // `mcpSteps` array. If any orphan remains, refuse to return cleanly
  // — let the boot sequence surface this rather than silently allowing
  // a doc that would explode on the next read via the strict schema.
  // `mcpSteps: null` written by a buggy upstream would also trip the
  // schema invariant. The collection generic narrows mcpSteps to
  // `IMcpStep[]`, so the null branch goes via `as unknown as` to keep
  // the post-state check honest without weakening the doc type.
  const orphanCount = await testCases.countDocuments({
    $or: [
      { mcpSteps: { $exists: false } },
      { mcpSteps: null } as unknown as Record<string, unknown>,
    ],
  })
  if (orphanCount > 0) {
    log('warn', `${orphanCount} TestCase doc(s) still lack mcpSteps after backfill — schema invariant violated`)
    throw new Error(`[backfillMcpSteps] post-state check failed: ${orphanCount} doc(s) missing mcpSteps`)
  }

  if (mcpStepsBackfilled > 0) {
    log('info', `Backfilled mcpSteps on ${mcpStepsBackfilled} TestCase doc(s) from legacy steps + expectedResult`)
  }
  if (legacyFieldsUnset > 0) {
    log('info', `$unset legacy steps + expectedResult from ${legacyFieldsUnset} TestCase doc(s)`)
  }

  return { mcpStepsBackfilled, legacyFieldsUnset }
}
