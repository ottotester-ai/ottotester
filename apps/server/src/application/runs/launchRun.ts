/**
 * launchRun — the shared "build a run from a template and start it"
 * path. Extracted from the inline `POST /api/runs` handler so the
 * operator-tier `POST /api/admin/runs` route (an outside tool's
 * launcher) reuses the EXACT same orchestration instead of hand-rolling a
 * fourth launcher (the in-app trigger, the v1 trigger, and
 * `dispatchPipelineRun` being the other three).
 *
 * Builds the request, applies an optional per-agent model override,
 * pre-creates the TestRun row, fires the run-start / run-terminal
 * reporter hooks, and starts the orchestrator fire-and-forget. Returns
 * the `runId` synchronously — the run continues in the background and
 * callers poll for results (the in-app UI over WS, an operator client via
 * the BI read).
 *
 * Throws the same typed errors the orchestrator path already does —
 * `TriggerInputError` (bad template), `AgentPromptRequiredError`
 * (prompt-less generation), `PlanError` (admission gate) — so each route
 * maps them to its own HTTP status (see `respondLaunchError`).
 *
 * Layer note: lives in `application/runs/` because it orchestrates other
 * application modules (pipeline orchestrator, ci hooks) and the
 * `testRuns` domain repo — no HTTP knowledge. The WS broadcast and the
 * HTTP error mapping stay in the route layer; `onProgress` is the seam.
 */
import { v4 as uuid } from 'uuid'
import * as testRunner from '@server/application/pipeline/orchestrator.js'
import { assertAgentPromptPresent } from '@server/application/pipeline/orchestrator.js'
import { dedupeAndWarn, summarizeResults } from '@server/application/pipeline/resultDedup.js'
import { onRunStart, onRunTerminal } from '@server/application/ci/triggerHook.js'
import { buildRunRequest, type TriggerInput } from '@server/application/runs/buildRunRequest.js'
import {
  mergeIntoAgentConfig,
  type ModelOverrides,
} from '@server/application/agents/modelOverrides.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import type { TestRunProgress } from '@server/types/index.js'
import { runPageUrl } from '@server/infrastructure/web/frontendUrl.js'

export interface LaunchRunOptions {
  /** Per-agent model override (the swept model). Merged into
   * the built request's `agentConfig` before the orchestrator runs. The
   * CALLER authorizes this — `launchRun` trusts what it's handed. */
  modelOverrides?: ModelOverrides
  /** Actor email, threaded to the orchestrator for telemetry. */
  actorEmail?: string
  /** Stable id of the triggering user — the regex-safe Better
   * Auth `req.user.id`, NOT the email. Threaded to the orchestrator so
   * the run's spend attributes to this user on `TestRun` + `RunMetrics`.
   * Omitted by automated launchers (they leave the run unattributed). */
  triggeredByUserId?: string
  /** Optional progress sink. The in-app route wires WS broadcast here;
   * the operator route omits it (the CLI polls the BI read instead).
   * Called on every progress tick BEFORE the terminal-state persistence
   * below, so a live UI sees ticks even though persistence only fires on
   * terminal. */
  onProgress?: (runId: string, progress: TestRunProgress) => void
}

export interface LaunchRunResult {
  runId: string
}

/** Build + start a run. See the file header. */
export async function launchRun(
  input: TriggerInput,
  opts: LaunchRunOptions = {},
): Promise<LaunchRunResult> {
  const runId = uuid()

  // Resolve the template into the orchestrator request. Throws
  // TriggerInputError (bad/missing template) for the route to map.
  const built = await buildRunRequest(runId, input)

  // Agent-prompt gate: reject a prompt-less generation run BEFORE
  // the 'running' TestRun row is pre-created. Throws AgentPromptRequiredError.
  assertAgentPromptPresent(built.request, built.template.kind)

  // Apply the per-agent model override. The caller has
  // already validated + authorized it; here we just merge it into the
  // request so the existing resolveAgentConfig chain picks it up.
  if (opts.modelOverrides) {
    built.request.agentConfig = mergeIntoAgentConfig(
      built.request.agentConfig,
      opts.modelOverrides,
    )
  }

  const startTime = Date.now()
  const workspaceId = built.workspaceId
  const variantId = built.request.variant.id
  const runUrl = runPageUrl(workspaceId, variantId, runId)

  // Pre-create the TestRun row so the GET endpoint AND the terminal
  // persistence below find a target document (the updateRunStatus call is
  // a plain update without upsert). Mirrors the v1 + in-app paths.
  await runRepo.create({
    _id: runId,
    workspaceId,
    applicationId: built.applicationId,
    variantId,
    templateId: input.templateId,
    testSuiteId: built.suiteId,
    status: 'running',
    results: [],
    startedAt: new Date(),
    buildMetadata: input.buildMetadata,
  })

  // Run-start reporter fan-out. Fires after the row exists,
  // before the orchestrator boots. Best-effort.
  await onRunStart({
    workspaceId,
    runId,
    runUrl,
    templateId: built.template._id,
    applicationId: built.applicationId,
  }).catch((hookErr) => {
    console.warn(`[run ${runId}] onRunStart hook failed:`, hookErr)
  })

  // Start the orchestrator. `startTestRun` runs the admission gate
  // (PlanError on over-limit / concurrency) before any run state, so a
  // throw here means nothing started — the route maps it. The progress
  // callback persists terminal state and fires the terminal reporters,
  // exactly as the in-app path did.
  await testRunner.startTestRun(
    built.request,
    built.browserConfig,
    async (progress) => {
      opts.onProgress?.(runId, progress)

      if (progress.status !== 'running') {
        // Only a failed save is passed back: the run then ends on its stopped
        // line and is saved as failed. A reporter's failure isn't the save's.
        let saved = false
        try {
          // Defense-in-depth dedupe — collapse any
          // duplicate result entries before persisting.
          const dedupedResults = dedupeAndWarn(progress.results, (dupNames) => {
            console.warn(
              `[run ${runId}] Duplicate result entries detected (collapsed): ${dupNames.join(', ')}. ` +
                `If you see this, something upstream is producing duplicate results — investigate before relying on the dedupe.`,
            )
          })
          const dedupedSummary = summarizeResults(dedupedResults, progress.summary)
          const persistedDuration = Date.now() - startTime
          await runRepo.updateRunStatus(runId, {
            status: progress.status,
            results: dedupedResults,
            summary: dedupedSummary,
            completedAt: new Date(),
            duration: persistedDuration,
          })
          saved = true
          console.log(`Run ${runId} saved to DB: ${progress.status}`)

          // Terminal-hook reporters. On an operator run (Internal
          // Org, no GitHub integration) these skip gracefully.
          const hookSummary = dedupedSummary
            ? {
                passed: dedupedSummary.passed ?? 0,
                failed: dedupedSummary.failed ?? 0,
                skipped: dedupedSummary.skipped ?? 0,
                total: dedupedSummary.total ?? 0,
              }
            : undefined
          onRunTerminal({
            workspaceId,
            runId,
            runUrl,
            status: progress.status as 'completed' | 'failed' | 'cancelled',
            summary: hookSummary,
            durationMs: persistedDuration,
            templateId: built.template._id,
            applicationId: built.applicationId,
          }).catch((hookErr) => {
            console.warn(`[run ${runId}] onRunTerminal hook failed:`, hookErr)
          })
        } catch (err) {
          console.error('Failed to save run results to DB:', err)
          if (!saved) throw err
        }
      }
    },
    workspaceId,
    opts.actorEmail ?? '',
    opts.triggeredByUserId ?? '',
  ).catch(async (err: unknown) => {
    // The admission gate (PlanError on over-limit / concurrency) and any
    // other pre-orchestrator failure throw synchronously here — AFTER the
    // run row was pre-created. Mark it terminal so a rejected run doesn't
    // hang at 'running' forever. Best-effort; then
    // re-throw so the route maps the original error to its HTTP status.
    await runRepo
      .updateRunStatus(runId, { status: 'failed', completedAt: new Date() })
      .catch(() => {})
    throw err
  })

  return { runId }
}
