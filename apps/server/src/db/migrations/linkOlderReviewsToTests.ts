/**
 * Link reviews saved before reviews recorded their test to that test, so
 * the Tests page's Plan and Script badges can find them.
 *
 * Context
 * ───────
 * The badges find a test's reviews by the test id saved on each review.
 * Script reviews (`runScore`, `runHealScore`) have saved it only since
 * August 2026, and plan reviews (`runPlanScore.tests[]`) only since the
 * badges shipped. Every older review was invisible, and its test showed
 * "not reviewed yet".
 *
 * Strategy
 * ────────
 * Each unlinked review is matched within its own workspace and variant,
 * and linked only when exactly one test matches:
 *   - a plan review's test row, by the planner audit's own rule for new
 *     rows (`reviewedTestOf`): the one test with that name.
 *   - a script review row, whose name is a `test()` block title, by the
 *     test's own name or by a block title in that test's current script.
 *     A test that matches both ways counts once.
 * A name that fits two tests, or none, is left alone and never guessed. So
 * is a name that two rows of one plan review share, and a row without a
 * workspace or variant. "Unlinked" means the id is absent, null or empty.
 *
 * Both rules, the planner's and the script parser's titles, are passed in
 * by startup (`ReviewMatchRules`): they live in `application/`, and
 * migrations sit below it. So each rule stays written once.
 *
 * Rows are streamed and links written in batches of `BATCH`, so a long
 * review history doesn't have to fit in memory before the server listens.
 * Each write repeats the unlinked filter, so a row a new review linked in
 * the meantime is never overwritten.
 *
 * Idempotency
 * ───────────
 * Only unlinked rows are read, so once linked a row is never touched again.
 * A row left unlinked is reconsidered at each start, like
 * `backfillRunMetricsOrgId`: a test renamed or deleted since can make it
 * match. Against unchanged data a second start writes and logs nothing. It
 * only fills an empty optional field, so no rollback copy is written.
 */
import type { mongo } from 'mongoose'
import { getBiConnection } from '../biConnection.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'

/** How many rows are read, and links written, at a time. */
const BATCH = 500

/** A saved test id that isn't there. */
const UNLINKED = [null, ''] as const
const unlinked = (field: string) => ({ [field]: { $in: UNLINKED } })

export interface LinkOlderReviewsResult {
  /** Plan review test rows linked to their test. */
  plans: number
  /** Reviews of a script as written, linked to their test. */
  written: number
  /** Reviews of a repair, linked to their test. */
  repairs: number
}

/** The one id in a set, or undefined when it has none or several. */
function only(ids: Set<string> | undefined): string | undefined {
  return ids && ids.size === 1 ? [...ids][0] : undefined
}

function add(index: Map<string, Set<string>>, key: string, id: string) {
  if (!key) return
  const ids = index.get(key) ?? new Set<string>()
  ids.add(id)
  index.set(key, ids)
}

/** A variant's test as the rules read it. */
export type VariantTest = { _id: string; name: string; mcpSteps?: ReadonlyArray<{ perform?: string; expect?: readonly unknown[] }> }

/** The matching rules, supplied by startup from `application/`. */
export interface ReviewMatchRules {
  /** The `test()` block titles a script declares. */
  testTitlesOf: (scriptCode: string) => string[]
  /** The one test a plan review's row of this name is about, if exactly
   * one has it. */
  reviewedTestOf: (testName: string, tests: readonly VariantTest[]) => string | undefined
}

/** One variant's tests, and its tests by name or block title. */
interface VariantIndex {
  tests: VariantTest[]
  byNameOrTitle: Map<string, Set<string>>
}

export async function linkOlderReviewsToTests(
  { testTitlesOf, reviewedTestOf }: ReviewMatchRules,
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<LinkOlderReviewsResult> {
  const db = getBiConnection().db
  if (!db) throw new Error('[linkOlderReviewsToTests] BI connection has no database')
  const plansCol = db.collection('runPlanScore')
  const writtenCol = db.collection('runScore')
  const repairsCol = db.collection('runHealScore')

  // Each variant's tests are read once, however many reviews it has.
  const indexes = new Map<string, Promise<VariantIndex>>()
  const indexOf = (workspaceId: unknown, variantId: unknown): Promise<VariantIndex> | undefined => {
    if (typeof workspaceId !== 'string' || !workspaceId || typeof variantId !== 'string' || !variantId) return undefined
    const key = `${workspaceId}\u0000${variantId}`
    let index = indexes.get(key)
    if (!index) {
      index = (async () => {
        const tests = await testCaseRepo.findAllByVariant(variantId, workspaceId)
        const byNameOrTitle = new Map<string, Set<string>>()
        for (const t of tests) add(byNameOrTitle, t.name, String(t._id))
        const scripts = tests.length === 0 ? [] : await testScriptRepo.findByTestCaseIds(tests.map(t => String(t._id)))
        for (const s of scripts) {
          if (s.workspaceId !== workspaceId || !s.scriptCode) continue
          for (const title of testTitlesOf(s.scriptCode)) add(byNameOrTitle, title, String(s.testCaseId))
        }
        return { tests: tests as VariantTest[], byNameOrTitle }
      })()
      indexes.set(key, index)
    }
    return index
  }

  /** Streams one collection's unlinked rows and writes their links in
   * batches, so neither the rows nor the writes are ever all in memory. */
  const linkEach = async (
    col: typeof plansCol,
    filter: mongo.Filter<mongo.Document>,
    projection: mongo.Document,
    opsFor: (row: mongo.Document) => Promise<mongo.AnyBulkWriteOperation[]>,
  ): Promise<number> => {
    let linked = 0
    let batch: mongo.AnyBulkWriteOperation[] = []
    const flush = async () => {
      if (batch.length > 0) linked += (await col.bulkWrite(batch, { ordered: false })).modifiedCount
      batch = []
    }
    for await (const row of col.find(filter, { projection, batchSize: BATCH })) {
      batch.push(...await opsFor(row))
      if (batch.length >= BATCH) await flush()
    }
    await flush()
    return linked
  }

  // Script reviews: one row per test block, its name the block's title.
  const scriptOps = async (row: mongo.Document): Promise<mongo.AnyBulkWriteOperation[]> => {
    const index = await indexOf(row.workspaceId, row.variantId)
    const id = index && typeof row.testName === 'string' ? only(index.byNameOrTitle.get(row.testName)) : undefined
    return id ? [{ updateOne: { filter: { _id: row._id, ...unlinked('testCaseId') }, update: { $set: { testCaseId: id } } } }] : []
  }

  // Plan reviews: one document per run, a row per test inside it.
  const planOps = async (doc: mongo.Document): Promise<mongo.AnyBulkWriteOperation[]> => {
    const index = await indexOf(doc.workspaceId, doc.variantId)
    if (!index) return []
    const tests = (doc.tests ?? []) as Array<{ testName?: string; testCaseId?: string | null }>
    const seen = new Map<string, number>()
    for (const t of tests) if (t.testName) seen.set(t.testName, (seen.get(t.testName) ?? 0) + 1)
    return tests.flatMap((t, i): mongo.AnyBulkWriteOperation[] => {
      if (t.testCaseId || !t.testName || seen.get(t.testName) !== 1) return []
      const id = reviewedTestOf(t.testName, index.tests)
      if (!id) return []
      return [{
        updateOne: {
          filter: { _id: doc._id, [`tests.${i}.testName`]: t.testName, ...unlinked(`tests.${i}.testCaseId`) },
          update: { $set: { [`tests.${i}.testCaseId`]: id } },
        },
      }]
    })
  }

  const scriptFields = { workspaceId: 1, variantId: 1, testName: 1 }
  const result: LinkOlderReviewsResult = {
    plans: await linkEach(plansCol, { tests: { $elemMatch: unlinked('testCaseId') } }, { workspaceId: 1, variantId: 1, 'tests.testName': 1, 'tests.testCaseId': 1 }, planOps),
    written: await linkEach(writtenCol, unlinked('testCaseId'), scriptFields, scriptOps),
    repairs: await linkEach(repairsCol, unlinked('testCaseId'), scriptFields, scriptOps),
  }

  if (result.plans + result.written + result.repairs > 0) {
    log('info', `linked ${result.plans} plan review row(s), ${result.written} script review(s) and ${result.repairs} repair review(s) to their tests`)
  }
  return result
}
