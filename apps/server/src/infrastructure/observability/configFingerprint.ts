/**
 * Config fingerprint — hash of the active LLM model + iteration config.
 *
 * Lives in `infrastructure/observability/` because the only consumer
 * is the orchestrator, which attaches it to the run trace metadata so
 * two runs that differ only in prompt/hint version (fingerprint
 * stable) can be cleanly compared, and runs with different model
 * setups can be filtered apart. Pure env-var reads — no vendor SDK
 * involved, no I/O. Lived in `langfuse.ts` for historical reasons
 * before it moved here.
 */
import { createHash } from 'crypto'
import { readSetting, DEFAULT_MODEL_NAMES } from '@server/infrastructure/llm/supplierSettings.js'

export interface ConfigFingerprint {
  serverCommitSha: string
  modelConfigHash: string
  modelConfig: Record<string, string | undefined>
}

/**
 * Snapshot the active global LLM model + temperature env vars +
 * iteration budgets and return a stable hash for them. Per-agent
 * overrides are NOT included so the hash stays stable across runs
 * that tweak one agent; per-agent overrides surface on `agent:*`
 * spans for direct comparison.
 *
 * `DEFAULT_MODEL` is canonical; `OPENAI_MODEL` is a legacy alias
 * preserved so fingerprints stay stable for deployments mid-migration.
 */
export function computeConfigFingerprint(): ConfigFingerprint {
  const modelConfig: Record<string, string | undefined> = {
    model: readSetting(DEFAULT_MODEL_NAMES),
    temperature: process.env.LLM_TEMPERATURE,
    maxGeneratorPerTestIterations: process.env.MAX_GENERATOR_PER_TEST_ITERATIONS,
    maxHealerPerAttemptIterations: process.env.MAX_HEALER_PER_ATTEMPT_ITERATIONS,
    maxPlannerPerTestIterations: process.env.MAX_PLANNER_PER_TEST_ITERATIONS,
    maxHealAttempts: process.env.MAX_HEAL_ATTEMPTS,
    workflowMode: process.env.WORKFLOW_MODE,
  }
  const modelConfigHash = createHash('sha256')
    .update(JSON.stringify(modelConfig))
    .digest('hex')
    .slice(0, 16)
  return {
    serverCommitSha: process.env.BUILD_GIT_SHA
      ? process.env.BUILD_GIT_SHA.slice(0, 12)
      : 'dev',
    modelConfigHash,
    modelConfig,
  }
}
