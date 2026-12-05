/**
 * Boot migration: stamp each TestDataSet with its owning `variantId` +
 * `applicationId` so the Test Data catalog can filter to one
 * app/variant's Sets.
 *
 * A Set is auto-created one-per-test, so its natural owner is that test's
 * variant (and app). New Sets carry the stamp from auto-create; this
 * reconciles older Sets by walking each Set's bindings back to the
 * owning test case:
 *
 *   Set → DataBinding(setId).testCaseId → TestCase.{variantId, applicationId}
 *
 * Batched (no N+1 at boot): one bindings query over all unstamped sets,
 * one test-case query over the referenced testCaseIds, then a single
 * bulkWrite. Idempotent — re-runs skip already-stamped Sets and write
 * nothing once converged (boot work only when there's work).
 *
 * Edges:
 *   - **Orphan Set** (no binding, or bindings with null testCaseId):
 *     left unstamped. A filtered catalog query simply excludes it — by
 *     design; the operator filtering to "this app's data" wouldn't expect
 *     an unowned Set anyway. It still appears in the unfiltered list.
 *   - **Multi-variant Set** (bindings to tests across >1 variant — bad
 *     data; auto-create ties one Set to one test): stamp the first
 *     variant deterministically and warn. Best-effort; an operator can
 *     re-home it later.
 *
 * No rollback artifact — additive reconciliation, nothing to snapshot
 * (per the schema-change discipline). Runs at boot via the migration
 * suite in `apps/server/src/index.ts`.
 */
import mongoose from 'mongoose'
import { TestDataSet } from '@server/db/models/TestDataSet.js'
import { DataBinding } from '@server/db/models/DataBinding.js'
import { TestCase } from '@server/db/models/TestCase.js'

export async function backfillTestDataSetVariantId(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{
  setsChecked: number
  setsBackfilled: number
  setsUnresolved: number
}> {
  const db = mongoose.connection.db
  if (!db) {
    throw new Error('[backfillTestDataSetVariantId] mongoose.connection.db is undefined')
  }

  // Sets missing EITHER stamp need work — a Set with variantId but no
  // applicationId (a partial write) still gets reconciled (Copilot review).
  // Converged re-runs match nothing and write nothing.
  const needing = await TestDataSet.find({
    $or: [
      { variantId: { $exists: false } },
      { variantId: null },
      { applicationId: { $exists: false } },
      { applicationId: null },
    ],
  }).lean<Array<{ _id: string; workspaceId: string }>>()

  let setsBackfilled = 0
  let setsUnresolved = 0

  if (needing.length > 0) {
    const setIds = needing.map((s) => s._id)

    // One bindings query for every unstamped Set. setId → its testCaseIds
    // (a Set normally has exactly one binding; we tolerate more).
    const bindings = await DataBinding.find(
      { setId: { $in: setIds } },
      { setId: 1, testCaseId: 1 },
    ).lean<Array<{ setId: string | null; testCaseId: string | null }>>()

    const testCaseIdsBySet = new Map<string, string[]>()
    const allTestCaseIds = new Set<string>()
    for (const b of bindings) {
      if (!b.setId || !b.testCaseId) continue
      const arr = testCaseIdsBySet.get(b.setId) ?? []
      arr.push(b.testCaseId)
      testCaseIdsBySet.set(b.setId, arr)
      allTestCaseIds.add(b.testCaseId)
    }

    // One test-case query for every referenced testCaseId.
    const tests = await TestCase.find(
      { _id: { $in: [...allTestCaseIds] } },
      { _id: 1, variantId: 1, applicationId: 1 },
    ).lean<Array<{ _id: string; variantId: string; applicationId: string }>>()
    const testById = new Map(tests.map((t) => [t._id, t]))

    const ops: Array<{
      updateOne: {
        filter: { _id: string }
        update: { $set: { variantId: string; applicationId: string } }
      }
    }> = []

    for (const set of needing) {
      const tcIds = testCaseIdsBySet.get(set._id) ?? []
      const owners = tcIds
        .map((id) => testById.get(id))
        .filter((t): t is { _id: string; variantId: string; applicationId: string } => !!t?.variantId)
      if (owners.length === 0) {
        // Orphan / unresolved — leave unstamped (excluded from filtered queries).
        setsUnresolved++
        continue
      }
      const variantIds = [...new Set(owners.map((o) => o.variantId))]
      if (variantIds.length > 1) {
        log(
          'warn',
          `TestDataSet ${set._id} is bound to tests across ${variantIds.length} variants ` +
            `(${variantIds.join(', ')}); stamping the first (${owners[0]!.variantId}).`,
        )
      }
      ops.push({
        updateOne: {
          filter: { _id: set._id },
          update: { $set: { variantId: owners[0]!.variantId, applicationId: owners[0]!.applicationId } },
        },
      })
    }

    if (ops.length > 0) {
      await TestDataSet.bulkWrite(ops)
      setsBackfilled = ops.length
    }
  }

  // Rebuild schema indexes (the new {workspaceId, applicationId/variantId,
  // updatedAt} compound indexes). Idempotent; explicit so it holds
  // regardless of the environment's autoIndex setting. After the backfill.
  await TestDataSet.createIndexes()

  if (setsBackfilled > 0 || setsUnresolved > 0) {
    log(
      'info',
      `Stamped TestDataSet variant/app: ${setsBackfilled} backfilled, ` +
        `${setsUnresolved} left unstamped (no resolvable owning test).`,
    )
  }

  return { setsChecked: needing.length, setsBackfilled, setsUnresolved }
}
