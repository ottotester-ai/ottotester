/**
 * HintExtractor — stateless module that generalizes terminal test-
 * script artifacts into durable rules for future test-script
 * production.
 *
 * Scope (per ADR-0007):
 *   IN: failures (test scripts that ran and failed), heals (test
 *       scripts before/after healer modification), and future
 *       critic rejections of generated scripts.
 *   OUT: plan quality (planner critic), script quality
 *        pre-failure (generator critic), cross-run
 *        dimensions (auditor).
 *
 * The boundary matters: Critic evaluates ("is this good?"), Auditor
 * measures ("are we improving?"), HintExtractor generalizes ("what
 * rule does this teach us?"). Different outputs, different
 * consumers — do not collapse them.
 *
 * Stateless by design — runtime state (dedup set, pending queue)
 * lives in `HintRuntimeTracker` on `AgentContext`.
 *
 * Two public entry points, each shaped to its artifact:
 *   - `extractFromFailures(failures, context)` — runs the always-on
 *     pattern matcher first (heuristic, free), then routes the
 *     non-matched residue through the LLM. Returns a flat
 *     `HintCandidate[]` ready for `upsertHints`.
 *   - `extractFromHeals(heals, context)` — heal-side has no pattern
 *     catalog; the LLM sees every verified heal. Same return type.
 *
 * Both methods share a private `runExtractionLlmCall` that owns the
 * one LLM-call discipline (build prompt → `callLlm` with `done` tool
 * → parse args → `HintCandidate[]`). When future critic-rejection
 * extraction lands, it plugs in as a third method on top
 * of the same private core — no restructuring.
 */
import type { ToolSet } from 'ai'
import { trace } from '@opentelemetry/api'
import { callLlm } from '@server/infrastructure/llm/index.js'
import {
  analyzerDoneTool,
  deriveDescriptionFromStructured,
  type AnalyzerDoneInput,
  type AnalyzerHint,
} from '@server/application/mcp/tools/done.analyzer.js'
import { judgeHintActionability } from './hintSpec.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import {
  buildActionabilityJudgeSystemPrompt,
  buildAnalyzerSystemPrompt,
  buildAnalyzerUserPrompt,
  type ComposedPrompt,
} from '@server/application/agents/prompts/analyzer.js'
import {
  buildHealAnalysisSystemPrompt,
  buildHealAnalysisUserPrompt,
} from '@server/application/agents/prompts/healAnalysis.js'
import {
  buildGenerationPlanAnalysisSystemPrompt,
  buildGenerationPlanAnalysisUserPrompt,
} from '@server/application/agents/prompts/generationPlanAnalysis.js'
import { matchPattern } from './patternMatcher.js'
import type { HintCandidate } from './hintMatchers.js'
import type { HealAttempt } from '@server/application/agents/healer.js'
import type { GeneratorAttempt } from '@server/application/agents/generator.js'
import type { FailureItem } from './runtimeTracker.js'
import type { ResolvedAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { fetchHintsForAnalyzerContext } from './analyzerContext.js'
import { computeSiblings } from './siblingCorrelation.js'
import { resolveAnalyzerMaxHintsPerTest, trimCandidatesByTest } from './analyzerExtractionCap.js'

/** The "kind" of extraction the caller is doing — names the call
 * site, not the internal function chosen. Threads through to the AI
 * SDK telemetry label (`agent:extractor:<kind>`) so Langfuse dashboards
 * can group cost / latency by mid-run-vs-end-of-pipeline without
 * having to read which internal function (`extractFromFailures` vs
 * `extractFromHeals`) emitted the span.
 *
 * Today the unique values are:
 *   - `'gen-hints'` — mid-run extraction inside the generator phase
 *     loop. Drains the pending-failure queue as each test produces
 *     novel failures, so hints feed forward to the next test in the
 *     same run.
 *   - `'residual-hints'` — end-of-pipeline residual flush in the
 *     orchestrator. Drains whatever the mid-run loop didn't pick up
 *     and feeds the verified-heal batch through `extractFromHeals`.
 *
 * `'heal-hints'` is a documented placeholder for future mid-run
 * extraction inside the healing phase — no caller today. Keeping it
 * in the union surfaces the eventual call site at type-check time
 * rather than as a stringly-typed surprise. */
export type ExtractionKind = 'gen-hints' | 'residual-hints' | 'heal-hints'

/** Inputs the extractor needs about the run beyond the artifacts
 * themselves. These are stable per-run and the orchestrator passes
 * them in once at end of pipeline. */
export interface ExtractionContext {
  appName: string
  /** Who pays for the extractor's model calls: the run's organization.
   * Required, so a new call site cannot leave it out and have the calls
   * charged to the server instead. */
  orgId: string
  /** Variant scope for the analyzer-context retrieval.
   * Both call sites (mid-run inside `runGeneratorPhase`, end-of-
   * pipeline inside the orchestrator) have `variantId` locally — the
   * field is required so a future caller can't quietly degrade the
   * analyzer context by forgetting to thread it through. Used only by
   * `extractFromFailures` today; the heal-side and plan-side entry
   * points ignore it (they don't fetch existing-hint context). */
  variantId: string
  /** What this extraction is for — see `ExtractionKind`. Used as the
   * AI SDK telemetry label suffix (`agent:extractor:<kind>`) so call
   * sites are group-able in Langfuse without leaking the failure-vs-
   * heal internal function distinction into the label. */
  kind: ExtractionKind
  /** Resolved model + temperature for the extractor LLM call.
   * Callers obtain this by calling
   * `resolveAgentConfig('extractor', request)` and pass the result
   * through. Required (not optional) because the extractor is one of
   * the configurable agents and we want call sites to
   * surface as type errors if they forget to resolve. */
  config: ResolvedAgentConfig
  /** Application-context fields threaded into the system prompt. The
   * extractor's prompts are the same builders the failure-side and
   * heal-side analyzers used pre-refactor — wiring them through here
   * preserves prompt fidelity at the unified call site. */
  applicationContext?: {
    applicationDomain?: string
    applicationUsageContext?: string
  }
  /** User-authored Agent Prompt from `Variant.aiInstructions`.
   * When present, the analyzer rubric receives the wrapper block +
   * suppression directive so candidate hints contradicting user
   * intent get suppressed. */
  agentPromptText?: string
  /** Optional logger threaded through for per-call diagnostics. */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
  /** Optional Langfuse trace id — the pipeline run id by convention.
   * Threaded into the extractor's `callLlm` invocation so the
   * resulting generation nests under the run trace alongside the
   * agent phases. Omitted by callers outside a normal
   * pipeline run; the generation still lands in Langfuse, just
   * without parent association.
   *
   * No `parentObservationId` companion: parentage WITHIN a trace is
   * derived by langfuse-vercel from the OTel `parentSpanId` on the
   * AI SDK telemetry span, which inherits from the active OTel
   * context. Callers open their own `agent:extractor` OTel span and
   * run the extraction inside `otelContext.with(extractorCtx, ...)`
   * — that's what makes the extractor's LLM call nest under the
   * extractor span. */
  traceId?: string
  /** The run's `TokenTracker` as a usage sink — threaded
   * into the extractor's LLM calls (the hint extraction + the per-
   * candidate actionability judge) so the hints path's spend lands in
   * `RunMetrics`. Omitted by callers outside a run. */
  usageSink?: LlmUsageSink
  /** Whether the resolved extractor model accepts image input.
   * Resolved by the caller via `getModelCapabilities` and passed down —
   * the extractor is domain and can't read the capability catalog itself.
   * When `false`, failure screenshots are NOT sent (a skip is logged) and
   * the model gets a text-only prompt. `undefined` keeps the default
   * behavior (send screenshots) — only an explicit `false` suppresses, so
   * callers that haven't resolved capability are unchanged; both real
   * pipeline callers pass the resolved value. */
  imageInputSupported?: boolean
}

/** A `HintCandidate` paired with the source test it was extracted
 * from. The legacy `analyzer.ts` and `extractHintsFromHeals` paths
 * preserved per-test provenance by calling `upsertHints` once per
 * hint with `sourceTestName: hint.sourceTest`. The unified extractor
 * carries that pairing forward via this return type so callers can
 * group by `sourceTestName` and call `upsertHints` per group — the
 * provenance lands on the persisted `Hint` doc the same way it did
 * pre-refactor. `sourceTestName` is optional because pattern-matched
 * candidates don't always have a clean per-test attribution and the
 * heal-side LLM may emit candidates without a `sourceTest` field. */
export interface ExtractedCandidate {
  candidate: HintCandidate
  sourceTestName?: string
}

/**
 * Convert a failure-side or heal-side analyzer hint into a paired
 * `ExtractedCandidate`. The mapping mirrors the legacy paths in
 * `analyzer.ts` and `extractHintsFromHeals` so persisted shape
 * doesn't drift across the refactor; `sourceTest` lifts to the
 * paired wrapper instead of the candidate body so the upsert
 * call-site can route it to `UpsertHintsInput.sourceTestName`.
 *
 * Structured-fields bridge. When the analyzer emits the
 * structured shape with `insight` / `evidenceCitation` / etc., we
 * carry them through AND derive the legacy `pattern` field from
 * them via `deriveDescriptionFromStructured` so the persistence
 * layer (and the formatter, retriever lexical match, Hint Memory UI)
 * keep working unchanged. When the analyzer emits the older shape
 * (old prompt, operator-edited prompt, heal-side LLM with legacy
 * fields only), `insight` is absent and `pattern` falls back to the
 * loose `description` blob — the older behavior, unchanged.
 */
function toCandidate(hint: AnalyzerHint): ExtractedCandidate {
  const derivedDescription = deriveDescriptionFromStructured(hint)
  return {
    candidate: {
      category: (hint.category || 'assertion') as HintCandidate['category'],
      element: hint.element,
      selector: hint.selector,
      // `pattern` stays the lexical-search / formatter input. For
      // structured hints it's the derived `insight (+ antipattern)`
      // composition; for older ones it's the raw legacy description.
      pattern: derivedDescription || hint.description,
      // Keep the legacy `antipattern` field populated too — the
      // formatter renders an "(avoid: ...)" suffix from it, separate
      // from the derived `pattern`. New structured emissions: use
      // `antiPatternStructured`; legacy emissions: use `antipattern`.
      antipattern: hint.antiPatternStructured || hint.antipattern,
      // Structured fields — passed through to persistence as nullable
      // optional fields. Absent on older emissions.
      insight: hint.insight,
      evidenceCitation: hint.evidenceCitation,
      generalizabilityScope: hint.generalizabilityScope,
      antiPatternStructured: hint.antiPatternStructured,
    },
    sourceTestName: hint.sourceTest,
  }
}

/**
 * Convert a pattern-matched hint into a `HintCandidate`. Pattern
 * matches are heuristic; we don't have the analyzer's `element` /
 * `selector` distinction, so the pattern text and category go into
 * the `pattern` + `category` fields and `upsertHints` handles the
 * rest. The legacy `hintsManager.saveHintsToDb` mapping is preserved
 * here so `syntax` / `api` categories collapse into the narrower
 * persisted category enum without behavior change.
 */
/** The catalog's own category vocabulary, mapped to the hint
 * vocabulary. `syntax` used to land on `structure` and anything
 * unmapped fell back there too. That made the catalog's most
 * reliable rules — the hand-written ones about how `browser_run_code_unsafe`
 * behaves — indistinguishable from the generic advice `structure` had
 * filled up with, and it would have made them collateral damage the
 * moment `structure` was barred. `syntax` is now a category of its
 * own and there is no fallback: an unmapped value is a visible
 * failure, not a silent reclassification. */
const PATTERN_CATEGORY_MAP: Record<string, HintCandidate['category']> = {
  syntax: 'syntax',
  api: 'interaction',
  selector: 'selector',
  assertion: 'assertion',
  timing: 'timing',
  interaction: 'interaction',
  navigation: 'navigation',
}

/** Translate a catalog category, refusing to guess. An unmapped value
 * means someone added a rule to `patternMatcher.ts` with a category
 * the hint vocabulary does not have; failing loudly here is how they
 * find out, rather than the hint quietly turning into something it is
 * not. */
function mapPatternCategory(category: string): HintCandidate['category'] {
  const mapped = PATTERN_CATEGORY_MAP[category]
  if (!mapped) {
    throw new Error(
      `Pattern rule uses category "${category}", which is not a hint category. ` +
        `Add it to PATTERN_CATEGORY_MAP or use one of: ${Object.keys(PATTERN_CATEGORY_MAP).join(', ')}.`,
    )
  }
  return mapped
}

function patternToCandidate(
  match: NonNullable<ReturnType<typeof matchPattern>>,
  sourceTestName: string | undefined,
): ExtractedCandidate {
  return {
    candidate: {
      category: mapPatternCategory(match.category),
      pattern: match.text,
    },
    sourceTestName,
  }
}

/** Record prompt-version metadata on the currently-active OTel span
 * so a Phoenix trace viewer can answer "which prompt version produced
 * this output" by reading the trace — same loop-closure planner.ts
 * does on its `agentSpan`. The extractor's caller (orchestrator or
 * generator) opens an `agent:extractor` span and runs the extraction
 * inside `otelContext.with(extractorCtx, ...)`, so `getActiveSpan`
 * here returns that span. When called outside any active span (unit
 * tests with no observability provider initialized) this is a no-op
 * — `getActiveSpan` returns `undefined` and we silently skip.
 *
 * Recorded as a span **event** rather than a span attribute set: in
 * the orchestrator's residual-hints path, one `agent:extractor` span
 * wraps both `extractFromFailures` and `extractFromHeals`, and (once
 * heal-side migrates in a follow-up PR) both calls will record here.
 * A plain `setAttribute('prompt.name', ...)` would have the second
 * call silently overwrite the first, leaving misleading metadata for
 * trace → prompt-version joins. Events are append-only and naturally
 * carry an attribute bag per event, so each extractor call gets its
 * own record on the parent span. Planner's `agentSpan.setAttribute`
 * stays correct there because that span wraps exactly one prompt
 * call. (A review caught this overwrite hazard before the heal-side
 * migration could trigger it in production.) */
function recordPromptVersionOnActiveSpan(prompt: ComposedPrompt): void {
  const span = trace.getActiveSpan()
  if (!span) return
  const attrs: Record<string, string | number> = {
    'prompt.name': prompt.name,
    'prompt.version': prompt.version,
  }
  if (prompt.versionId) {
    attrs['prompt.version.id'] = prompt.versionId
  }
  span.addEvent('prompt', attrs)
}

/** Result of one extraction-LLM call. Carries the parsed candidates
 * AND the analyzer's reasoning string so callers can persist
 * the reasoning onto the run's `AgentExecution` row. Older
 * emissions (operator-edited prompts that drop the `reasoning` field)
 * produce `reasoning: undefined` — the AgentExecution row falls back
 * to `null` for that field, which is the documented schema state for
 * old runs. */
/** The extractor's model answered without its `done` call: no candidates
 * came of it, the same as a failed call. Fixed words only. */
export class ExtractorNoAnswerError extends Error {
  constructor() {
    super('The extractor model sent no usable answer.')
    this.name = 'ExtractorNoAnswerError'
  }
}

export interface ExtractionLlmResult {
  candidates: ExtractedCandidate[]
  reasoning?: string
  /** The error when the call failed: no candidates came of it. */
  failedWith?: unknown
}

/** Generic LLM-call core. Builds nothing itself — the caller hands
 * in a pre-built system + user prompt (with whatever
 * application-context / Agent Prompt threading the call site needs).
 * Routes through `callLlm` with the `done` tool forced, parses the
 * result, and returns an empty array on any failure (logged via the
 * supplied logger). The empty-on-failure contract matches the legacy
 * paths so a clean call returning zero hints stays a non-error.
 *
 * Returns the parsed candidates AND the analyzer's reasoning string.
 * Reasoning is `undefined` when the analyzer's emission didn't include
 * it (an older operator-edited prompt or LLM call failure). Reasoning
 * is NOT used inside the extractor — it lifts to the public entry
 * points which thread it
 * through to the caller for AgentExecution persistence. */
async function runExtractionLlmCall(args: {
  systemPrompt: string
  userPrompt: string
  /** Who pays: the run's organization, from `ExtractionContext.orgId`. */
  orgId: string
  /** Caller-supplied extraction kind, derived from `ExtractionContext.kind`
   * by the public entry points. Used to compose the AI SDK telemetry
   * label (`agent:extractor:<kind>`) so the failure-vs-heal internal
   * function distinction doesn't leak into the label — both functions
   * now share the same `kind` whenever called from the same call site. */
  kind: ExtractionKind
  /** Resolved model + temperature for the extractor. Threaded
   * through from `ExtractionContext.config`. */
  config: ResolvedAgentConfig
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
  traceId?: string
  /** Optional failure-screenshot attachments — when non-empty
   * the wrapper sends the user prompt as a multimodal `ModelMessage[]`
   * with the screenshots as `ImagePart`s. Empty / absent → bare
   * string prompt, the plain call shape. Only the failure-
   * extraction path produces these; heal-side and generation-plan
   * paths leave it undefined. */
  userImageAttachments?: Array<{ image: Buffer; mediaType?: string }>
  /** The run's usage sink — forwarded to `callLlm` so the
   * extractor's spend is accounted in `RunMetrics`. */
  usageSink?: LlmUsageSink
}): Promise<ExtractionLlmResult> {
  const agentLabel = `agent:extractor:${args.kind}`
  try {
    const llmResult = await callLlm<{ done: typeof analyzerDoneTool } & ToolSet>({
      billing: { orgId: args.orgId },
      model: args.config.model,
      ...(args.config.temperature !== undefined ? { temperature: args.config.temperature } : {}),
      systemPrompt: args.systemPrompt,
      userPrompt: args.userPrompt,
      ...(args.userImageAttachments && args.userImageAttachments.length > 0
        ? { userImageAttachments: args.userImageAttachments }
        : {}),
      tools: { done: analyzerDoneTool },
      toolChoice: { toolName: 'done' },
      agent: agentLabel,
      // So a supplier fix that acts on this call says so in the run log.
      ...(args.log ? { log: (message: string) => args.log!('debug', message) } : {}),
      // Attach the extractor's generation under the run trace.
      // Parentage WITHIN the trace (nesting under the caller's
      // `agent:extractor` span) is derived automatically from the
      // OTel `parentSpanId` on the AI SDK telemetry span, which
      // inherits from the active OTel context. Both call sites
      // (mid-run inside `runGeneratorPhase`'s loop, end-of-pipeline
      // inside the orchestrator) run this call inside
      // `otelContext.with(extractorCtx, ...)`, so langfuse-vercel
      // nests the generation under the extractor span without any
      // metadata threading.
      ...(args.traceId ? { traceId: args.traceId } : {}),
      // Persist the extractor's usage to the run's tracker.
      usageSink: args.usageSink,
    })

    const toolCall = llmResult.toolCalls[0]
    if (!toolCall || toolCall.toolName !== 'done') {
      // Handed back like a failed call, for the caller's fixed line.
      return { candidates: [], failedWith: new ExtractorNoAnswerError() }
    }

    const result = toolCall.args as AnalyzerDoneInput
    const hints: AnalyzerHint[] = result.hints || []
    return {
      candidates: hints.map(toCandidate),
      // Capture the analyzer's reasoning so the caller can
      // record it on the AgentExecution row. Optional in the schema
      // for back-compat — an operator-edited prompt that drops the
      // field will surface as `undefined` here.
      ...(result.reasoning ? { reasoning: result.reasoning } : {}),
    }
  } catch (err) {
    // Handed back, not logged: the caller says it in fixed words. The
    // supplier's own text never goes in the run log.
    return { candidates: [], failedWith: err }
  }
}

/**
 * Group extracted candidates by `sourceTestName` so callers can call
 * `upsertHints` once per group with the correct provenance. Returns
 * a `Map` keyed by `string | undefined` — the `undefined` bucket holds
 * candidates that have no per-test attribution (pattern-matched
 * residue without a queued `testName`, or LLM hints emitted without
 * `sourceTest`). Iteration order matches insertion order, so the
 * `undefined` bucket trails any named groups when one is present.
 */
export function groupBySourceTest(
  extracted: ExtractedCandidate[],
): Map<string | undefined, HintCandidate[]> {
  const groups = new Map<string | undefined, HintCandidate[]>()
  for (const item of extracted) {
    const existing = groups.get(item.sourceTestName)
    if (existing) {
      existing.push(item.candidate)
    } else {
      groups.set(item.sourceTestName, [item.candidate])
    }
  }
  return groups
}

/** Provenance fields the extractor knows about its own LLM call —
 * model + prompt metadata + reasoning + iteration count (1 when the
 * actionability gate didn't fire a retry; 2 when it did). Lifted to
 * the public return shape so callers can attach run-level scope and
 * call `recordAgentExecution` themselves — mirrors the
 * planner/generator/healer agent-returns-executionRecord pattern. */
export interface ExtractionExecutionRecord {
  /** Provider:model spec used for the extraction LLM call. */
  agentModel: string
  /** Sampling temperature explicitly set by the caller, or `null`
   * when none was specified (provider default applied). */
  temperature: number | null
  /** Active prompt name (e.g. `'analyzer.failure_extraction.system'`). */
  promptName: string
  /** Active prompt version number; 0 when the code-bundled fallback served. */
  promptVersion: number
  /** Active prompt version id (Mongo `_id`); null when the
   * code-bundled fallback served. */
  promptVersionId: string | null
  /** Iteration cap. The extractor's only iteration knob is the
   * actionability-gate retry, which is hard-bounded at 2 (one
   * extraction + at most one retry). Surfaces here as a constant so
   * the BI row mirrors the planner/generator/healer shape; if the
   * retry budget ever becomes operator-tunable, this becomes the
   * resolved value. */
  maxIterations: number
  /** Iterations consumed by the extractor — 1 for a clean pass, 2
   * when the actionability gate triggered a retry. */
  iterationsConsumed: number
  /** Analyzer's reasoning string, when emitted. */
  reasoning?: string
}

/** Hard cap on extractor iterations: one extraction + at most one
 * retry (the actionability gate). If this changes, update the cap
 * constant + add an env knob (mirror `MAX_<AGENT>_ITERATIONS`). */
export const EXTRACTOR_MAX_ITERATIONS = 2

/** Public return shape for the extractor's entry points. Carries
 * the candidates AND the execution record (model +
 * prompt metadata + reasoning) so callers can record the
 * `AgentExecution` row with run-level scope.
 *
 * Back-compat note: older callers consumed `ExtractedCandidate[]`
 * directly. The shape change is a deliberate ripple — every caller
 * is in this repo, the call sites are small, and threading reasoning
 * via a side-channel would be more invasive than this struct
 * return. */
export interface ExtractionResult {
  candidates: ExtractedCandidate[]
  /** Analyzer's reasoning string — convenience accessor;
   * mirrors `executionRecord.reasoning` when present. */
  reasoning?: string
  /** The error when its model call failed, so learning from this run
   * didn't happen. The caller logs a fixed line for it. */
  failedWith?: unknown
  /** Per-call provenance — populated whenever the LLM was actually
   * invoked (i.e. anything other than the "no failures" /
   * "all pattern-matched" / "no eligible heals" short-circuits).
   * Callers attach run-level scope (workspaceId, runId, runType,
   * etc.) and pass this through `recordAgentExecution`. */
  executionRecord?: ExtractionExecutionRecord
}

/**
 * Extract hint candidates from a batch of pipeline failures.
 *
 * Pattern matching runs first (free, instant) — failures matching
 * any rule in `patternMatcher.ts` produce a candidate directly and
 * are NOT forwarded to the LLM. The non-matched residue is the LLM's
 * input. This mirrors the always-on filtering decision — dedup is
 * the runtime tracker's job, pattern-match is the extractor's.
 *
 * Returns `{ candidates: [] }` when there are no failures, when the
 * LLM call fails, or when neither layer produces hints. Empty result
 * on the success path is a legitimate "nothing actionable found",
 * not an error.
 *
 * Actionability gate + retry loop. After the LLM emits its
 * hints, each LLM-derived candidate is judged by a small-model
 * actionability call (`judgeHintActionability`). If ANY candidate
 * fails the gate, the analyzer gets ONE retry with the rejection
 * reasons fed back as a user-role message. Bounded to one retry —
 * second-pass rejections drop silently and don't trigger another
 * call. Pattern-matched candidates bypass the gate (they're
 * mechanical heuristics, not LLM emissions; the gate doesn't apply).
 */
export async function extractFromFailures(
  failures: FailureItem[],
  context: ExtractionContext,
): Promise<ExtractionResult> {
  if (failures.length === 0) return { candidates: [] }

  // Sibling-failure correlation. Computed against the FULL
  // incoming batch — including failures that will be pattern-matched
  // out below — because the analyzer's view of "how often did this
  // shape of failure occur in this run" should reflect every observed
  // failure, not just the ones routed through the LLM. A failure
  // whose siblings were all pattern-matched still benefits from
  // knowing those siblings existed (the prompt block reports total
  // count, not LLM-routed count). Computing in this scope guarantees
  // any sibling already on `f.siblings` from upstream is overwritten
  // with the current batch's view — siblings are inherently batch-
  // local and persisting them on `FailureItem` across drains would
  // double-count.
  const failuresWithSiblings = failures.map(f => ({
    ...f,
    siblings: computeSiblings(f, failures),
  }))

  // Pattern-match first. Matched failures contribute a candidate
  // directly and skip the LLM; unmatched failures fall through to
  // the LLM batch. Pattern-matched candidates inherit the source
  // test name from their originating `FailureItem` so per-test
  // provenance survives the legacy-equivalent path.
  const candidates: ExtractedCandidate[] = []
  const llmInput: FailureItem[] = []
  for (const failure of failuresWithSiblings) {
    const match = matchPattern(failure.error)
    if (match) {
      candidates.push(patternToCandidate(match, failure.testName))
    } else {
      llmInput.push(failure)
    }
  }

  if (llmInput.length === 0) {
    // Short-circuit BEFORE the analyzer-context retrieval too — there's
    // no LLM call to economize on, so retrieving (and paying the
    // embedding round-trip) for a prompt that will never be built is
    // pure waste. This is also the path the `no-op when all failures
    // pattern-matched` test asserts on. No LLM call → no reasoning to
    // surface.
    //
    // Still goes through finalize: there is no LLM output to
    // judge, but the catalog's hits are subject to the per-test cap
    // like everything else, and this return used to skip it.
    const onlyCatalog = await finalizeCandidates({ context, llmCandidates: [], catalogCandidates: candidates })
    return { candidates: onlyCatalog.candidates }
  }

  context.log?.('debug', `Hint extractor: analyzing ${llmInput.length} failure(s) (${candidates.length} pattern-matched)`)

  // Fetch the top-K existing hints relevant to this
  // failure batch BEFORE building the user prompt, so the analyzer
  // sees what's already in the store and only emits genuinely novel
  // hints. Token-efficiency at the source — the write-time silent-drop
  // catches paraphrases at the write seam, but the analyzer had
  // already SPENT the extraction-token budget producing them. This
  // prevents the spend; the silent-drop catches what slips through.
  //
  // Bypasses `fetchHintsForAgent` (and therefore its `injectedCount`
  // bump) — see `analyzerContext.ts` for the rationale. Failures
  // degrade to `[]`; the prompt then renders identically to its
  // shape without this context, which is a graceful fallback rather than a
  // run-blocker.
  const existingHints = await fetchHintsForAnalyzerContext({
    variantId: context.variantId,
    failures: llmInput,
    log: context.log,
    // Meter the query embed. The same sink this function already
    // hands to its own LLM call a few lines below.
    usageSink: context.usageSink,
  })

  // Body fetched from `promptRepo.getActive(...)` so
  // operator edits via /admin/prompts propagate without a deploy.
  // The repo caches in-process; the round-trip to Mongo only happens
  // on cold start or after a publish-bust / TTL expiry. Stamp the
  // returned version metadata on the active `agent:extractor` span so
  // Phoenix traces can join from span → prompt version (loop-closure
  // mirroring planner.ts).
  const composedSystemPrompt = await buildAnalyzerSystemPrompt(
    context.applicationContext,
    context.agentPromptText,
  )
  recordPromptVersionOnActiveSpan(composedSystemPrompt)
  const userPrompt = buildAnalyzerUserPrompt({
    appName: context.appName,
    failures: llmInput.map(f => ({
      testName: f.testName || 'Unknown test',
      file: f.file || 'unknown',
      error: f.error,
      snippet: f.context,
      testSource: f.testSource,
      pageSnapshot: f.pageSnapshot,
      // Optional grounding fields populated upstream by
      // `loadFailureGrounding` (screenshot, trace neighborhood) and
      // by `computeSiblings` above (siblings). Each renders its own
      // prompt block when present; absence falls back to no block —
      // see `buildAnalyzerUserPrompt` for the per-block conditionals.
      ...(f.traceNeighborhood ? { traceNeighborhood: f.traceNeighborhood } : {}),
      ...(f.networkLog ? { networkLog: f.networkLog } : {}),
      // Pair with the `consoleLog?: ConsoleLog`
      // declaration on `FailureItem` in `runtimeTracker.ts`. Without
      // this line the `loadFailureGrounding`-populated console events
      // never reach `buildAnalyzerUserPrompt`'s context, so the new
      // `## Console errors` block would not render in production
      // (only in unit tests that build the prompt context directly).
      // A review once caught that gap; the cross-file
      // pairing is the load-bearing fix.
      ...(f.consoleLog ? { consoleLog: f.consoleLog } : {}),
      ...(f.siblings ? { siblings: f.siblings } : {}),
      ...(f.screenshot ? { screenshot: f.screenshot } : {}),
    })),
    // Pass through — `buildAnalyzerUserPrompt` only renders the
    // "do not restate" block when the array is non-empty. Empty
    // analyzer-context result (kill switch off, empty corpus,
    // retriever failure) → no section, identical-to-legacy prompt.
    ...(existingHints.length > 0 ? { existingHints } : {}),
  })

  // Collect failure-screenshot bytes into multimodal image
  // attachments for the LLM call. Empty array (no failure carried a
  // screenshot, or kill switch disabled the loader upstream) →
  // `userImageAttachments` stays absent and `callLlm` falls back to
  // its bare-string prompt shape. Each screenshot lands as
  // one `ImagePart` on the user message; the analyzer reasons over
  // all images in the batch as one prompt.
  //
  // Image-to-failure correlation. The
  // prompt builder renders a 1-based "image N" tag per screenshot-
  // carrying failure in iteration order; we MUST walk `llmInput` in
  // the same iteration order and filter on the same predicate so the
  // N-th attached image corresponds to the failure whose prompt
  // block carries "image N". This is preserved by construction:
  // `llmInput` is the source the prompt builder consumes (mapped
  // through `f =>` shape preservation), and both filters are
  // `f.screenshot !== undefined` so the surviving indices line up.
  // Capability gate. Build the image parts only when the resolved
  // extractor model can read images — a text-only model gets a text-only
  // prompt from the start (never build-then-strip). `undefined` keeps
  // the default (send them); only an explicit `false` suppresses. When we
  // suppress and screenshots existed, surface an operator-visible skip.
  const screenshotFailures = llmInput.filter(
    (f): f is FailureItem & { screenshot: NonNullable<FailureItem['screenshot']> } =>
      f.screenshot !== undefined,
  )
  if (context.imageInputSupported === false && screenshotFailures.length > 0) {
    context.log?.(
      'debug',
      `Hint extractor: skipped ${screenshotFailures.length} failure screenshot(s) — the configured extractor model can't read images`,
    )
  }
  const userImageAttachments =
    context.imageInputSupported === false
      ? []
      : screenshotFailures.map(f => ({ image: f.screenshot.bytes, mediaType: f.screenshot.mediaType }))

  const firstPass = await runExtractionLlmCall({
    systemPrompt: composedSystemPrompt.body,
    userPrompt,
    kind: context.kind,
    orgId: context.orgId,
    config: context.config,
    log: context.log,
    traceId: context.traceId,
    usageSink: context.usageSink,
    ...(userImageAttachments.length > 0 ? { userImageAttachments } : {}),
  })

  // Everything the LLM proposed, plus the catalog's hits, go to the
  // one finalize step. The trim and the gate used to be
  // applied here, which is why the other two entry points did not
  // apply them at all and why the catalog's candidates skipped both
  // by merging in at the return.
  const finalized = await finalizeCandidates({
    context,
    llmCandidates: firstPass.candidates,
    llmReasoning: firstPass.reasoning,
    catalogCandidates: candidates,
    retry: async rejections => {
      // Compose the rejection-reason addendum onto the same user
      // prompt so the LLM sees the original plus a brief critique.
      // Bounded to ONE retry by `finalizeCandidates`, which calls this
      // at most once.
      const retryAddendum = buildRetryAddendum(rejections)
      return runExtractionLlmCall({
        systemPrompt: composedSystemPrompt.body,
        userPrompt: `${userPrompt}

${retryAddendum}`,
        kind: context.kind,
        orgId: context.orgId,
        config: context.config,
        log: context.log,
        traceId: context.traceId,
        usageSink: context.usageSink,
        ...(userImageAttachments.length > 0 ? { userImageAttachments } : {}),
      })
    },
  })

  return {
    candidates: finalized.candidates,
    ...(finalized.reasoning ? { reasoning: finalized.reasoning } : {}),
    // The first call's failure, or the retry's: either leaves none of
    // its candidates.
    ...((firstPass.failedWith ?? finalized.failedWith) !== undefined ? { failedWith: firstPass.failedWith ?? finalized.failedWith } : {}),
    executionRecord: buildExecutionRecord(
      context.config,
      composedSystemPrompt,
      finalized.iterationsConsumed,
      finalized.reasoning,
    ),
  }
}

/** Build the `ExtractionExecutionRecord` from the resolved config +
 * the active `ComposedPrompt`. Centralized so the three extractor
 * entry points produce identically-shaped records (so callers handle
 * them uniformly when calling `recordAgentExecution`). */
function buildExecutionRecord(
  config: ResolvedAgentConfig,
  composedPrompt: ComposedPrompt,
  iterationsConsumed: number,
  reasoning: string | undefined,
): ExtractionExecutionRecord {
  return {
    agentModel: config.model,
    temperature: config.temperature ?? null,
    promptName: composedPrompt.name,
    promptVersion: composedPrompt.version,
    promptVersionId: composedPrompt.versionId ?? null,
    maxIterations: EXTRACTOR_MAX_ITERATIONS,
    iterationsConsumed,
    ...(reasoning ? { reasoning } : {}),
  }
}

/** Outcome of one actionability-gate sweep. `accepted` are the
 * candidates that passed (junior engineer could write fixing code);
 * `rejections` carry the rejected candidate AND the judge's reason
 * (the latter rendered into the retry addendum below). */
interface ActionabilityGateResult {
  accepted: ExtractedCandidate[]
  rejections: Array<{ candidate: ExtractedCandidate; reason: string }>
}

/** Run the LLM-judged actionability gate over a batch of LLM-derived
 * candidates. Honors `HINT_ACTIONABILITY_GATE_ENABLED`: when off,
 * every candidate is accepted without a judge call. Each candidate
 * gets ONE judge call; the gate fires in parallel for batch
 * throughput (typical batch is ≤ 3 candidates per test × N tests,
 * Promise.all keeps the latency bounded). */
async function applyActionabilityGate(
  candidates: ExtractedCandidate[],
  context: ExtractionContext,
): Promise<ActionabilityGateResult> {
  const accepted: ExtractedCandidate[] = []
  const rejections: ActionabilityGateResult['rejections'] = []
  // Built once for the batch: every judge call sends the same prompt.
  const judgePrompt = await buildActionabilityJudgeSystemPrompt()
  const verdicts = await Promise.all(
    candidates.map(c =>
      judgeHintActionability(c.candidate, {
        // Reuse the extractor's configured model — same provider/key
        // surface, no separate billing fork. The gate is a small task
        // even for a large model; cost is bounded by the hint payload.
        model: context.config.model,
        systemPrompt: judgePrompt.body,
        billing: { orgId: context.orgId },
        log: context.log,
        usageSink: context.usageSink,
      }),
    ),
  )
  candidates.forEach((c, i) => {
    const verdict = verdicts[i]
    // Both questions, not just the first. A hint can be
    // perfectly actionable and still worthless: "the username field is
    // input[name='username']" tells a junior engineer exactly what to
    // write, and the agent had the page in front of it.
    if (verdict.actionable && verdict.surprising) {
      accepted.push(c)
    } else {
      rejections.push({
        candidate: c,
        reason:
          verdict.rejectionReason ??
          (verdict.actionable
            ? 'a competent agent looking at the page could have guessed this'
            : 'hint is not actionable enough for a junior engineer'),
      })
    }
  })
  return { accepted, rejections }
}

/** Compose the retry-addendum block for the analyzer's second pass.
 * Names each rejected hint by a 1-based index + category, then quotes
 * the judge's reason verbatim. Wording is load-bearing: the analyzer
 * needs to know which hints to drop OR re-specify, not "all hints
 * were bad" (which it might mis-react to by emitting fewer hints
 * overall). */
function buildRetryAddendum(rejections: ActionabilityGateResult['rejections']): string {
  const lines = [
    '**Some of your hints were rejected by the actionability gate.** Re-emit your full hint set, but for the rejected ones either drop them or rewrite them so a junior engineer could write fixing code from the hint alone (name the specific selector / matcher / wait / method).',
    '',
    'Rejected hints:',
  ]
  rejections.forEach((r, i) => {
    const preview =
      r.candidate.candidate.insight ||
      r.candidate.candidate.pattern ||
      r.candidate.candidate.element ||
      r.candidate.candidate.selector ||
      '(no description)'
    lines.push(`${i + 1}. [${r.candidate.candidate.category}] ${truncateForAddendum(preview)} — rejection reason: ${r.reason}`)
  })
  return lines.join('\n')
}

/** Truncation cap for retry-addendum hint previews. Keeps the prompt
 * compact when many hints are rejected — the full text of each is
 * already in the prompt's earlier failure blocks. */
const RETRY_ADDENDUM_PREVIEW_MAX = 120
function truncateForAddendum(s: string): string {
  if (s.length <= RETRY_ADDENDUM_PREVIEW_MAX) return s
  return s.slice(0, RETRY_ADDENDUM_PREVIEW_MAX - 1) + '…'
}

/**
 * The one place a candidate becomes part of an `ExtractionResult`.
 *
 * Every entry point returns through here, so the per-test cap and the
 * actionability judge apply to all of them by construction instead of
 * by each entry point remembering to. They did not remember. Before
 * this, the failure path applied both, the heal path applied neither,
 * the generation-plan path applied neither, and the pattern catalog's
 * candidates were merged into the failure path's result at its
 * `return` statement, past both. Four of five producers were
 * ungoverned, which is how 594 notes nobody ever adopted reached the
 * corpus.
 *
 * **The catalog is exempt from the judge, and from nothing else.** Its
 * rules are a dozen hand-written strings in `patternMatcher.ts`. The
 * curation already happened, when a person wrote them, so paying an
 * LLM call to re-judge the same string every time it matches buys
 * nothing. The cap and the category rules still apply to it.
 *
 * `retry` is the failure path's one-shot re-ask, and it lives here
 * rather than at the call site because it has to sit between the two
 * gate sweeps. A retry outside this function would judge its own
 * output separately, which is the arrangement this function exists to
 * end. It is invoked at most once; second-pass rejections drop.
 */
async function finalizeCandidates(args: {
  context: ExtractionContext
  /** LLM-proposed candidates. Trimmed, then judged. */
  llmCandidates: ExtractedCandidate[]
  /** Reasoning from the call that produced `llmCandidates`. Kept when
   * a retry produces none, so the AgentExecution row still carries
   * something. */
  llmReasoning?: string
  /** Pattern-catalog candidates. Trimmed, never judged. */
  catalogCandidates?: ExtractedCandidate[]
  retry?: (
    rejections: ActionabilityGateResult['rejections'],
  ) => Promise<ExtractionLlmResult>
}): Promise<{
  candidates: ExtractedCandidate[]
  reasoning?: string
  iterationsConsumed: number
  /** The retry's error, when the retry call failed: its candidates are
   * then none, the same as a failed first call. */
  failedWith?: unknown
}> {
  const { context, llmCandidates, llmReasoning, catalogCandidates = [], retry } = args
  const cap = resolveAnalyzerMaxHintsPerTest()

  // Trim BEFORE the gate so the judge's per-candidate call count
  // is bounded by the post-trim set rather than by an over-emitting
  // model's whole batch. Within-group order is the analyzer's emit
  // order, which the prompt pins as priority order, so the most
  // actionable survive.
  const trimmed = trimCandidatesByTest(llmCandidates, cap, context.log)
  const gate = await applyActionabilityGate(trimmed, context)
  let accepted = gate.accepted
  let reasoning = llmReasoning
  let iterationsConsumed = 1
  let failedWith: unknown

  if (retry && gate.rejections.length > 0 && trimmed.length > 0) {
    context.log?.(
      'debug',
      `Hint extractor: ${gate.rejections.length}/${trimmed.length} candidate(s) failed actionability gate; retrying once with feedback`,
    )
    const second = await retry(gate.rejections)
    const secondTrimmed = trimCandidatesByTest(second.candidates, cap, context.log)
    const secondGate = await applyActionabilityGate(secondTrimmed, context)
    // Accepted candidates REPLACE the first pass — the analyzer was
    // told to re-emit, not to append.
    accepted = secondGate.accepted
    reasoning = second.reasoning ?? llmReasoning
    iterationsConsumed = 2
    failedWith = second.failedWith
  }

  // Trim the COMBINED set, not each half. The cap's contract is per
  // test, so trimming catalog and LLM output separately would let one
  // test carry 2x it — the earlier trim above is a cost bound on judge
  // calls, not the contract. Catalog first, so a curated rule wins the
  // slot over an LLM emission when both want the last one.
  return {
    candidates: trimCandidatesByTest([...catalogCandidates, ...accepted], cap, context.log),
    ...(reasoning ? { reasoning } : {}),
    iterationsConsumed,
    ...(failedWith !== undefined ? { failedWith } : {}),
  }
}

/**
 * Extract hint candidates from a batch of verified successful heals.
 *
 * No pattern matching — there's no heal-side pattern catalog and
 * the heal artifact (pre/post code diff + change description) doesn't
 * naturally fit the failure-shaped regex set. Every verified heal
 * goes through the LLM with the heal-side prompt builder.
 *
 * Caller is responsible for filtering to verified heals only
 * (`healerClaimedFix && postHealCode != null`) — the extractor takes
 * the list as-given and does not re-validate.
 */
export async function extractFromHeals(
  heals: HealAttempt[],
  context: ExtractionContext,
): Promise<ExtractionResult> {
  const verified = heals.filter(h => h.healerClaimedFix && h.postHealCode)
  if (verified.length === 0) return { candidates: [] }

  const planCount = verified.filter(h => h.plan && h.plan.items.length > 0).length
  context.log?.('debug',
    `Hint extractor: analyzing ${verified.length} successful heal(s)` +
    (planCount > 0 ? ` (${planCount} with healer-published plan)` : ''),
  )

  const composedSystemPrompt = await buildHealAnalysisSystemPrompt(
    context.applicationContext,
    context.agentPromptText,
  )
  recordPromptVersionOnActiveSpan(composedSystemPrompt)
  const systemPrompt = composedSystemPrompt.body
  const userPrompt = buildHealAnalysisUserPrompt({
    appName: context.appName,
    heals: verified,
  })

  // Heal-side extraction does NOT run the actionability gate today.
  // The healer's verified-fix corpus is signal-rich (a real test
  // re-ran and passed) and the gate's "could a junior engineer write
  // fixing code from this alone" rubric is calibrated for the
  // failure-side mining problem, not the heal-side summarization
  // problem. Reasoning still surfaces from the LLM call so the
  // AgentExecution row records it.
  const llmResult = await runExtractionLlmCall({
    systemPrompt,
    userPrompt,
    kind: context.kind,
    orgId: context.orgId,
    config: context.config,
    log: context.log,
    traceId: context.traceId,
    usageSink: context.usageSink,
  })
  // Through finalize like every other path. The heal side used
  // to skip the cap and the judge outright, on the argument that a
  // verified fix is signal-rich enough not to need judging. Verified
  // means the fix worked, which is a different claim from the note
  // being worth keeping, and that gap is what the surprise test in the
  // judge now closes.
  const finalized = await finalizeCandidates({
    context,
    llmCandidates: llmResult.candidates,
    llmReasoning: llmResult.reasoning,
  })
  return {
    candidates: finalized.candidates,
    ...(finalized.reasoning ? { reasoning: finalized.reasoning } : {}),
    ...(llmResult.failedWith !== undefined ? { failedWith: llmResult.failedWith } : {}),
    // Heal-side has no `ComposedPrompt` (the system prompt builder
    // returns a bare string today). Construct a minimal-record using
    // a synthetic name + version=0 so AgentExecution capture still
    // works. Migration of heal-side prompts to `promptRepo.getActive`
    // is tracked separately; until then this is the documented
    // fallback shape.
    executionRecord: {
      agentModel: context.config.model,
      temperature: context.config.temperature ?? null,
      promptName: 'analyzer.heal_extraction.system',
      promptVersion: 0,
      promptVersionId: null,
      maxIterations: EXTRACTOR_MAX_ITERATIONS,
      iterationsConsumed: 1,
      ...(llmResult.reasoning ? { reasoning: llmResult.reasoning } : {}),
    },
  }
}

/** Resolve whether the generator's observations reach the analyzer,
 * from `HINT_GENERATOR_OBSERVATIONS`. Default ON — opt-out.
 *
 * Off means the observations are dropped, NOT that the generator goes
 * back to filing them itself. That path is gone: the analyzer
 * is the only writer, and the flag exists so an operator can stop the
 * new input if it turns out to cost more than it earns, without
 * reopening a second way to write to the corpus.
 *
 * Read at call time so a flip takes effect without a rebuild, matching
 * the other hint resolvers. */
export function resolveGeneratorObservationsEnabled(): boolean {
  const raw = process.env.HINT_GENERATOR_OBSERVATIONS?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/**
 * Extract hint candidates from a batch of generator attempts that
 * published structured plans during their generation. Only attempts
 * carrying a plan with at least one `verified` item are sent to the
 * LLM — no plan means no settled signal to extract (the generator
 * has no diff-based legacy fallback the way the heal-side does).
 *
 * Verified items become positive hints; failed items in the same
 * plan become antipatterns paired against the verified item when
 * the LLM recognizes the relationship.
 *
 * **Status semantics differ from `extractFromHeals`.** This entry
 * point treats `'verified'` as the primary positive signal because
 * the generator drives the browser live via MCP and CAN observe
 * outcomes during its loop. `extractFromHeals`, by contrast, treats
 * `'tried'` as the primary positive signal because the healer's
 * verification (Playwright re-run) happens after the loop exits —
 * `'tried'` is the highest claim the healer can legitimately make
 * in-loop. See `prompts/generationPlanAnalysis.ts` for the full
 * rationale on this asymmetry.
 *
 * Returns `[]` when no attempt qualifies, when the LLM call fails,
 * or when the LLM returns zero hints. Empty result on the success
 * path is a legitimate "nothing actionable found".
 */
export async function extractFromGenerationPlans(
  attempts: GeneratorAttempt[],
  context: ExtractionContext,
): Promise<ExtractionResult> {
  // An attempt qualifies on a verified plan item OR on the generator
  // having reported something while writing it. Before, a test
  // that sailed through without a plan worth publishing produced
  // nothing here, and its observations went straight to the corpus
  // unjudged instead. Now they arrive here, so this is where they
  // have to be admitted.
  // Strip the observations up front when the route is off, so the
  // eligibility test and the prompt both see the same input and cannot
  // disagree about what this call is reading.
  const observationsEnabled = resolveGeneratorObservationsEnabled()
  const input: GeneratorAttempt[] = observationsEnabled
    ? attempts
    : attempts.map(({ observations: _dropped, ...rest }) => rest)

  const eligible = input.filter(
    a =>
      (a.plan && a.plan.items.some(i => i.status === 'verified')) ||
      (a.observations?.length ?? 0) > 0,
  )
  if (eligible.length === 0) return { candidates: [] }

  const observationCount = eligible.reduce((n, a) => n + (a.observations?.length ?? 0), 0)
  if (observationCount > 0) {
    context.log?.(
      'debug',
      `Hint extractor: weighing ${observationCount} generator observation(s) across ${eligible.length} test(s)`,
    )
  }

  context.log?.('debug', `Hint extractor: analyzing ${eligible.length} generation plan(s)`)

  // Same `getActive` + span-stamp dance as `extractFromFailures`.
  // Different prompt name — this body lives at
  // `analyzer.generation_plan_extraction.system`.
  const composedSystemPrompt = await buildGenerationPlanAnalysisSystemPrompt(
    context.applicationContext,
    context.agentPromptText,
  )
  recordPromptVersionOnActiveSpan(composedSystemPrompt)
  const userPrompt = buildGenerationPlanAnalysisUserPrompt({
    appName: context.appName,
    attempts: eligible,
  })

  const llmResult = await runExtractionLlmCall({
    systemPrompt: composedSystemPrompt.body,
    userPrompt,
    kind: context.kind,
    orgId: context.orgId,
    config: context.config,
    log: context.log,
    traceId: context.traceId,
    usageSink: context.usageSink,
  })
  // Through finalize like every other path. This path used to
  // skip the cap and the judge on the argument that a verified item is
  // the structured equivalent of a gate. It is not: verified says the
  // step worked, not that a note about it is worth storing, and
  // "navigate to /web/index.php/auth/login" comes from a verified step
  // and is worth nothing. This is also now the path the generator's
  // own observations arrive on, so it is the one that most needs the
  // judge rather than the one that least does.
  const finalized = await finalizeCandidates({
    context,
    llmCandidates: llmResult.candidates,
    llmReasoning: llmResult.reasoning,
  })
  return {
    candidates: finalized.candidates,
    ...(finalized.reasoning ? { reasoning: finalized.reasoning } : {}),
    ...(llmResult.failedWith !== undefined ? { failedWith: llmResult.failedWith } : {}),
    executionRecord: buildExecutionRecord(
      context.config,
      composedSystemPrompt,
      finalized.iterationsConsumed,
      finalized.reasoning,
    ),
  }
}
