/**
 * Public barrel for the testExecutions domain module.
 *
 * The reads the candidate-coverage compute and the failed-only re-run
 * need, and the only writes of a run's results and totals, which the run's
 * reporter sends through the results route. Existing direct-model readers
 * (dashboard, materialization) have not moved here yet — future work
 * converges them onto this seam.
 */

export {
  FIRST_ROW_ONLY,
  latestByTestName,
  outcomesForRun,
  saveExecution,
  saveRunTotals,
  checkExecutionSave,
  checkRunTotalsSave,
  isDatabaseUnreachable,
  UNREACHABLE_ERROR_NAMES,
  ExecutionSaveError,
  type ExecutionSave,
  type RunTotalsSave,
  type SaveScope,
  type SaveCheck,
  type SaveFailureKind,
  type LatestExecutionRow,
  type RunExecutionOutcome,
} from './executionRepository.js'
