/**
 * Pipeline quality auditor — public surface.
 *
 * The auditor measures pipeline output quality on every run by running
 * LLM judges against agent artifacts (generator-stage TestScripts in
 * Phase 1; planner / healer / analyzer artifacts in Phase 2). Scores
 * land on the run's observability backend as span annotations via
 * `provider.recordScore(...)` (Phoenix; the older Langfuse dashboard
 * JSON was retired with the platform swap). Dashboard rendering of
 * distributions, anti-pattern frequency, drift over time, and
 * per-trace comparison is the BI workstream's job (Mongo-backed in-app
 * charts).
 *
 * Lifecycle: best-effort, never blocking. The orchestrator awaits
 * `auditGeneratorBatch` inside its existing await chain (synchronous
 * with the phase boundary, not spawn-and-forget) so OTel trace context
 * propagates to the auditor's LLM call. The function is designed never
 * to throw; the orchestrator still wraps it in try/catch (defense in
 * depth).
 *
 * Configuration:
 *   - AUDITOR_ENABLED (default `true`) — see `config.ts`.
 *   - AUDITOR_MODEL / AUDITOR_TEMPERATURE — resolved via the shared
 *     `application/agents/resolveAgentConfig.ts` chain (per-run
 *     override → per-agent env → DEFAULT_MODEL/LLM_TEMPERATURE
 *     fallback). The auditor still applies its own 0.0 floor when the
 *     chain returns `undefined` temperature, preserving the
 *     deterministic-audit contract.
 *
 * `auditPlannerBatch`, `auditHealerBatch`, and the other stages are
 * sibling exports here, each reusing `runJudge` + `postScores` from
 * `judge.ts`.
 */
export {
  auditGeneratorBatch,
  auditSchema,
  auditTestSchema,
  flattenResultToDimensions,
  type AuditResult,
  type AuditTestResult,
  type AuditableScript,
  type AuditGeneratorBatchOptions,
} from './stages/generator.js'

export {
  buildGeneratorJudgeSystemPrompt,
  buildGeneratorJudgeUserPrompt,
  DEFAULT_AUDITOR_GENERATOR_SYSTEM_PROMPT,
  testPositionIn,
  type ComposedPrompt,
} from './stages/generator.prompt.js'

export {
  auditPlannerBatch,
  selectPlannerAuditContext,
  computePqi,
  faultCheckSaysNoneCatches,
  flattenResultToDimensions as flattenPlannerResultToDimensions,
  PQI_WEIGHTS,
  AUDITOR_PLANNER_SCHEMA_VERSION,
  type AuditPlannerBatchInput,
  type AuditPlannerBatchOptions,
  type AuditPlannerResult,
  type AuditPlannerTestResult,
} from './stages/planner.js'

export {
  buildPlannerJudgeSystemPrompt,
  buildPlannerJudgeUserPrompt,
  DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT,
  auditPlannerSchema,
  type PlannerJudgeUserPromptInput,
} from './stages/planner.prompt.js'

export {
  scanPlannerPlan,
  WEAK_EXPECT_PATTERNS,
  type PlannerPreScanInput,
  type PlannerPreScanResult,
} from './stages/planner.preScan.js'

export {
  auditHealerBatch,
  applyHealerCaps,
  healerCapReasons,
  planCheckMissReason,
  type HealerCapReasons,
  computeHqi,
  withConformanceEvidence,
  flattenResultToDimensions as flattenHealerResultToDimensions,
  HQI_WEIGHTS,
  AUDITOR_HEALER_SCHEMA_VERSION,
  type AuditableHeal,
  type AuditHealerBatchOptions,
  type AuditHealerResult,
  type CappedHealerScores,
} from './stages/healer.js'

export {
  buildHealerJudgeSystemPrompt,
  buildHealerJudgeUserPrompt,
  DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT,
  auditHealerSchema,
  type HealerJudgeUserPromptInput,
} from './stages/healer.prompt.js'

export {
  scanHealDelta,
  scanOracleConformance,
  KIND_TO_MATCHERS,
  type HealerPreScanInput,
} from './stages/healer.preScan.js'

export {
  auditHintAdoptionBatch,
  deriveHintCounterDeltas,
  selectInjectedHintIds,
  type AuditableHintAdoption,
  type AuditHintAdoptionBatchOptions,
  type AuditHintAdoptionResult,
  type HintCounterDeltas,
} from './stages/hintAdoption.js'

export {
  buildHintAdoptionJudgeSystemPrompt,
  buildHintAdoptionJudgeUserPrompt,
  DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT,
  auditHintAdoptionSchema,
  type HintAdoptionJudgeUserPromptInput,
  type HintAdoptionVerdict,
  type InjectedHintForJudge,
} from './stages/hintAdoption.prompt.js'

export {
  auditGeneratorHintAdoptionBatch,
  type AuditGeneratorHintAdoptionOptions,
} from './stages/generatorHintAdoption.js'

export {
  buildGeneratorHintAdoptionJudgeSystemPrompt,
  buildGeneratorHintAdoptionJudgeUserPrompt,
  DEFAULT_AUDITOR_GENERATOR_HINT_ADOPTION_SYSTEM_PROMPT,
  auditGeneratorHintAdoptionSchema,
  type GeneratorHintAdoptionJudgeUserPromptInput,
} from './stages/generatorHintAdoption.prompt.js'

export {
  runJudge,
  postScores,
  AUDITOR_TOOL_NAME,
  type AuditorScore,
  type RunJudgeRequest,
} from './judge.js'

export {
  parseAuditorEnabled,
} from './config.js'

export {
  fetchScoresForRun,
  buildResponseFromScores,
  normalizeDimensionValue,
  type RunScoresResponse,
  type ScoreEntry,
  type RunScoresSummary,
  type QualityDimension,
} from './scoresService.js'
