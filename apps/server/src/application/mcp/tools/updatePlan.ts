/**
 * `update_plan` tool — shared by the healer and the generator.
 *
 * Agents call this between actions (after diagnosis, after each
 * `edit_test_file` / `generator_write_test`, and on `done` with the
 * final state) to publish the current full plan. The harness captures
 * the latest published version; intermediate revisions stay in the
 * tool-call history for observability but aren't load-bearing for
 * downstream extraction.
 *
 * Full-rewrite semantics. Each call takes the *complete current plan*
 * as `plan`, not a patch. The plan is small (typically 1–5 items),
 * so the cost is modest and the model only has to think about one
 * coherent artifact rather than a stream of incremental updates that
 * it might forget to emit.
 *
 * The healer and the generator register it on their `AgentRunner`,
 * capture each call in their tool handler, and save the plan with the
 * attempt.
 *
 * Both AI-SDK shape (`updatePlanTool`) and legacy ChatCompletionTool
 * factory (`getUpdatePlanTool()`) coexist because the agents that use
 * this run through `AgentRunner`, which still takes tools in the
 * ChatCompletionTool shape.
 */
import { tool } from 'ai'
import { z } from 'zod'

import { agentEmittedPlanSchema, generatorAgentEmittedPlanSchema, generatorAgentEmittedPlanSchemaFor, type AgentEmittedPlan, type Plan } from '@server/application/agents/plan.js'
import { HINT_CATEGORIES } from './_shared/schemas.js'

const UPDATE_PLAN_DESCRIPTION =
  'Publish the current plan. Call this when you start (after initial ' +
  'diagnosis), after each action you take that changes the plan state ' +
  '(e.g. after an edit applied or failed during exploration), and a ' +
  'final time before `done` with `finalVerdict` set. Each call must ' +
  'pass the COMPLETE current plan, not a patch — the latest call wins. ' +
  'Keep the plan small: if the failure has a single obvious root cause, ' +
  'a one-item plan is fine. Only enumerate multiple items when the ' +
  'situation actually has multiple distinct hypotheses or behaviours.'

// The input schema is agent-emitted: item statuses are
// `{pending, tried, failed, abandoned}` only. `verified` is reserved
// for the verifier's post-loop output. Generator items may carry
// `mcpVerifiedDuringExploration: true` to preserve their MCP-observed
// evidence as a quality signal that survives canonicalization.
export const updatePlanInputSchema = z.object({
  plan: agentEmittedPlanSchema.describe('The current full plan state.'),
})

export type UpdatePlanInput = z.infer<typeof updatePlanInputSchema>

/** The generator's parse of the same tool call, with its own rules on the
 * exploration flag (see `generatorAgentEmittedPlanSchema`). The tool the
 * model sees is the same; only the check on what it sends differs. */
export const generatorUpdatePlanInputSchema = z.object({
  plan: generatorAgentEmittedPlanSchema.describe('The current full plan state.'),
})

/** The same parse for a test with these `handOn` fields (ADR 0041) and
 * this many steps: an item's `handsOn` must name one of the fields, and
 * such an item is exempt from "seen working"; an item's `step` must be one
 * of the steps. */
export function generatorUpdatePlanInputSchemaFor(handOnKeys: ReadonlySet<string>, stepCount?: number) {
  return z.object({
    plan: generatorAgentEmittedPlanSchemaFor(handOnKeys, stepCount).describe('The current full plan state.'),
  })
}

/** AI SDK tool object. Used by call sites going through `callLlm`. */
export const updatePlanTool = tool({
  description: UPDATE_PLAN_DESCRIPTION,
  inputSchema: updatePlanInputSchema,
})

/** Back-compat factory: legacy OpenAI `ChatCompletionTool` shape for
 * agents that still run through `AgentRunner` on
 * `chat.completions.create`. Mirrors the JSON-schema rendering of the
 * other `done.*` tools so the legacy path sees the same constraints
 * the zod schema enforces. Delete once both consumers migrate to
 * `callLlm`. */
export function getUpdatePlanTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'update_plan',
      description: UPDATE_PLAN_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          plan: {
            type: 'object',
            description: 'The current full plan state.',
            properties: {
              summary: {
                type: 'string',
                description: "One-line description of the plan's overall goal",
              },
              items: {
                type: 'array',
                description:
                  'Plan items, in the order you intend to address them.',
                items: {
                  type: 'object',
                  properties: {
                    id: {
                      type: 'string',
                      minLength: 1,
                      description: 'Stable identifier within the plan',
                    },
                    category: {
                      type: 'string',
                      enum: [...HINT_CATEGORIES],
                      description: 'Category aligning with Hint.category',
                    },
                    hypothesis: {
                      type: 'string',
                      description:
                        'What is happening (healer) or the specific locator / assertion / structural decision being made for one test step (generator). Concrete enough to be applied without seeing the agent session.',
                    },
                    approach: {
                      type: 'string',
                      description:
                        'The specific edit, locator strategy, assertion shape, or exploration step. Reads correctly across all statuses.',
                    },
                    status: {
                      type: 'string',
                      enum: ['pending', 'tried', 'failed', 'abandoned'],
                      description:
                        'Lifecycle status. `pending` (not yet acted on), `tried` (action applied; awaiting post-loop verification), `failed` (approach attempted and replaced — e.g. selector resolved to zero elements during MCP exploration), `abandoned` (chose not to pursue). `verified` is reserved for the verifier post-loop and is NOT a value you can emit.',
                    },
                    outcomeNotes: {
                      type: 'string',
                      description:
                        'What actually happened — verifier output, observed state, abandonment reason. Required for failed/abandoned items.',
                    },
                    mcpVerifiedDuringExploration: {
                      type: 'boolean',
                      description:
                        'Generator-only quality-of-evidence flag: true when you observed this action work during MCP exploration (clicked the locator and saw the expected result, ran the assertion and watched it pass). Preserved through verification into the canonical artifact. Not a verification claim — canonical status comes from the post-loop Playwright run.',
                    },
                    handsOn: {
                      type: 'string',
                      description:
                        "Generator-only: set on the item for a step that hands a value on with writeFixtureOutput, naming the key it hands on. Must be one of this test's handOn fields. Such an item does not need to be seen working.",
                    },
                    step: {
                      type: 'integer',
                      minimum: 1,
                      description:
                        'Generator-only: the number of the test step this item is for, counting the steps you were given from 1. Required on the final report for every tried item with mcpVerifiedDuringExploration false.',
                    },
                    seenInApp: {
                      type: 'string',
                      description:
                        'Generator-only: on a tried item with mcpVerifiedDuringExploration false, one plain sentence on what the app did instead, for the person who wrote the test. Only what the app did: nothing about your own retries or repairs.',
                    },
                  },
                  required: ['id', 'category', 'hypothesis', 'approach', 'status'],
                },
              },
              finalVerdict: {
                type: 'string',
                enum: ['complete', 'partial', 'failed'],
                description:
                  'Set only on terminal updates. Omit on mid-loop updates.',
              },
              residuals: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Issues identified but not addressed. Candidates for human review.',
              },
            },
            required: ['summary', 'items'],
          },
        },
        required: ['plan'],
      },
    },
  }
}

export type { Plan, AgentEmittedPlan }
