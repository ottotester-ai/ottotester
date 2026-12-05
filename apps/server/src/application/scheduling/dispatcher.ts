/**
 * Poll-based schedule dispatcher. Runs every 60s, checks for due
 * schedules, claims atomically, triggers runs.
 *
 * Supports all three RunTemplate kinds: 'replay', 'generation', and
 * 'resume'. The run itself is built by `buildRunRequest`, the same
 * builder every manual trigger uses, so a scheduled run gets exactly the
 * settings its template gives a run started by hand. This module owns
 * only what is particular to schedules: the claim-lease, expiry, the
 * skip-this-cycle gates and the failure notification.
 *
 * It used to assemble the `TestRunRequest` itself, one branch per kind.
 * That copy fell behind the builder and silently dropped settings,
 * among them both pauses, so scheduled runs never paused. Do not
 * reintroduce a request built here; add what a run needs to the builder.
 *
 * No in-memory CronJob registry — survives container restarts.
 */
import os from 'os'
import { v4 as uuid } from 'uuid'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import * as scheduledRunRepo from '@server/domain/scheduledRuns/scheduledRunRepository.js'
import * as scheduledRunService from './service.js'
import { startTestRun, assertAgentPromptPresent, AgentPromptRequiredError } from '@server/application/pipeline/orchestrator.js'
import {
  admitRun,
  runKindFromTestCaseIds,
  PlanError,
} from '@server/application/runs/admissionGate.js'
import { buildRunRequest } from '@server/application/runs/buildRunRequest.js'
import * as notifications from '@server/application/notifications/index.js'
import { dedupeAndWarn, summarizeResults } from '@server/application/pipeline/resultDedup.js'

const POLL_INTERVAL = 60_000

/** Process / pod identifier stamped as the claim-lease holder
 * (`lockedBy`) on every schedule this dispatcher claims.
 * Forensic-readability only — the lease's correctness comes from the
 * atomic `findOneAndUpdate`, not from this value. Mirrors the admin
 * runner's `resolveRunnerId`; falls back to the hostname /
 * pid when no pod-id env var is set. */
const DISPATCHER_ID =
  process.env.HOSTNAME ??
  process.env.POD_NAME ??
  process.env.KUBE_POD_NAME ??
  os.hostname() ??
  `pid-${process.pid}`

let polling = false

/** The alert when a schedule's variant can't be used: gone, or not in the
 * schedule's workspace. */
const SCHEDULE_VARIANT_NOT_FOUND =
  "This schedule's variant wasn't found. Edit the schedule and pick one of this workspace's variants."

/** Resolve workspaceId + creator from the schedule, then fan out the
 * schedule.dispatch_failed notification under its creator-and-team
 * scope. Best-effort throughout — every failure mode is logged
 * and swallowed so the dispatcher loop is never poisoned by
 * notification problems. If the schedule is gone, the notification is
 * silently skipped — there's no one to address.
 *
 * The workspace is the schedule's own, never its variant's. The two
 * should agree, but a schedule saved naming another workspace's variant
 * would otherwise send its failure, and its name, to that workspace's
 * members and Slack channels. */
async function notifyScheduleFailed(
  scheduleId: string,
  err: unknown,
  ctx: { workspaceId?: string; scheduleName?: string; createdBy?: string } = {},
): Promise<void> {
  try {
    let workspaceId = ctx.workspaceId
    let scheduleName = ctx.scheduleName
    let createdBy = ctx.createdBy
    if (!workspaceId || !createdBy) {
      // Re-resolve from the schedule. It may have been deleted between
      // throw and notify — silently skip.
      const schedule = await scheduledRunRepo.findById(scheduleId)
      if (!schedule) return
      scheduleName = scheduleName ?? schedule.templateName
      createdBy = createdBy ?? schedule.createdBy
      workspaceId = workspaceId ?? schedule.workspaceId
    }
    // creatorAndTeam scope needs creatorUserId. Legacy schedules
    // (dev-era rows before createdBy landed) won't have it — the
    // scope resolver logs and degrades to no recipients in that
    // case, which is the correct conservative behavior.
    await notifications.notifyEvent({
      workspaceId,
      creatorUserId: createdBy,
      eventType: 'schedule.dispatch_failed',
      severity: 'critical',
      payload: {
        scheduleName,
        errorMessage: err instanceof Error ? err.message : String(err),
      },
    })
  } catch (notifyErr) {
    console.error(`[Scheduler] notifyScheduleFailed bubbled up for ${scheduleId}:`, notifyErr)
  }
}

export function startDispatcher(): void {
  console.log('[Scheduler] Dispatcher started (poll every 60s)')
  setInterval(pollDueSchedules, POLL_INTERVAL)
}

/** One poll: dispatch every due schedule, and alert a failed one's owner.
 * Exported for tests (the alert's workspace is checked against it);
 * production drives it from `startDispatcher`'s interval. */
export async function pollDueSchedules() {
  if (polling) return
  polling = true
  try {
    const due = await scheduledRunRepo.listActiveDue(new Date())

    for (const schedule of due) {
      try {
        await dispatchSchedule(schedule._id)
      } catch (err) {
        console.error(`[Scheduler] Schedule ${schedule._id} failed:`, err)
        // Best-effort fire schedule.dispatch_failed to workspace
        // members so a silent scheduler failure doesn't leave the
        // team wondering why their nightly run didn't appear.
        // Wrapped — notification failure can't poison the dispatcher
        // loop.
        await notifyScheduleFailed(schedule._id, err)
      }
    }
  } catch (err) {
    console.error('[Scheduler] Poll error:', err)
  } finally {
    polling = false
  }
}

/** Dispatch one due schedule: claim it (taking the lease), then run it
 * or release the lease on any skip. Exported for tests (the lease
 * release-on-every-exit-path property is verified directly
 * against this function); production drives it via `pollDueSchedules`. */
export async function dispatchSchedule(scheduleId: string) {
  // Generate the runId BEFORE the claim so it can be stamped as the
  // claim-lease's `currentRunId` — keeps the schedule's lease
  // correlated to the TestRun it kicks off, mirroring the admin
  // runner's pre-generated id. This is also the id the
  // TestRun row is created with below.
  const runId = uuid()
  const claimed = await scheduledRunService.claimNextRun(scheduleId, {
    lockedBy: DISPATCHER_ID,
    currentRunId: runId,
  })
  // null = we lost the claim (another tick/replica won, OR a live lease
  // is still held by an in-flight run, OR the row is no longer
  // due/active). We do NOT release here — we never acquired the lease,
  // and clearing it would strand the actual holder's run.
  if (!claimed) return

  // From here WE hold the lease. EVERY exit path below must
  // release it — a stranded lease blocks the schedule from claiming its
  // next firing until `lockedUntil` expires. The two async release
  // points (the completion callback's terminal status + the
  // `startTestRun` `.catch`) cover the happy path where a run actually
  // starts; the synchronous `releaseLease(scheduleId)` calls on each
  // early-return branch below cover every path where no run starts.

  // The body below is wrapped so a THROW before the run is
  // handed off to `startTestRun` releases the lease too — not just the
  // explicit early-returns. `admitRun`/`assertAgentPromptPresent`
  // re-raise on non-skip errors, and every repo call (`variantRepo`,
  // `applicationRepo`, `runTemplateRepo`, `buildRunRequest`,
  // `runRepo.create`) can throw on a DB/connection error; without this
  // catch any of those would strand the lease until `lockedUntil`,
  // blocking short-cadence schedules from re-firing. The `handedOff`
  // flag (set the instant `startTestRun` is invoked) is load-bearing:
  // once the run is in flight the async completion callback and
  // `.catch` own the lease, so a later throw must NOT release it — do
  // not "simplify" this into an unconditional release.
  let handedOff = false
  try {
    // Check expiry
    if (claimed.endDate && new Date() > new Date(claimed.endDate)) {
      await scheduledRunService.togglePause(claimed._id)
      await scheduledRunService.releaseLease(scheduleId, runId)
      console.log(`[Scheduler] Schedule ${scheduleId} expired, paused`)
      return
    }

    // A variant from another workspace is treated as missing: the run below
    // would be filed and billed under the variant's workspace. Either way
    // the schedule can't run, so its owner is told, in the schedule's own
    // workspace, with one message for both so nothing is said about the
    // other workspace.
    const variant = await variantRepo.findById(claimed.variantId)
    if (!variant || variant.workspaceId !== claimed.workspaceId) {
      console.warn(`[Scheduler] Variant ${claimed.variantId} not found, skipping`)
      await scheduledRunService.releaseLease(scheduleId, runId)
      await notifyScheduleFailed(scheduleId, new Error(SCHEDULE_VARIANT_NOT_FOUND), {
        workspaceId: claimed.workspaceId,
        scheduleName: claimed.templateName,
        createdBy: claimed.createdBy,
      })
      return
    }

    const app = await applicationRepo.findById(variant.applicationId)
    if (!app) {
      console.warn(`[Scheduler] Application for variant ${claimed.variantId} not found, skipping`)
      await scheduledRunService.releaseLease(scheduleId, runId)
      return
    }

    // Single lookup replaces the prior dual-lookup (ReplayTemplate →
    // app.templates fallback). All three kinds now share one
    // discriminator model, so one findById resolves the correct shape.
    const template = await runTemplateRepo.findById(claimed.templateId)

    if (!template) {
      console.warn(`[Scheduler] Template ${claimed.templateId} not found, skipping`)
      await scheduledRunService.releaseLease(scheduleId, runId)
      // Template deletion between scheduling and dispatch is the most
      // common silent dispatch failure — workspace members need to
      // know their schedule won't fire until they fix it.
      await notifyScheduleFailed(scheduleId, new Error(
        `Template ${claimed.templateId} not found — was it deleted?`,
      ), {
        workspaceId: claimed.workspaceId,
        scheduleName: claimed.templateName,
        createdBy: claimed.createdBy,
      })
      return
    }

    // The settings must belong to the schedule's own variant. The builder
    // targets the template's variant while the run record below names the
    // schedule's, so a mismatch would test one site and file the results
    // under another. Thrown, so the lease is released and the owner told.
    if (template.variantId !== variant._id) {
      throw new Error(
        "This schedule's run settings belong to a different variant. Edit the schedule and pick settings from this variant's Scheduled list.",
      )
    }

    // Built by the same function as every manual trigger, so the run gets
    // exactly what this template gives a run started by hand (see the
    // header). Its refusals, such as an archived suite or one from another
    // variant, or a variant with no tests yet, throw here: the catch below
    // releases the lease and `pollDueSchedules` tells the schedule's owner.
    const built = await buildRunRequest(runId, { templateId: claimed.templateId })
    const { request, browserConfig } = built

    // Admission gate: plan-capacity + per-org concurrency, BEFORE the
    // TestRun row is created. Admission rejections do not count, so a
    // capped schedule must leave no row. A replay template carries
    // explicit testCaseIds (replay run kind — cost + run-allowance
    // checks); a generation template does not (authoring — also checks
    // the test-script cap).
    // A plan-capacity (402) or concurrency (429) trip is EXPECTED
    // enforcement, not a scheduler failure — it is logged and the run
    // is skipped this cycle (it retries next cycle). It deliberately
    // does NOT fire schedule.dispatch_failed: that event is severity
    // 'critical' and email-enabled and means the scheduler itself
    // broke. The org learns it is capped through the usage view
    // and approaching-limit notifications.
    try {
      await admitRun(
        variant.workspaceId,
        runKindFromTestCaseIds(request.testCaseIds),
      )
    } catch (err) {
      if (err instanceof PlanError) {
        console.warn(
          `[Scheduler] Schedule ${scheduleId}: run skipped — ${err.message}`,
        )
        // No run starts this cycle — release the lease so the schedule can
        // re-claim on its next firing.
        await scheduledRunService.releaseLease(scheduleId, runId)
        return
      }
      throw err
    }

    // Agent-prompt gate: skip a prompt-less generation run rather than
    // create a 'running' row that the orchestrator backstop would immediately
    // fail. Mirrors the PlanError skip above.
    try {
      assertAgentPromptPresent(request, built.template.kind)
    } catch (err) {
      if (err instanceof AgentPromptRequiredError) {
        console.warn(`[Scheduler] Schedule ${scheduleId}: run skipped — ${err.message}`)
        // No run starts this cycle — release the lease.
        await scheduledRunService.releaseLease(scheduleId, runId)
        return
      }
      throw err
    }

    // Persist run record
    const startTime = Date.now()
    await runRepo.create({
      _id: runId,
      workspaceId: variant.workspaceId,
      applicationId: app._id,
      variantId: variant._id,
      templateId: claimed.templateId,
      testSuiteId: (built.template.kind === 'replay' ? built.template.suiteId : undefined) || '',
      status: 'running',
      results: [],
      startedAt: new Date(),
    })

    console.log(`[Scheduler] Schedule ${scheduleId}: starting run ${runId} (${claimed.templateName})`)

    // Fire and forget — don't block the poller. workspaceId is read
    // from the variant doc since the scheduler doesn't go through the
    // HTTP route layer that would have resolved it via middleware.
    startTestRun(request, browserConfig, async (progress) => {
      if (progress.status !== 'running') {
        // Same boundary dedupe as the HTTP /api/runs path.
        // Scheduled runs persist results separately and the dedupe must
        // fire here too — otherwise scheduled runs inflate even when the
        // ad-hoc path is clean.
        const dedupedResults = dedupeAndWarn(progress.results, (dupNames) => {
          console.warn(
            `[Scheduler] Run ${runId}: duplicate result entries detected (collapsed): ${dupNames.join(', ')}. ` +
            `Investigate before relying on the dedupe.`,
          )
        })
        const dedupedSummary = summarizeResults(dedupedResults, progress.summary)
        await runRepo.updateRunStatus(runId, {
          status: progress.status,
          results: dedupedResults,
          summary: dedupedSummary,
          completedAt: new Date(),
          duration: Date.now() - startTime,
        })
        // Run reached a terminal status — release the claim-lease so the
        // schedule's next firing can claim again. This is the
        // happy-path release: the lease was held for the full run
        // duration, which is exactly what prevents an overlapping second
        // claim while this run was in flight. releaseLease is idempotent,
        // so a later `.catch` release (or vice-versa) is harmless.
        await scheduledRunService.releaseLease(scheduleId, runId)
        console.log(`[Scheduler] Run ${runId} ${progress.status}`)
      }
    }, variant.workspaceId).catch((err) => {
      // `startTestRun` now runs the admission gate as a defense-in-depth
      // re-check. The explicit `admitRun` above already gated
      // this dispatch, so a re-trip here is a rare boundary race (the
      // org crossed a limit in the microseconds between the two checks).
      // Either way, mark the pre-created row failed so it doesn't sit
      // stuck at `running` forever.
      console.error(`[Scheduler] Run ${runId} failed to start:`, err)
      runRepo
        .updateRunStatus(runId, {
          status: 'failed',
          completedAt: new Date(),
          duration: Date.now() - startTime,
        })
        .catch(() => {})
      // The run never reached the completion callback's terminal-status
      // release, so release the claim-lease here. Without this
      // the lease would stay stranded until `lockedUntil` expires,
      // blocking the schedule's next firing. Idempotent vs. the callback
      // release. Best-effort — a release failure can't be allowed to
      // surface as an unhandled rejection.
      scheduledRunService.releaseLease(scheduleId, runId).catch(() => {})
    })
    // The run is now in flight — from here the async completion
    // callback and `.catch` above own the lease. A throw past this point
    // must NOT release, or it would clear an in-flight run's lease and
    // admit an overlapping second claim.
    handedOff = true

    await scheduledRunService.recordLastRun(scheduleId, runId)

    // Auto-pause 'once' schedules
    if (claimed.frequency === 'once') {
      await scheduledRunService.togglePause(claimed._id)
    }
  } catch (err) {
    // Any throw in the synchronous post-claim body BEFORE the run
    // was handed off strands the lease (the early-returns above already
    // release explicitly, so they never reach here). Release best-effort
    // — a release failure must not mask the original error — then
    // re-throw to preserve `pollDueSchedules` → `notifyScheduleFailed` /
    // `schedule.dispatch_failed`. Post-hand-off throws skip the release
    // (the async paths own the lease while the run is in flight).
    if (!handedOff) {
      await scheduledRunService.releaseLease(scheduleId, runId).catch(() => {})
    }
    throw err
  }
}
