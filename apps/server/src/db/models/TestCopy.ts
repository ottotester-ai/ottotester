/**
 * TestCopy — the record one copy of tests keeps, from one variant of an app
 * to another.
 *
 * **What it is for.** Putting the target back. A copy replaces tests on the
 * target in place and adds others, and two things need to undo that: a copy
 * that fails partway rolls itself back, and a person can press Undo later.
 * Both read only this record. It holds the ids of the tests the copy added,
 * of the Test Data Sets and logins an import added, and each replaced
 * test's rows (test, script, data link) and suite membership as they were
 * just before the copy.
 *
 * **Why not git history or a transaction.** The app's git copy keeps only
 * some of a test's fields (no Provides label, Test Data fields, cleanup
 * steps, login link or sign-in recording) and nothing reads it back, so it
 * can't put a test back. A Mongo transaction would cover the rollback, but
 * the Mongo server in dev, CI and self-host is a single server, and
 * transactions need a replica set. The git history is still saved before
 * every copy; this record is what makes the copy reversible.
 *
 * **Why the rows are stored as text.** Each row is saved as Extended JSON
 * rather than as nested fields. A row can hold keys a nested Mongo field
 * would refuse or rewrite (a Test Data column named with a dot, Maps that
 * Mongoose would cast), and the text form brings back dates and every other
 * value exactly as they were.
 *
 * **One at a time per target.** While a copy or an Undo is writing, its
 * record holds the target in `activeTargetVariantId`, and a unique index
 * lets only one record hold a target. A second copy or Undo into the same
 * variant fails to take it, rather than both checking, both finding
 * nothing, and writing over each other.
 *
 * **Retention.** Thirty days, by a TTL index on `retainedFrom`, which is
 * set only once a record is finished (copied, rolled back or undone).
 * After that the record is gone, Undo is no longer offered for that copy,
 * and the earlier versions stay in the app's git history. A record still
 * needed to put a target back has no `retainedFrom`, so it is never
 * deleted, however long the server was down.
 *
 * Workspace-scoped, and registered in `db/scoped.ts`, so a workspace
 * delete removes these with everything else. Only
 * `domain/testCases/copyRecords.ts` imports this model, apart from the
 * startup index sync in `db/connection.ts`.
 */
import mongoose, { Schema, type Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

/** How long a copy can be undone. */
export const TEST_COPY_RETENTION_SECONDS = 30 * 24 * 60 * 60

/**
 * `copying` while the writes run. `copied` once they all landed.
 * `rolledBack` when a write failed and the copy put the target back.
 * `undoing` while a person's Undo puts the target back, and `undone` once
 * it has. A record left in `copying` or `undoing` was cut off, and is
 * finished from the record later.
 */
export type TestCopyStatus = 'copying' | 'copied' | 'rolledBack' | 'undoing' | 'undone'

/** One target test the copy replaced, as it was just before. */
export interface ITestCopyReplaced {
  testCaseId: string
  /** The test row, as Extended JSON. */
  testCase: string
  /** Its script, as Extended JSON. Null when it had none. */
  testScript: string | null
  /** Its Test Data link, as Extended JSON. Null when it had none. */
  dataBinding: string | null
  /** The target's suites that held it. */
  suiteIds: string[]
}

export interface TestCopyRow {
  _id: string
  workspaceId: string
  applicationId: string
  sourceVariantId: string
  targetVariantId: string
  copiedByUserId: string
  /** `import` for an import of tests from an export; absent for a copy
   * between variants. The History panel and Undo word it by this. */
  kind?: 'import'
  /** For an import, the export it came from, in words ("Demo Shop ·
   * Local"), since its variant is on another install. */
  sourceName?: string
  status: TestCopyStatus
  /** The target, while this record's copy or Undo is writing to it. One
   * record at a time can hold a target. Removed once it is finished. */
  activeTargetVariantId?: string
  /** The app's git history version saved just before the copy. Absent
   * only on a copy that took its target and stopped before saving it,
   * which wrote nothing. */
  beforeVersion?: string
  /** The version the copy saved afterwards, as the person's change. Absent
   * when that save failed; the copy itself still stands. */
  afterVersion?: string
  /** Tests the copy added. Undo removes them. */
  addedTestCaseIds: string[]
  /** Suites the copy created on the target. Undo removes those left empty. */
  createdSuiteIds: string[]
  /** Test Data Sets the copy added to the target, by ids chosen before it
   * wrote anything. Undo removes those no test still reads. Only an import
   * from an export adds any; absent on older records. */
  addedSetIds?: string[]
  /** Logins the copy added to the target, the same way. Undo removes those
   * no test still signs in with. */
  addedLoginIds?: string[]
  replaced: ITestCopyReplaced[]
  /** When the copy's last write landed. Undo leaves alone any test or
   * script changed after this. */
  finishedAt?: Date
  /** When Undo started. */
  undoneAt?: Date
  undoneByUserId?: string
  /** Tests Undo leaves as they are, saved before it writes, so an Undo cut
   * off partway finishes the same way. */
  undoKeptTestCaseIds?: string[]
  /** When the thirty days of keeping the record start: set when it is
   * finished, removed while an Undo is writing. */
  retainedFrom?: Date
  createdAt: Date
  updatedAt: Date
}

export interface ITestCopy extends Document<string>, TestCopyRow {}

const ReplacedSchema = new Schema<ITestCopyReplaced>({
  testCaseId: { type: String, required: true },
  testCase: { type: String, required: true },
  testScript: { type: String, default: null },
  dataBinding: { type: String, default: null },
  suiteIds: { type: [String], default: [] },
}, { _id: false })

const TestCopySchema = new Schema<ITestCopy>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  applicationId: { type: String, required: true },
  sourceVariantId: { type: String, required: true },
  targetVariantId: { type: String, required: true },
  copiedByUserId: { type: String, required: true },
  kind: { type: String, enum: ['import'] },
  sourceName: { type: String },
  status: { type: String, enum: ['copying', 'copied', 'rolledBack', 'undoing', 'undone'], required: true },
  activeTargetVariantId: { type: String },
  beforeVersion: { type: String },
  afterVersion: { type: String },
  addedTestCaseIds: { type: [String], default: [] },
  createdSuiteIds: { type: [String], default: [] },
  addedSetIds: { type: [String], default: undefined },
  addedLoginIds: { type: [String], default: undefined },
  replaced: { type: [ReplacedSchema], default: [] },
  finishedAt: { type: Date },
  undoneAt: { type: Date },
  undoneByUserId: { type: String },
  undoKeptTestCaseIds: { type: [String], default: undefined },
  retainedFrom: { type: Date },
}, { timestamps: true })

// One copy or Undo writing to a target at a time. Only records that hold a
// target are indexed, so finished ones never collide.
TestCopySchema.index(
  { activeTargetVariantId: 1 },
  {
    unique: true,
    partialFilterExpression: { activeTargetVariantId: { $exists: true, $type: 'string' } },
    name: 'activeTargetVariantId_1_unique',
  },
)

// Finding copies cut off partway, into one variant or any.
TestCopySchema.index({ targetVariantId: 1, status: 1 })

// The History panel finds a copy by the version it saved.
TestCopySchema.index({ applicationId: 1, afterVersion: 1 }, { sparse: true })

// Retention: a finished record, and with it Undo, lasts thirty days. A
// record without `retainedFrom` is not in this index, so it never expires.
TestCopySchema.index({ retainedFrom: 1 }, { expireAfterSeconds: TEST_COPY_RETENTION_SECONDS })

export const TestCopy = mongoose.model<ITestCopy>('TestCopy', TestCopySchema)
