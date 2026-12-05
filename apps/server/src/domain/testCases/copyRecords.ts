/**
 * The record a copy of tests between variants keeps: the only importer of
 * the `TestCopy` model.
 *
 * A copy takes its target first, by saving a record that holds it, before
 * it works anything out. Only one record at a time can hold a target, so a
 * second copy or Undo into the same variant is refused instead of racing.
 * Then, BEFORE it changes anything, the copy fills the record with
 * everything needed to put the target back: the ids of the tests it is
 * about to add, of the Sets and logins an import is about to add, and each
 * test it is about to replace, with that test's rows as they are now. A write that fails partway, and a person's Undo
 * later, both put the target back from here and from nothing else.
 *
 * Lives in `domain/testCases/` because what it records is a change to a
 * variant's tests. It holds rows owned by other modules (scripts, data
 * links, suite membership) only as saved copies; putting them back goes
 * through those modules' own repositories, called by the application layer.
 */
import mongoose from 'mongoose'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'
import {
  TestCopy,
  type TestCopyRow,
  type TestCopyStatus,
} from '@server/db/models/TestCopy.js'

export { TEST_COPY_RETENTION_SECONDS, type TestCopyStatus } from '@server/db/models/TestCopy.js'

const { EJSON } = mongoose.mongo.BSON

/** A replaced test's rows, as they were just before the copy. */
export interface ReplacedRows {
  testCaseId: string
  testCase: Record<string, unknown>
  testScript: Record<string, unknown> | null
  dataBinding: Record<string, unknown> | null
  /** The target's suites that held the test. */
  suiteIds: string[]
}

export interface TestCopyRecord extends Omit<TestCopyRow, 'replaced' | 'addedSetIds' | 'addedLoginIds'> {
  replaced: ReplacedRows[]
  /** Empty on an older record, which never added any. */
  addedSetIds: string[]
  addedLoginIds: string[]
}

/** Who is copying what where: the record a copy starts with. */
export interface CopyClaim {
  _id: string
  workspaceId: string
  applicationId: string
  sourceVariantId: string
  targetVariantId: string
  copiedByUserId: string
  /** Set for an import of tests from an export. */
  kind?: 'import'
  sourceName?: string
}

/** What a copy is about to change, saved before it changes anything. */
export interface CopyContents {
  beforeVersion: string
  addedTestCaseIds: string[]
  createdSuiteIds: string[]
  /** Sets and logins it will add, by the ids their plans chose. */
  addedSetIds?: string[]
  addedLoginIds?: string[]
  replaced: ReplacedRows[]
}

/** A record must fit in one Mongo document (16 MB). Refused well short of
 * that, before anything is written, so a copy too large to undo never
 * starts. A typical test and its script come to under 10 KB. */
const MAX_RECORD_BYTES = 12 * 1024 * 1024

export class CopyTooLargeError extends Error {
  constructor() {
    super('Too many tests would be replaced to keep them for Undo. Pick fewer tests, then copy.')
    this.name = 'CopyTooLargeError'
  }
}

function encode(row: Record<string, unknown> | null): string | null {
  return row === null ? null : EJSON.stringify(row, { relaxed: true })
}

function decode(text: string | null | undefined): Record<string, unknown> | null {
  return text ? (EJSON.parse(text, { relaxed: true }) as Record<string, unknown>) : null
}

function toRecord(row: TestCopyRow): TestCopyRecord {
  return {
    ...row,
    addedSetIds: [...(row.addedSetIds ?? [])],
    addedLoginIds: [...(row.addedLoginIds ?? [])],
    replaced: (row.replaced ?? []).map(r => ({
      testCaseId: r.testCaseId,
      testCase: decode(r.testCase) ?? {},
      testScript: decode(r.testScript),
      dataBinding: decode(r.dataBinding),
      suiteIds: [...(r.suiteIds ?? [])],
    })),
  }
}

/**
 * Take the target for a copy: save its record, with status `copying`,
 * holding the target. False when another copy or Undo holds it, still
 * writing or cut off and not yet put back. The unique index is what
 * decides, so two copies started at once can't both take it.
 */
export async function claimTargetForCopy(claim: CopyClaim): Promise<boolean> {
  try {
    await TestCopy.create({
      ...claim,
      status: 'copying' satisfies TestCopyStatus,
      activeTargetVariantId: claim.targetVariantId,
    })
    return true
  } catch (err) {
    if (isDuplicateKeyError(err)) return false
    throw err
  }
}

/**
 * Save what the copy is about to change, before it changes anything.
 * False when the record no longer holds its target: a copy that took so
 * long before writing that it was counted as cut off and put back. Throws
 * {@link CopyTooLargeError} when the replaced rows would not fit.
 */
export async function fillCopyRecord(id: string, targetVariantId: string, contents: CopyContents): Promise<boolean> {
  const replaced = contents.replaced.map(r => ({
    testCaseId: r.testCaseId,
    testCase: encode(r.testCase) as string,
    testScript: encode(r.testScript),
    dataBinding: encode(r.dataBinding),
    suiteIds: r.suiteIds,
  }))
  const bytes = replaced.reduce(
    (n, r) => n + r.testCase.length + (r.testScript?.length ?? 0) + (r.dataBinding?.length ?? 0),
    0,
  )
  if (bytes > MAX_RECORD_BYTES) throw new CopyTooLargeError()
  const res = await TestCopy.updateOne(
    { _id: id, status: 'copying', activeTargetVariantId: targetVariantId },
    { $set: { ...contents, replaced } },
  )
  return res.modifiedCount === 1
}

/** Give the target back when a copy stops before writing anything: it was
 * blocked, its history save failed, or it was too large. Only a record
 * never filled is removed, so one that may have written stays. */
export async function releaseUnfilledClaim(id: string): Promise<void> {
  await TestCopy.deleteOne({ _id: id, status: 'copying', beforeVersion: { $exists: false } })
}

export async function findCopyRecord(id: string, workspaceId: string): Promise<TestCopyRecord | null> {
  const row = await TestCopy.findOne({ _id: id, workspaceId }).lean<TestCopyRow | null>()
  return row ? toRecord(row) : null
}

/** How long a copy may take before it counts as cut off. A copy writes for
 * seconds; one still `copying` after this lost its process partway, or
 * failed to roll itself back, and is rolled back from its record. Long
 * enough that a copy still running on another server is never touched. */
export const UNFINISHED_AFTER_MS = 10 * 60 * 1000

/** A copy, or an Undo, into this variant that is still writing, other than
 * `exceptCopyId`. One cut off longer ago doesn't count: it is finished from
 * its record, not waited for. A copy is timed from its record's last save
 * (taking the target, then saving what it will change, just before its
 * writes); an Undo from when it started. */
export async function hasCopyInProgress(
  targetVariantId: string,
  now = new Date(),
  exceptCopyId?: string,
): Promise<boolean> {
  const since = new Date(now.getTime() - UNFINISHED_AFTER_MS)
  return (await TestCopy.exists({
    activeTargetVariantId: targetVariantId,
    $or: [
      { status: 'copying', updatedAt: { $gt: since } },
      { status: 'undoing', undoneAt: { $gt: since } },
    ],
    ...(exceptCopyId ? { _id: { $ne: exceptCopyId } } : {}),
  })) !== null
}

/** Copies and Undos cut off partway: still `copying` or `undoing` past
 * {@link UNFINISHED_AFTER_MS}. Into one variant, or into any when none is
 * named (at startup). */
export async function findUnfinishedCopies(targetVariantId?: string, now = new Date()): Promise<TestCopyRecord[]> {
  const before = new Date(now.getTime() - UNFINISHED_AFTER_MS)
  const rows = await TestCopy.find({
    $or: [
      { status: 'copying', updatedAt: { $lte: before } },
      { status: 'undoing', undoneAt: { $lte: before } },
    ],
    ...(targetVariantId ? { targetVariantId } : {}),
  }).lean<TestCopyRow[]>()
  return rows.map(toRecord)
}

/** Each finish lets go of the target and starts the thirty days. */
export async function markCopyFinished(id: string, finishedAt: Date): Promise<void> {
  await TestCopy.updateOne(
    { _id: id },
    { $set: { status: 'copied', finishedAt, retainedFrom: finishedAt }, $unset: { activeTargetVariantId: '' } },
  )
}

export async function setCopyAfterVersion(id: string, afterVersion: string): Promise<void> {
  await TestCopy.updateOne({ _id: id }, { $set: { afterVersion } })
}

export async function markCopyRolledBack(id: string, at = new Date()): Promise<void> {
  await TestCopy.updateOne(
    { _id: id },
    { $set: { status: 'rolledBack', retainedFrom: at }, $unset: { activeTargetVariantId: '' } },
  )
}

/** Claim a finished copy for Undo, saving the tests it leaves alone, before
 * anything is put back. The record takes the target, as a copy does, and
 * stops counting down its thirty days until the Undo finishes. `notCopied`
 * when it was not in `copied`: already undone, being undone, rolled back,
 * or still writing. `busy` when another copy or Undo holds the target. The
 * status check and the change are one update, so two Undos can't both run. */
export async function claimCopyForUndo(
  id: string,
  workspaceId: string,
  targetVariantId: string,
  userId: string,
  at: Date,
  keep: readonly string[],
): Promise<'claimed' | 'notCopied' | 'busy'> {
  try {
    const res = await TestCopy.updateOne(
      { _id: id, workspaceId, targetVariantId, status: 'copied' },
      {
        $set: {
          status: 'undoing',
          activeTargetVariantId: targetVariantId,
          undoneAt: at,
          undoneByUserId: userId,
          undoKeptTestCaseIds: [...keep],
        },
        $unset: { retainedFrom: '' },
      },
    )
    return res.modifiedCount === 1 ? 'claimed' : 'notCopied'
  } catch (err) {
    if (isDuplicateKeyError(err)) return 'busy'
    throw err
  }
}

export async function markCopyUndone(id: string, at = new Date()): Promise<void> {
  await TestCopy.updateOne(
    { _id: id },
    { $set: { status: 'undone', retainedFrom: at }, $unset: { activeTargetVariantId: '' } },
  )
}

/** The copies, still kept, that saved any of these history versions. The
 * History panel marks those entries with "Undo this copy". */
export async function findCopiesByAfterVersion(
  workspaceId: string,
  applicationId: string,
  versions: readonly string[],
): Promise<Array<Pick<TestCopyRow, '_id' | 'afterVersion' | 'status' | 'sourceVariantId' | 'targetVariantId' | 'kind'>>> {
  if (versions.length === 0) return []
  return TestCopy.find({ workspaceId, applicationId, afterVersion: { $in: [...versions] } })
    .select('_id afterVersion status sourceVariantId targetVariantId kind')
    .lean()
}
