/**
 * Generator-phase hint-adoption auditor invocation.
 *
 * The generator counterpart of `healAuditing.ts`. It runs ONE stage —
 * `auditGeneratorHintAdoptionBatch` — which judges whether each
 * generated test reflected the hints injected into the generator's
 * prompt, and derives effectiveness from the test's FIRST-EXECUTION
 * pass/fail.
 *
 * Unlike the heal auditors, this is NOT inside the heal-phase span: a
 * run can generate tests that all pass on the first try (no healing at
 * all), and generator adoption must still be measured. The orchestrator
 * calls this after the executing phase, passing a snapshot of the
 * pre-heal per-test pass/fail (so a healer's later fix is never credited
 * to the generator).
 *
 * Best-effort: the stage is designed never to throw; this wrapper still
 * guards it so an unexpected escape never fails the pipeline. The caller
 * opens the `agent:auditor` span and runs this in the active OTel context.
 */
import { auditGeneratorHintAdoptionBatch } from '@server/application/agents/auditor/index.js'
import type { TestRunRequest } from '@server/types/index.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import { logRunLine, reviewSkippedParts } from './runLogLines.js'

/** Identity / scope fields the auditor stage stamps on its work. */
export interface GeneratorAuditingCtx {
  runId: string
  workspaceId: string
  /** Who pays for the auditor's calls: the run's organization. */
  orgId: string
  applicationId?: string
  variantId?: string
}

export interface RunGeneratorAuditorsOptions {
  /** First-execution (PRE-HEAL) pass/fail keyed by testCaseId — the
   * snapshot the orchestrator takes after the executing phase, before
   * the heal loop mutates `progress.results`. A no-op on an empty map. */
  firstRunPassedByTestCaseId: ReadonlyMap<string, boolean>
  /** Structural subset of `TestRunRequest` for `resolveAgentConfig`. */
  request: TestRunRequest
  /** Run org's `'org'` model tier. */
  orgAgentModels?: IAgentModelDefaults
  /** Run's `TokenTracker` as a usage sink — judge spend → RunMetrics. */
  usageSink?: LlmUsageSink
  log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
}

/**
 * Run the generator-phase hint-adoption auditor. Best-effort — an
 * unexpected throw is logged and swallowed so it never fails the pipeline.
 */
export async function runGeneratorAuditors(
  ctx: GeneratorAuditingCtx,
  options: RunGeneratorAuditorsOptions,
): Promise<void> {
  const { firstRunPassedByTestCaseId, request, orgAgentModels, usageSink, log } = options
  if (firstRunPassedByTestCaseId.size === 0) return

  try {
    await auditGeneratorHintAdoptionBatch(ctx, {
      firstRunPassedByTestCaseId,
      request,
      orgAgentModels,
      usageSink,
      log,
    })
  } catch (err) {
    log('debug', `[generatorAuditing] auditGeneratorHintAdoptionBatch threw unexpectedly`, String(err instanceof Error ? err.message : String(err)))
    logRunLine(log, 'warn', reviewSkippedParts('generator-hint-adoption', { kind: 'unexpected' }))
  }
}
