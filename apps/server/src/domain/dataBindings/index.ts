/**
 * Public surface of the dataBindings domain module.
 *
 * The module owns the DataBinding Mongoose model — one binding
 * ties one test to one TestDataSet with the execution config
 * (mapper, consumption). Routes / services / agents call into this
 * barrel rather than importing the model.
 *
 * The lifecycle cascade helpers in this module implement the
 * project's "preserve user edits as orphans" rule: a set
 * delete orphans referencing bindings (not destroys them), and a
 * column rename rewrites mapper entries server-side.
 */

export {
  // Lifecycle + read primitives
  createBinding,
  findByTestCaseId,
  findAllByTestCaseId,
  findById,
  listForSet,
  listOrphanedForWorkspace,
  listBoundTestCaseIdsForWorkspace,
  updateBinding,
  deleteBinding,
  // Pending-diff lifecycle
  setPendingDiff,
  applyPendingDiff,
  // Cascade hooks — wired into the set lifecycle.
  cascadeSetDelete,
  cascadeColumnRename,
  // Types
  type DataBindingConsumption,
  type DataBindingDto,
  type IBindingPendingDiff,
  type IDataBinding,
  type CreateBindingInput,
  type UpdateBindingInput,
} from './dataBindingRepository.js'

// Whether a run reads a link — pure helper.
export { isReadByRuns } from './readByRuns.js'

// Regeneration diff — pure helper.
export {
  computeBindingDiff,
  hasBlockingEntries,
  SEVERITY_ORDER,
  KIND_ORDER,
  type BindingDiffInput,
  type IBindingDiffEntry,
  type BindingDiffSeverity,
  type BindingDiffKind,
} from './bindingDiff.js'
