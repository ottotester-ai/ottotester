/**
 * Candidate augmentation orchestrator.
 *
 * Called from the planner orchestrator at run kickoff. Decides
 * what reference-doc-derived material flows into the planner
 * prompt:
 *
 *   - **RAG path** (the default, `augmentationEnabled = true`):
 *     Embed `(testCaseName + agentPrompt)` and retrieve top-K
 *     candidates from `applicationCandidateTests`. Apply the
 *     similarity threshold. Concatenate every ref-doc's
 *     `backgroundContext` (always-for-app rule) and truncate the
 *     longest first until the total fits the configured char cap.
 *     Return both blocks for the prompt builder to render as
 *     `## SUGGESTED TEST CANDIDATES` + `## BACKGROUND CONTEXT`.
 *
 *   - **Legacy raw path** (kill switch off — emergency rollback):
 *     Return the ref-doc texts in the Slice 2 raw-injection
 *     shape; the prompt builder renders them as
 *     `## REFERENCE DOCUMENTS`.
 *
 *   - **None** path: app has no reference docs, OR augmentation
 *     was attempted but found no candidates above threshold AND
 *     no docs carry background context. Prompt builder omits
 *     all reference-doc sections.
 *
 * Every kickoff writes a row to `candidateRetrievals` (analytics
 * log) regardless of outcome — kill-switch off, no-docs, retrieval
 * failure, no-match-above-threshold, full-match success — so the
 * dashboard can count outcomes by category. The log write is
 * best-effort (errors swallowed in the repo); a missed log row
 * never crashes the planner.
 *
 * Failure-mode contract: retrieval errors are caught, logged,
 * and surface as a `kind: 'none'` (or `kind: 'rag'` with empty
 * candidates when backgroundContext is non-empty) return. The
 * planner orchestrator's no-augmentation fallback then runs as if
 * retrieval hadn't been attempted. Never throws to the caller —
 * augmentation is decoration, not load-bearing for the run.
 */
import { HybridCandidateTestRetriever } from '@server/domain/candidateTests/retrieval/HybridCandidateTestRetriever.js'
import { recordCandidateRetrieval } from '@server/domain/candidateTests/index.js'
import {
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
} from '@server/infrastructure/embed/index.js'
import {
  resolvePlannerRagAugmentationEnabled,
  resolvePlannerRagSimilarityThreshold,
  resolvePlannerRagHardKCap,
  resolvePlannerRagBackgroundTotalCapChars,
} from './plannerRagConfig.js'
import type {
  ICandidateTest,
  CandidateTestIntent,
  CandidateTestTag,
  CandidateTestStep,
} from '@server/db/models/CandidateTest.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'

// ── Public types ──────────────────────────────────────────────

export interface AugmentationInput {
  workspaceId: string
  applicationId: string
  /** Pipeline run id for log correlation. Optional — the eval
   * harness / one-off scanner calls don't have one. */
  runId?: string
  testCaseId?: string
  /** First component of the retrieval query string. */
  testCaseName: string
  /** Second component of the retrieval query string — the user's
   * Agent Prompt textarea content verbatim. */
  agentPrompt: string
  /** User's target test-case count (template `maxTestCases`). Caps
   * the K passed to retrieval — candidates compete for the same
   * coverage budget; we don't want them to over-saturate. */
  maxTestCases: number
  /** All reference docs for the application. Carries `text` (used
   * by the legacy raw path) AND `backgroundContext` (used by the
   * RAG path). Slice 3A's proposer populates `backgroundContext`
   * on each doc; pre-3A docs carry undefined. */
  referenceDocs: ReadonlyArray<{
    id: string
    filename: string
    text: string
    backgroundContext?: string | null
  }>
  /** Run-level usage sink. The orchestrator passes the
   * run's `TokenTracker.asUsageSink()` so the retrieval query embed's
   * tokens land in `RunMetrics.byModel[embeddingModel]`. Optional — the
   * eval harness / one-off callers without a live run tracker omit it,
   * and retrieval embeds simply aren't accounted (embed result
   * unchanged). */
  usageSink?: LlmUsageSink
}

/** Subset of `ICandidateTest` fields the prompt builder renders.
 * Hand-picked rather than exporting the full Mongo doc shape so a
 * future schema field addition doesn't ripple into the prompt
 * format unintentionally. */
export interface SuggestedCandidate {
  id: string
  name: string
  description: string
  intent?: CandidateTestIntent
  preconditions?: string[]
  steps?: CandidateTestStep[]
  tags?: CandidateTestTag[]
}

/** Rendered background-context block per doc, after the
 * truncate-longest-first pass. `truncated: true` marks any block
 * whose content was shortened to fit the cap; the prompt builder
 * surfaces this with a "(truncated)" suffix on the section header. */
export interface BackgroundContextBlock {
  filename: string
  backgroundContext: string
  truncated: boolean
}

export type AugmentationOutput =
  | {
      kind: 'rag'
      suggestedCandidates: SuggestedCandidate[]
      backgroundContexts: BackgroundContextBlock[]
    }
  | {
      kind: 'legacy-raw'
      referenceDocs: Array<{ filename: string; text: string }>
    }
  | { kind: 'none' }

// ── Pure helpers (exported for unit tests) ────────────────────

/** Derive the K passed to retrieval from the user's `maxTestCases`
 * + the configured hard cap. Final K is `min(maxTestCases, hardKCap)`;
 * candidates compete for the same coverage budget the user already
 * asked for, capped by a safety bound. */
export function deriveK(maxTestCases: number, hardKCap: number): number {
  // Both inputs should be positive — defensive `Math.max(1, ...)`
  // covers a misconfigured AppSettings override that snuck a 0
  // through (we validate at the PUT route but seeded data + future
  // migrations may produce stale rows).
  return Math.max(1, Math.min(maxTestCases, hardKCap))
}

/** Build the query string passed to retrieval. Two-line shape
 * (`testCaseName` on its own line, then a blank, then the typed
 * Agent Prompt) so the document-side embedding's name-field
 * dominance (see `buildCandidateEmbedText`) sees the test name as
 * the highest-signal portion. */
export function buildQueryText(testCaseName: string, agentPrompt: string): string {
  const name = testCaseName.trim()
  const prompt = agentPrompt.trim()
  if (!name && !prompt) return ''
  if (!prompt) return name
  if (!name) return prompt
  return `${name}\n\n${prompt}`
}

/** Truncate-longest-first allocation across background-context
 * blocks. Total content length is summed; if under cap, every
 * block returns verbatim. If over cap, repeatedly shorten the
 * currently-longest block until the total fits. A block reduced
 * to zero length stays in the result as an empty entry (the
 * prompt builder filters empty content before rendering); the
 * `truncated` flag marks any block whose content was shortened
 * even by a single char.
 *
 * Pure — no DB, no env reads. Exported so unit tests pin the
 * allocation behavior without standing up the rest of the
 * pipeline. */
export function truncateBackgroundsLongestFirst(
  blocks: ReadonlyArray<{ filename: string; backgroundContext: string }>,
  capChars: number,
): BackgroundContextBlock[] {
  const result: BackgroundContextBlock[] = blocks.map(b => ({
    filename: b.filename,
    backgroundContext: b.backgroundContext,
    truncated: false,
  }))
  let total = result.reduce((s, b) => s + b.backgroundContext.length, 0)
  if (total <= capChars) return result

  // Iterative: pick the longest, reduce it by min(its-length,
  // overflow). When reduced to 0 it stays in `result` with empty
  // content; another iteration moves on to the next longest. The
  // O(n²) cost is fine — `blocks.length` is small (one per ref
  // doc, ~5–10 in practice).
  while (total > capChars) {
    let longestIdx = 0
    for (let i = 1; i < result.length; i++) {
      if (result[i]!.backgroundContext.length > result[longestIdx]!.backgroundContext.length) {
        longestIdx = i
      }
    }
    const longest = result[longestIdx]!
    if (longest.backgroundContext.length === 0) break // every block already empty
    const reduce = Math.min(longest.backgroundContext.length, total - capChars)
    longest.backgroundContext = longest.backgroundContext.slice(
      0,
      longest.backgroundContext.length - reduce,
    )
    longest.truncated = true
    total -= reduce
  }
  return result
}

// ── Orchestrator ─────────────────────────────────────────────

/** Main entry. Called from the planner pipeline at run kickoff
 * with the run's identifying + content context. Returns a
 * discriminated outcome the prompt builder branches on. Always
 * settles best-effort — failures degrade to `kind: 'none'` /
 * `kind: 'rag'` with empty candidates, never thrown. */
export async function buildCandidateAugmentation(
  input: AugmentationInput,
): Promise<AugmentationOutput> {
  const startedAt = Date.now()
  const enabled = resolvePlannerRagAugmentationEnabled()
  const threshold = resolvePlannerRagSimilarityThreshold()
  const hardK = resolvePlannerRagHardKCap()
  const bgCap = resolvePlannerRagBackgroundTotalCapChars()
  const kRequested = deriveK(input.maxTestCases, hardK)
  const queryText = buildQueryText(input.testCaseName, input.agentPrompt)
  const embeddingModel = resolveEmbeddingModel()
  const embeddingDimensions = resolveEmbeddingDimensions()

  const noDocs = input.referenceDocs.length === 0

  // ── Kill-switch off path ────────────────────────────────────
  // Either return the Slice 2 raw shape (when docs exist) or
  // `none` (when no docs). Log the decision either way so
  // analytics can split "had retrieval been on, would we have
  // matched?" by counterfactual rerun.
  if (!enabled) {
    void recordCandidateRetrieval({
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      runId: input.runId,
      testCaseId: input.testCaseId,
      queryText,
      embeddingModel,
      embeddingDimensions,
      threshold,
      kRequested,
      results: [],
      injectedCount: 0,
      backgroundContextBytesInjected: 0,
      augmentationEnabled: false,
      durationMs: Date.now() - startedAt,
    })
    if (noDocs) return { kind: 'none' }
    return {
      kind: 'legacy-raw',
      referenceDocs: input.referenceDocs.map(d => ({
        filename: d.filename,
        text: d.text,
      })),
    }
  }

  // ── Kill-switch ON ──────────────────────────────────────────
  // No docs = nothing to retrieve. Log + return early.
  if (noDocs) {
    void recordCandidateRetrieval({
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      runId: input.runId,
      testCaseId: input.testCaseId,
      queryText,
      embeddingModel,
      embeddingDimensions,
      threshold,
      kRequested,
      results: [],
      injectedCount: 0,
      backgroundContextBytesInjected: 0,
      augmentationEnabled: true,
      durationMs: Date.now() - startedAt,
    })
    return { kind: 'none' }
  }

  // ── Retrieval ───────────────────────────────────────────────
  let retrievalResults: Awaited<ReturnType<HybridCandidateTestRetriever['query']>> = []
  let failureReason: string | undefined
  if (queryText.length === 0) {
    // Empty query — testCaseName + agentPrompt both blank.
    // Retrieval would embed an empty string and produce nonsense
    // scores; skip the call and log the empty-query state.
    failureReason = 'empty query text (testCaseName and agentPrompt both blank)'
  } else {
    try {
      const retriever = new HybridCandidateTestRetriever()
      retrievalResults = await retriever.query({
        applicationId: input.applicationId,
        queryText,
        k: kRequested,
        // Route the run's token accounting to the dense query embed.
        // Undefined when no run tracker is present.
        usageSink: input.usageSink,
      })
    } catch (e) {
      failureReason = e instanceof Error ? e.message : String(e)
      console.warn(
        `[candidateAugmentation] retrieval failed for app=${input.applicationId} ` +
          `run=${input.runId ?? '<none>'}: ${failureReason}`,
      )
    }
  }

  // ── Threshold filter ───────────────────────────────────────
  const above = retrievalResults.filter(r => r.finalScore >= threshold)

  // ── Background-context aggregation (always-for-app) ────────
  const candidateBackgrounds = input.referenceDocs
    .filter(d => d.backgroundContext && d.backgroundContext.trim().length > 0)
    .map(d => ({ filename: d.filename, backgroundContext: d.backgroundContext!.trim() }))
  const backgroundContexts = truncateBackgroundsLongestFirst(candidateBackgrounds, bgCap)
  // Field schema says "bytes"; use UTF-8 byte count, not
  // `string.length` (which counts UTF-16 code units and undercounts
  // multi-byte sequences). Matches the planner-prompt token-budget
  // framing where bytes is what actually matters.
  const backgroundContextBytesInjected = backgroundContexts.reduce(
    (s, b) => s + Buffer.byteLength(b.backgroundContext, 'utf8'),
    0,
  )

  // ── Analytics log ──────────────────────────────────────────
  void recordCandidateRetrieval({
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    runId: input.runId,
    testCaseId: input.testCaseId,
    queryText,
    embeddingModel,
    embeddingDimensions,
    threshold,
    kRequested,
    // Every retrieved candidate, including those filtered out by
    // threshold (`injected: false`). Lets a future tuning sweep
    // recompute "what if threshold were 0.45?" from stored rows.
    results: retrievalResults.map(r => ({
      candidateId: r.candidate._id,
      candidateName: r.candidate.name,
      denseScore: r.denseScore,
      lexicalScore: r.lexicalScore,
      finalScore: r.finalScore,
      rank: r.rank,
      injected: r.finalScore >= threshold,
    })),
    injectedCount: above.length,
    backgroundContextBytesInjected,
    augmentationEnabled: true,
    failureReason,
    durationMs: Date.now() - startedAt,
  })

  // ── Build the prompt payload ───────────────────────────────
  // RAG path with whatever combination of candidates + background
  // came out. If both are empty (no above-threshold matches AND
  // no background), surface `none` so the prompt builder omits
  // the augmentation sections cleanly.
  const hasCandidates = above.length > 0
  const hasBackground = backgroundContexts.some(b => b.backgroundContext.length > 0)
  if (!hasCandidates && !hasBackground) return { kind: 'none' }

  const suggestedCandidates: SuggestedCandidate[] = above.map(r => candidateToSuggestion(r.candidate))
  return {
    kind: 'rag',
    suggestedCandidates,
    backgroundContexts: backgroundContexts.filter(b => b.backgroundContext.length > 0),
  }
}

/** Project an `ICandidateTest` to the prompt-bound subset. Single
 * place that hardcodes which fields cross the orchestrator →
 * prompt boundary. */
function candidateToSuggestion(c: ICandidateTest): SuggestedCandidate {
  return {
    id: c._id,
    name: c.name,
    description: c.description,
    intent: c.intent,
    preconditions: c.preconditions,
    steps: c.steps,
    tags: c.tags,
  }
}
