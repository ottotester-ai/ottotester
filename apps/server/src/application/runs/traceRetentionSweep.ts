/**
 * traceRetentionSweep — the daily run file cleanup. Two passes over aged
 * runs, both on the artifact store:
 *
 *   1. Traces: delete the heavy Playwright
 *      trace files for runs older than the trace window, keeping the
 *      html-report so an aged run still opens (only the deep trace-viewer
 *      drill-down is gone).
 *   2. Whole runs: delete every file of runs older than the age limit
 *      (`maxAgeDays`), but only when the store does not expire runs
 *      itself. On S3 the bucket's expiry rule already does this, so the
 *      pass is skipped. On disk nothing else would, so without it a
 *      self-hosted disk only grows.
 *
 * Why a SWEEP for traces and not the S3 lifecycle rule: the lifecycle
 * rule expires the WHOLE run prefix after `maxAgeDays` (~90). Traces are
 * the multi-MB cost, and we want them gone sooner (`traceRetentionDays`,
 * ~60) WITHOUT taking the report with them — a prefix-scoped lifecycle
 * rule can't express "this subset of keys," and the disk store has no
 * lifecycle at all.
 *
 * Both passes use the same age rule: a run's age is its `startedAt`, and
 * only finished runs (`completedAt` set) are eligible. Whole-run deletion
 * does not depend on whether the run's traces were already pruned.
 *
 * Idempotent + bounded: each aged run is stamped once per pass
 * (`tracesPrunedAt`, `artifactsDeletedAt`), so the daily run only touches
 * runs that crossed a window since the last run. The deletes are no-ops
 * on files already gone, so a crash between delete and stamp is safe to
 * retry.
 *
 * Layer: application/ — orchestrates domain reads (TestRun, Workspace
 * for the orgId the artifact key needs) over the infrastructure store.
 */
import { TestRun } from '@server/db/models/TestRun.js'
import { Workspace } from '@server/db/models/Workspace.js'
import {
  resolveRunArtifactMaxAgeDays,
  resolveTraceRetentionDays,
} from '@server/db/models/AppSettings.js'
import {
  getRunArtifactStore,
  type RunArtifactRef,
} from '@server/infrastructure/runArtifacts/index.js'

const MS_PER_DAY = 24 * 60 * 60 * 1000

export interface TraceRetentionSweepResult {
  /** Aged runs the trace pass inspected (matched the window + not yet pruned). */
  runsScanned: number
  /** Runs whose traces were deleted + stamped this pass. */
  runsPruned: number
  /** The trace window (days) applied. */
  windowDays: number
  /** Runs past the age limit the whole-run pass inspected. Zero when the
   * store expires runs itself (S3). */
  oldRunsScanned: number
  /** Runs whose files were all deleted + stamped this pass. */
  runsDeleted: number
  /** The age limit (days) the whole-run pass applied, or null when the
   * pass was skipped because the store expires runs itself. */
  maxAgeDays: number | null
}

type SweepLog = (level: 'info' | 'warn', msg: string) => void

/**
 * Run one cleanup pass. A per-run failure (a store delete or the stamp)
 * is logged and the pass continues — the run stays unstamped, so the
 * next pass retries it. A failure setting up the pass itself (the
 * resolver, the cursor) is NOT swallowed: it propagates to the job runner
 * and is recorded as a failed job run, which is the correct signal for an
 * infra-level fault (a silently-"succeeded" pass that deleted nothing would
 * hide a broken DB connection). Returns counters for the job's metrics.
 *
 * `now` is injectable so tests don't depend on wall-clock (the job
 * passes the real time).
 */
export async function runTraceRetentionSweep(
  log: SweepLog,
  now: Date = new Date(),
): Promise<TraceRetentionSweepResult> {
  const store = getRunArtifactStore()
  const resolveOrgId = orgIdResolver()

  const windowDays = resolveTraceRetentionDays()
  const traces = await sweepAgedRuns({
    label: 'Trace retention sweep',
    action: 'trace prune',
    cutoff: new Date(now.getTime() - windowDays * MS_PER_DAY),
    windowDays,
    stampField: 'tracesPrunedAt',
    now,
    log,
    resolveOrgId,
    remove: (ref) => store.deleteTraces(ref),
  })

  const result: TraceRetentionSweepResult = {
    runsScanned: traces.scanned,
    runsPruned: traces.done,
    windowDays,
    oldRunsScanned: 0,
    runsDeleted: 0,
    maxAgeDays: null,
  }

  if (store.expiresRunsItself) {
    log('info', 'Run file sweep: skipped, the storage deletes old runs itself')
    return result
  }

  const maxAgeDays = resolveRunArtifactMaxAgeDays()
  const runs = await sweepAgedRuns({
    label: 'Run file sweep',
    action: 'run file delete',
    cutoff: new Date(now.getTime() - maxAgeDays * MS_PER_DAY),
    windowDays: maxAgeDays,
    stampField: 'artifactsDeletedAt',
    now,
    log,
    resolveOrgId,
    remove: (ref) => store.deleteRun(ref),
  })
  result.oldRunsScanned = runs.scanned
  result.runsDeleted = runs.done
  result.maxAgeDays = maxAgeDays
  return result
}

/** workspaceId → orgId, resolved lazily and cached for the whole run (a
 * run batch usually clusters on a handful of workspaces). Shared by both
 * passes so a workspace is looked up once. */
function orgIdResolver(): (workspaceId: string) => Promise<string | null> {
  const orgIdByWorkspace = new Map<string, string | null>()
  return async (workspaceId) => {
    const cached = orgIdByWorkspace.get(workspaceId)
    if (cached !== undefined) return cached
    const ws = await Workspace.findById(workspaceId).select('orgId').lean<{ orgId: string } | null>()
    const orgId = ws?.orgId ?? null
    orgIdByWorkspace.set(workspaceId, orgId)
    return orgId
  }
}

interface AgedRunPass {
  /** Log prefix, e.g. "Trace retention sweep". */
  label: string
  /** What a per-run failure is called in the log, e.g. "trace prune". */
  action: string
  cutoff: Date
  windowDays: number
  /** The run field stamped once the files are gone, so the run is never
   * picked up by this pass again. */
  stampField: 'tracesPrunedAt' | 'artifactsDeletedAt'
  now: Date
  log: SweepLog
  resolveOrgId: (workspaceId: string) => Promise<string | null>
  remove: (ref: RunArtifactRef) => Promise<void>
}

/** One pass: every finished run started before `cutoff` and not yet
 * stamped has its files removed, then is stamped. */
async function sweepAgedRuns(pass: AgedRunPass): Promise<{ scanned: number; done: number }> {
  const { label, cutoff, windowDays, stampField, now, log } = pass
  let scanned = 0
  let done = 0

  log('info', `${label}: runs started before ${cutoff.toISOString()} (window ${windowDays}d)`)

  // Only TERMINAL runs are eligible: files are uploaded at finalize, and
  // deleting from an in-flight run (one still pending/running, however
  // stale its startedAt) could yank artifacts out from under an active or
  // being-debugged run. `completedAt` present is the terminal signal.
  const cursor = TestRun.find(
    {
      startedAt: { $lt: cutoff },
      completedAt: { $exists: true },
      [stampField]: { $exists: false },
    },
    { _id: 1, workspaceId: 1, applicationId: 1, variantId: 1 },
  )
    .lean<{ _id: string; workspaceId: string; applicationId: string; variantId: string }>()
    .cursor()

  for await (const run of cursor) {
    scanned += 1
    try {
      const orgId = await pass.resolveOrgId(run.workspaceId)
      if (!orgId) {
        log('warn', `run ${run._id}: workspace ${run.workspaceId} has no orgId — skipping`)
        continue
      }
      await pass.remove({
        orgId,
        workspaceId: run.workspaceId,
        applicationId: run.applicationId,
        variantId: run.variantId,
        runId: run._id,
      })
      // Stamp AFTER a successful delete so a failure leaves the run
      // re-tryable on the next pass.
      await TestRun.updateOne({ _id: run._id }, { $set: { [stampField]: now } })
      done += 1
    } catch (err) {
      log('warn', `run ${run._id}: ${pass.action} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  log('info', `${label}: scanned ${scanned}, cleaned ${done}`)
  return { scanned, done }
}
