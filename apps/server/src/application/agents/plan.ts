/**
 * Plan-as-living-document for tool-loop agents.
 *
 * Both the healer and the generator run as iterative LLM loops. Their
 * reasoning trail used to be ephemeral — the model considers options,
 * tries one, observes the outcome, and the deliberation vanishes unless
 * it happens to surface in a `done` argument. This module defines a
 * structured artifact the agent can maintain across loop iterations to
 * record (a) what it thinks is happening, (b) what it intends to do
 * about it, (c) what actually happened on each attempt, and (d) where
 * it ended up.
 *
 * # Two schemas, one lifecycle
 *
 * The plan exists in two distinct shapes — the form agents are allowed
 * to emit during their loop, and the canonical form downstream consumers
 * (extractor, BI surfaces, future readers) consume after the post-loop
 * Playwright run ratifies what actually happened. Both shapes share the
 * same fields and the same downstream semantics; they differ only in
 * which item-status values are legal and what the terminal-state
 * validator demands.
 *
 *   - `agentEmittedPlanSchema` — items in `{pending, tried, failed,
 *     abandoned}`. NO `verified`. Both agents have the same vocabulary
 *     because neither has end-to-end verification authority in-loop:
 *     the healer edits files but Playwright re-runs them after `done`;
 *     the generator drives the browser live via MCP but the assembled
 *     `.spec.ts` is exercised by a separate Playwright run after the
 *     loop. Terminal-state validator: `complete` = every item `tried`;
 *     `partial` = ≥1 `tried` plus ≥1 `failed/abandoned`; `failed` = no
 *     `tried`. The generator preserves its MCP-during-exploration
 *     evidence on each item via `mcpVerifiedDuringExploration: true`
 *     — a quality-of-evidence signal carried through the verifier into
 *     the canonical artifact so downstream ranking can prefer
 *     MCP-corroborated items without conflating exploration verification
 *     with end-to-end verification.
 *
 *   - `canonicalPlanSchema` — items in `{verified, failed, abandoned}`.
 *     Terminal only — no `pending`/`tried`. Materialized by the
 *     `planVerifier` after the post-loop Playwright run. Terminal-state
 *     validator: `complete` = every item `verified`; `partial` = ≥1
 *     `verified` plus ≥1 `failed/abandoned`; `failed` = no `verified`.
 *     This is what `extractor.ts` reads when converting plan items into
 *     hints — `verified` items become positive hints, `failed` items
 *     become antipatterns. Verification authority lives in one place:
 *     the verifier, comparing agent intent against Playwright reality.
 *
 * The single `Plan` exported type aliases the canonical shape because
 * that's what every persistent downstream consumer reads. `AgentEmittedPlan`
 * is the transient shape that lives inside the agent loop until the
 * verifier transforms `HealAttempt.plan` / `GeneratorAttempt.plan`
 * in-place after the post-loop run.
 *
 * Categories align with `Hint.category` so plan items translate to
 * hints with no remapping in the extractor.
 *
 * This module defines the schemas only. The verifier transformer lives
 * in `application/pipeline/planVerifier.ts`. The tool that lets the
 * agent publish updates lives in `application/mcp/tools/updatePlan.ts`.
 */
import { z } from 'zod'
import { HINT_CATEGORIES } from '@server/application/mcp/tools/_shared/schemas.js'

/** Agent-emitted item statuses. NO `verified` — agents cannot claim
 * end-to-end verification in-loop; that's the verifier's job after
 * Playwright re-runs. */
export const agentEmittedItemStatusSchema = z.enum([
  'pending',
  'tried',
  'failed',
  'abandoned',
])
export type AgentEmittedItemStatus = z.infer<typeof agentEmittedItemStatusSchema>

/** Canonical item statuses — terminal-only. The verifier rewrites every
 * `tried` to `verified` or `failed` based on the Playwright run that
 * exercised the item's test, and recomputes `finalVerdict` from the
 * resulting mix. Downstream consumers (extractor, BI) read this. */
export const canonicalItemStatusSchema = z.enum([
  'verified',
  'failed',
  'abandoned',
])
export type CanonicalItemStatus = z.infer<typeof canonicalItemStatusSchema>

/** Plan-item category. Same vocabulary as `Hint.category` so the
 * extractor doesn't need to remap when converting a verified or failed
 * item into a positive or antipattern hint. Source of truth is
 * `_shared/schemas.HINT_CATEGORIES`. */
export const planItemCategorySchema = z.enum(HINT_CATEGORIES)
export type PlanItemCategory = z.infer<typeof planItemCategorySchema>

/** Top-level final state recorded on `done`. Vocabulary shared between
 * agent-emitted and canonical plans; only the item-status semantics
 * each verdict implies differ.
 *
 *   `complete` — agent-emitted: every item `tried`. Canonical: every
 *                item `verified`.
 *   `partial`  — agent-emitted: ≥1 `tried` plus ≥1 `failed/abandoned`.
 *                Canonical: ≥1 `verified` plus ≥1 `failed/abandoned`.
 *   `failed`   — agent-emitted: no `tried`. Canonical: no `verified`.
 *
 * The trichotomy is mutually exclusive by construction. (`complete`
 * does not include abandoned items.) */
export const planFinalVerdictSchema = z.enum(['complete', 'partial', 'failed'])
export type PlanFinalVerdict = z.infer<typeof planFinalVerdictSchema>

/* ── Shared item-shape fields (everything except status) ─────────────── */

const sharedItemFields = {
  /** Stable identifier within the plan. Free-form short string the
   * agent chooses (e.g., `selector-1`, `assertion-strength`). Used as
   * the join key when the same plan is re-published with updates. */
  id: z.string().min(1).describe('Stable identifier for this item within the plan'),
  category: planItemCategorySchema.describe('Category aligning with Hint.category'),
  hypothesis: z.string().describe(
    'What the agent thinks is happening (healer) or the specific ' +
      'locator / assertion / structural decision the generator is ' +
      'making for one test step (generator). Concrete enough that a ' +
      'reader could apply it: "getByText(\'Closed\') matches every ' +
      'status cell" not "search behavior is broken". One or two sentences.',
  ),
  approach: z.string().describe(
    'What the agent plans, has tried, or has verified — the specific ' +
      'edit, locator strategy, assertion shape, or exploration step. ' +
      'Reads correctly across all statuses.',
  ),
  outcomeNotes: z
    .string()
    .optional()
    .describe(
      'What actually happened when the agent acted — verifier output, ' +
        'observed page state, reason for abandonment. Required for ' +
        'terminal-status items (enforced by the plan-level refinement) ' +
        'because the extractor learns directly from this field.',
    ),
  /** Generator-only: the agent observed this action work during MCP
   * exploration (clicked the locator and saw the expected result, ran
   * the assertion and watched it pass). Carries through the verifier
   * unchanged into the canonical artifact so downstream hint-ranking
   * can prefer MCP-corroborated items. NOT a substitute for the
   * verifier's `verified` status — MCP-during-exploration is a
   * point-in-time observation; canonical `verified` is the post-loop
   * Playwright run agreeing. The two can disagree on flaky tests,
   * timing, or state-leakage, and when they do, the verifier wins.
   * Healer items never set this — the healer doesn't drive the
   * browser live. */
  mcpVerifiedDuringExploration: z
    .boolean()
    .optional()
    .describe(
      'Generator-only quality-of-evidence flag: true when the agent ' +
        'observed this action work during MCP exploration. Carried ' +
        'through the verifier unchanged. Not a verification claim — ' +
        'canonical status comes from the post-loop Playwright run.',
    ),
  /** Generator-only: this item's step hands a value on to the tests that
   * need this one (ADR 0041), named by the key of one of the test's
   * `handOn` fields. Nothing on the page shows a hand-on worked, so such an
   * item is exempt from "seen working"; the test that reads the value
   * proves it. A key that isn't one of the test's `handOn` fields is
   * refused (see `generatorAgentEmittedPlanSchemaFor`). */
  handsOn: z
    .string()
    .optional()
    .describe(
      'Generator-only: set on the item for a step that hands a value on with writeFixtureOutput, ' +
        "naming the key it hands on. Must be one of this test's handOn fields. Such an item " +
        'does not need to be seen working.',
    ),
  /** Generator-only: the test step this item is for, numbered from 1 as the
   * writer was given them. Set on every item not seen working, so the
   * person is told which step to change. Checked on the final report (see
   * `generatorAgentEmittedPlanSchemaFor`). */
  step: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Generator-only: the number of the test step this item is for, counting the steps you were given from 1. ' +
        'Required on the final report for every tried item with mcpVerifiedDuringExploration false.',
    ),
  /** Generator-only: on an item not seen working, one plain sentence on
   * what the app did instead. It is what the person reads beside the step,
   * so it says nothing of the writer's own work. `outcomeNotes` stays for
   * the log. */
  seenInApp: z
    .string()
    .optional()
    .describe(
      'Generator-only: on a tried item with mcpVerifiedDuringExploration false, one plain sentence on what ' +
        'the app did instead, for the person who wrote the test ("Preview only shows a thumbnail; the Open ' +
        'link opens the document"). Only what the app did: nothing about your own retries or repairs.',
    ),
} as const

/* ── Agent-emitted item + plan ──────────────────────────────────────── */

export const agentEmittedItemSchema = z.object({
  ...sharedItemFields,
  status: agentEmittedItemStatusSchema.describe(
    'Lifecycle status. `pending` until acted on; `tried` after action ' +
      'but before the post-loop Playwright run; `failed` for approaches ' +
      'the agent tried and replaced (e.g. selector resolved to zero ' +
      'elements during exploration); `abandoned` when the agent chooses ' +
      'not to pursue. `verified` is NOT available — verification is the ' +
      "verifier's job after the loop exits.",
  ),
})
export type AgentEmittedItem = z.infer<typeof agentEmittedItemSchema>

export const agentEmittedPlanSchema = z
  .object({
    summary: z.string().describe("One-line description of the plan's overall goal"),
    items: z
      .array(agentEmittedItemSchema)
      .describe('Plan items, in the order the agent intends to address them'),
    finalVerdict: planFinalVerdictSchema.optional().describe(
      'Final state of the plan. Set only on terminal updates. Verdict ' +
        'semantics for agent-emitted plans: `complete` = every item ' +
        'tried; `partial` = ≥1 tried plus ≥1 failed/abandoned; ' +
        '`failed` = no tried.',
    ),
    residuals: z
      .array(z.string())
      .optional()
      .describe(
        'Issues identified but not addressed in this plan. Candidates ' +
          'for human review or a future iteration.',
      ),
  })
  .refine(
    (plan) => new Set(plan.items.map(i => i.id)).size === plan.items.length,
    { message: 'Plan item ids must be unique' },
  )
  // Evidentiary discipline. `pending` and `tried` items legitimately
  // have no outcome to describe yet (action not applied / outcome not
  // observable until post-loop verify). `failed` and `abandoned` are
  // settled negative signal and must carry the reason — without notes
  // the extractor produces ungrounded antipatterns.
  .refine(
    (plan) => plan.items.every(
      i =>
        i.status === 'pending' ||
        i.status === 'tried' ||
        Boolean(i.outcomeNotes?.trim()),
    ),
    {
      message:
        'Items in status failed or abandoned must carry non-empty ' +
        'outcomeNotes — the extractor learns directly from this field.',
    },
  )
  // Terminal-state consistency for agent-emitted vocabulary:
  //   complete  every item is `tried`
  //   partial   ≥1 `tried` AND (≥1 `failed`/`abandoned`, OR ≥1 `tried`
  //             item the generator did not see working during exploration,
  //             `mcpVerifiedDuringExploration: false`). Without the second
  //             arm an honest "I wrote it but did not see it work" report
  //             was refused, and the generator resubmitted it as `complete`.
  //   failed    no `tried` (every item is `failed` or `abandoned`)
  // `pending` items contradict any terminal verdict — they mean the
  // agent left work undone. The verifier post-loop maps every `tried`
  // to `verified` or `failed` based on Playwright outcome and then
  // applies the canonical-shape validator below.
  .refine(
    (plan) => {
      if (!plan.finalVerdict) return true
      const hasPending = plan.items.some(i => i.status === 'pending')
      if (hasPending) return false
      const hasTried = plan.items.some(i => i.status === 'tried')
      const hasFailedOrAbandoned = plan.items.some(
        i => i.status === 'failed' || i.status === 'abandoned',
      )
      if (plan.finalVerdict === 'complete') {
        return plan.items.every(i => i.status === 'tried')
      }
      if (plan.finalVerdict === 'failed') {
        return !hasTried
      }
      // partial
      const hasUnseen = plan.items.some(i => i.status === 'tried' && i.mcpVerifiedDuringExploration === false)
      return hasTried && (hasFailedOrAbandoned || hasUnseen)
    },
    {
      message:
        'Terminal plan state is inconsistent for an agent-emitted plan: ' +
        'pending items contradict any final verdict, and the mix must ' +
        'match finalVerdict (complete = every item tried; ' +
        'partial = ≥1 tried plus ≥1 failed/abandoned or ≥1 tried item ' +
        'with mcpVerifiedDuringExploration false; ' +
        'failed = no tried items).',
    },
  )
export type AgentEmittedPlan = z.infer<typeof agentEmittedPlanSchema>

/** No `handOn` fields: what a test that hands nothing on is checked by. */
const NO_HAND_ON_KEYS: ReadonlySet<string> = new Set()

/** Whether an item hands on one of the test's `handOn` fields, which
 * exempts it from "seen working" (ADR 0041). */
function handsOnOwnField(item: Pick<AgentEmittedItem, 'handsOn'>, handOnKeys: ReadonlySet<string>): boolean {
  return typeof item.handsOn === 'string' && handOnKeys.has(item.handsOn)
}

/** The `tried` items the generator says it did not see working during
 * exploration. Their checks were written without being observed, so the
 * spec is not saved (see the generator's gate). An item that hands on one
 * of the test's `handOn` fields doesn't count: nothing on the page shows a
 * hand-on worked, and the test that reads the value proves it. */
export function itemsNotSeenWorking(plan: AgentEmittedPlan | undefined, handOnKeys: ReadonlySet<string> = NO_HAND_ON_KEYS): AgentEmittedItem[] {
  return (plan?.items ?? []).filter(i =>
    i.status === 'tried' && i.mcpVerifiedDuringExploration === false && !handsOnOwnField(i, handOnKeys))
}

/** The generator's own rules on top of the shared plan schema, for a test
 * with these `handOn` fields. The generator drives the browser, so on its
 * final report every `tried` item must say whether it was seen working: a
 * missing flag would let an unobserved check through the save gate
 * unnoticed. And `complete` cannot stand beside an item that was not seen
 * working. An item's `handsOn` must name one of the test's `handOn` fields,
 * since only those are exempt. On the final report, an item not seen
 * working names its step, one of the test's `stepCount` steps when that is
 * known. The healer has no browser and never sets the flag, so it keeps
 * the shared schema. */
export function generatorAgentEmittedPlanSchemaFor(handOnKeys: ReadonlySet<string>, stepCount?: number) {
  return agentEmittedPlanSchema.superRefine((plan, ctx) => {
    if (stepCount !== undefined) {
      const outside = plan.items.filter(i => i.step !== undefined && i.step > stepCount)
      if (outside.length > 0) {
        ctx.addIssue({
          code: 'custom',
          message:
            `step must be one of this test's steps, 1 to ${stepCount}. Wrong on: ` +
            `${outside.map(i => `${i.id} (${i.step})`).join(', ')}.`,
        })
      }
    }
    const wrongHandsOn = plan.items.filter(i => typeof i.handsOn === 'string' && !handOnKeys.has(i.handsOn))
    if (wrongHandsOn.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message:
          `handsOn must name one of this test's handOn fields` +
          (handOnKeys.size > 0 ? ` (${[...handOnKeys].join(', ')})` : ', and this test has none') +
          `. Wrong on: ${wrongHandsOn.map(i => `${i.id} (${i.handsOn})`).join(', ')}.`,
      })
    }
    if (!plan.finalVerdict) return
    const unflagged = plan.items.filter(
      i => i.status === 'tried' && typeof i.mcpVerifiedDuringExploration !== 'boolean',
    )
    if (unflagged.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message:
          `On the final report, every tried item needs mcpVerifiedDuringExploration: ` +
          `true if you saw it work in the browser, false if you did not. Missing on: ` +
          `${unflagged.map(i => i.id).join(', ')}.`,
      })
    }
    const unseen = itemsNotSeenWorking(plan, handOnKeys)
    const noStep = stepCount ? unseen.filter(i => i.step === undefined) : []
    if (noStep.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message:
          `On the final report, every tried item with mcpVerifiedDuringExploration false needs step: ` +
          `the number of the test step it is for, from 1. Missing on: ${noStep.map(i => i.id).join(', ')}.`,
      })
    }
    if (plan.finalVerdict === 'complete' && unseen.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message:
          `complete is not allowed when a tried item has mcpVerifiedDuringExploration ` +
          `false (${unseen.map(i => i.id).join(', ')}). Report partial and keep ` +
          `outcomeNotes saying what you could not see.`,
      })
    }
  })
}

/** The generator's rules for a test that hands nothing on. */
export const generatorAgentEmittedPlanSchema = generatorAgentEmittedPlanSchemaFor(NO_HAND_ON_KEYS)

/** The items flagged as not seen working in an `update_plan` call that
 * was refused. Read leniently, without the schema: a refused report still
 * says what the writer could not see, and the save gate must not fall
 * back to an earlier report that never said it. Ignores anything that is
 * not a `tried` item with `mcpVerifiedDuringExploration: false`, and an
 * item handing on one of the test's `handOn` fields. */
export function itemsNotSeenWorkingInRawCall(args: Record<string, unknown>, handOnKeys: ReadonlySet<string> = NO_HAND_ON_KEYS): AgentEmittedItem[] {
  const items = (args.plan as { items?: unknown } | undefined)?.items
  if (!Array.isArray(items)) return []
  return items.filter((i): i is AgentEmittedItem =>
    typeof i === 'object' && i !== null
    && (i as AgentEmittedItem).status === 'tried'
    && (i as AgentEmittedItem).mcpVerifiedDuringExploration === false
    && typeof (i as AgentEmittedItem).hypothesis === 'string'
    && !handsOnOwnField(i as AgentEmittedItem, handOnKeys))
}

/* ── Canonical item + plan ──────────────────────────────────────────── */

export const canonicalItemSchema = z.object({
  ...sharedItemFields,
  status: canonicalItemStatusSchema.describe(
    'Terminal-only status as ratified by the verifier. `verified` ' +
      "means Playwright ran the item's test post-loop and it passed; " +
      '`failed` means it ran and failed; `abandoned` means the agent ' +
      'chose not to pursue and the verifier preserved that.',
  ),
})
export type CanonicalItem = z.infer<typeof canonicalItemSchema>

export const canonicalPlanSchema = z
  .object({
    summary: z.string().describe("One-line description of the plan's overall goal"),
    items: z
      .array(canonicalItemSchema)
      .describe('Canonicalized plan items — terminal status only'),
    finalVerdict: planFinalVerdictSchema.optional().describe(
      'Final state of the plan as canonicalized by the verifier.',
    ),
    residuals: z.array(z.string()).optional(),
  })
  .refine(
    (plan) => new Set(plan.items.map(i => i.id)).size === plan.items.length,
    { message: 'Plan item ids must be unique' },
  )
  // Every canonical item is terminal, so every item must carry
  // outcomeNotes. (Looser-than-agent statuses got fewer exceptions.)
  .refine(
    (plan) => plan.items.every(i => Boolean(i.outcomeNotes?.trim())),
    {
      message:
        'Canonical plan items must all carry non-empty outcomeNotes — ' +
        'every item is in a terminal status and the extractor learns ' +
        'directly from this field.',
    },
  )
  // Terminal-state consistency for canonical vocabulary:
  //   complete  every item `verified`
  //   partial   ≥1 `verified` AND ≥1 `failed`/`abandoned`
  //   failed    no `verified`
  .refine(
    (plan) => {
      if (!plan.finalVerdict) return true
      const hasVerified = plan.items.some(i => i.status === 'verified')
      const hasFailedOrAbandoned = plan.items.some(
        i => i.status === 'failed' || i.status === 'abandoned',
      )
      if (plan.finalVerdict === 'complete') {
        return plan.items.every(i => i.status === 'verified')
      }
      if (plan.finalVerdict === 'failed') {
        return !hasVerified
      }
      return hasVerified && hasFailedOrAbandoned
    },
    {
      message:
        'Canonical plan terminal state is inconsistent: complete = ' +
        'every item verified; partial = ≥1 verified plus ≥1 ' +
        'failed/abandoned; failed = no verified items.',
    },
  )

/** Canonical plan — what downstream consumers (extractor, BI) read.
 * Exported as `Plan` so the type-name-stable downstream imports keep
 * working unchanged; only the underlying shape's status-vocabulary is
 * now narrower (`{verified, failed, abandoned}`). */
export type Plan = z.infer<typeof canonicalPlanSchema>

/* ── update_plan tool capture (handles the agent-emitted shape) ─────── */

/** Result of handling a single `update_plan` tool call. The handler
 * is shared between the healer and the generator — both register the
 * same tool on the AgentRunner's `additionalTools` and dispatch through
 * the same shape. Returns `{ ok: true, plan }` on a valid call (the
 * caller's closure stores the agent-emitted plan and surfaces the ack
 * to the LLM) and `{ ok: false, ack }` when zod validation fails (the
 * caller surfaces the ack back so the LLM can self-correct without
 * tearing down the runner loop). */
export type UpdatePlanCaptureResult =
  | { ok: true; plan: AgentEmittedPlan; ack: string }
  | { ok: false; ack: string }

/**
 * Parse and ack an incoming `update_plan` tool call. Extracted from
 * the inline `additionalToolHandler` body of both the healer and
 * generator so the validation + ack path is testable in isolation
 * without booting an `AgentRunner`. Callers receive `{ ok: true, plan,
 * ack }` on success (stash `plan` in their closure, return `ack` to
 * the LLM) or `{ ok: false, ack }` on validation failure (just return
 * `ack` — surfacing the schema error lets the agent retry on the next
 * iteration). The handler never throws.
 */
export function captureUpdatePlanCall(
  args: Record<string, unknown>,
  schema: {
    safeParse: (a: unknown) =>
      | { success: true; data: { plan: AgentEmittedPlan } }
      | { success: false; error: { message: string } }
  },
): UpdatePlanCaptureResult {
  const parsed = schema.safeParse(args)
  if (!parsed.success) {
    return {
      ok: false,
      ack: `Error: update_plan args failed schema validation: ${parsed.error.message}`,
    }
  }
  const plan = parsed.data.plan
  return {
    ok: true,
    plan,
    ack:
      `Plan captured. ${plan.items.length} item(s); ` +
      `${plan.finalVerdict ? `finalVerdict=${plan.finalVerdict}` : 'mid-loop'}.`,
  }
}
