/**
 * Single-trial executor for the study runner.
 *
 * Given one (scenario, config, sample), runs the full per-trial
 * lifecycle: preflight → ws/app/variant create (with scan cache
 * injection when available) → run start → poll → metrics fetch →
 * scripts fetch → workspace soft-delete. Returns the `TrialResult`
 * the caller will write to disk.
 *
 * Failure handling: every catch path produces a `TrialResult` with
 * `status: 'failed' | 'timeout' | 'preflight-blocked'` and an
 * `errorMessage`. Soft-delete is best-effort — we try, but if it
 * fails the trial result still surfaces with the metrics we managed
 * to capture. The matrix runner above us continues with the next
 * trial regardless.
 */
import { randomUUID } from 'node:crypto'

import type { ScriptRow, StudyApiClient } from './apiClient.js'
import { buildRunRequestBody } from './apiClient.js'
import { composite } from './composite.js'
import type { ScanCache } from './scanCache.js'
import type { Trial, TrialResult } from './types.js'
import type { CachedScan } from './types.js'

export interface TrialExecution {
  result: TrialResult
  /** Generated test scripts pulled before workspace soft-delete.
   * Empty for preflight-blocked or early-failure trials. */
  scripts: ScriptRow[]
}

export interface TrialContext {
  client: StudyApiClient
  scanCache: ScanCache
  researchOrgId: string
  /** Per-trial timeout, in seconds. */
  timeoutSeconds: number
  /** Poll interval while waiting for run completion, in ms. */
  pollIntervalMs: number
  /** stdout-like sink for progress lines. Tests inject a collector. */
  log: (line: string) => void
}

/** Resources allocated during a trial. Tracked so the catch path can
 * tear down whatever got far enough. */
interface TrialResources {
  workspaceId?: string
  applicationId?: string
  variantId?: string
  runId?: string
}

export async function executeTrial(
  trial: Trial,
  ctx: TrialContext,
): Promise<TrialExecution> {
  const start = Date.now()
  const resources: TrialResources = {}
  const baseResult: Pick<TrialResult, 'scenarioId' | 'configId' | 'sample'> = {
    scenarioId: trial.cell.scenarioId,
    configId: trial.cell.configId,
    sample: trial.sample,
  }

  try {
    // ── 1. Pre-flight ──
    const agentConfig = {
      planner: { model: trial.cell.models.planner },
      generator: { model: trial.cell.models.generator },
      healer: { model: trial.cell.models.healer },
      auditor: { model: trial.cell.models.auditor },
    }
    ctx.log(`[${trial.slug}] pre-flighting…`)
    const preflight = await ctx.client.preflight(agentConfig)
    if (!preflight.ok) {
      return {
        result: {
          ...baseResult,
          status: 'preflight-blocked',
          wallClockSeconds: secondsSince(start),
          errorMessage: preflight.failures.map((f) => f.reason).join('; '),
        },
        scripts: [],
      }
    }

    // ── 2. Create workspace + app (+ inject cached app-context if any) ──
    ctx.log(`[${trial.slug}] creating workspace…`)
    const workspace = await ctx.client.createWorkspace(
      ctx.researchOrgId,
      `study-${trial.slug}-${randomUUID().slice(0, 8)}`,
    )
    resources.workspaceId = workspace._id

    const cached = ctx.scanCache.get(trial.cell.scenarioRef.siteUrl)
    ctx.log(`[${trial.slug}] creating application${cached ? ' (cached scan)' : ''}…`)
    const application = await ctx.client.createApplication(workspace._id, {
      name: `eval-${trial.cell.scenarioId}`,
      ...(cached?.appContext ?? {}),
    })
    resources.applicationId = application._id

    // ── 3. Create variant; scan or replay cached scan ──
    ctx.log(`[${trial.slug}] creating variant…`)
    const variant = await ctx.client.createVariant(workspace._id, {
      applicationId: application._id,
      name: trial.cell.scenarioRef.variantName,
      baseUrl: trial.cell.scenarioRef.siteUrl,
    })
    resources.variantId = variant._id

    if (cached) {
      ctx.log(`[${trial.slug}] injecting cached scan (skipping scanner)…`)
      await ctx.client.putVariantScan(workspace._id, variant._id, cached.scan)
    } else {
      ctx.log(`[${trial.slug}] running scanner (first trial for this siteUrl)…`)
      await ctx.client.rescanVariant(workspace._id, variant._id)
      // Read back scan + auto-promoted app-context into the cache so
      // future trials skip both costs.
      const [variantAfter, applicationAfter] = await Promise.all([
        ctx.client.getVariant(workspace._id, variant._id),
        // Re-fetching the app via list-scripts pattern would be circular.
        // Read the app's context fields back via createApplication's
        // initial shape — but that was empty. Use a direct GET via
        // listing all applications in the workspace and finding ours.
        readApplicationContext(ctx.client, workspace._id, application._id),
      ])
      const newCache: CachedScan = {
        scan: variantAfter.scan,
        appContext: applicationAfter,
      }
      ctx.scanCache.set(trial.cell.scenarioRef.siteUrl, newCache)
    }

    // ── 4. Start the run ──
    const runId = randomUUID()
    const body = buildRunRequestBody(runId, trial.cell.scenarioRef, application._id, variant._id, agentConfig)
    ctx.log(`[${trial.slug}] starting run ${runId}…`)
    const started = await ctx.client.startRun(body)
    resources.runId = started.runId

    // ── 5. Poll until terminal or timeout ──
    const terminal = await pollUntilTerminal(ctx, started.runId)
    if (terminal.status === 'timeout') {
      try {
        await ctx.client.cancelRun(started.runId)
        ctx.log(`[${trial.slug}] timeout — cancel issued`)
      } catch (err) {
        ctx.log(`[${trial.slug}] timeout — cancel FAILED: ${(err as Error).message}`)
      }
      const partial = await safeFetchMetrics(ctx, workspace._id, started.runId, baseResult, start)
      // Pull whatever scripts exist BEFORE soft-delete — the
      // workspace router 410s on soft-deleted workspaces.
      const partialScripts = await safeListScripts(ctx, workspace._id, application._id, variant._id, trial.slug)
      await safeSoftDelete(ctx, workspace._id, trial.slug)
      return {
        result: { ...partial, status: 'timeout' },
        scripts: partialScripts,
      }
    }

    // ── 6. Fetch persisted metrics + scores ──
    ctx.log(`[${trial.slug}] fetching metrics…`)
    const persisted = await ctx.client.getPersistedRun(workspace._id, started.runId)
    let scoresEnv: Awaited<ReturnType<typeof ctx.client.getScores>> | null = null
    try {
      scoresEnv = await ctx.client.getScores(started.runId)
    } catch (err) {
      ctx.log(`[${trial.slug}] scores fetch failed (continuing): ${(err as Error).message}`)
    }

    const testCount = persisted.summary?.total ?? 0
    const passed = persisted.summary?.passed ?? 0
    const passRate = testCount > 0 ? passed / testCount : undefined
    // The run's own record carries no cost; the run view reads it from the
    // run's analytics record, the one place it is saved.
    const costCents = await waitForFinalCost(ctx, started.runId)
    const auditScore = scoresEnv?.summary.composite ?? undefined

    // ── 7. Pull scripts BEFORE soft-delete, then teardown ──
    const scripts = await safeListScripts(ctx, workspace._id, application._id, variant._id, trial.slug)
    await safeSoftDelete(ctx, workspace._id, trial.slug)

    return {
      result: {
        ...baseResult,
        status: persisted.status === 'completed' ? 'completed' : 'failed',
        runId: started.runId,
        testCount,
        passed,
        passRate,
        costCents,
        auditScore,
        auditPerDimension: scoresEnv?.summary.perDimension,
        wallClockSeconds: secondsSince(start),
        composite: composite({ auditScore, passRate, testCount, costCents }),
      },
      scripts,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    ctx.log(`[${trial.slug}] FAILED: ${message}`)
    if (resources.workspaceId) await safeSoftDelete(ctx, resources.workspaceId, trial.slug)
    return {
      result: {
        ...baseResult,
        status: 'failed',
        runId: resources.runId,
        wallClockSeconds: secondsSince(start),
        errorMessage: message,
      },
      scripts: [],
    }
  }
}

/** Pull scripts list for the trial's variant. Wrapped so failures
 * don't tank the whole trial — the run.json still gets written. */
async function safeListScripts(
  ctx: TrialContext,
  workspaceId: string,
  applicationId: string,
  variantId: string,
  slug: string,
): Promise<ScriptRow[]> {
  try {
    return await ctx.client.listScripts(workspaceId, applicationId, variantId)
  } catch (err) {
    ctx.log(`[${slug}] script list failed (continuing): ${(err as Error).message}`)
    return []
  }
}

/** How long to wait, after a run finishes, for its final cost to appear. */
const FINAL_COST_WAIT_MS = 60_000

/**
 * A finished run's final cost, or undefined if it never appears.
 *
 * The server marks a run finished a moment before it saves the run's
 * cost, and until then a finished run's view carries no cost at all,
 * never the in-progress figure. So this waits for it rather than reading
 * once and recording a cost that is missing. Undefined after the wait
 * means the server could not compute one.
 */
async function waitForFinalCost(ctx: TrialContext, runId: string): Promise<number | undefined> {
  const deadline = Date.now() + FINAL_COST_WAIT_MS
  for (;;) {
    const costCents = (await ctx.client.getRunProgress(runId))?.costCents
    if (costCents !== undefined || Date.now() >= deadline) return costCents
    await sleep(ctx.pollIntervalMs)
  }
}

/** Poll the run progress endpoint until terminal or timeout fires.
 * Returns either the final progress or a sentinel `{status: 'timeout'}`. */
async function pollUntilTerminal(
  ctx: TrialContext,
  runId: string,
): Promise<{ status: 'completed' | 'failed' | 'cancelled' | 'timeout' }> {
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  let lastPhase: string | undefined
  while (Date.now() < deadline) {
    const progress = await ctx.client.getRunProgress(runId)
    if (progress === null) {
      // 404 — orchestrator dropped the entry; assume terminal.
      return { status: 'completed' }
    }
    if (progress.status === 'completed' || progress.status === 'failed' || progress.status === 'cancelled') {
      return { status: progress.status }
    }
    if (progress.phase && progress.phase !== lastPhase) {
      ctx.log(`  phase: ${progress.phase} (${progress.progress ?? 0}%)`)
      lastPhase = progress.phase
    }
    await sleep(ctx.pollIntervalMs)
  }
  return { status: 'timeout' }
}

async function safeFetchMetrics(
  ctx: TrialContext,
  workspaceId: string,
  runId: string,
  base: Pick<TrialResult, 'scenarioId' | 'configId' | 'sample'>,
  start: number,
): Promise<Omit<TrialResult, 'status'>> {
  try {
    const persisted = await ctx.client.getPersistedRun(workspaceId, runId)
    const testCount = persisted.summary?.total ?? 0
    const passed = persisted.summary?.passed ?? 0
    return {
      ...base,
      runId,
      testCount,
      passed,
      passRate: testCount > 0 ? passed / testCount : undefined,
      costCents: (await ctx.client.getRunProgress(runId))?.costCents,
      wallClockSeconds: secondsSince(start),
    }
  } catch {
    return { ...base, runId, wallClockSeconds: secondsSince(start) }
  }
}

async function safeSoftDelete(ctx: TrialContext, workspaceId: string, slug: string): Promise<void> {
  try {
    await ctx.client.deleteWorkspace(workspaceId)
  } catch (err) {
    ctx.log(`[${slug}] soft-delete failed (continuing): ${(err as Error).message}`)
  }
}

/** Re-read the Application after `/rescan` so the cache captures any
 * auto-promoted context fields. Falls back to empty when the read
 * fails — caching empty context is fine, the orchestrator's lazy-
 * backfill will just fire on the next trial. */
async function readApplicationContext(
  client: StudyApiClient,
  workspaceId: string,
  applicationId: string,
): Promise<{ applicationSummary?: string; applicationDomain?: string; applicationUsageContext?: string }> {
  try {
    const app = await client.getApplication(workspaceId, applicationId)
    return {
      applicationSummary: app.applicationSummary,
      applicationDomain: app.applicationDomain,
      applicationUsageContext: app.applicationUsageContext,
    }
  } catch {
    return {}
  }
}

function secondsSince(startMs: number): number {
  return (Date.now() - startMs) / 1000
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
