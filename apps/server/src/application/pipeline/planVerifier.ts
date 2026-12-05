/**
 * Plan verifier — centralizes verification authority for
 * agent-loop plans.
 *
 * # Why
 *
 * Both the healer and the generator publish a plan during their tool
 * loop via `update_plan`. The plan describes what the agent intends
 * to do (or has just done). But neither agent has end-to-end
 * verification authority in-loop: the healer edits files that
 * Playwright re-runs after the loop exits; the generator drives the
 * browser live via MCP but the assembled `.spec.ts` is exercised by
 * a separate Playwright run later. The earlier design tried to
 * paper over this by letting the generator self-claim `'verified'`
 * based on MCP observation and forcing the healer to use `'tried'`
 * instead — which directly contradicted the plan schema's terminal
 * validator (`complete = every item verified`) and caused the healer
 * to burn iterations on validation errors visible in Phoenix traces.
 *
 * The fix shape: split the plan into two artifacts, with this
 * verifier as the small pure transformer between them. Agents emit
 * an `AgentEmittedPlan` with vocabulary `{pending, tried, failed,
 * abandoned}`. This module rewrites each `tried` to `verified` or
 * `failed` based on the Playwright run that exercised the item's
 * test. The result is a `Plan` (canonical) that downstream
 * consumers — extractor, BI, future readers — can rely on for
 * grounded verification.
 *
 * # Contract
 *
 * `materializeCanonicalPlan({ testName, plan }, results)`:
 *
 *   - `testName` is the test the plan describes. Both HealAttempt and
 *     GeneratorAttempt are per-test, so every item in a single attempt's
 *     plan shares the same Playwright outcome.
 *   - `results` is the post-loop Playwright `TestResult[]` from the
 *     `progress.results` the orchestrator already maintains. The
 *     verifier finds the row whose `name === testName`.
 *   - Items in `tried` → `verified` if Playwright passed, `failed`
 *     otherwise. Items already in `failed` or `abandoned` stay as
 *     terminal failure/abandonment. A `pending` item is treated as
 *     `failed` (the agent left work undone — surface that as a failure
 *     rather than silently dropping it).
 *   - `mcpVerifiedDuringExploration` carries through unchanged so
 *     downstream hint-ranking can still weight MCP-corroborated items.
 *   - `outcomeNotes` are preserved when present; when a `tried` item
 *     had no notes (the schema allowed that for `tried`), the verifier
 *     synthesizes a one-line note from the verify outcome so the
 *     canonical schema's "every item carries notes" invariant holds.
 *   - `finalVerdict` is recomputed from the canonicalized item mix.
 *
 * # Failure modes
 *
 * - No Playwright result for `testName` (test never ran, name mismatch):
 *   throws `PlanVerifierError`. The orchestrator should catch and log;
 *   not having a verify result is a contract violation, not a domain
 *   condition.
 * - Schema validation fails on the canonical output: throws. This means
 *   the verifier's transformation logic is wrong — a real bug, not a
 *   recoverable condition.
 *
 * Pure function — no I/O, no side effects, no logging. Testable in
 * isolation; the test suite covers the seven cases the contract
 * implies (all-tried-pass, all-tried-fail, mixed, abandoned-preserved,
 * empty-plan, missing-result, mcp-flag-preserved).
 */
import {
  canonicalPlanSchema,
  type AgentEmittedPlan,
  type CanonicalItem,
  type Plan,
  type PlanFinalVerdict,
} from '@server/application/agents/plan.js'
import type { TestResult } from '@server/types/index.js'

export class PlanVerifierError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanVerifierError'
  }
}

export interface VerifyInput {
  /** The test the attempt was healing/generating. Both HealAttempt and
   * GeneratorAttempt are per-test, so every item in the plan shares
   * this outcome. */
  testName: string
  /** The plan the agent published via `update_plan` during the loop. */
  plan: AgentEmittedPlan
}

/** Materialize the canonical plan from the agent-emitted plan and the
 * post-loop Playwright run results. The single chokepoint where
 * verification authority is applied to plan items. */
export function materializeCanonicalPlan(
  input: VerifyInput,
  results: TestResult[],
): Plan {
  const result = results.find(r => r.name === input.testName)
  if (!result) {
    throw new PlanVerifierError(
      `materializeCanonicalPlan: no Playwright result for testName ${JSON.stringify(input.testName)}`,
    )
  }
  const testPassed = result.status === 'passed'

  const canonicalItems: CanonicalItem[] = input.plan.items.map(item => {
    if (item.status === 'failed' || item.status === 'abandoned') {
      // Already-terminal items carry through unchanged. The schema
      // already required outcomeNotes on these (agent-emitted
      // validator), so the canonical-schema "every item has notes"
      // invariant is satisfied without synthesis.
      return {
        id: item.id,
        category: item.category,
        hypothesis: item.hypothesis,
        approach: item.approach,
        outcomeNotes: item.outcomeNotes ?? '',
        status: item.status,
        ...(item.mcpVerifiedDuringExploration !== undefined
          ? { mcpVerifiedDuringExploration: item.mcpVerifiedDuringExploration }
          : {}),
      }
    }
    // `pending` items mean the agent left work undone. Treat as
    // `failed` and synthesize a note so the canonical artifact records
    // the agent's incompleteness rather than silently dropping the
    // item. `tried` items canonicalize against the Playwright outcome.
    const canonicalStatus = item.status === 'pending'
      ? 'failed' as const
      : (testPassed ? 'verified' as const : 'failed' as const)
    const synthesizedNote = item.outcomeNotes?.trim()
      ? item.outcomeNotes
      : (item.status === 'pending'
          ? 'Agent emitted finalVerdict without acting on this item.'
          : (testPassed
              ? `Test "${input.testName}" passed in the post-loop verify run.`
              : `Test "${input.testName}" failed in the post-loop verify run: ${result.error ?? 'no error captured'}`))
    return {
      id: item.id,
      category: item.category,
      hypothesis: item.hypothesis,
      approach: item.approach,
      outcomeNotes: synthesizedNote,
      status: canonicalStatus,
      ...(item.mcpVerifiedDuringExploration !== undefined
        ? { mcpVerifiedDuringExploration: item.mcpVerifiedDuringExploration }
        : {}),
    }
  })

  const recomputedVerdict = computeCanonicalVerdict(canonicalItems)

  const canonical: Plan = {
    summary: input.plan.summary,
    items: canonicalItems,
    ...(recomputedVerdict ? { finalVerdict: recomputedVerdict } : {}),
    ...(input.plan.residuals ? { residuals: input.plan.residuals } : {}),
  }

  const parsed = canonicalPlanSchema.safeParse(canonical)
  if (!parsed.success) {
    throw new PlanVerifierError(
      `materializeCanonicalPlan: produced an invalid canonical plan: ${parsed.error.message}`,
    )
  }
  return parsed.data
}

/** Derive the canonical finalVerdict from a canonicalized item mix.
 *
 *   complete  every item `verified`
 *   partial   ≥1 `verified` AND ≥1 `failed`/`abandoned`
 *   failed    no `verified` (all `failed`/`abandoned`)
 *
 * Returns undefined for the empty-items case — an empty plan has no
 * meaningful verdict and the agent-emitted plan probably wasn't a
 * terminal one. The schema permits an undefined finalVerdict.
 */
function computeCanonicalVerdict(items: CanonicalItem[]): PlanFinalVerdict | undefined {
  if (items.length === 0) return undefined
  const allVerified = items.every(i => i.status === 'verified')
  if (allVerified) return 'complete'
  const noneVerified = items.every(i => i.status !== 'verified')
  if (noneVerified) return 'failed'
  return 'partial'
}
