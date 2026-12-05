/**
 * `admitRun` — the single pre-flight admission gate every run-trigger
 * path funnels through.
 *
 * The enforcement design wires the plan-capacity guard "at the
 * lowest shared run-creation seam so manual, scheduled, CI-triggered
 * and replay runs are all covered." This module IS that seam. Every
 * way a run starts — the in-app `POST /api/runs`, the CI/replay
 * `POST /api/v1/runs`, the schedule dispatcher — calls `admitRun`
 * before it creates a `TestRun` row or invokes the orchestrator.
 *
 * Two checks live behind this one call, both admission-time:
 *
 *   1. **Plan capacity** (`requirePlanCapacity`) — is the org
 *      already at or over a tier limit (test-script cap / period
 *      cost ceiling / fair-use run allowance)? Throws a 402
 *      `PlanError`.
 *   2. **Per-org concurrency** (`checkConcurrencyCap`) — are
 *      there already `maxConcurrentRuns` runs in flight for the org?
 *      Relocated here from the v1 route so it covers EVERY trigger
 *      path, not just the CI endpoint it originally guarded. A trip
 *      throws a 429 `PlanError` carrying `Retry-After`.
 *
 * Both surface as a `PlanError` so a route handler has one error type
 * to catch and map to an HTTP status — `err.status` is the code,
 * `err.detail` carries the structured payload (offending dimension /
 * cap / observed usage / `retryAfterSeconds`).
 *
 * Why a route-callable function and not orchestrator-internal: the
 * three HTTP-fronted callers pre-create the `TestRun` row before they
 * invoke the orchestrator (so a poll-after-POST finds the row). The
 * design is explicit — "admission-rejections do not count" — so the gate
 * must run BEFORE the row is created. A defense-in-depth call also
 * sits inside `startTestRun` itself (so a future trigger path that
 * forgets to call `admitRun` is still covered) — see the orchestrator.
 *
 * Layering: `application/runs/` — admission control of a run is run
 * orchestration. It composes the entitlement port
 * (`application/entitlement`) and the concurrency gate (this same
 * module's sibling) plus a domain workspace lookup. No new module:
 * `concurrencyGate.ts` already lives here and `admitRun` is its natural
 * companion.
 */
import * as workspaceRepo from '@server/domain/workspaces/workspaceRepository.js'
import { checkConcurrencyCap } from './concurrencyGate.js'
import { entitlement, PlanError, type RunKind } from '@server/application/entitlement/index.js'

export { PlanError } from '@server/application/entitlement/index.js'
export type { RunKind } from '@server/application/entitlement/index.js'

/** Map a `TestRunRequest`'s shape to the billing `RunKind`.
 *
 * The orchestrator's own `isAiMode` rule is `!request.testCaseIds?.length`
 * — a run with no explicit `testCaseIds` is an AI planning/generation
 * run (authoring); a run with explicit `testCaseIds` is a replay of
 * existing scripts. This helper keeps the route layer and the
 * orchestrator agreeing on that classification from one place. */
export function runKindFromTestCaseIds(
  testCaseIds: readonly string[] | undefined,
): RunKind {
  return testCaseIds && testCaseIds.length > 0 ? 'replay' : 'authoring'
}

/** The outcome of admitting a run. Empty of refusal (that surfaces as a
 * thrown `PlanError`); carries only the flags the run executor must apply
 * to the admitted run.
 *
 *   - `billableLlmDisabled` — set when an EXHAUSTED org's REPLAY is
 *     admitted. Replay is free, so it isn't refused, but it
 *     must run with zero billable LLM. The executor stamps this on the
 *     run request; every LLM-capable replay branch (heal, auditor,
 *     residual-hint extractor, hint retrieval) then opts out. Always
 *     false for authoring (an exhausted authoring run is refused above,
 *     never reaching here) and when credit enforcement is dark. */
export interface RunAdmission {
  billableLlmDisabled: boolean
}

/** Admit (or reject) a run before it is created.
 *
 * Resolves the workspace's owning org, then runs the plan-capacity
 * guard followed by the per-org concurrency check. Returns a
 * `RunAdmission` when the run is admitted; throws a `PlanError` when a
 * limit is tripped:
 *
 *   - 402 — a plan-capacity dimension is at/over (see
 *     `requirePlanCapacity`), or the org is out of AI credits on an
 *     authoring run. `code` names the dimension.
 *   - 429 — the per-org concurrent-run cap is reached. `detail`
 *     carries `cap`, `running`, and `retryAfterSeconds`; the route
 *     should also set a `Retry-After` header from it.
 *
 * A workspace with no resolvable org (legacy data, or a workspace
 * mid-deletion) is admitted — defense-in-depth, not the primary
 * check; the run will fail on its own gates downstream. This mirrors
 * the existing `checkConcurrencyCap` fail-open behavior so the two
 * checks agree.
 *
 * @param workspaceId — the workspace the run targets.
 * @param runKind     — `'authoring'` or `'replay'` (see `RunKind`).
 */
export async function admitRun(
  workspaceId: string,
  runKind: RunKind,
): Promise<RunAdmission> {
  const ws = await workspaceRepo.getWorkspaceByIdActive(workspaceId)
  if (!ws?.orgId) {
    // No org to resolve a plan or a concurrency cap against. Admit —
    // the run's own downstream gates still apply. (A run whose
    // workspace has no org shouldn't happen any more.)
    return { billableLlmDisabled: false }
  }
  const orgId = ws.orgId

  // ── Billing state — throws PlanError(402) when past the
  // past-due grace window or unpaid. Checked BEFORE capacity: a billing
  // problem is the more actionable block (update payment vs upgrade plan),
  // and a read-only org shouldn't be told it's "over its plan limit".
  await entitlement().assertWritable(orgId)

  // ── Plan capacity — throws PlanError(402) when over. ──
  // Discriminated shape: runs go through `{ kind: 'run', runKind }`
  // and apps go through `{ kind: 'application-create' }` at their own
  // seam. One guard, one error shape, multiple call sites. For an
  // AUTHORING run this also runs the AI-credit gate and throws
  // `plan-ai-credits-exhausted` when the org is out of credits.
  await entitlement().requireCapacity(orgId, { kind: 'run', runKind })

  // ── Per-org concurrency (moved here from the v1 route). ──
  // The gate re-resolves the workspace → org internally; that second
  // lookup is cheap and keeps the gate independently callable /
  // independently tested. Re-throw its 429 result as a PlanError so
  // every trigger path catches one error type.
  const concurrency = await checkConcurrencyCap(workspaceId)
  if (!concurrency.ok) {
    throw new PlanError({
      status: 429,
      code: 'concurrent-run-cap-reached',
      message:
        `concurrent run cap reached for this org ` +
        `(${concurrency.running} of ${concurrency.cap} running)`,
      upgradeHint:
        'Wait for an in-flight run to finish, then retry.',
      detail: {
        cap: concurrency.cap,
        running: concurrency.running,
        retryAfterSeconds: concurrency.retryAfterSeconds,
      },
    })
  }

  // ── AI-credit replay suppression. An authoring run that
  // was out of credits already threw above, so we only reach here for a
  // replay (or an authoring run WITH credits). A replay of an exhausted
  // org is admitted — replay is free — but must run zero billable LLM,
  // so signal the executor to stamp `billableLlmDisabled` on the request.
  // `isAiCreditExhausted` is dark-launch-gated (false when CREDITS_ENABLED
  // is off) and never true for exempt / unbounded orgs.
  const billableLlmDisabled =
    runKind === 'replay' ? await entitlement().creditsExhausted(orgId) : false

  return { billableLlmDisabled }
}
