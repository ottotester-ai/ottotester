/**
 * Public barrel for the scheduledJobs domain module.
 *
 * Consumers import every read/write helper from this single path.
 * Models are intentionally NOT re-exported — domain objects belong to
 * one module, and the layering rule says callers go through the repo
 * functions.
 */

export {
  // Reads
  listAll,
  listAllRegardlessOfStatus,
  findByJobId,
  findDueJobs,
  // Boot seeder writes
  createForNewRegistration,
  refreshCodeOwnedMetadata,
  refreshCodeOwnedScheduleFields,
  markUnregisteredExcept,
  // Operator mutations
  updateConfig,
  setNextRunAt,
  deleteByJobId,
  // Atomic claim
  claimDueJob,
  skipDueJob,
  claimForRunNow,
  releaseLease,
  // Errors
  ScheduleNotOperatorEditableError,
  // Types
  type IScheduledJob,
  type ScheduledJobStatus,
  type ScheduledJobEditPolicy,
  type ScheduledJobFailureAlert,
  type CreateScheduledJobInput,
  type RefreshCodeOwnedMetadataInput,
  type UpdateConfigInput,
} from './scheduledJobRepository.js'

export {
  startRun,
  recordCompletion,
  listRecentForJob,
  hasRunWithOutcome,
  MAX_LOG_EXCERPT_BYTES,
  type IScheduledJobRun,
  type ScheduledJobRunStatus,
} from './scheduledJobRunRepository.js'
