/**
 * Generator hint-adoption auditor.
 *
 * The generator counterpart of `hintAdoption.ts` (the heal stage). It
 * answers, per hint injected into the generator's prompt for a test:
 * *did the generated test reflect this hint's advice?* — and derives
 * effectiveness from the generated test's FIRST-EXECUTION pass/fail.
 *
 * Why a separate stage rather than a parameter on the heal one:
 *
 *   - **No diff.** The healer patches existing code, so its judge reads
 *     a pre→post diff. The generator writes from scratch, so this judge
 *     reads the finished test against the advice (a weaker, holistic
 *     signal — hence generator adoption is reported as its own metric,
 *     not blended with heal adoption).
 *   - **Different seam for the pass/fail.** The healer self-verifies
 *     before its audit, so `healedTestPassed` is in hand. The generated
 *     spec's pass/fail comes from a LATER phase (the executor), and must
 *     be the PRE-HEAL first run — crediting the generator for a healer's
 *     later fix would be wrong. The orchestrator snapshots that first-run
 *     result and passes it in (`firstRunPassedByTestCaseId`).
 *
 * Self-contained recovery (mirrors the heal stage): the injected-hint
 * set comes from the run's `hintRetrievals` rows (`agentPhase='generator'`),
 * and the generated source is re-queried from the persisted TestScripts
 * — so nothing extra threads through the generation phase.
 *
 * Shared logic — `deriveHintCounterDeltas`, `selectInjectedHintIds`,
 * `applyHintCounterDeltas`, `toInjectedHintForJudge` — is reused from
 * `hintAdoption.ts` (the canonical adoption-counter logic), phase-keyed
 * to `generator`. Adoption is LLM-judged; effectiveness/failure are
 * DERIVED from the deterministic pass/fail, never judged.
 *
 * Best-effort: each test is judged in its own try/catch; the function is
 * designed never to throw.
 */
import type { TestRunRequest } from '@server/types/index.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import { parseAuditorEnabled } from '../config.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { runJudge } from '../judge.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import {
  buildGeneratorHintAdoptionJudgeSystemPrompt,
  buildGeneratorHintAdoptionJudgeUserPrompt,
  DEFAULT_AUDITOR_GENERATOR_HINT_ADOPTION_SYSTEM_PROMPT,
  auditGeneratorHintAdoptionSchema,
  type AuditGeneratorHintAdoptionResult,
} from './generatorHintAdoption.prompt.js'
import {
  deriveHintCounterDeltas,
  selectInjectedHintIds,
  applyHintCounterDeltas,
  toInjectedHintForJudge,
} from './hintAdoption.js'
import { fetchAuditorPrompt } from '../promptFallback.js'
import { getHintRetrievalRepository } from '@server/infrastructure/bi/index.js'
import { hydrateHintsById } from '@server/domain/hints/retrieval/index.js'
import { findGeneratedScriptsByRunForCases } from '@server/domain/testScripts/scriptRepository.js'

export interface AuditGeneratorHintAdoptionOptions {
  /** First-execution (PRE-HEAL) pass/fail keyed by testCaseId. A test
   * absent here wasn't executed (no result) and is skipped — without a
   * pass/fail there's no effectiveness to derive. */
  firstRunPassedByTestCaseId: ReadonlyMap<string, boolean>
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
  /** Run's `TokenTracker` as a usage sink — the judge's spend
   * lands in `RunMetrics`. Omitted by test callers. */
  usageSink?: LlmUsageSink
  /** Structural subset of `TestRunRequest` — threaded to
   * `resolveAgentConfig('auditor', ...)` so the judge reuses the
   * auditor's model + temperature. Optional for test callers. */
  request?: {
    agentConfig?: TestRunRequest['agentConfig']
    aiInstructions?: string
    additionalInstructions?: string
    resumeMode?: boolean
  }
  /** Run org's effective per-agent model selection. */
  orgAgentModels?: IAgentModelDefaults
}

/**
 * Judge generator hint adoption for every generated test that had hints
 * injected, and write the derived generator-phase efficacy counters.
 *
 * Short-circuits on `AUDITOR_ENABLED=false`, an empty pass/fail map, or
 * no generator-phase retrieval rows. Per-test failures are logged, never
 * propagated. Observe-only — no `RunScore` row, no Phoenix score.
 */
export async function auditGeneratorHintAdoptionBatch(
  ctx: { runId: string; workspaceId: string; orgId: string; applicationId?: string; variantId?: string },
  options: AuditGeneratorHintAdoptionOptions,
): Promise<void> {
  const log = options.log
  if (!parseAuditorEnabled(process.env.AUDITOR_ENABLED)) {
    log?.('debug', '[auditor:generatorHintAdoption] disabled (AUDITOR_ENABLED)')
    return
  }
  if (options.firstRunPassedByTestCaseId.size === 0) return

  let retrievalRows: Awaited<ReturnType<ReturnType<typeof getHintRetrievalRepository>['findForRun']>>
  try {
    retrievalRows = await getHintRetrievalRepository().findForRun(ctx.runId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log?.('debug', `[auditor:generatorHintAdoption] could not load retrieval rows for run ${ctx.runId}`, String(msg))
    return
  }

  // The distinct test cases that had a GENERATOR-phase injection.
  const genTestCaseIds = [
    ...new Set(
      retrievalRows
        .filter(r => r.agentPhase === 'generator' && r.testCaseId)
        .map(r => r.testCaseId as string),
    ),
  ]
  if (genTestCaseIds.length === 0) return

  // Re-query the generated source for those cases (one round trip).
  // Guarded — a transient DB error must not escape this stage's
  // "never throws" contract.
  let scripts: Awaited<ReturnType<typeof findGeneratedScriptsByRunForCases>>
  try {
    scripts = await findGeneratedScriptsByRunForCases(ctx.runId, genTestCaseIds)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log?.('debug', `[auditor:generatorHintAdoption] could not re-query generated scripts for run ${ctx.runId}`, String(msg))
    return
  }
  const scriptByCase = new Map(scripts.map(s => [s.testCaseId, s]))

  const auditorConfig = resolveAgentConfig('auditor', options.request ?? {}, options.orgAgentModels)
  const model = auditorConfig.model
  const temperature = auditorConfig.temperature ?? 0.0

  const prompt = await fetchAuditorPrompt(
    buildGeneratorHintAdoptionJudgeSystemPrompt,
    'auditor.generatorHintAdoption.system',
    DEFAULT_AUDITOR_GENERATOR_HINT_ADOPTION_SYSTEM_PROMPT,
    'generatorHintAdoption',
    log,
  )
  const systemPrompt = prompt.body

  log?.('debug', `[auditor:generatorHintAdoption] judging generator hint adoption for ${genTestCaseIds.length} test(s) with ${model}`)

  for (const testCaseId of genTestCaseIds) {
    try {
      const passed = options.firstRunPassedByTestCaseId.get(testCaseId)
      if (passed === undefined) {
        // The generated test wasn't executed (no first-run result) — no
        // effectiveness to derive, so we don't credit/charge adoption either.
        continue
      }
      const script = scriptByCase.get(testCaseId)
      if (!script || !script.scriptCode) {
        log?.('debug', `[auditor:generatorHintAdoption] no generated script for testCase ${testCaseId} — skipping`)
        continue
      }
      const injectedIds = selectInjectedHintIds(retrievalRows, testCaseId, 'generator')
      if (injectedIds.length === 0) continue

      const injectedHints = await hydrateHintsById(injectedIds)
      if (injectedHints.length === 0) {
        log?.('debug', `[auditor:generatorHintAdoption] injected hint ids for testCase ${testCaseId} no longer resolve — skipping`)
        continue
      }
      const adjudicatedIds = injectedHints.map(h => h._id)

      const result = await runJudge<AuditGeneratorHintAdoptionResult>(
        {
          systemPrompt,
          userPrompt: buildGeneratorHintAdoptionJudgeUserPrompt({
            testName: script.name,
            generatedSource: script.scriptCode,
            injectedHints: injectedHints.map(toInjectedHintForJudge),
          }),
          schema: auditGeneratorHintAdoptionSchema,
          // Who pays: the organization whose run is being graded.
          billing: { orgId: ctx.orgId },
          ctx: { ...ctx, kind: 'generator-hint-adoption' },
          model,
          temperature,
          usageSink: options.usageSink,
        },
        log,
      )
      if (!result) continue

      // Effectiveness comes from the generated test's first-run pass/fail.
      const deltas = deriveHintCounterDeltas(result.adoptions, adjudicatedIds, passed)
      // Denominator + numerators, best-effort, keyed to the generator phase.
      await applyHintCounterDeltas(deltas, adjudicatedIds, 'generator', log)

      log?.(
        'debug',
        `[auditor:generatorHintAdoption] testCase ${testCaseId}: ${deltas.adopted.length} adopted, ` +
          `${deltas.effective.length} effective, ${deltas.failed.length} failed`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log?.('debug', `[auditor:generatorHintAdoption] unexpected failure for testCase ${testCaseId}`, String(msg))
    }
  }
}
