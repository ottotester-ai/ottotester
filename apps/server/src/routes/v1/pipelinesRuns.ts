/**
 * `/api/v1/pipelines/runs` — public Pipeline Integration endpoint.
 *
 * The contract a customer's CI pipeline calls with a personal access
 * token. Sibling to the existing `/api/v1/runs` endpoint, which serves
 * the older `{templateId, callbackUrl?, buildTag?, buildMetadata?}`
 * contract on its own deprecation schedule. This endpoint serves the
 * Pipeline Integration contract:
 *
 *   POST /api/v1/pipelines/runs
 *   Authorization: Bearer <personal-access-token>
 *   Body:
 *     {
 *       workspace_id: string,                 (required)
 *       template_id:  string,                 (required)
 *       target_url?:  string,                 (optional)
 *       wait_for_completion?: boolean,        (default false)
 *       fail_on_test_failure?: boolean,       (default true when sync)
 *     }
 *
 * Why a sibling and not a rewrite of `/api/v1/runs`
 * ─────────────────────────────────────────────────
 * `/api/v1/runs` is documented as a stable contract (ADR 0015) and is
 * consumed by OttoTester's own composite GitHub Action. The Pipeline
 * Integration carve-out ships its own contract — different
 * request shape (snake_case, `workspace_id` instead of url-resolved,
 * `wait_for_completion` for sync mode) — at a sibling path so both
 * promises hold concurrently. The two would have collided on one
 * path, so this one lives at `/pipelines/runs`.
 *
 * Why snake_case in the contract
 * ──────────────────────────────
 * The contract is what customers paste into a YAML / curl snippet they
 * COPY from the OttoTester UI (Slice 2). YAML callers expect
 * snake_case; the OttoTester internal call surface is camelCase. The
 * route translates at the boundary — `workspace_id` → `workspaceId`,
 * `target_url` → `targetUrlOverride`, etc. — so internal code is
 * untouched.
 *
 * Auth + scope
 * ────────────
 * Reuses the same `requireSession` + `requireWorkspaceMember` chain
 * the existing v1/runs.ts uses (which in turn reuses the apiKey
 * plugin Bearer middleware wired in `betterAuth.ts`). The body's
 * `workspace_id` is hoisted into `req.params.workspaceId` by the
 * resolver middleware below so the standard chain works unchanged;
 * `requireWorkspaceMember` then enforces the token's
 * `metadata.workspaceIds` scope via `req._apiKeyScope`.
 *
 * Rate limiting
 * ─────────────
 * Per-token RPM gate from `infrastructure/rateLimit/perTokenRpm`,
 * default 30 req/min/token via `MAX_PIPELINE_API_RPM`. Mounted as the
 * LAST middleware before the handler so the limiter runs only after
 * auth resolution (which populates `req._apiKeyId` — the key the
 * limiter buckets on). Mounting the limiter earlier would short-
 * circuit unauthenticated probes, but those return 401 from
 * `requireSession` anyway so there's no abuse vector worth budget-
 * burning for. See the file header of `perTokenRpm.ts` for the
 * algorithm choice.
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import {
  requireSession,
  requireWorkspaceMember,
  requireWorkspacePermission,
} from '@server/infrastructure/auth/middleware.js'
import {
  buildPerTokenRpmLimiter,
  readPipelineApiRpm,
} from '@server/infrastructure/rateLimit/perTokenRpm.js'
import {
  dispatchPipelineRun,
  TriggerInputError,
  PlanError,
  AgentPromptRequiredError,
  PipelineRunCrossTenantError,
  PipelineRunTimeout,
} from '@server/application/runs/dispatchPipelineRun.js'
import { toCiSummary } from '@server/application/runs/ciSummary.js'

const router = Router()

// ── Body validation ────────────────────────────────────────────────────

/** The contract spec the issue body locks. snake_case fields are
 * translated to the internal camelCase shape inside the handler. */
interface PipelinesRunsBody {
  workspace_id?: unknown
  template_id?: unknown
  target_url?: unknown
  wait_for_completion?: unknown
  fail_on_test_failure?: unknown
}

interface ParsedBody {
  workspaceId: string
  templateId: string
  targetUrlOverride?: string
  waitForCompletion: boolean
  failOnTestFailure: boolean
}

/** Validate the request body. Returns the parsed shape on success
 * or a `{ error, status }` object the handler maps to an HTTP
 * response. `target_url` is checked downstream, by `targetUrlProblem`
 * in `buildRunRequest` (http or https only, must parse as an address);
 * a bad value surfaces as a `TriggerInputError`. */
function parseBody(raw: PipelinesRunsBody): ParsedBody | { error: string; status: 400 } {
  if (typeof raw.workspace_id !== 'string' || raw.workspace_id.length === 0) {
    return { error: 'workspace_id is required', status: 400 }
  }
  if (typeof raw.template_id !== 'string' || raw.template_id.length === 0) {
    return { error: 'template_id is required', status: 400 }
  }
  let targetUrlOverride: string | undefined
  if (raw.target_url !== undefined && raw.target_url !== null) {
    if (typeof raw.target_url !== 'string' || raw.target_url.length === 0) {
      return { error: 'target_url, when present, must be a non-empty string', status: 400 }
    }
    targetUrlOverride = raw.target_url
  }
  // Default `wait_for_completion` to false (async mode). Tolerate
  // string "true"/"false" because YAML-derived JSON can stringify
  // booleans — CI tools that template the snippet sometimes lose
  // type fidelity.
  const waitForCompletion = parseBool(raw.wait_for_completion, false)
  // Default `fail_on_test_failure` to true when in sync mode, false
  // otherwise. Per the issue body: the flag is meaningless in async
  // mode (the response returns before tests run).
  const failOnTestFailure = parseBool(raw.fail_on_test_failure, waitForCompletion)
  return {
    workspaceId: raw.workspace_id,
    templateId: raw.template_id,
    targetUrlOverride,
    waitForCompletion,
    failOnTestFailure,
  }
}

/** Permissive boolean parser. Accepts `true`/`false`, `"true"`/`"false"`,
 * `1`/`0`. Anything else falls back to the default. */
function parseBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const v = raw.toLowerCase().trim()
    if (v === 'true' || v === '1') return true
    if (v === 'false' || v === '0') return false
  }
  if (raw === 1) return true
  if (raw === 0) return false
  return fallback
}

// ── Middleware: require PAT auth (reject cookie / unauthenticated) ─────

/** Public Pipeline Integration is PAT-only by contract. A cookie
 * session would land here without a populated `req._apiKeyId`, which
 * would (1) leave the spawned run un-attributed (`buildMetadata.
 * pipelineTokenId=''`) and (2) skip the per-token RPM gate (the
 * limiter is permissive when `_apiKeyId` is absent — see the file
 * header of `perTokenRpm.ts`). Reject so the contract stays "every
 * pipeline run is owned by a specific token" (Copilot review).
 *
 * Runs AFTER `requireSession` (which populates `req._apiKeyId` for
 * Bearer/x-api-key auth) and BEFORE the workspace gate. Cookie-only
 * traffic gets a clean 401 with a message naming the contract; the
 * existing `/api/v1/runs` surface stays available for that audience. */
function requireApiTokenAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req._apiKeyId) {
    res.status(401).json({
      error: 'Pipeline Integration requires a personal access token (Bearer / x-api-key); ' +
        'cookie sessions are not accepted on this endpoint.',
    })
    return
  }
  next()
}

// ── Middleware: hoist workspace_id into req.params ─────────────────────

/** Hoist the body's `workspace_id` into `req.params.workspaceId` so
 * the standard `requireWorkspaceMember` chain runs unchanged. Also
 * surfaces a clean 400 if the body is missing the field, before any
 * downstream middleware (which would 400 on missing
 * `req.params.workspaceId` with a less specific error). */
function hoistWorkspaceId(req: Request, res: Response, next: NextFunction): void {
  const body = req.body as PipelinesRunsBody | undefined
  const wsId = body?.workspace_id
  if (typeof wsId !== 'string' || wsId.length === 0) {
    res.status(400).json({ error: 'workspace_id is required' })
    return
  }
  req.params.workspaceId = wsId
  next()
}

// ── Rate limit middleware ──────────────────────────────────────────────

// Build the limiter once at module load — the limit value is read from
// the env var at boot time. Tests can swap in a custom limiter by
// passing a mounted router and overriding the env before import; for
// the production path the boot-time read is correct because the env
// is stable for the process lifetime.
const pipelineApiRpmLimiter = buildPerTokenRpmLimiter(readPipelineApiRpm())

// ── Sync-mode hold timeout ─────────────────────────────────────────────

/** Read the operator-tunable hold timeout for sync mode. Default
 * 15 minutes — covers the long tail of multi-agent generation runs
 * without unbounded connection holds. See `.env.example`. */
function readSyncHoldMs(): number {
  const raw = process.env.MAX_PIPELINE_API_SYNC_HOLD_MS
  if (raw === undefined || raw === '') return 15 * 60_000
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    console.warn(
      `[pipelinesRuns] MAX_PIPELINE_API_SYNC_HOLD_MS='${raw}' is not a positive number — ` +
      `falling back to default 900000ms`,
    )
    return 15 * 60_000
  }
  return n
}

// ── Routes ─────────────────────────────────────────────────────────────

// POST /api/v1/pipelines/runs
//
// Middleware chain (DON'T reorder casually — each layer assumes the
// previous one populated its inputs):
//
//   1. `requireSession`           — resolves user from cookie/PAT, populates
//                                    req._apiKeyId + req._apiKeyScope.
//                                    MUST run before body validation so
//                                    a missing/malformed Bearer surfaces
//                                    as 401 rather than masked by a 400
//                                    on body shape (Copilot review).
//   2. `requireApiTokenAuth`      — Pipeline Integration is PAT-only;
//                                    cookie sessions fall through and
//                                    get 401 here so every pipeline run
//                                    is token-attributable.
//   3. `hoistWorkspaceId`         — body.workspace_id → req.params.workspaceId
//   4. `requireWorkspaceMember`   — enforces token's workspace scope +
//                                    org/workspace role
//   5. `requireWorkspacePermission('testRuns.write')`
//                                  — matrix check on workspace role
//   6. `pipelineApiRpmLimiter`    — per-token RPM gate (reads
//                                    req._apiKeyId)
router.post(
  '/pipelines/runs',
  requireSession,
  requireApiTokenAuth,
  hoistWorkspaceId,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.write'),
  pipelineApiRpmLimiter,
  async (req, res) => {
    const parsed = parseBody((req.body as PipelinesRunsBody) ?? {})
    if ('error' in parsed) {
      res.status(parsed.status).json({ error: parsed.error })
      return
    }

    let dispatch
    try {
      dispatch = await dispatchPipelineRun({
        workspaceId: parsed.workspaceId,
        templateId: parsed.templateId,
        ...(parsed.targetUrlOverride !== undefined
          ? { targetUrlOverride: parsed.targetUrlOverride }
          : {}),
        // Non-empty token id guaranteed by `requireApiTokenAuth` above.
        apiKeyId: req._apiKeyId!,
      })
    } catch (err) {
      // Map typed errors to HTTP status. Each error type carries its
      // own status so the route stays a thin translator.
      //
      // Detail-spread order: `...detail` FIRST, then explicit
      // overrides (`error`, etc.). The opposite order would let a
      // `detail.error` from a downstream throw silently clobber the
      // intended top-level `error` message (Copilot review).
      if (err instanceof TriggerInputError) {
        res.status(err.httpStatus).json({ ...(err.detail ?? {}), error: err.message })
        return
      }
      if (err instanceof AgentPromptRequiredError) {
        res.status(err.status).json({ error: err.code, message: err.message })
        return
      }
      if (err instanceof PlanError) {
        if (err.status === 429) {
          const retryAfter = err.detail?.retryAfterSeconds as number | undefined
          if (typeof retryAfter === 'number') {
            res.setHeader('Retry-After', String(retryAfter))
          }
        }
        res.status(err.status).json({
          ...(err.detail ?? {}),
          error: err.message,
          code: err.code,
          upgradeHint: err.upgradeHint,
        })
        return
      }
      if (err instanceof PipelineRunCrossTenantError) {
        res.status(403).json({
          error: err.message,
          code: 'cross-tenant',
        })
        return
      }
      console.error('[v1 POST /pipelines/runs] failed:', err)
      res.status(500).json({
        error: 'failed to trigger pipeline run',
        message: err instanceof Error ? err.message : String(err),
      })
      return
    }

    const { runId, runUrl, awaitTerminal } = dispatch

    // Async mode — return runId + status_url immediately. The caller
    // polls `status_url` to check progress. `status_url` is a path
    // relative to the API host (no env-read) so the route stays pure.
    //
    // `status_url` points at the SOURCE-FILTERED polling endpoint
    // (`/api/v1/pipelines/runs/:id`), not the legacy `/api/v1/runs/:id`
    // surface. The legacy endpoint serves a superset (manual + webhook
    // + pipeline runs); pointing pipeline callers at the source-
    // filtered surface preserves the "this id belongs to a pipeline
    // run" guarantee (Copilot review).
    if (!parsed.waitForCompletion) {
      res.status(200).json({
        run_id: runId,
        status_url: `/api/v1/pipelines/runs/${runId}`,
        // The run's page in the web app, absolute, for a CI job to print
        // or post. `status_url` is relative to the API host; this is not,
        // because the web app may be served elsewhere.
        run_url: runUrl,
      })
      return
    }

    // Sync mode — hold the connection until the run reaches a terminal
    // state, then return the summary. On timeout (operator-tunable via
    // `MAX_PIPELINE_API_SYNC_HOLD_MS`, default 15 min) return 504
    // with the run id so the caller can fall back to polling. Same
    // source-filtered polling URL as async-mode for the 504 + 500
    // fallback responses (Copilot review).
    let summary
    try {
      summary = await awaitTerminal(readSyncHoldMs())
    } catch (err) {
      if (err instanceof PipelineRunTimeout) {
        res.status(504).json({
          error: err.message,
          run_id: err.runId,
          timeout_ms: err.timeoutMs,
          status_url: `/api/v1/pipelines/runs/${err.runId}`,
        })
        return
      }
      console.error(`[v1 POST /pipelines/runs] terminal-wait failed for ${runId}:`, err)
      res.status(500).json({
        error: 'failed to await pipeline run completion',
        run_id: runId,
        status_url: `/api/v1/pipelines/runs/${runId}`,
        message: err instanceof Error ? err.message : String(err),
      })
      return
    }

    // Sync mode + `fail_on_test_failure=true` + any test failed → 422.
    // Per the issue body: the response shape is the summary in both
    // cases; only the HTTP status differs so the caller's CI step
    // exits red on failed tests.
    const anyFailed = summary.summary.failed > 0 || summary.status === 'errored' || summary.status === 'failed'
    if (parsed.failOnTestFailure && anyFailed) {
      res.status(422).json(summary)
      return
    }
    res.status(200).json(summary)
  },
)

// ── Status polling endpoint ───────────────────────────────────────────
//
// `GET /api/v1/pipelines/runs/:id` — the polling target the async
// response's `status_url` points at. Reuses `toCiSummary` so the shape
// matches the existing `/api/v1/runs/:id` polling shape (callers can
// share a polling client across both surfaces).
//
// Middleware order matches the existing v1 `/runs/:id` route pattern:
//
//   1. `requireSession`              — auth first; unauth callers get
//                                       401 before any DB work runs,
//                                       avoiding run-id enumeration via
//                                       404 vs 401 disambiguation
//                                       (Copilot review).
//   2. `resolvePipelineRunWorkspace` — load the run, gate on
//                                       `source==='pipeline'`, stash
//                                       workspaceId on `req.params`.
//   3. `requireWorkspaceMember`      — enforces workspace + token scope.
//   4. `requireWorkspacePermission('testRuns.read')` — matrix check.
async function resolvePipelineRunWorkspace(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const run = await runRepo.findById(req.params.id as string)
    // Source-discriminator filter — callers polling this endpoint
    // expect a pipeline-origin run. Surfacing webhook-/manual-origin
    // runs here would conflate the two surfaces; the old
    // `/api/v1/runs/:id` is the right path for those. We collapse
    // both "missing" and "wrong source" into a 404 so a caller
    // cannot enumerate runs of other sources by id-probing here.
    if (!run || run.source !== 'pipeline') {
      res.status(404).json({ error: 'run not found' })
      return
    }
    req.params.workspaceId = run.workspaceId
    ;(req as unknown as { _pipelineRun: typeof run })._pipelineRun = run
    next()
  } catch (err) {
    res.status(500).json({
      error: 'failed to load run',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

router.get(
  '/pipelines/runs/:id',
  requireSession,
  resolvePipelineRunWorkspace,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  async (req, res) => {
    const run = (req as unknown as { _pipelineRun: NonNullable<Awaited<ReturnType<typeof runRepo.findById>>> })._pipelineRun
    res.json(toCiSummary(run))
  },
)

export default router
