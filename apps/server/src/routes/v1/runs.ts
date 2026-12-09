/**
 * `/api/v1/runs` — versioned external surface for triggering runs
 * and reading results from CI/CD systems.
 *
 * The POST body uses the templateId-only shape:
 *
 *   { templateId, callbackUrl?, buildTag?, buildMetadata? }
 *
 * The template is now the single source of truth for every execution
 * setting (browser, timeout, capture flags, selection, heal, etc.).
 * Workspace resolution switches from "look up variant from body.variantId"
 * to "load template → get variantId → get workspaceId from variant."
 *
 * Removed fields that were in the older body trigger a 400 so
 * callers discover the breakage immediately rather than silently losing
 * settings they think they're passing.
 *
 * Auth: `requireSession` accepts both cookie sessions AND Bearer /
 * x-api-key tokens — same middleware, same downstream user
 * shape. API tokens that are workspace-scoped have their scope enforced
 * by the standard `requireWorkspaceMember` middleware once we've
 * resolved which workspace this request targets (from the templateId).
 *
 * What's intentionally NOT here:
 *   - Idempotency-key dedup
 *   - `?wait=true` long-polling
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { testRunLogRepo } from '@server/domain/testRuns/runLogRepository.js'
import type { LogLevel } from '@server/domain/testRuns/runLogRepository.js'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import {
  requireSession,
  requireWorkspaceMember,
  requireWorkspacePermission,
} from '@server/infrastructure/auth/middleware.js'
import {
  buildRunRequest,
  TriggerInputError,
  REMOVED_TRIGGER_FIELDS,
  type TriggerInput,
} from '@server/application/runs/buildRunRequest.js'
import {
  admitRun,
  runKindFromTestCaseIds,
  PlanError,
} from '@server/application/runs/admissionGate.js'
import { toCiSummary } from '@server/application/runs/ciSummary.js'
import { withTestRefsByName } from '@server/application/runs/runLogLinks.js'
import { startTestRun, assertAgentPromptPresent, AgentPromptRequiredError } from '@server/application/pipeline/orchestrator.js'
import { dedupeAndWarn, summarizeResults } from '@server/application/pipeline/resultDedup.js'
import {
  onRunStart,
  onRunTerminal,
  type FailingTestSummary,
  type RunSummary,
} from '@server/application/ci/triggerHook.js'
import { v4 as uuid } from 'uuid'
import { runPageUrl } from '@server/infrastructure/web/frontendUrl.js'

const router = Router()

/** Guard: reject any body that contains the removed older fields.
 * Returns the first offending key found, or null if the body is clean.
 * This is a defense-in-depth check so callers discover the breakage
 * immediately rather than silently sending fields that are now ignored. */
function findRemovedField(body: Record<string, unknown>): string | null {
  for (const key of REMOVED_TRIGGER_FIELDS) {
    if (key in body) return key
  }
  return null
}

/** Resolve the target workspace from the body's `templateId`:
 * load the RunTemplate → get its variantId → find the variant's
 * workspaceId. Stuffs `req.params.workspaceId` so the standard
 * `requireWorkspaceMember` + `requireWorkspacePermission` chain runs
 * unchanged.
 *
 * This replaces the prior `resolveWorkspaceFromVariant` which read
 * `body.variantId`. Now the caller sends only `templateId`. */
async function resolveWorkspaceFromTemplate(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const body = req.body as { templateId?: unknown }
    const templateId = body?.templateId
    if (typeof templateId !== 'string' || templateId.length === 0) {
      res.status(400).json({ error: 'templateId is required' })
      return
    }

    // Settings for one run are for a run somebody is watching. A CI
    // trigger has no author standing by to have changed
    // them, and this endpoint's contract is that the template owns every
    // setting — rejecting rather than ignoring keeps that true and keeps a
    // future public design open. The in-app trigger path accepts them.
    if ('settingsOverride' in (body as Record<string, unknown>)) {
      res.status(400).json({
        error:
          "field 'settingsOverride' is not accepted on this endpoint — the run template owns every execution setting here. Change the template, or start the run from the app.",
        removed: 'settingsOverride',
      })
      return
    }

    // Early check for removed fields before loading anything from Mongo.
    const removed = findRemovedField(body as Record<string, unknown>)
    if (removed) {
      res.status(400).json({
        error: `field '${removed}' is no longer accepted on this endpoint — every execution setting is now owned by the RunTemplate. Send only { templateId, callbackUrl?, buildTag?, buildMetadata? }.`,
        removed: removed,
      })
      return
    }

    // Template load — a lean findById that returns null on miss.
    const template = await runTemplateRepo.findById(templateId)
    if (!template) {
      res.status(404).json({ error: `template '${templateId}' not found` })
      return
    }
    if (!template.variantId) {
      res.status(410).json({
        error: `template '${templateId}' is orphaned — its variant was deleted`,
        orphaned: true,
        templateId,
      })
      return
    }

    // Derive workspaceId from the template (all RunTemplate rows carry it).
    req.params.workspaceId = template.workspaceId
    next()
  } catch (err) {
    res.status(500).json({
      error: 'failed to resolve workspace',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

// POST /api/v1/runs — trigger a run, returns {runId, status:'running'}
// immediately. Poll GET /api/v1/runs/:id for the result.
router.post(
  '/runs',
  requireSession,
  resolveWorkspaceFromTemplate,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.write'),
  async (req, res) => {
    try {
      const input = req.body as TriggerInput

      const runId = uuid()

      let built
      try {
        built = await buildRunRequest(runId, input)
      } catch (e) {
        if (e instanceof TriggerInputError) {
          return res.status(e.httpStatus).json({ ...(e.detail ?? {}), error: e.message })
        }
        throw e
      }

      // Agent-prompt gate: a generation run needs a non-empty
      // prompt. Checked HERE — before admission + createRun — because the
      // orchestrator call below is fire-and-forget (`void startTestRun`),
      // which would otherwise swallow the backstop throw and the CI caller
      // would only learn via a later failed-run poll instead of a clean 400.
      // Also covers the CI trigger rules, which fire through this route.
      try {
        assertAgentPromptPresent(built.request, built.template.kind)
      } catch (e) {
        if (e instanceof AgentPromptRequiredError) {
          return res.status(e.status).json({ error: e.code, message: e.message })
        }
        throw e
      }

      // Admission gate: plan-capacity + per-org
      // concurrency. Runs AFTER buildRunRequest (so the request shape is
      // known) but BEFORE the TestRun row is pre-created.
      //
      // Classification source-of-truth is the template's kind, NOT the
      // resolved testCaseIds. A replay template with suiteId='__all__'
      // (broadest selection) produces an empty testCaseIds array —
      // runKindFromTestCaseIds would misclassify that as 'authoring' and
      // apply the wrong plan caps. Branching on template.kind directly
      // makes admission honor what the operator configured. Orchestrator-
      // side classification has the same vulnerability — tracked in the
      // resolveTestCaseIds follow-up.
      const runKind = built.template.kind === 'replay'
        ? 'replay'
        : runKindFromTestCaseIds(built.request.testCaseIds)
      await admitRun(built.workspaceId, runKind)

      const perTriggerCallbackUrl = input.callbackUrl
      const buildTag = input.buildTag
      const buildMetadata = input.buildMetadata

      // Pre-create the TestRun row so the GET endpoint can find it
      // immediately after this POST returns.
      //
      // `buildMetadata` is persisted on the row
      // so a future operator-initiated re-run on this run's Check Run
      // can recover the originating commit SHA + repo. Absent on
      // non-CI callers, which the reporter handles gracefully.
      const startTime = Date.now()
      const variantId = built.template.variantId!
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
      })

      const runUrl = runPageUrl(built.workspaceId, variantId, runId)

      // Run-start reporter fan-out. Fires AFTER the TestRun row
      // exists (so the Check Run reporter can persist `externalCheckRunId`
      // on it) and BEFORE `startTestRun` boots the orchestrator (so the
      // in-progress Check Run appears on the PR before any test
      // executes). Best-effort — failures are logged, not thrown. The
      // v1 path's buildMetadata is whatever the CI caller sent; the
      // Check Run reporter skips silently if commitSha+repo aren't
      // present, which keeps non-CI v1 callers unaffected.
      await onRunStart({
        workspaceId: built.workspaceId,
        runId,
        runUrl,
        buildMetadata,
        templateId: built.template._id,
        applicationId: built.applicationId,
      }).catch((hookErr) => {
        console.warn(`[v1 run ${runId}] onRunStart hook failed:`, hookErr)
      })

      // Fire-and-forget orchestrator call. HTTP response returns
      // immediately so the CI caller can start polling.
      void startTestRun(
        built.request,
        built.browserConfig,
        async (progress) => {
          if (progress.status !== 'running') {
            // Only a failed save is passed back: the run then ends on its stopped
            // line and is saved as failed. A reporter's failure isn't the save's.
            let saved = false
            try {
              const dedupedResults = dedupeAndWarn(progress.results, (dupNames) => {
                console.warn(
                  `[v1 run ${runId}] duplicate result entries collapsed: ${dupNames.join(', ')}`,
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
                .filter(r => r.status === 'failed')
                .map(r => ({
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
                buildTag,
                buildMetadata,
                perTriggerCallbackUrl,
                // Thread template context into onRunTerminal so
                // dispatchReporters knows which template triggered the run
                // and can look up its flag values (createIssueOnFailure,
                // postCheckRunOnFailure). onRunTerminal still does one
                // findById lookup; threading the id avoids a second one
                // from this call site.
                templateId: built.template._id,
                applicationId: built.applicationId,
              }).catch((hookErr) => {
                console.warn(`[v1 run ${runId}] onRunTerminal hook failed:`, hookErr)
              })
            } catch (persistErr) {
              console.error(`[v1 run ${runId}] persist failed:`, persistErr)
              if (!saved) throw persistErr
            }
          }
        },
        built.workspaceId,
        req.user?.email ?? '',
      ).catch((err) => {
        console.error(`[v1 run ${runId}] orchestrator failed:`, err)
        runRepo
          .updateRunStatus(runId, {
            status: 'failed',
            completedAt: new Date(),
            duration: Date.now() - startTime,
          })
          .catch(() => {})
      })

      // 202 because the request has been ACCEPTED for processing.
      res.status(202).json({ runId, status: 'running' })
    } catch (err) {
      if (err instanceof PlanError) {
        if (err.status === 429) {
          const retryAfter = err.detail?.retryAfterSeconds as number | undefined
          if (typeof retryAfter === 'number') {
            res.setHeader('Retry-After', String(retryAfter))
          }
        }
        return res.status(err.status).json({
          error: err.message,
          code: err.code,
          upgradeHint: err.upgradeHint,
          ...(err.detail ?? {}),
        })
      }
      console.error('[v1 POST /runs] failed:', err)
      res.status(500).json({
        error: 'failed to trigger run',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Resolve workspace from the run id for GET endpoints. */
async function resolveWorkspaceFromRun(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const run = await runRepo.findById(req.params.id as string)
    if (!run) {
      res.status(404).json({ error: 'run not found' })
      return
    }
    req.params.workspaceId = run.workspaceId
    ;(req as unknown as { _v1Run: typeof run })._v1Run = run
    next()
  } catch (err) {
    res.status(500).json({
      error: 'failed to load run',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

// GET /api/v1/runs/:id — CI-friendly summary
router.get(
  '/runs/:id',
  requireSession,
  resolveWorkspaceFromRun,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  async (req, res) => {
    try {
      const run = (req as unknown as { _v1Run: NonNullable<Awaited<ReturnType<typeof runRepo.findById>>> })._v1Run
      res.json(toCiSummary(run))
    } catch (err) {
      console.error('[v1 GET /runs/:id] failed:', err)
      res.status(500).json({ error: 'failed to fetch run' })
    }
  },
)

// GET /api/v1/runs/:id/logs — paginated log stream.
router.get(
  '/runs/:id/logs',
  requireSession,
  resolveWorkspaceFromRun,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  async (req, res) => {
    try {
      const id = req.params.id as string
      const offset = parseInt((req.query.offset as string) || '0', 10) || 0
      const limit = Math.min(parseInt((req.query.limit as string) || '500', 10) || 500, 5000)
      const level = req.query.level as LogLevel | undefined
      const [logs, total] = await Promise.all([
        testRunLogRepo.getByRun(id, { offset, limit, level }),
        testRunLogRepo.countByRun(id, level),
      ])
      res.json({ logs: await withTestRefsByName(logs, id, req.params.workspaceId as string), total, offset, limit })
    } catch (err) {
      console.error('[v1 GET /runs/:id/logs] failed:', err)
      res.status(500).json({ error: 'failed to fetch run logs' })
    }
  },
)

export default router
