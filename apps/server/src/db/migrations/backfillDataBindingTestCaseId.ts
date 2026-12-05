/**
 * Boot repair: every link between a test and a Test Data Set holds its
 * test's id (`testCaseId`), and the index that holds a test to one link
 * covers real ids only.
 *
 * A link is found by its test's id. Links have been saved without one: the
 * oldest, from when a link was keyed by its script, and later every link
 * made by hand on a Set's page. No run reads such a link, and once its test
 * was written again the test had two: that one, and the one provisioning
 * made because it found none. This step used to give the first one the same
 * id, which the unique index refused, and the throw kept the server from
 * starting.
 *
 * What it does, idempotent, and writing nothing once there is nothing left
 * to repair:
 *
 *   1. **Give a link its id**: the id of the test its script belongs to
 *      (`TestScript.testCaseId`), when that test has no other link.
 *   2. **A test with two links keeps the one runs read** (`linkToKeep`). The
 *      test's script was written against that Set's columns, so an update
 *      must not change which Set it reads. The others are set aside, never
 *      deleted: `archived`, without an id, everything else on them kept.
 *      Their Set's page shows them as archived. A link set aside is never
 *      given an id again, or it would block a new link while no run reads
 *      it.
 *   3. **A stored `null` goes.** An id a link doesn't have is missing.
 *   4. **The index.** The one before it was sparse, which leaves out a
 *      missing field but not a `null`, so the whole database could hold one
 *      link without an id. It is dropped once the new one is there. So is
 *      `scriptId_1` when it is the unique one from before links were keyed by
 *      test; the plain index of that name stays.
 *
 * A link whose script has no test is left alone: no run reads it, and there
 * is no id to give it. So is one whose script or test is in another
 * workspace: a script counts only in its test's workspace, as the script
 * reads by test have it.
 *
 * Never stops the server on this data. A test whose links can't be repaired
 * and an index that can't be built are logged and skipped, as in
 * `ensureUniqueEmailIndex`; the next start tries again.
 *
 * Logs ids and counts, never a name or a value. No rollback copy: nothing is
 * deleted, and what a link loses (an id the index refuses) is the point. An
 * older release's version of this step would give a set-aside link its id
 * back and fail as before, so this moves `OLDEST_COMPATIBLE_VERSION`.
 *
 * Runs at boot via the migration suite in `apps/server/src/index.ts`.
 */
import { DataBinding, TEST_LINK_INDEX, type IDataBinding } from '@server/db/models/DataBinding.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { isReadByRuns } from '@server/domain/dataBindings/index.js'

/** The index before `TEST_LINK_INDEX`: unique and sparse. */
const OLD_TEST_INDEX = 'testCaseId_1'

/** The index of a link's script. Unique when links were keyed by script;
 * today a plain index by the same name. */
const SCRIPT_INDEX = 'scriptId_1'

/** The parts of a link this step reads. */
type Link = Pick<IDataBinding, '_id' | 'workspaceId' | 'scriptId' | 'testCaseId' | 'setId' | 'archived' | 'wasOrphaned' | 'createdAt'>

const LINK_FIELDS = { workspaceId: 1, scriptId: 1, testCaseId: 1, setId: 1, archived: 1, wasOrphaned: 1, createdAt: 1 }

export interface LinkRepairResult {
  /** Links without an id that aren't set aside. */
  bindingsChecked: number
  bindingsBackfilled: number
  /** Links set aside because their test keeps another. */
  bindingsSetAside: number
  /** Links whose script has no test. */
  bindingsUnresolved: number
  /** Tests whose links couldn't be repaired. Tried again at the next start. */
  testsFailed: number
  /** Indexes dropped. */
  indexesDropped: string[]
  /** The index that holds a test to one link is in place. */
  indexReady: boolean
}

export async function backfillDataBindingTestCaseId(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<LinkRepairResult> {
  const result: LinkRepairResult = {
    bindingsChecked: 0, bindingsBackfilled: 0, bindingsSetAside: 0, bindingsUnresolved: 0, testsFailed: 0, indexesDropped: [], indexReady: false,
  }

  const needing = await DataBinding.find(
    { testCaseId: null, archived: { $ne: true } },
    LINK_FIELDS,
  ).lean<Link[]>()
  result.bindingsChecked = needing.length

  const byTest = await groupByTest(needing)
  result.bindingsUnresolved = needing.length - [...byTest.values()].reduce((n, links) => n + links.length, 0)
  for (const [testCaseId, links] of byTest) {
    try {
      const holder = await DataBinding.findOne({ testCaseId }, LINK_FIELDS).lean<Link>()
      const keep = linkToKeep(holder, links)
      const others = [...(holder ? [holder] : []), ...links].filter(l => l._id !== keep._id)
      // First, so the id is free when the kept link takes it.
      if (others.length > 0) {
        await DataBinding.updateMany(
          { _id: { $in: others.map(l => l._id) } },
          { $set: { archived: true }, $unset: { testCaseId: '' } },
          { timestamps: false },
        )
        result.bindingsSetAside += others.length
        log('warn', `Test ${testCaseId} had ${others.length + 1} Test Data links: kept ${keep._id}, set aside ${others.map(l => l._id).join(', ')}.`)
      }
      if (keep.testCaseId !== testCaseId) {
        await DataBinding.updateOne({ _id: keep._id }, { $set: { testCaseId } }, { timestamps: false })
        result.bindingsBackfilled++
      }
    } catch (err) {
      result.testsFailed++
      log('warn', `Could not repair the Test Data links of test ${testCaseId}: ${reasonOf(err)}. The next start tries again.`)
    }
  }

  await DataBinding.collection.updateMany({ testCaseId: { $type: 'null' } }, { $unset: { testCaseId: '' } })

  try {
    await buildIndexes(result.indexesDropped)
    result.indexReady = true
  } catch (err) {
    log('warn', `Could not build the index that holds a test to one Test Data link: ${reasonOf(err)}. The next start tries again.`)
  }

  if (result.bindingsBackfilled > 0 || result.bindingsSetAside > 0 || result.bindingsUnresolved > 0 || result.indexesDropped.length > 0) {
    log(
      'info',
      `Test Data links: ${result.bindingsBackfilled} given their test's id, ${result.bindingsSetAside} set aside, ` +
        `${result.bindingsUnresolved} with no test; indexes dropped: ${result.indexesDropped.join(', ') || 'none'}`,
    )
  }
  return result
}

/** `links` by the test each one's script belongs to. One whose script or
 * test is gone, or either is in another workspace, is in none. */
async function groupByTest(links: readonly Link[]): Promise<Map<string, Link[]>> {
  const out = new Map<string, Link[]>()
  if (links.length === 0) return out
  const scripts = await TestScript.find(
    { _id: { $in: [...new Set(links.map(l => l.scriptId))] } },
    { testCaseId: 1, workspaceId: 1 },
  ).lean<Array<{ _id: string; testCaseId: string; workspaceId: string }>>()
  const scriptById = new Map(scripts.map(s => [s._id, s]))
  const tests = await TestCase.find(
    { _id: { $in: [...new Set(scripts.map(s => s.testCaseId))] } },
    { workspaceId: 1 },
  ).lean<Array<{ _id: string; workspaceId: string }>>()
  const workspaceOfTest = new Map(tests.map(t => [t._id, t.workspaceId]))
  for (const link of links) {
    const script = scriptById.get(link.scriptId)
    if (!script || script.workspaceId !== link.workspaceId) continue
    if (workspaceOfTest.get(script.testCaseId) !== link.workspaceId) continue
    out.set(script.testCaseId, [...(out.get(script.testCaseId) ?? []), link])
  }
  return out
}

/**
 * The one of a test's links to keep. The link that has the id, when a run
 * reads it: what the test reads today. Else the newest of the others a run
 * would read, the tester's latest choice. Else there is nothing a run reads
 * either way, so the one that has the id, or the newest.
 */
function linkToKeep(holder: Link | null, withoutId: readonly Link[]): Link {
  if (holder && isReadByRuns(holder)) return holder
  const newestFirst = [...withoutId].sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))
  return newestFirst.find(isReadByRuns) ?? holder ?? newestFirst[0]!
}

/** Build the model's indexes, then drop the one `TEST_LINK_INDEX` replaces.
 * In that order, so a test is held to one link throughout. */
async function buildIndexes(dropped: string[]): Promise<void> {
  const collection = DataBinding.collection
  const existing = await indexesOf()
  const drop = async (name: string) => {
    await collection.dropIndex(name)
    dropped.push(name)
  }
  // The plain index of the same name can't be built over it.
  if (existing.find(i => i.name === SCRIPT_INDEX)?.unique) await drop(SCRIPT_INDEX)
  await DataBinding.createIndexes()
  if (!(await indexesOf()).some(i => i.name === TEST_LINK_INDEX)) throw new Error(`${TEST_LINK_INDEX} is missing`)
  if (existing.some(i => i.name === OLD_TEST_INDEX)) await drop(OLD_TEST_INDEX)
}

/** The collection's indexes; none when no link has ever been saved. */
async function indexesOf(): Promise<Array<{ name?: string; unique?: boolean }>> {
  try {
    return await DataBinding.collection.indexes()
  } catch (err) {
    if ((err as { codeName?: string }).codeName === 'NamespaceNotFound') return []
    throw err
  }
}

/** Why a write failed, without the values a duplicate-key message quotes. */
function reasonOf(err: unknown): string {
  const code = (err as { code?: unknown }).code
  return code !== undefined ? `database error ${String(code)}` : err instanceof Error ? err.message : String(err)
}
