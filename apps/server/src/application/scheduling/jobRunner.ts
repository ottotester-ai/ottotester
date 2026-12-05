/**
 * jobRunner — boot-time poll loop for the scheduled-jobs catalog.
 *
 * **Tick cadence.** `setInterval(60_000)`. Each tick:
 *   1. Query the catalog for due rows (status=active, registered=true,
 *      nextRunAt<=now) up to `MAX_DUE_PER_TICK` rows — backpressure.
 *   2. For each row, run `tryRunOne(row)` under a concurrency limit
 *      of `MAX_PARALLEL_RUNS` (default 3). The wider open-question
 *      cap from the meta. Long-running jobs holding the lease past
 *      their `maxDurationSec * 2` window will be re-claimable by a
 *      future tick (auto-release).
 *
 * **One-run-at-a-time per job.** The atomic claim primitive
 * (`claimDueJob`) re-asserts the precondition filter, including the
 * lease-not-held check. If two replicas tick the same row in the
 * same instant, exactly one wins the claim; the other gets null and
 * skips. The integration test pins this.
 *
 * **Timeout enforcement.** Each run is wrapped in a per-job
 * `setTimeout(maxDurationSec * 1000)` that aborts the run via an
 * AbortController. On timeout the run row records `status:
 * 'timed-out'` and the lease releases. The job's `run` function MAY
 * honor `ctx.abortSignal` to clean up sooner — the runner gives it
 * the signal but doesn't depend on it.
 *
 * **Failure alerts.** When a run fails or times out, the runner routes
 * a superadmin-scoped `schedule.job_failed` notification through the
 * existing pipeline, unless the job's `onFailure` is `'silent'`
 * (the per-job mute switch). The event has no workspace — it fans out
 * to the Global Admins in scope, and each admin's own preferences pick
 * the transport. The recorded run row carries the failure regardless of
 * `onFailure`, so a muted job is still visible on the catalog + detail
 * page. See `fireFailureAlert`.
 *
 * **Idempotency.** The runner's `polling` flag prevents an overlapping
 * tick from double-iterating the due set within one process; the
 * atomic claim handles the cross-process case. No further locking
 * needed.
 *
 * **Correlation between catalog row and run row.** The runner pre-
 * generates a UUID, stamps it onto the catalog row's `currentRunId`
 * as part of the claim, then writes the ScheduledJobRun row with
 * that same id. This keeps the catalog row's `currentRunId` ===
 * the run row's `_id` so the detail page can correlate without a
 * join.
 */
import { randomUUID } from 'crypto'
import os from 'os'
import {
  claimDueJob,
  skipDueJob,
  claimForRunNow,
  findDueJobs,
  releaseLease,
  setNextRunAt,
  recordCompletion,
  startRun,
  type IScheduledJob,
} from '@server/domain/scheduledJobs/index.js'
import { getRegisteredJob, type JobDefinition, type JobRunContext } from './jobRegistry.js'
import { resolveNextRunAt } from './cronResolver.js'
import { notifyEvent } from '@server/application/notifications/index.js'

/** Poll interval — every tick scans for due rows. Fixed by design. */
const POLL_INTERVAL_MS = 60_000

/** Max due rows pulled per tick. Backpressure for a "job storm"
 * where many jobs come due simultaneously. */
const MAX_DUE_PER_TICK = 20

/** Concurrent run cap. The meta's open-question default ("if many
 * jobs are due, serialize with a concurrent limit of 3"). */
const MAX_PARALLEL_RUNS = 3

/** Lease multiplier — auto-release deadline is `maxDurationSec * this`
 * after claim. Lets a crashed process's lease expire without a
 * human in the loop. */
const LEASE_DURATION_MULTIPLIER = 2

/** Process / pod identifier for forensic readability — surfaces on
 * every run row's `runnerId`. Falls back to hostname when none of
 * the standard pod-id env vars are set. */
function resolveRunnerId(): string {
  return (
    process.env.HOSTNAME ??
    process.env.POD_NAME ??
    process.env.KUBE_POD_NAME ??
    os.hostname() ??
    `pid-${process.pid}`
  )
}

const RUNNER_ID = resolveRunnerId()

let polling = false
let timer: NodeJS.Timeout | null = null

/** Bounded ring buffer that the run's log helper appends to. The
 * recorder serializes to a single string and forwards to the repo
 * (which caps to MAX_LOG_EXCERPT_BYTES on write — belt-and-braces). */
const MAX_LOG_LINES_IN_RUN = 200

function createLogRecorder() {
  const lines: string[] = []
  const log: JobRunContext['log'] = (level, msg) => {
    const ts = new Date().toISOString()
    const line = `${ts} [${level}] ${msg}`
    lines.push(line)
    if (lines.length > MAX_LOG_LINES_IN_RUN) lines.shift()
  }
  const snapshot = (): string => lines.join('\n')
  return { log, snapshot }
}

/** Start the boot-time tick. Idempotent — calling twice is a no-op. */
export function startJobRunner(
  bootLog: (level: 'info' | 'warn', msg: string) => void = (lvl, msg) =>
    console.log(`[scheduledJobs/runner] ${lvl}: ${msg}`),
): void {
  if (timer) return
  bootLog('info', `started; ticking every ${POLL_INTERVAL_MS / 1000}s; runnerId=${RUNNER_ID}`)
  timer = setInterval(() => {
    void tick(bootLog)
  }, POLL_INTERVAL_MS)
}

/** Test-only: stop the ticker. */
export function stopJobRunner(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/** One tick — find due rows + run up to MAX_PARALLEL_RUNS concurrently.
 * Exported for tests; production calls it via the interval. */
export async function tick(
  log: (level: 'info' | 'warn', msg: string) => void = (lvl, msg) =>
    console.log(`[scheduledJobs/runner] ${lvl}: ${msg}`),
): Promise<void> {
  if (polling) return
  polling = true
  try {
    const due = await findDueJobs(new Date())
    if (due.length === 0) return
    const batch = due.slice(0, MAX_DUE_PER_TICK)
    log('info', `tick: ${batch.length} due job(s); concurrency limit=${MAX_PARALLEL_RUNS}`)
    // Isolate per-row failures: a thrown error inside `tryRunOne`
    // (e.g. a Mongo write failure on the run-row create or release-
    // lease step) must NOT abort the rest of the tick — every other
    // row in the batch is independent. The runner records the
    // run-row failure via recordCompletion when the JOB throws;
    // outer infra failures land here and only affect their own row.
    await runWithConcurrency(batch, MAX_PARALLEL_RUNS, async (row) => {
      try {
        await tryRunOne(row, log)
      } catch (err) {
        log(
          'warn',
          `${row.jobId}: tryRunOne threw outside the job body — ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })
  } catch (err) {
    log('warn', `tick failed: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    polling = false
  }
}

/** Run an async function over `items` with a worker-pool style
 * concurrency limit. Simpler than pulling in `p-limit`. */
async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items]
  const inFlight: Promise<void>[] = []
  while (queue.length > 0 || inFlight.length > 0) {
    while (inFlight.length < limit && queue.length > 0) {
      const item = queue.shift() as T
      const p = worker(item).finally(() => {
        const i = inFlight.indexOf(p)
        if (i >= 0) inFlight.splice(i, 1)
      })
      inFlight.push(p)
    }
    if (inFlight.length > 0) await Promise.race(inFlight)
  }
}

/** Attempt one row: claim → execute → release. The claim is the
 * concurrency-safety primitive; if we lose the claim, we silently
 * skip. */
async function tryRunOne(
  row: IScheduledJob,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<void> {
  const job = getRegisteredJob(row.jobId)
  if (!job) {
    log('warn', `${row.jobId}: due row but no registered job — skipping`)
    return
  }

  // A job that does not apply here is not run and leaves no run row. Its
  // next run moves forward so it is not due again on every tick; once the
  // install has what it waits for, the next due tick runs it as usual. The
  // move carries the claim's own precondition, so a newer schedule, a pause
  // or another replica's claim is never overwritten.
  if (job.whenOff?.()) {
    try {
      const now = new Date()
      await skipDueJob(row.jobId, { now, nextRunAt: resolveNextRunAt(row.cron, row.timezone, now) })
    } catch (err) {
      log('warn', `${row.jobId}: nextRunAt recompute failed — ${err instanceof Error ? err.message : String(err)}`)
    }
    return
  }

  const now = new Date()
  const leaseUntil = new Date(
    now.getTime() + job.maxDurationSec * LEASE_DURATION_MULTIPLIER * 1000,
  )
  const runId = randomUUID()

  const claimed = await claimDueJob(row.jobId, {
    now,
    lockedBy: RUNNER_ID,
    lockedUntil: leaseUntil,
    currentRunId: runId,
  })
  if (!claimed) {
    // Another replica won the claim, OR the precondition stopped
    // holding (operator paused between findDueJobs and claim). Skip.
    return
  }

  await executeClaimedRun(claimed, job, {
    runId,
    trigger: 'scheduled',
    log,
    recomputeNextRunAt: true,
  })
}

/** Operator-triggered "Run now" path. Uses the same claim primitive
 * (force-claim variant — bypasses `nextRunAt <= now` but still
 * respects an in-flight lease). Returns the run row id on success;
 * throws when the claim fails (a scheduled run was already in
 * progress, or the row is no longer registered).
 *
 * **Does NOT recompute `nextRunAt`.** The cadence stays untouched —
 * a manual run-now is not "the next scheduled tick" and shouldn't
 * shift the cron forward.
 *
 * Exported for the admin route to call. */
export async function triggerRunNow(jobId: string): Promise<{ runId: string }> {
  const job = getRegisteredJob(jobId)
  if (!job) {
    throw new RunNowFailedError(jobId, 'Job is no longer registered in code.')
  }
  // The page offers no Run now on a job that does not apply; this is the
  // same rule for a request sent straight to the route.
  const off = job.whenOff?.()
  if (off) throw new RunNowFailedError(jobId, off.reason)

  const now = new Date()
  const leaseUntil = new Date(
    now.getTime() + job.maxDurationSec * LEASE_DURATION_MULTIPLIER * 1000,
  )
  const runId = randomUUID()

  const claimed = await claimForRunNow(jobId, {
    now,
    lockedBy: RUNNER_ID,
    lockedUntil: leaseUntil,
    currentRunId: runId,
  })
  if (!claimed) {
    throw new RunNowFailedError(
      jobId,
      'Could not start a run — another run is already in progress or the row is missing.',
    )
  }

  // Fire and forget — the route returns 202 with the run id; the
  // catalog detail page polls the run row for progress. Attach a
  // .catch so an exception inside the wrapped execution (Mongo
  // write failure on the run row, release-lease failure) doesn't
  // surface as an unhandled promise rejection and crash the
  // process.
  executeClaimedRun(claimed, job, {
    runId,
    trigger: 'run-now',
    log: (level, msg) => console.log(`[scheduledJobs/runner] ${level}: ${msg}`),
    // Run-now must NOT advance the cadence — meta lock.
    recomputeNextRunAt: false,
  }).catch((err) => {
    console.warn(
      `[scheduledJobs/runner] run-now execution failed for jobId=${jobId}: ${err instanceof Error ? err.message : String(err)}`,
    )
  })

  return { runId }
}

/** Shared "row is claimed, now run the job" body — used by both the
 * scheduled tick and the operator-triggered run-now. */
async function executeClaimedRun(
  claimed: IScheduledJob,
  job: JobDefinition,
  args: {
    runId: string
    trigger: 'scheduled' | 'run-now' | 'boot-claim-release'
    log: (level: 'info' | 'warn', msg: string) => void
    recomputeNextRunAt: boolean
  },
): Promise<void> {
  const startedAt = new Date()
  await recordRunStart(args.runId, claimed, args.trigger, startedAt)

  const { log: rec, snapshot } = createLogRecorder()
  rec('info', `${claimed.jobId}: starting (trigger=${args.trigger}, runner=${RUNNER_ID})`)

  const abortController = new AbortController()
  const ctx: JobRunContext = {
    jobId: claimed.jobId,
    runId: args.runId,
    log: rec,
    abortSignal: abortController.signal,
  }

  let timedOut = false
  const timeoutHandle = setTimeout(() => {
    timedOut = true
    abortController.abort()
  }, job.maxDurationSec * 1000)

  let result: { metrics?: Record<string, unknown>; rowsTouched?: number; logRef?: string } | null = null
  let runError: Error | null = null
  try {
    result = await job.run(ctx)
  } catch (err) {
    runError = err instanceof Error ? err : new Error(String(err))
  } finally {
    clearTimeout(timeoutHandle)
  }

  const completedAt = new Date()
  let status: 'succeeded' | 'failed' | 'timed-out'
  let errorSummary: string | undefined

  if (timedOut) {
    status = 'timed-out'
    errorSummary = `Run exceeded the configured maximum duration of ${job.maxDurationSec}s.`
    rec('error', errorSummary)
  } else if (runError) {
    status = 'failed'
    errorSummary = runError.message
    rec('error', `Run failed: ${errorSummary}`)
  } else {
    status = 'succeeded'
    rec('info', `${claimed.jobId}: succeeded`)
  }

  await recordCompletion(args.runId, {
    completedAt,
    status,
    logExcerpt: snapshot(),
    logRef: result?.logRef,
    errorSummary,
    metrics: result?.metrics,
    rowsTouched: result?.rowsTouched,
  })

  await releaseLease(claimed.jobId, {
    lastRunAt: completedAt,
    lastRunStatus: status,
  })

  if (args.recomputeNextRunAt) {
    try {
      // Compute next-fire AFTER the completion timestamp so the
      // cadence advances monotonically even if the job ran longer
      // than its cron interval.
      const next = resolveNextRunAt(claimed.cron, claimed.timezone, completedAt)
      await setNextRunAt(claimed.jobId, next)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      args.log('warn', `${claimed.jobId}: nextRunAt recompute failed — ${reason}`)
    }
  }

  if (status !== 'succeeded') {
    await fireFailureAlert(claimed, status, errorSummary, args.log)
  }
}

/** Create the ScheduledJobRun row with a caller-chosen `_id`. The
 * runner pre-generates the id, stamps it on the catalog row's
 * `currentRunId` as part of the claim, and uses it here so the
 * correlation is symmetric. Delegates to the repo's `startRun` —
 * the layer rule is "domain objects belong to one module," and
 * ScheduledJobRun belongs to the scheduledJobs repo. */
async function recordRunStart(
  runId: string,
  claimed: IScheduledJob,
  trigger: 'scheduled' | 'run-now' | 'boot-claim-release',
  startedAt: Date,
): Promise<void> {
  await startRun({
    _id: runId,
    jobId: claimed.jobId,
    scheduledJobId: claimed._id,
    trigger,
    runnerId: RUNNER_ID,
    startedAt,
  })
}

/** Fire a failure alert through the notification pipeline.
 *
 * The `schedule.job_failed` event is superadmin-scoped: the platform
 * background jobs have no workspace, and only Global Admins can act on
 * a failed maintenance job. The fan-out resolves to the Global Admins
 * who haven't opted out; each one's own notification preferences then
 * decide whether it lands in-app, by email, or both.
 *
 * The job row's `onFailure` is the operator's per-job mute switch:
 *   - `'silent'` → suppress entirely; only the recorded run row
 *     carries the failure (the catalog + the run-detail page still
 *     show it).
 *   - `'email'` / `'slack'` → route through the pipeline. We don't map
 *     these to a single transport here — the historical enum predates
 *     the per-user pipeline, and the platform alert is per-person, not
 *     per-channel. Either value means "tell the admins"; the
 *     individual admin's notification preferences pick the transport.
 *
 * Notification failure must NEVER bubble — the run row is already
 * recorded by the time we get here, and the runner's contract to its
 * caller is the completion record, not the alert. We catch + log. */
async function fireFailureAlert(
  row: IScheduledJob,
  status: 'failed' | 'timed-out',
  errorSummary: string | undefined,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<void> {
  if (row.onFailure === 'silent') {
    // Operator opted out; only the run row carries the failure.
    return
  }

  try {
    await notifyEvent({
      eventType: 'schedule.job_failed',
      // A failed maintenance job is operationally important but not a
      // page-the-on-call critical — `warning` matches the severity the
      // other operator-tier events (agent.budget_tripped) use.
      severity: 'warning',
      payload: {
        jobId: row.jobId,
        jobName: row.displayName,
        status,
        errorSummary,
      },
    })
  } catch (err) {
    // Include the job-failure context (status / onFailure / summary) so a
    // missing alert can be diagnosed from this one line without
    // cross-referencing the run + catalog collections.
    log(
      'warn',
      `${row.jobId}: failure alert notify failed (status=${status}, onFailure=${row.onFailure}, error="${errorSummary ?? '<none>'}") — ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Thrown by `triggerRunNow` when the claim fails. The admin route
 * maps this to a 409 (conflict). */
export class RunNowFailedError extends Error {
  readonly jobId: string
  constructor(jobId: string, msg: string) {
    super(msg)
    this.name = 'RunNowFailedError'
    this.jobId = jobId
  }
}
