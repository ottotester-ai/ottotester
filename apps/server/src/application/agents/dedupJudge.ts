/**
 * Dedup judge — the third one-shot structured judge, built on the
 * shared, now-parameterized `runJudge<T>` (rule-of-three extraction; the
 * other two are the auditor's `runJudge` and `hintSpec`'s
 * `judgeHintActionability`).
 *
 * Lives in `application/`, NOT `domain/`: CLAUDE.md rule 2 forbids
 * `domain/` importing `infrastructure/`, and the LLM call sits behind
 * `infrastructure/llm`. The planner (already `application/`) builds this
 * adjudicator and injects it into `partitionBySemanticSimilarity` as a
 * port, so the dedup domain module stays infrastructure-free.
 *
 * Spend attributes to a DISTINCT `agent:dedupJudge` label (not merged into
 * the planner) — `canonicalAgentName` keeps the first segment after
 * `agent:`, and `dedupJudge` is registered in `RUN_AGENTS`.
 */
import { z } from 'zod'
import { runJudge } from '@server/application/agents/auditor/judge.js'
import { buildDedupJudgeSystemPrompt } from '@server/application/agents/prompts/dedupJudge.prompt.js'
import type { DedupAdjudicator, DedupVerdict } from '@server/domain/testCases/semanticDedup.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { CallBilling } from '@server/infrastructure/llm/index.js'
import { quoteOutsideText } from '@server/application/agents/prompts/untrustedText.js'

/** Forced-tool name for the dedup judge — distinct from the auditor's
 * `submitAudit` so the two judges never collide when reading tool args. */
export const DEDUP_JUDGE_TOOL_NAME = 'submitDedupVerdict'

/** AI-SDK telemetry + cost-attribution label. `canonicalAgentName` maps
 * this to the `dedupJudge` agent (registered in `RUN_AGENTS`). */
export const DEDUP_JUDGE_AGENT_LABEL = 'agent:dedupJudge'

/** Structured verdict the model must return. `reason` is required so
 * every suppression carries an operator-readable rationale for the
 * audit record. */
const dedupVerdictSchema = z.object({
  verdict: z.enum(['same', 'different', 'uncertain']),
  reason: z.string().min(1),
})

export interface DedupJudgeDeps {
  /** `provider:model` spec. The Deduper is a first-class assignable agent:
   * the planner resolves `dedupJudge`'s config and passes it here.
   * When no dedup-specific model is set it defaults to inheriting the planner's
   * own model, so a run with nothing configured behaves exactly as before. */
  model: string
  /** Sampling temperature. Defaults to 0 (deterministic verdict) when unset —
   * a dedup verdict must be reproducible, so it never inherits the planner's or
   * the global temperature; only a dedup-specific tier overrides it. */
  temperature?: number
  /** The run's usage sink, so the judge's LLM spend lands in `RunMetrics`
   * under the `dedupJudge` agent. */
  usageSink?: LlmUsageSink
  /** Run id → Langfuse/OTel trace id, so the judge generation nests under
   * the run trace. */
  traceId: string
  /** Who pays: the organization the run or proposal belongs to. */
  billing: CallBilling
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
}

/** Build the injectable adjudicator the planner passes into
 * `partitionBySemanticSimilarity`. Returns `null` on any judge failure —
 * `runJudge` already degrades errors, timeouts and answers with nothing
 * usable in them to `null`, and the dedup caller keeps the case (fail-open). */
export function buildDedupAdjudicator(deps: DedupJudgeDeps): DedupAdjudicator {
  return async ({ newCase, existingName, score }) => {
    const active = await buildDedupJudgeSystemPrompt()
    const userPrompt = renderDedupJudgeUserPrompt({ newCase, existingName, score })
    const verdict = await runJudge<DedupVerdict>(
      {
        systemPrompt: active.body,
        userPrompt,
        schema: dedupVerdictSchema,
        billing: deps.billing,
        ctx: { runId: deps.traceId, kind: 'dedup' },
        model: deps.model,
        temperature: deps.temperature ?? 0,
        usageSink: deps.usageSink,
        toolName: DEDUP_JUDGE_TOOL_NAME,
        agentLabel: DEDUP_JUDGE_AGENT_LABEL,
      },
      deps.log,
    )
    return verdict
  }
}

/** Render the pair for the judge. The NEW test carries name + description;
 * the EXISTING match carries only its name (that's what the dedup corpus
 * holds — and the original blind eval was on names alone and still scored 6/6,
 * so this is the conservative baseline, not a gap). Pure. */
export function renderDedupJudgeUserPrompt(input: {
  newCase: { name: string; description?: string }
  existingName: string
  score: number
}): string {
  const desc = input.newCase.description?.trim()
  // Test names and descriptions can come from a document's words: outside
  // text, quoted in the format the shared rule names.
  return `A new test was flagged as a possible duplicate of an existing test (similarity ${input.score.toFixed(2)}). Decide whether they cover the same behaviour.

NEW test:
${quoteOutsideText('new test', `- name: ${input.newCase.name}${desc ? `\n- description: ${desc}` : ''}`)}

EXISTING test:
${quoteOutsideText('existing test', `- name: ${input.existingName}`)}

Return your verdict. Remember: only "same" drops the new test, so when in doubt keep it ("different" or "uncertain").`
}
