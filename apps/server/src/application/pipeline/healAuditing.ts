/**
 * Heal-phase auditor invocation — the orchestrator's heal-quality
 * auditor block, extracted so the cross-phase ordering contract
 * is unit-testable.
 *
 * Two auditor stages run, IN ORDER, after the heal loop completes:
 *
 *   1. `auditHealerBatch` — grades each heal (HQI), persists `RunHealScore`.
 *   2. `auditHintAdoptionBatch` — judges per-hint adoption and writes
 *      the derived hint-efficacy counters.
 *
 * The order is load-bearing, not incidental. Both stages consume the
 * heal loop's side effects: the heal diff and the deterministic
 * verification result (`healedTestPassed`). `auditHintAdoptionBatch`
 * additionally consumes the `hintRetrievals` rows the retrieval seam
 * wrote earlier in the run. Running hint-adoption before the heal loop
 * — or before the verify run inside it — would read a `healedTestPassed`
 * that does not yet reflect the final re-execution, mis-deriving every
 * `effectiveCount` / `failureCount`. Keeping the call here, sequenced
 * after `auditHealerBatch`, and unit-testing that sequence, is the
 * defense against a future edit reordering the two.
 *
 * Both stages are best-effort: each is designed never to throw; this
 * function still wraps them so an unexpected escape never surfaces as
 * a pipeline failure. The caller (orchestrator) opens the
 * `agent:auditor` heal-quality span around this and runs it inside the
 * active OTel context.
 */
import { auditHealerBatch, auditHintAdoptionBatch } from '@server/application/agents/auditor/index.js'
import type { HealAuditRecord } from './healRunner.js'
import type { TestRunRequest } from '@server/types/index.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import { logRunLine, reviewSkippedParts } from './runLogLines.js'

/** Identity / scope fields both auditor stages stamp on their rows. */
export interface HealAuditingCtx {
  runId: string
  workspaceId: string
  /** Who pays for the auditor's calls: the run's organization. */
  orgId: string
  applicationId?: string
  variantId?: string
}

export interface RunHealAuditorsOptions {
  /** Per-test heal records assembled by the heal loop. The function
   * is a no-op on an empty list — the caller already gates on it, but
   * the guard here keeps the contract self-contained. */
  healAudits: HealAuditRecord[]
  /** The healer's resolved model, if known — stamped onto each
   * `RunHealScore` row by the healer-stage auditor. */
  healedByModel?: string
  /** Structural subset of `TestRunRequest` threaded to both stages
   * for `resolveAgentConfig('auditor', ...)` + AgentExecution fields. */
  request: TestRunRequest
  /** Run mode for the healer auditor's AgentExecution row. */
  runType: 'discovery' | 'replay'
  /** Run org's effective per-agent model selection — threaded
   * to both heal-phase auditor stages so the judges honor per-org/plan
   * model selection (the `'org'` tier). Omitted by test callers. */
  orgAgentModels?: IAgentModelDefaults
  /** The run's `TokenTracker` as a usage sink — threaded
   * into both heal-phase auditor stages so their judge LLM spend lands
   * in `RunMetrics`. Omitted by test callers. */
  usageSink?: LlmUsageSink
  /** Run directory — threaded to the healer-stage auditor so it
   * can load the trace neighborhood (the actions before the failure) the
   * judge uses to grade upstream-cause vs downstream-symptom. Omitted by
   * test callers → the neighborhood is not loaded. */
  runDir?: string
  log: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
}

/**
 * Run the heal-phase auditor stages in their required order:
 * `auditHealerBatch` first, then `auditHintAdoptionBatch`.
 *
 * Sequential `await`s — the hint-adoption stage is not started until
 * the healer-stage audit resolves. Both are best-effort; an unexpected
 * throw from either is swallowed (logged warn) so this never fails the
 * pipeline.
 */
export async function runHealAuditors(
  ctx: HealAuditingCtx,
  options: RunHealAuditorsOptions,
): Promise<void> {
  const { healAudits, healedByModel, request, runType, orgAgentModels, usageSink, runDir, log } = options
  if (healAudits.length === 0) return

  // Both stages are designed never to throw; each await is still
  // guarded so an unexpected escape is logged and swallowed rather
  // than failing the pipeline (the contract in this module's header).
  // Guards are per-stage on purpose: a healer-audit failure must not
  // skip the independent hint-adoption stage.
  try {
    await auditHealerBatch(
      ctx,
      healAudits.map(h => ({
        testName: h.testName,
        // Thread the TestCase id the record already carries (the
        // hint-adoption mapping below uses the same value) so the heal
        // score can be joined to a test by id in the per-test Cost report.
        // `!= null` catches both null (unresolved id) and undefined — only a
        // real id is stamped; a dash is the report's correct read otherwise.
        ...(h.testCaseId != null ? { testCaseId: h.testCaseId } : {}),
        originalSource: h.originalSource,
        healedSource: h.healedSource,
        failure: h.failure,
        healedTestPassed: h.healedTestPassed,
        // Post-heal re-run failure — present only when the heal's
        // verification re-run failed, so the auditor can diagnose the
        // new failure instead of only restating the patch.
        ...(h.postHealFailure ? { postHealFailure: h.postHealFailure } : {}),
        ...(healedByModel ? { healedByModel } : {}),
        ...(h.healingTokens ? { healingTokens: h.healingTokens } : {}),
        ...(h.healingDurationMs !== undefined ? { healingDurationMs: h.healingDurationMs } : {}),
        // Plan's typed assertions — drive the auditor's
        // deterministic oracle-conformance guard. Absent for a plan-less
        // test; the conformance check then does not run.
        ...(h.plannedAssertions ? { plannedAssertions: h.plannedAssertions } : {}),
        // The test's context, as the healer's edit guard had it.
        ...(h.scriptContext ? { scriptContext: h.scriptContext } : {}),
      })),
      { log, request, runType, orgAgentModels, usageSink, ...(runDir !== undefined ? { runDir } : {}) },
    )
  } catch (err) {
    log('debug', `[healAuditing] auditHealerBatch threw unexpectedly`, String(err instanceof Error ? err.message : String(err)))
    logRunLine(log, 'warn', reviewSkippedParts('heal-quality', { kind: 'unexpected' }))
  }

  // Runs AFTER `auditHealerBatch` — see the module header for why the
  // order is load-bearing. The hint-adoption judge reads the heal diff
  // + the deterministic verification result the heal loop produced.
  try {
    await auditHintAdoptionBatch(
      ctx,
      healAudits.map(h => ({
        testName: h.testName,
        testCaseId: h.testCaseId,
        originalSource: h.originalSource,
        healedSource: h.healedSource,
        healedTestPassed: h.healedTestPassed,
      })),
      { log, request, orgAgentModels, usageSink },
    )
  } catch (err) {
    log('debug', `[healAuditing] auditHintAdoptionBatch threw unexpectedly`, String(err instanceof Error ? err.message : String(err)))
    logRunLine(log, 'warn', reviewSkippedParts('hint-adoption', { kind: 'unexpected' }))
  }
}
