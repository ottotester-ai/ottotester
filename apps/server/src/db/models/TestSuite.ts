import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

/** Per-member workflow metadata. Only meaningful when
 * `isWorkflow === true`. Keyed by `testCaseId` so adding/removing a
 * member through `testCaseIds` doesn't require parallel-array
 * bookkeeping — the prune helper in `suiteRepository` drops orphan
 * entries from this map when their `testCaseId` is removed from
 * `testCaseIds`.
 *
 * **Order** is NOT stored here — `testCaseIds` array order IS the
 * order. Render-time code does `testCaseIds.indexOf(memberId) + 1`
 * for the 1-based position. Two storage shapes would drift.
 *
 * `stepLabel` is the workflow-relative role name ("create", "search",
 * "lookup-existing-patent") — the same TestCase can carry different
 * labels in different workflows, which is why it lives on the
 * membership rather than the TestCase. Future per-membership fields
 * (secret flags, cardinality hints) join this subdoc; that's why
 * it's a subdoc rather than a flat `Map<testCaseId, string>`. */
export interface IWorkflowMemberMetadata {
  stepLabel: string
}

export interface ITestSuite extends Document<string> {
  _id: string
  workspaceId: string
  applicationId: string
  variantId: string
  name: string
  description?: string
  testCaseIds: string[] // individual test cases in this suite (M:N)
  /** Marks this suite as a CI/CD entry point. When true, deletion
   * requires explicit `?force=true` + `X-OttoTester-Confirm-Delete: <name>`
   * header. Defends against an admin accidentally deleting a suite that
   * a customer's CI pipeline references, which would otherwise turn the
   * PR check red until somebody figures out it's not a real regression.
   * See ADR 0015 § referential integrity. */
  ciProtected: boolean
  /** Set by `archiveOneByIdInWorkspace` when the suite enters its
   * 30-day recovery window. Cleared (via `$unset`) by `restoreOneByIdInWorkspace`.
   * Mirrors the Workspace.deletedAt field-presence convention: active rows
   * have NO `archivedAt` at all; archived rows have a Date. Queries use
   * `$exists: false` for "active" and `$type: 'date'` for "archived". */
  archivedAt?: Date

  /** Workflow-mode discriminator. When true, this suite
   * represents an ordered business workflow rather than an unordered
   * batch. The report renders workflow-mode suites as ordered cards
   * with step labels; batch-mode suites render as flat checklists.
   *
   * Execution semantics are NOT affected by this field alone — tests
   * still run independently in parallel. Cascade-skip behavior is
   * controlled separately by `onMemberFailure`.
   *
   * Absent / false on every suite created before this field landed —
   * no migration needed (existing suites stay batches). */
  isWorkflow?: boolean

  /** Failure-cascade behavior for workflow-mode suites.
   *
   * - `'continue'` (default) — tests run independently in parallel; a
   *   failure in one does not affect others. Today's batch behavior.
   * - `'skip-rest'` — generator emission bundles the workflow's tests
   *   into one `test.describe.serial()` spec; Playwright skips later
   *   tests when an earlier one fails. The run reporter relabels those
   *   skips as `'blocked'` in OttoTester's UI.
   *
   * Only meaningful when `isWorkflow === true`. The runtime mechanism
   * is the `describe.serial` bundling described above. */
  onMemberFailure?: 'continue' | 'skip-rest'

  /** Per-member workflow metadata, keyed by `testCaseId`.
   * Populated when `isWorkflow === true`. Each entry carries the
   * member's `stepLabel`. Ordering is NOT stored here — `testCaseIds`
   * array order IS the workflow order (see `IWorkflowMemberMetadata`
   * docstring above for the rationale).
   *
   * Membership IS still expressed via `testCaseIds`; this map is the
   * sibling metadata. When a testCaseId is removed from `testCaseIds`,
   * the repository's prune helper drops the matching entry from this
   * map. The keys are always a subset of `testCaseIds` after any write.
   *
   * Mongoose serializes this as either a `Map` instance (most reads)
   * or a plain object (in some `.lean()` paths) — the repository
   * normalizes via `mapToRecord` at the boundary. */
  workflowMetadata?: Map<string, IWorkflowMemberMetadata>

  createdAt: Date
  updatedAt: Date
}

const WorkflowMemberMetadataSchema = new Schema<IWorkflowMemberMetadata>({
  stepLabel: { type: String, required: true },
}, { _id: false })

const TestSuiteSchema = new Schema<ITestSuite>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  applicationId: { type: String, required: true, index: true },
  variantId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  description: String,
  testCaseIds: [String],
  ciProtected: { type: Boolean, default: false },
  // No `default` — field-presence semantics (mirrors Workspace.deletedAt).
  // Sparse index keeps the active majority out of the index.
  archivedAt: { type: Date, index: true, sparse: true },

  // Workflow mode. All three fields are optional /
  // additive; legacy suites read back with these unset and continue
  // to render + run as today's batch suites.
  isWorkflow: { type: Boolean },
  onMemberFailure: { type: String, enum: ['continue', 'skip-rest'] },
  workflowMetadata: { type: Map, of: WorkflowMemberMetadataSchema, default: undefined },

  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
})

export const TestSuite = mongoose.model<ITestSuite>('TestSuite', TestSuiteSchema)
