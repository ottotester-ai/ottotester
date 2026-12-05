/**
 * Migrate `mcpSteps[].expect` from free-text `string[]` to typed
 * assertion clauses.
 *
 * Every planner step used to carry `expect: string[]` — free-text
 * oracles that nothing could machine-compare. The schema replaced that
 * shape with `TypedAssertion[]`, a discriminated union on `kind`. This
 * one-time migration rewrites every existing TestCase doc's
 * `mcpSteps[].expect` so the persisted shape matches the new schema.
 *
 * Strategy
 * ────────
 * Lossless, kind-agnostic. Every legacy `expect` string becomes
 * `{ kind: 'freeform', text: <string> }` — no attempt to upgrade prose
 * to a specific kind (`visible`, `text_equals`, …). The issue calls the
 * opportunistic upgrade "optional"; doing it here would be a lossy
 * heuristic, and `renderAssertion` on a `freeform` clause returns the
 * original string verbatim, so a migrated plan renders identically to
 * the generator and the auditor. The schema change is behavior-neutral.
 *
 * Each touched step also gets `schemaVersion: MCP_STEP_SCHEMA_VERSION`
 * stamped so future shape migrations are explicit.
 *
 * Idempotency
 * ───────────
 * A step is "legacy" when ANY `expect` entry is a bare string. The
 * cursor filter is `{ mcpSteps.expect: { $type: 'string' } }` — Mongo's
 * `$type` on an array field matches when any element has that BSON
 * type. After the first pass every `expect` entry is an object, so a
 * re-run matches zero docs. Steps whose `expect` is already typed (or
 * empty) are left untouched even within a doc that has one legacy step.
 *
 * Ordering
 * ────────
 * Must run AFTER `backfillMcpSteps` (which guarantees every doc has an
 * `mcpSteps` array) and BEFORE `resweepCanonicalYaml` (which serializes
 * from Mongo and expects the typed shape).
 */
import mongoose from 'mongoose'
import { MCP_STEP_SCHEMA_VERSION } from '@server/db/models/mcpStep.js'

export interface MigrateMcpStepExpectsResult {
  /** TestCase docs whose mcpSteps were rewritten in this run. */
  docsMigrated: number
  /** Individual legacy `expect` strings converted to `freeform`. */
  expectsConverted: number
}

interface LegacyExpectEntry {
  kind?: string
  text?: string
  target?: string
  value?: unknown
  pattern?: string
}

interface McpStepDoc {
  perform?: string
  expect?: Array<string | LegacyExpectEntry> | string
  schemaVersion?: number
}

interface TestCaseWithSteps {
  _id: unknown
  mcpSteps?: McpStepDoc[]
}

/** Pure conversion: one step's legacy `expect` → typed assertions.
 * Bare strings become `{ kind: 'freeform', text }`; already-typed
 * objects pass through. Exported for unit tests. */
export function migrateStepExpect(
  expect: McpStepDoc['expect'],
): { typed: LegacyExpectEntry[]; converted: number } {
  if (expect == null) return { typed: [], converted: 0 }
  const items = Array.isArray(expect) ? expect : [expect]
  const typed: LegacyExpectEntry[] = []
  let converted = 0
  for (const item of items) {
    if (typeof item === 'string') {
      typed.push({ kind: 'freeform', text: item })
      converted++
    } else if (item && typeof item === 'object') {
      typed.push(item)
    }
  }
  return { typed, converted }
}

export async function migrateMcpStepExpects(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<MigrateMcpStepExpectsResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[migrateMcpStepExpects] mongoose.connection.db is undefined')

  const testCases = db.collection<TestCaseWithSteps>('testcases')

  // Filter: any TestCase with at least one legacy bare-string expect.
  // `$type: 'string'` on an array-of-arrays path matches a doc where
  // any `mcpSteps[].expect[]` element is a string. Re-running after the
  // first pass matches zero docs.
  const cursor = testCases.find(
    { 'mcpSteps.expect': { $type: 'string' } },
    { projection: { _id: 1, mcpSteps: 1 } },
  )

  let docsMigrated = 0
  let expectsConverted = 0
  for await (const doc of cursor) {
    const steps = doc.mcpSteps ?? []
    let docTouched = false
    const newSteps = steps.map(step => {
      const { typed, converted } = migrateStepExpect(step.expect)
      if (converted === 0) {
        // Already typed (or empty) — leave the step's schemaVersion
        // alone; an untouched step keeps whatever marker it had.
        return step
      }
      docTouched = true
      expectsConverted += converted
      return { ...step, expect: typed, schemaVersion: MCP_STEP_SCHEMA_VERSION }
    })
    if (!docTouched) continue
    await testCases.updateOne({ _id: doc._id }, { $set: { mcpSteps: newSteps } })
    docsMigrated++
  }

  // Post-state verification: no TestCase may still carry a bare-string
  // expect. The strict schema would reject such a doc on the next
  // Mongoose read; surfacing it here aborts boot with a clear cause.
  const orphans = await testCases.countDocuments({ 'mcpSteps.expect': { $type: 'string' } })
  if (orphans > 0) {
    log('warn', `${orphans} TestCase doc(s) still carry legacy string expects after migration`)
    throw new Error(`[migrateMcpStepExpects] post-state check failed: ${orphans} doc(s) with string expects`)
  }

  if (docsMigrated > 0) {
    log('info', `Converted ${expectsConverted} legacy expect string(s) to freeform across ${docsMigrated} TestCase doc(s)`)
  }

  return { docsMigrated, expectsConverted }
}
