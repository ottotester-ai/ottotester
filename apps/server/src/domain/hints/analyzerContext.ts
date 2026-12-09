/**
 * Pre-extraction context for the analyzer prompt.
 *
 * Token-efficiency at the source. Today the analyzer extracts hints
 * blind to what's already in the variant's hint store — every run it
 * regenerates paraphrases of insights the store already carries, and
 * Layer A (the `hintUpsert.ts` silent-drop) catches them at
 * the write seam. Layer A prevents *store pollution*, but the analyzer
 * still SPENT the extraction-token budget producing those paraphrases.
 *
 * Layer B (this module) shows the analyzer the top-K most relevant
 * existing hints up front and instructs it not to restate them. The
 * analyzer's extraction-token budget then concentrates on genuinely
 * novel insights. Layers complement, not replace: Layer A remains the
 * structural backstop for any paraphrase the LLM emits anyway.
 *
 * Reuses `MongoHintRetriever` — the same dense retriever the runtime
 * uses for the generator/healer's hint injection — so "what counts as
 * relevant" stays a single source of truth. Calls the retriever
 * directly rather than going through `fetchHintsForAgent`, because the
 * latter wraps every retrieval with side effects (efficacy counter
 * bumps via `bumpInjectedCounts`, retrieval-audit row writes) that are
 * semantically wrong for the analyzer-context path:
 *
 *   - `injectedCount` measures hints shown to an agent that ACTS on
 *     them (the healer applies hints; the generator follows them).
 *     The analyzer uses retrieved hints only as context for what NOT to
 *     emit — it never produces a downstream effect that an efficacy
 *     denominator should count. Bumping the counter here would dilute
 *     the `adoptedCount / injectedCount` ratio that drives the efficacy
 *     re-rank classifier (`HINT_EFFICACY_RERANK`) with
 *     non-actionable injections.
 *
 *   - The `hintRetrievals` audit row tracks runtime retrievals tied to
 *     a test the agent is about to work on. Analyzer-context retrievals
 *     have no `testCaseId` / `testScriptId` to associate with — they
 *     happen at the failure-batch boundary, not per-test.
 *
 * Calling `MongoHintRetriever.query` directly side-steps both. The
 * retriever's `query` method is pure read — no counter bumps, no audit
 * writes — and matches the dense-only retrieval primitive Layer A
 * uses for its cosine sweep, keeping the two layers consistent in what
 * they consider "similar."
 */
import { MongoHintRetriever } from './retrieval/MongoHintRetriever.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { ScoredHint } from './retrieval/types.js'
import type { FailureItem } from './runtimeTracker.js'

/** Default top-K hints to fetch for the analyzer's pre-extraction
 * context block. Picked to match the runtime `fetchHintsForAgent`
 * default; the per-variant corpus caps at 100 by default
 * (`MAX_HINTS_PER_VARIANT`, env-tunable), so 10 covers the
 * most-relevant slice for any failure batch without dominating the
 * user prompt. */
export const DEFAULT_ANALYZER_CONTEXT_HINT_COUNT = 10

/** Hard upper bound on `ANALYZER_CONTEXT_HINT_COUNT`. The retriever
 * itself enforces a per-variant cap (it can only return what's stored
 * in the variant), and Mongo round-trips scale linearly — but K above
 * 50 starts crowding the analyzer's user prompt with stale hints that
 * the LLM will struggle to weigh against the actual failures. A typo
 * like `K=500` shouldn't be quietly honored. */
const MAX_ANALYZER_CONTEXT_HINT_COUNT = 50

/** Per-line truncation for the rendered "do not restate" block.
 * Keeps the section bounded even if a hint's pattern/element text is
 * unusually long — at K=10, a 150-char ceiling caps the block at
 * roughly 1500 chars + framing, small relative to the failure-batch
 * body it sits above. Not operator-tunable: this is a rendering knob,
 * not a behavior knob. */
const HINT_LINE_MAX_CHARS = 150

/** Per-failure error excerpt length used when building the retrieval
 * query string. Concatenating full error strings would blow the
 * embedding-input token budget on a batch of 10 long stack traces; a
 * 500-char head per failure keeps the query informative (the
 * meaningful "what went wrong" sits in the first few lines) without
 * the embedding API rejecting the input or producing a low-signal
 * vector dominated by trace boilerplate. */
const ERROR_EXCERPT_MAX_CHARS = 500

/**
 * Resolve the analyzer-context kill switch at call time from
 * `ANALYZER_CONTEXT_ENABLED`. Default ON.
 *
 * Same shape as `resolveSemanticDedupEnabled` (Layer A): truthy
 * values `1` / `true` / `yes` / `on` enable; anything else (including
 * `false` / `0` / `off`) disables. Read at call time so flipping the
 * flag without a rebuild takes effect immediately — same contract as
 * the other hint-related env resolvers (`resolveSemanticDedupEnabled`,
 * `resolveEfficacyRerankEnabled`, `resolveRetrievalMode`).
 *
 * When disabled, `fetchHintsForAnalyzerContext` returns `[]` without
 * touching the retriever; the analyzer prompt then renders identically
 * to its output without this context.
 */
export function resolveAnalyzerContextEnabled(): boolean {
  const raw = process.env.ANALYZER_CONTEXT_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/**
 * Resolve the top-K knob from `ANALYZER_CONTEXT_HINT_COUNT`. Default
 * {@link DEFAULT_ANALYZER_CONTEXT_HINT_COUNT}. Clamps to
 * `[1, MAX_ANALYZER_CONTEXT_HINT_COUNT]`.
 *
 * Falls back to the default on unset / non-integer / non-positive
 * values. A negative or zero K would request no hints, which is the
 * kill switch's job — operators who want that should flip
 * `ANALYZER_CONTEXT_ENABLED=false` so the misconfiguration stays
 * observable rather than silently passing through.
 */
export function resolveAnalyzerContextHintCount(): number {
  const raw = process.env.ANALYZER_CONTEXT_HINT_COUNT?.trim()
  if (!raw) return DEFAULT_ANALYZER_CONTEXT_HINT_COUNT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_ANALYZER_CONTEXT_HINT_COUNT
  }
  if (parsed > MAX_ANALYZER_CONTEXT_HINT_COUNT) return MAX_ANALYZER_CONTEXT_HINT_COUNT
  return parsed
}

/** The rendered shape of an existing hint as the analyzer prompt sees
 * it. Carries only the fields needed to render a one-line description
 * — the prompt builder doesn't need the full `IHint` document (no ids,
 * no provenance, no embedding vector). Keeping the wire shape narrow
 * also makes `buildAnalyzerUserPrompt` trivial to unit-test without
 * spinning up a Mongoose document. */
export interface ExistingHintForPrompt {
  category: string
  element?: string
  selector?: string
  pattern?: string
  antipattern?: string
}

/** Build the natural-language query that drives the retriever for an
 * analyzer-context fetch. The query is what gets embedded and compared
 * (via cosine) to the variant's stored hint vectors, so it should
 * carry the high-signal substance of the failure batch: test names
 * (often encode the action under test — "login flow", "checkout
 * pagination") + a head-excerpt of each failure's error string (the
 * root-cause line sits early; deeper stack-trace lines are mostly
 * filename noise that drowns out the meaningful signal in the
 * embedding).
 *
 * Exported for testability — callers don't construct this themselves;
 * `fetchHintsForAnalyzerContext` runs it internally. The export lets a
 * test assert the query shape without re-mocking the retriever. */
export function buildAnalyzerContextQuery(failures: FailureItem[]): string {
  const parts: string[] = []
  for (const f of failures) {
    const name = f.testName?.trim()
    const errorExcerpt = f.error.slice(0, ERROR_EXCERPT_MAX_CHARS).trim()
    if (name && errorExcerpt) {
      parts.push(`${name}: ${errorExcerpt}`)
    } else if (errorExcerpt) {
      parts.push(errorExcerpt)
    } else if (name) {
      parts.push(name)
    }
  }
  return parts.join('\n')
}

/** Render one hint as a single line for the "do not restate" prompt
 * block. Format: `[category] <most-action-distinct-text>`. Field
 * priority is `pattern` (typical analyzer output — a full sentence
 * describing the lesson), then `element`/`selector` (rarer, more
 * specific), then `antipattern` (the negation form). Truncates to
 * `HINT_LINE_MAX_CHARS` so a single unusually-long hint can't
 * dominate the block.
 *
 * Collapses all internal whitespace (newlines, tabs, runs of spaces)
 * to a single space BEFORE truncating: the rendered block relies on
 * one-hint-per-line for the LLM to parse cleanly, and LLM-authored
 * hint text occasionally carries embedded `\n`s — letting them through
 * would break the block and risk mangling the surrounding "do not
 * restate" instruction onto an adjacent hint's continuation line.
 * (Copilot review on this PR.)
 *
 * Exported for testability so the prompt-builder test can assert the
 * exact line shape without depending on `buildAnalyzerUserPrompt`. */
export function renderHintLine(hint: ExistingHintForPrompt): string {
  const body =
    hint.pattern ||
    hint.element ||
    hint.selector ||
    hint.antipattern ||
    '(no description)'
  // Collapse whitespace BEFORE the length check — otherwise a hint
  // padded with `\n\n` could end up under the truncation threshold by
  // raw length but render across multiple lines once written. Single
  // pass replaces every run of whitespace (including newlines, tabs,
  // and stray CRs) with a single space, then trims.
  const singleLine = body.replace(/\s+/g, ' ').trim()
  const truncated = singleLine.length > HINT_LINE_MAX_CHARS
    ? singleLine.slice(0, HINT_LINE_MAX_CHARS - 1) + '…'
    : singleLine
  return `- [${hint.category}] ${truncated}`
}

export interface FetchAnalyzerContextOpts {
  variantId: string
  failures: FailureItem[]
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
  /** The run's usage sink. This path embeds a query like any other
   * retrieval; without it the spend was invisible. */
  usageSink?: LlmUsageSink
}

/** The run log's warning when the search for existing notes fails. It
 * says what failed, that extraction carries on, and where to look, and
 * ends with the error's own reason. Exported for its test. */
export function analyzerContextSearchFailedMessage(reason: string): string {
  return 'Couldn\'t search Agent Memory, so extraction will continue without the notes it already has. '
    + 'Exact repeats are still caught when notes are saved. The embedding model is the usual cause: check its '
    + 'health under Embedding model on Global Admin, AI Models, Assignments. '
    + `Reason: ${reason}`
}

/**
 * Fetch the top-K existing hints relevant to a failure batch, formatted
 * for inclusion in the analyzer's user prompt.
 *
 * Kill-switch and empty-input semantics short-circuit BEFORE the
 * retriever is touched — analyzer-context disabled, no failures to
 * query against, or an empty query string after `buildAnalyzerContextQuery`
 * all return `[]` without instantiating the retriever. Tests rely on
 * this to assert the kill switch fully suppresses retrieval (no spy
 * invocation, no embedding round-trip, no `injectedCount` bump path
 * even on the unhappy code path).
 *
 * Retriever failures degrade gracefully: a thrown query (embedding API
 * down, Mongo hiccup) is logged and absorbed, returning `[]`. Same
 * failure policy as the legacy `extractFromFailures` LLM-call body —
 * the analyzer should still run when its supplementary context is
 * unavailable, just without the "do not restate" block. The block
 * being absent is functionally equivalent to a corpus with zero
 * relevant hints (no false-positive paraphrase-prevention, but no
 * extraction-blocking either).
 */
export async function fetchHintsForAnalyzerContext(
  opts: FetchAnalyzerContextOpts,
): Promise<ExistingHintForPrompt[]> {
  if (!resolveAnalyzerContextEnabled()) return []
  if (opts.failures.length === 0) return []

  const queryText = buildAnalyzerContextQuery(opts.failures)
  if (queryText.length === 0) return []

  const k = resolveAnalyzerContextHintCount()

  // Direct `MongoHintRetriever` instantiation — bypasses
  // `fetchHintsForAgent` deliberately. See the module-header comment
  // for the full rationale (no `injectedCount` bump, no audit-row
  // write). Construction is synchronous and side-effect-free; only the
  // `query` call hits the embedding API + Mongo.
  const retriever = new MongoHintRetriever({ log: opts.log })

  let scored: ScoredHint[]
  try {
    scored = await retriever.query({
      variantId: opts.variantId,
      queryText,
      k,
      ...(opts.usageSink ? { usageSink: opts.usageSink } : {}),
    })
  } catch (err) {
    // Worded for the person reading the run log, who would otherwise
    // suspect the extractor or its chat model. Neither failed: the search
    // did, and its usual cause is the embedding model, which is set up
    // apart from the chat models and has its own health card. "Usual",
    // not certain: the database read after the embedding call fails here
    // too. Exact repeats, not all repeats, because a save under the same
    // outage falls back to exact matching (`hintUpsert.ts`).
    const reason = err instanceof Error ? err.message : String(err)
    opts.log?.('debug', analyzerContextSearchFailedMessage(reason))
    return []
  }

  return scored.map(s => ({
    category: s.hint.category,
    ...(s.hint.element !== undefined ? { element: s.hint.element } : {}),
    ...(s.hint.selector !== undefined ? { selector: s.hint.selector } : {}),
    ...(s.hint.pattern !== undefined ? { pattern: s.hint.pattern } : {}),
    ...(s.hint.antipattern !== undefined ? { antipattern: s.hint.antipattern } : {}),
  }))
}
