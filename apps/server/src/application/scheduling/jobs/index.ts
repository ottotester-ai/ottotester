/**
 * Job-registration barrel.
 *
 * Importing this file triggers every job's module-load
 * `registerJob(...)` call. Boot calls this once before
 * `seedCatalog()` so the registry is populated when the seeder
 * reads it.
 *
 * Adding a new scheduled job:
 *   1. Create `application/scheduling/jobs/myNewJob.ts` calling
 *      `registerJob({ jobId, displayName, ..., run })`.
 *   2. Add a side-effect import here: `import './myNewJob.js'`.
 *   3. Deploy. The boot seeder creates a fresh Mongo catalog row.
 *
 * The order of registration is irrelevant — the registry is keyed
 * on `jobId`. The order of imports here only matters when two
 * registrations share the same jobId (which throws) — surface that
 * sooner rather than later by registering deterministically.
 */
import './candidateEmbedBackfillJob.js'
import './hintEmbedBackfillJob.js'
import './verifyAllModelsJob.js'
// Maintenance sweepers migrated from standalone boot timers into the
// catalog as `code-owned-schedule` jobs.
import './modelPricingRefreshJob.js'
// OpenRouter rate-card refresh — same cadence as the LiteLLM job, its
// own catalog row for independent pause / run-now.
import './hardDeleteSweepJob.js'
import './worktreeSweepJob.js'
import './signalExtractionSweepJob.js'
// Traces-only retention sweep — deletes heavy trace files past the
// trace-retention window, keeping reports.
import './traceRetentionSweepJob.js'
// Unused data-set file cleanup — deletes uploaded files no row uses.
import './sharedSetFileSweepJob.js'
// Continuous issue-tracker sync — polls each sync-enabled Jira binding and
// enqueues new/changed issues so coverage stays current.
import './issueSyncSweepJob.js'
// Daily check for a newer published OttoTester release; tells the global
// admins once per release.
import './releaseCheckJob.js'
// Puts a variant back when a copy of tests into it stopped partway.
import './testCopyRecoveryJob.js'

/** Empty export keeps this file's module shape clean (no
 * side-effect-only export). Importers may also call this no-op
 * for an explicit "force the module to load" signal. */
export function registerAllScheduledJobs(): void {
  // Side effect happens at module import time; this function is a
  // marker for explicit boot-order documentation.
}
