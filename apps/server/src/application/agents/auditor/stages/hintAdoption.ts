/**
 * Hint-adoption auditor.
 *
 * Fires immediately after `auditHealerBatch`, once per healed test —
 * the orchestrator runs it inside the same `agent:auditor`
 * heal-quality span block. By that point both the heal diff (pre/post
 * source) and the deterministic verification result are available,
 * which is exactly what the efficacy loop needs.
 *
 * For each healed test:
 *
 *   1. The set of hints injected into the healer's prompt for this
 *      heal is recovered from the `hintRetrievals` BI collection — the
 *      run already persisted `topkIds` / `ragIds` there at retrieval
 *      time, so no new plumbing threads through `HealAttempt`. Hint
 *      text is resolved from those ids via `hydrateHintsById`.
 *   2. The LLM judge receives the pre-heal source, the healed source,
 *      and the injected-hint list, and returns one `{ hintId, adopted,
 *      reason }` verdict per hint. It judges ADOPTION ONLY.
 *   3. Counters are written through the `hints` repository:
 *        - `adoptedCount`   — every hint the judge marked `adopted`.
 *        - `effectiveCount` — adopted AND the heal verification passed.
 *        - `failureCount`   — adopted AND it still failed.
 *      Effectiveness / failure are DERIVED here from the heal's
 *      deterministic `healedTestPassed` flag — never LLM-judged.
 *      (`injectedCount` is bumped elsewhere, at the `fetchHintsForAgent`
 *      retrieval seam.)
 *
 * Observe-only. This stage writes no `RunScore`-family row and posts
 * no Phoenix score — its sole persistent effect is the hint-counter
 * increments. Retrieval ranking and agent behavior are untouched
 * (slices 3-6 build on the counters this populates).
 *
 * Best-effort. Each healed test is judged in its own try/catch so one
 * judge failure doesn't poison the rest of the batch; the function is
 * designed never to throw, and the orchestrator wraps it anyway
 * (defense in depth).
 */
import type { TestRunRequest } from '@server/types/index.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import { parseAuditorEnabled } from '../config.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { runJudge } from '../judge.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import {
  buildHintAdoptionJudgeSystemPrompt,
  buildHintAdoptionJudgeUserPrompt,
  DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT,
  auditHintAdoptionSchema,
  type AuditHintAdoptionResult,
  type HintAdoptionVerdict,
  type InjectedHintForJudge,
} from './hintAdoption.prompt.js'
import { fetchAuditorPrompt } from '../promptFallback.js'
import { getHintRetrievalRepository, injectedHintIds } from '@server/infrastructure/bi/index.js'
import { hydrateHintsById } from '@server/domain/hints/retrieval/index.js'
import * as hintRepo from '@server/domain/hints/hintRepository.js'
import type { HintPhase } from '@server/domain/hints/efficacy.js'
import type { IHint } from '@server/db/models/Hint.js'

export type { AuditHintAdoptionResult }

// ── Pure logic — verdict grouping + counter derivation ────────────

/** The counter deltas one healed test contributes, after the judge
 * verdicts are reconciled against the injected-hint set and the
 * deterministic verification result. Counts, not ids — the stage
 * fans these out to per-hint repo writes; the shape exists so the
 * derivation is unit-testable as a pure function. */
export interface HintCounterDeltas {
  /** Hint ids the judge marked `adopted: true` (deduped, intersected
   * with the injected set). Each gets one `adoptedCount` bump. */
  adopted: string[]
  /** Adopted AND the heal verification passed. Each gets one
   * `effectiveCount` bump. Subset of `adopted`. */
  effective: string[]
  /** Adopted AND the heal verification still failed. Each gets one
   * `failureCount` bump. Subset of `adopted`; disjoint from
   * `effective`. */
  failed: string[]
}

/**
 * Reduce a judge's per-hint verdicts to the counter deltas for one
 * healed test. Pure — no IO, deterministic.
 *
 * Rules:
 *   - Only verdicts whose `hintId` is in `injectedIds` count. A
 *     hallucinated or stale id the judge invented is dropped — the
 *     injected set is authoritative.
 *   - A hint with multiple verdicts (the judge double-listed it)
 *     counts once: the first `adopted: true` wins; if none are true
 *     it's not adopted. Dedup is by id.
 *   - `effective` = adopted AND `healedTestPassed`. `failed` = adopted
 *     AND NOT `healedTestPassed`. The two are disjoint and partition
 *     `adopted`. Effectiveness is DERIVED from the verification result
 *     — the judge never sees pass/fail.
 *
 * Exported for unit testing — the stage test asserts the partition.
 */
export function deriveHintCounterDeltas(
  verdicts: HintAdoptionVerdict[],
  injectedIds: readonly string[],
  healedTestPassed: boolean,
): HintCounterDeltas {
  const injected = new Set(injectedIds)
  // Collapse to one adoption decision per id: true wins.
  const adoptedById = new Map<string, boolean>()
  for (const v of verdicts) {
    if (!injected.has(v.hintId)) continue
    const prior = adoptedById.get(v.hintId) ?? false
    adoptedById.set(v.hintId, prior || v.adopted)
  }
  const adopted: string[] = []
  for (const [id, isAdopted] of adoptedById) {
    if (isAdopted) adopted.push(id)
  }
  return {
    adopted,
    effective: healedTestPassed ? [...adopted] : [],
    failed: healedTestPassed ? [] : [...adopted],
  }
}

/** Map a hydrated `IHint` to the judge-prompt shape. The advice text
 * prefers `pattern` (the primary descriptive field) and falls back
 * through the other descriptive fields so a hint with an empty
 * `pattern` still carries content the judge can reason about.
 * Exported for reuse by the generator adoption stage. */
export function toInjectedHintForJudge(hint: IHint): InjectedHintForJudge {
  const advice =
    hint.pattern ||
    hint.antipattern ||
    [hint.element, hint.selector].filter(Boolean).join(' — ') ||
    '(no advice text)'
  return {
    hintId: hint._id,
    advice,
    ...(hint.category ? { category: hint.category } : {}),
  }
}

// ── Injected-hint recovery ────────────────────────────────────────

/**
 * Recover the set of hint ids injected into an agent's prompt for a
 * given test in a given run, for the given `phase` (default `healer`;
 * the generator adoption auditor passes `generator`).
 *
 * The `hintRetrievals` BI collection already records every retrieval
 * (`topkIds` for topk/dual mode, `ragIds` for rag mode — whichever set
 * was actually injected into the prompt). This reads those rows back
 * rather than threading the injected set through the agent's output.
 *
 * An agent may retrieve hints more than once for the same test (one
 * retrieval per heal attempt; the generator retrieves once per test).
 * We union every matching-phase row's injected set: a hint injected on
 * any attempt was injected for this test. Rows are matched on
 * `testCaseId`; rows whose `testCaseId` is null cannot be attributed to
 * a specific test and are skipped.
 *
 * Exported for unit testing + reuse by the generator stage.
 */
export function selectInjectedHintIds(
  rows: ReadonlyArray<{
    agentPhase: string
    testCaseId: string | null
    topkIds: string[]
    ragIds: string[]
  }>,
  testCaseId: string | null,
  phase: HintPhase = 'healer',
): string[] {
  if (!testCaseId) return []
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.agentPhase !== phase) continue
    if (row.testCaseId !== testCaseId) continue
    // Only the ids actually injected into the prompt count. In `dual`
    // mode the row also carries comparison-only `ragIds` the agent
    // never saw — `injectedHintIds` is the shared discriminator that
    // picks the injected ranking.
    for (const id of injectedHintIds(row)) ids.add(id)
  }
  return [...ids]
}

// ── Batch entry point ─────────────────────────────────────────────

/** One healed test the hint-adoption auditor processes. The
 * orchestrator assembles one per healed test — the same `HealAuditRecord`
 * set the healer-stage auditor consumes, plus the `testCaseId` needed
 * to recover the injected-hint set from `hintRetrievals`. */
export interface AuditableHintAdoption {
  /** Test name — for logging + the judge's user-prompt header. */
  testName: string
  /** TestCase id — the join key into `hintRetrievals`. When null the
   * injected set cannot be recovered and the heal is skipped. */
  testCaseId: string | null
  /** Pre-heal source — the test as it entered this run's healer. */
  originalSource: string
  /** The healer's final output for this test. */
  healedSource: string
  /** The deterministic re-execution result for this heal. Drives the
   * effective-vs-failed derivation; never shown to the judge. */
  healedTestPassed: boolean
}

export interface AuditHintAdoptionBatchOptions {
  /** Optional logger threaded through for per-heal diagnostics. */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void
  /** The run's `TokenTracker` as a usage sink — threaded
   * into the judge call so the hint-adoption audit's LLM spend lands in
   * `RunMetrics`. Omitted by test callers → judge spend unaccounted. */
  usageSink?: LlmUsageSink
  /** Structural subset of `TestRunRequest` — threaded to
   * `resolveAgentConfig('auditor', request)` so the judge reuses the
   * auditor's model + temperature (no separate knob). Optional
   * for test callers. */
  request?: {
    agentConfig?: TestRunRequest['agentConfig']
    aiInstructions?: string
    additionalInstructions?: string
    resumeMode?: boolean
  }
  /** Run org's effective per-agent model selection — threaded
   * to `resolveAgentConfig('auditor', request, orgAgentModels)` as the
   * `'org'` tier so the hint-adoption judge honors per-org/plan model
   * selection. Omitted by test callers → org tier skipped. */
  orgAgentModels?: IAgentModelDefaults
}

/**
 * Run the hint-adoption judge for a batch of healed tests and write
 * the derived efficacy counters.
 *
 * Short-circuits on `AUDITOR_ENABLED=false` before any LLM call.
 * Empty input → no-op. A healed test with no recoverable injected
 * hints is skipped (no hints were injected → nothing to adjudicate).
 *
 * Per-heal failures are logged but never propagated. Resolves on
 * completion with no return value — this stage is observe-only.
 */
export async function auditHintAdoptionBatch(
  ctx: { runId: string; workspaceId: string; orgId: string; applicationId?: string; variantId?: string },
  heals: AuditableHintAdoption[],
  options?: AuditHintAdoptionBatchOptions,
): Promise<void> {
  const log = options?.log
  if (!parseAuditorEnabled(process.env.AUDITOR_ENABLED)) {
    log?.('debug', '[auditor:hintAdoption] disabled (AUDITOR_ENABLED)')
    return
  }
  if (heals.length === 0) return

  // The injected-hint set for every heal comes from the run's
  // `hintRetrievals` rows — fetched once for the whole run, not
  // per-heal.
  let retrievalRows: Awaited<ReturnType<ReturnType<typeof getHintRetrievalRepository>['findForRun']>>
  try {
    retrievalRows = await getHintRetrievalRepository().findForRun(ctx.runId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log?.('debug', `[auditor:hintAdoption] could not load retrieval rows for run ${ctx.runId}`, String(msg))
    return
  }

  // Per-agent model + temperature resolution — the judge reuses the
  // auditor's config (no separate knob). 0.0 floor preserves the
  // deterministic-audit contract when the chain returns undefined.
  const auditorConfig = resolveAgentConfig('auditor', options?.request ?? {}, options?.orgAgentModels)
  const model = auditorConfig.model
  const temperature = auditorConfig.temperature ?? 0.0

  // Fetch the system prompt + stamp metadata on the active OTel span.
  const prompt = await fetchAuditorPrompt(
    buildHintAdoptionJudgeSystemPrompt,
    'auditor.hintAdoption.system',
    DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT,
    'hintAdoption',
    log,
  )
  const systemPrompt = prompt.body

  log?.('debug', `[auditor:hintAdoption] judging hint adoption for ${heals.length} heal(s) with ${model}`)

  for (const heal of heals) {
    try {
      const injectedIds = selectInjectedHintIds(retrievalRows, heal.testCaseId)
      if (injectedIds.length === 0) {
        log?.('debug', `[auditor:hintAdoption] no injected hints for "${heal.testName}" — skipping`)
        continue
      }

      // Resolve hint text from ids. A hint deactivated / superseded
      // since the run still resolves here (`hydrateHintsById` is an
      // id lookup, no `active` filter) — we want to credit the hint
      // that was actually injected.
      const injectedHints = await hydrateHintsById(injectedIds)
      if (injectedHints.length === 0) {
        log?.('debug', `[auditor:hintAdoption] injected hint ids for "${heal.testName}" no longer resolve — skipping`)
        continue
      }
      // The resolved, adjudicated set — both the adoption denominator
      // and the verdict reconciliation key are derived from this.
      const adjudicatedIds = injectedHints.map(h => h._id)

      const result = await runJudge<AuditHintAdoptionResult>(
        {
          systemPrompt,
          userPrompt: buildHintAdoptionJudgeUserPrompt({
            testName: heal.testName,
            originalSource: heal.originalSource,
            healedSource: heal.healedSource,
            injectedHints: injectedHints.map(toInjectedHintForJudge),
          }),
          schema: auditHintAdoptionSchema,
          // `kind: 'hint-adoption'` composes `agent:auditor:hint-adoption`
          // per the shared telemetry naming standard — sibling of the
          // healer's `heal-quality`.
          // Who pays: the organization whose run is being graded.
          billing: { orgId: ctx.orgId },
          ctx: { ...ctx, kind: 'hint-adoption' },
          model,
          temperature,
          usageSink: options?.usageSink,
        },
        log,
      )
      if (!result) continue

      // Derive the counter deltas — effectiveness comes from the heal's
      // deterministic verification result, not the LLM.
      const deltas = deriveHintCounterDeltas(
        result.adoptions,
        // Reconcile against the resolved hint set (not the raw id
        // list) so a verdict for an id that didn't hydrate is dropped.
        adjudicatedIds,
        heal.healedTestPassed,
      )

      // Write the denominator (each adjudicated injected hint counts
      // ONCE for this healed test, deduped) ALONGSIDE the numerators,
      // all best-effort in one batch — so a transient
      // denominator-write failure can't skip the adoption credit.
      await applyHintCounterDeltas(deltas, adjudicatedIds, 'healer', log)

      log?.(
        'debug',
        `[auditor:hintAdoption] "${heal.testName}": ${deltas.adopted.length} adopted, ` +
          `${deltas.effective.length} effective, ${deltas.failed.length} failed`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log?.('debug', `[auditor:hintAdoption] unexpected failure for heal "${heal.testName}"`, String(msg))
    }
  }
}

/**
 * Fan the derived deltas (plus the heal-injection denominator) out to
 * per-hint counter writes through the `hints` repository. Every write is
 * best-effort and INDEPENDENT — collected into one `allSettled` batch so
 * one failed `$inc` logs a warning and the rest still apply (a denominator
 * hiccup never costs the adoption credit). The auditor never imports the
 * `Hint` model directly; counter persistence is the repository's concern.
 * Exported for reuse by the generator adoption stage — `phase` selects
 * the counter set.
 */
export async function applyHintCounterDeltas(
  deltas: HintCounterDeltas,
  injectedIds: readonly string[],
  phase: HintPhase,
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void,
): Promise<void> {
  const writes: Array<Promise<void>> = []
  // Denominator: each adjudicated injected hint counts once for this
  // audited test (the set is already deduped by `selectInjectedHintIds`).
  if (injectedIds.length > 0) writes.push(hintRepo.recordPhaseInjected([...injectedIds], phase))
  for (const id of deltas.adopted) writes.push(hintRepo.recordPhaseAdoption(id, phase))
  for (const id of deltas.effective) writes.push(hintRepo.recordPhaseEffective(id, phase))
  for (const id of deltas.failed) writes.push(hintRepo.markHintFailure(id))
  const results = await Promise.allSettled(writes)
  for (const r of results) {
    if (r.status === 'rejected') {
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason)
      log?.('debug', `[auditor:hintAdoption] hint counter write failed`, String(msg))
    }
  }
}
