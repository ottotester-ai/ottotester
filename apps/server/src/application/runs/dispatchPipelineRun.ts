/**
 * dispatchPipelineRun — application-layer helper for the public
 * `/api/v1/pipelines/runs` endpoint.
 *
 * Mirrors the `dispatchTemplateRun` flow in
 * `application/ci/triggerDispatcher.ts` — buildRunRequest → admit →
 * pre-create the TestRun row → onRunStart → fire-and-forget
 * startTestRun → onRunTerminal on progress callback — but with two
 * shape changes the deployment_status webhook path does NOT need:
 *
 *   1. Returns the runId synchronously so the route can include it in
 *      the async-mode 200 payload immediately, without waiting for the
 *      orchestrator's first await to resolve.
 *
 *   2. Exposes an `awaitTerminal()` promise the route can optionally
 *      `await` when the caller requested `wait_for_completion=true`.
 *      The promise resolves with the final persisted-run shape (a
 *      `CiRunSummary` ready to ship to the wire) or rejects with a
 *      typed `PipelineRunTimeout` after the operator-configured hold
 *      timeout (see `MAX_PIPELINE_API_SYNC_HOLD_MS`).
 *
 * Architectural rails honored
 * ────────────────────────────
 * - Layer: `application/runs/`. Orchestration that calls into other
 *   application/domain modules. NOT infrastructure (would mirror nearly
 *   verbatim in any project under a different name? no — this is core
 *   to OttoTester's run-lifecycle).
 * - Workspace-scoping. `buildRunRequest` resolves workspaceId from the
 *   template; the caller is expected to have already enforced
 *   token-scope (via `requireWorkspaceMember` + the `_apiKeyScope`
 *   gate). A defense-in-depth `expectedWorkspaceId` cross-check rejects
 *   any drift — same shape as `dispatchTemplateRun`'s cross-tenant
 *   guard.
 * - No vendor names. `source: 'pipeline'` describes the invocation
 *   pattern, not the customer's specific CI tool.
 * - Reuse over copy-paste. The shared `triggerHook` reporter fan-out
 *   (`onRunStart` / `onRunTerminal`) and `startTestRun` orchestrator
 *   call are factored out — this helper does NOT re-implement them.
 *   The variation between this helper and `dispatchTemplateRun` (sync
 *   awaitability + `source` stamp) is small enough that parallel
 *   implementations are clearer than a third parameter on a shared
 *   helper. Rule of three: two call sites today (this one + the rule-
 *   fire path), so we duplicate; if a fourth caller materializes the
 *   right refactor is a `source` + `terminalSignal` parameter on
 *   `dispatchTemplateRun` and merging the two.
 *
 * Why not refactor `dispatchTemplateRun` for reuse now
 * ────────────────────────────────────────────────────
 * The rule-fire path's `dispatchTemplateRun` is best-effort fire-and-
 * forget — it doesn't expose a terminal signal because the
 * deployment_status webhook path doesn't need one (the Check Run
 * reporter is the visible feedback). Threading optional sync-mode
 * plumbing through every call site (Q4 dedupe loop, operator-rerun
 * path) would dilute that flow for one new caller. Parallel
 * implementations preserve readability of both paths; the shared
 * helpers below the dispatch level (`buildRunRequest`, `admitRun`,
 * `runRepo.create`, `startTestRun`, the `triggerHook` reporters)
 * already absorb the common surface.
 */
import { randomUUID } from 'crypto'
import {
  buildRunRequest,
  TriggerInputError,
} from '@server/application/runs/buildRunRequest.js'
import {
  admitRun,
  PlanError,
} from '@server/application/runs/admissionGate.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import {
  startTestRun,
  assertAgentPromptPresent,
  AgentPromptRequiredError,
} from '@server/application/pipeline/orchestrator.js'
import { dedupeAndWarn, summarizeResults } from '@server/application/pipeline/resultDedup.js'
import {
  onRunStart,
  onRunTerminal,
  type FailingTestSummary,
  type RunSummary,
} from '@server/application/ci/triggerHook.js'
import { toCiSummary, type CiRunSummary } from './ciSummary.js'
import { runPageUrl } from '@server/infrastructure/web/frontendUrl.js'

// ── Public types ───────────────────────────────────────────────────────

/** Input to `dispatchPipelineRun`. Workspace + template ids are
 * required; `targetUrlOverride` mirrors the webhook path's per-run
 * URL injection. */
export interface PipelineRunDispatchInput {
  /** The workspace the caller's token resolved to. The dispatcher
   * cross-checks that `buildRunRequest`'s template-derived workspaceId
   * matches; mismatch is a 403 (cross-tenant guard). */
  workspaceId: string
  /** RunTemplate id (Replay or Generation). Passed verbatim to
   * `buildRunRequest`. */
  templateId: string
  /** Per-run target URL override. When present, the spawned run's
   * `targetUrl` is set to this value instead of `variant.baseUrl`.
   * The variant's persisted baseUrl is NEVER mutated — the override
   * is scoped to the single run. Identical mechanic to the
   * deployment_status webhook's `environmentUrl`. */
  targetUrlOverride?: string
  /** Identifier of the personal access token that authorized this
   * request, threaded into `buildMetadata.pipelineTokenId` so the
   * reporting surface can attribute runs to a specific token without
   * scraping the audit log. Empty string is acceptable when token id
   * isn't available (e.g. boot-time tests); the value lands in
   * buildMetadata regardless. */
  apiKeyId: string
}

/** Output of `dispatchPipelineRun`. `runId` is available immediately;
 * `awaitTerminal()` returns a promise that resolves with the CI-shape
 * summary when the run finishes, or rejects with `PipelineRunTimeout`. */
export interface PipelineRunDispatchOutput {
  runId: string
  /** The run's page in the web app, absolute: the same link the CI
   * reporters get. The async reply hands it to the caller. */
  runUrl: string
  /** Resolves when the orchestrator's progress callback fires with a
   * non-running status AND the dispatcher has finished persisting the
   * terminal state. The caller is expected to `await` this only when
   * `wait_for_completion=true`; async-mode callers ignore it. */
  awaitTerminal: (timeoutMs: number) => Promise<CiRunSummary>
}

/** Thrown by `awaitTerminal` when the timeout elapses before the run
 * reaches a terminal state. The route layer maps this to a 504
 * carrying the run id, so the caller can fall back to polling
 * `/api/v1/pipelines/runs/:id` (Slice 2 / future work) or the existing
 * `/api/v1/runs/:id` GET. */
export class PipelineRunTimeout extends Error {
  readonly runId: string
  readonly timeoutMs: number
  constructor(runId: string, timeoutMs: number) {
    super(
      `Pipeline run ${runId} did not reach a terminal state within ${timeoutMs}ms; ` +
      'switch to polling for completion.',
    )
    this.name = 'PipelineRunTimeout'
    this.runId = runId
    this.timeoutMs = timeoutMs
  }
}

/** Thrown when the template-resolved workspaceId does not match the
 * caller's verified workspace. The route layer maps to 403. */
export class PipelineRunCrossTenantError extends Error {
  readonly expectedWorkspaceId: string
  readonly resolvedWorkspaceId: string
  constructor(expected: string, resolved: string) {
    super(
      `Pipeline run dispatch: token scoped to workspace ${expected} but ` +
      `template resolves to ${resolved}`,
    )
    this.name = 'PipelineRunCrossTenantError'
    this.expectedWorkspaceId = expected
    this.resolvedWorkspaceId = resolved
  }
}

// Re-export the typed errors `buildRunRequest` and `admitRun` already
// throw so the route can `instanceof`-check from a single import. The
// route doesn't need to know which downstream module surfaced each.
export { TriggerInputError, PlanError, AgentPromptRequiredError }

// ── Dispatch ───────────────────────────────────────────────────────────

/**
 * Spawn a run from the Pipeline Integration contract.
 *
 * Throws (synchronously, via the await chain — these are the errors
 * the route layer maps to user-facing HTTP statuses):
 *
 *   - `TriggerInputError` (httpStatus 400 / 404 / 410) — template
 *     resolution failure (missing, orphaned, archived variant/suite).
 *   - `AgentPromptRequiredError` (status 400) — a generation-mode
 *     template with no `aiInstructions`.
 *   - `PlanError` (status 402 / 429) — admission gate refused.
 *   - `PipelineRunCrossTenantError` — template's workspaceId doesn't
 *     match the caller's verified workspace.
 *
 * Returns `{ runId, awaitTerminal }` once the orchestrator has been
 * dispatched (`startTestRun` invoked). `awaitTerminal` resolves only
 * after the run hits a terminal status AND the terminal state has been
 * persisted to Mongo, so the route can re-read the run safely.
 */
export async function dispatchPipelineRun(
  input: PipelineRunDispatchInput,
): Promise<PipelineRunDispatchOutput> {
  const runId = randomUUID()

  // Translate the snake_case API contract into the camelCase
  // `buildRunRequest` shape. The webhook path does the same translation
  // from its `MatchableEvent` shape — this is the boundary where
  // external contracts meet the internal call surface.
  const built = await buildRunRequest(runId, {
    templateId: input.templateId,
    ...(input.targetUrlOverride !== undefined
      ? { targetUrlOverride: input.targetUrlOverride }
      : {}),
  })

  // Cross-tenant defense-in-depth. The token's workspace scope was
  // enforced upstream by `requireWorkspaceMember` against the URL/body
  // `workspace_id`; this checks that the template's resolved workspace
  // also matches. A drift would mean a caller asked to spawn into one
  // workspace using a template from another — surface as 403.
  if (built.workspaceId !== input.workspaceId) {
    throw new PipelineRunCrossTenantError(input.workspaceId, built.workspaceId)
  }

  // Agent-prompt gate — uses template.kind, not testCaseIds.
  // Mirrors the v1/runs.ts path so a prompt-less generation template
  // returns a clean 400 before the run row is created and the
  // orchestrator's fire-and-forget swallows the error.
  assertAgentPromptPresent(built.request, built.template.kind)

  // Admission gate — plan capacity + per-org concurrency. Classify
  // by template.kind, not testCaseIds.length, to avoid misclassifying
  // a replay-all template as authoring (same fix as v1/runs.ts).
  const runKind = built.template.kind === 'replay' ? 'replay' : 'authoring'
  await admitRun(built.workspaceId, runKind)

  // Build the run's buildMetadata. The pipeline path doesn't have a
  // commit SHA / repo / PR — those fields stay absent, and the Check
  // Run reporter gracefully skips. We stamp `pipelineTokenId` so the
  // reporting surface can attribute "which token spawned this run"
  // (audit-log triangulation would also work, but a stamped field is
  // cheaper to query and survives token rotation).
  const buildMetadata: Record<string, unknown> = {
    pipelineTokenId: input.apiKeyId,
  }

  const variantId = built.template.variantId!
  const startTime = Date.now()
  await runRepo.create({
    _id: runId,
    workspaceId: built.workspaceId,
    applicationId: built.applicationId,
    variantId,
    templateId: built.template._id,
    testSuiteId: built.suiteId,
    status: 'running',
    results: [],
    startedAt: new Date(),
    buildMetadata,
    // Trigger-path attribution. Stamped at the row create site
    // so the reporting surface can filter runs by trigger origin
    // without re-deriving it from `buildMetadata.pipelineTokenId`.
    source: 'pipeline',
  })

  const runUrl = runPageUrl(built.workspaceId, variantId, runId)

  // Run-start reporter fan-out. Same shape as the v1/runs.ts
  // and dispatchTemplateRun paths — Check Run reporter skips when
  // buildMetadata lacks commit/repo, so this is a no-op for pipeline
  // runs in practice; wiring is uniform across the four spawn paths.
  await onRunStart({
    workspaceId: built.workspaceId,
    runId,
    runUrl,
    buildMetadata,
    templateId: built.template._id,
    applicationId: built.applicationId,
  }).catch((hookErr) => {
    console.warn(`[pipelineRun ${runId}] onRunStart hook failed:`, hookErr)
  })

  // Set up a deferred terminal signal BEFORE booting the orchestrator
  // so a synchronous-resolving progress callback (test fakes) can't
  // race ahead of the awaiter. The deferred is resolved/rejected by
  // the progress callback below; the route consumes it via
  // `awaitTerminal`.
  let resolveTerminal: ((summary: CiRunSummary) => void) | undefined
  let rejectTerminal: ((err: unknown) => void) | undefined
  let terminalSettled = false
  const terminalPromise = new Promise<CiRunSummary>((resolve, reject) => {
    resolveTerminal = resolve
    rejectTerminal = reject
  })

  // Fire-and-forget orchestrator call — same shape as v1/runs.ts and
  // dispatchTemplateRun. The progress callback persists the terminal
  // state to Mongo, runs the onRunTerminal fan-out, then re-reads the
  // run via `runRepo.findOneByIdInWorkspace` and resolves the deferred
  // with the CI-shape summary. Async-mode callers ignore the deferred;
  // sync-mode callers `await awaitTerminal()`.
  void startTestRun(
    built.request,
    built.browserConfig,
    async (progress) => {
      if (progress.status === 'running') return
      // Only a failed save is passed back: the run then ends on its stopped
      // line and is saved as failed. A reporter's failure isn't the save's.
      let saved = false
      try {
        const dedupedResults = dedupeAndWarn(progress.results, (dupNames) => {
          console.warn(
            `[pipelineRun ${runId}] duplicate result entries collapsed: ${dupNames.join(', ')}`,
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

        const failingTests: FailingTestSummary[] = dedupedResults
          .filter((r) => r.status === 'failed')
          .map((r) => ({
            id: r.id,
            name: r.name,
            category: r.category,
            errorMessage: r.error,
            durationMs: typeof r.duration === 'number' ? r.duration : undefined,
          }))
        const summary: RunSummary | undefined = dedupedSummary
          ? {
              passed: dedupedSummary.passed ?? 0,
              failed: dedupedSummary.failed ?? 0,
              skipped: dedupedSummary.skipped ?? 0,
              total: dedupedSummary.total ?? 0,
            }
          : undefined

        await onRunTerminal({
          workspaceId: built.workspaceId,
          runId,
          runUrl,
          status: progress.status,
          summary,
          failingTests,
          durationMs: persistedDuration,
          buildMetadata,
          templateId: built.template._id,
          applicationId: built.applicationId,
        }).catch((hookErr) => {
          console.warn(`[pipelineRun ${runId}] onRunTerminal hook failed:`, hookErr)
        })

        // Re-read the persisted run so the sync-mode summary reflects
        // the same shape the GET endpoint returns. The cost is one
        // extra Mongo round-trip per pipeline run, paid only on
        // terminal — negligible against the cost of the run itself.
        const persisted = await runRepo.findOneByIdInWorkspace(runId, built.workspaceId)
        if (persisted) {
          terminalSettled = true
          resolveTerminal?.(toCiSummary(persisted))
        } else {
          terminalSettled = true
          rejectTerminal?.(
            new Error(`pipeline run ${runId} reached terminal but was not found in mongo on re-read`),
          )
        }
      } catch (persistErr) {
        console.error(`[pipelineRun ${runId}] persist failed:`, persistErr)
        terminalSettled = true
        rejectTerminal?.(persistErr)
        if (!saved) throw persistErr
      }
    },
    built.workspaceId,
    '',
  ).catch((err) => {
    console.error(`[pipelineRun ${runId}] orchestrator failed:`, err)
    runRepo
      .updateRunStatus(runId, {
        status: 'failed',
        completedAt: new Date(),
        duration: Date.now() - startTime,
      })
      .catch(() => {})
    if (!terminalSettled) {
      terminalSettled = true
      rejectTerminal?.(err)
    }
  })

  // The async-mode caller already has runId. For sync-mode, expose
  // the awaiter with an injectable timeout (the env var lives in the
  // route layer so the application module stays pure).
  function awaitTerminal(timeoutMs: number): Promise<CiRunSummary> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return terminalPromise
    }
    return new Promise<CiRunSummary>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new PipelineRunTimeout(runId, timeoutMs))
      }, timeoutMs)
      terminalPromise
        .then((summary) => {
          clearTimeout(timer)
          resolve(summary)
        })
        .catch((err) => {
          clearTimeout(timer)
          reject(err)
        })
    })
  }

  return { runId, runUrl, awaitTerminal }
}
