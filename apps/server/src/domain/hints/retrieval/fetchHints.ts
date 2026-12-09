/**
 * `fetchHintsForAgent` — the single seam between agent hint-fetch
 * sites and the retrieval system.
 *
 * Healer and generator used to call `hintRepo.findActiveForVariant`
 * directly. They now call this wrapper, which dispatches based on
 * `HINT_RETRIEVAL_MODE`:
 *
 *   - `topk`    legacy `findActiveForVariant` only. Persist a
 *               retrieval row with `ragSkipped: true` so the BI
 *               aggregator can tell "we didn't try" apart from
 *               "we tried and failed".
 *   - `rag`     RAG retrieval only. Persist a retrieval row with
 *               empty `topkIds`.
 *   - `dual`    fan-out both `topk` and RAG in parallel, persist a
 *               row carrying both rankings + scores, inject topk
 *               into the prompt. Same prompt behavior as `topk`;
 *               just observation on top.
 *
 * Every mode writes to the `hintRetrievals` collection (in
 * `ottotester_bi`) via `getHintRetrievalRepository()`. There is no
 * mode gate on logging — the collection is the canonical retrieval
 * audit log, not a mode-specific A/B artifact.
 *
 * Failure semantics:
 *
 *   - In `rag` mode, a retrieval error propagates — there's no
 *     fallback hint set so failing loud is the right call. We do
 *     NOT persist a row in this case (the run path errored before
 *     hint injection).
 *   - In `dual` mode we distinguish two error classes:
 *       1. *Config errors* (unimplemented retriever kind, missing
 *          API key resolution, etc. — anything that throws from
 *          `getHintRetriever` synchronously) propagate even in
 *          `dual` mode. These aren't transient; silently logging
 *          `ragFailed: true` on every entry would mask the real
 *          misconfiguration.
 *       2. *Query-time errors* (embed API down, mongo hiccup, etc.
 *          — anything that throws inside `retriever.query(...)`)
 *          are swallowed. We still inject topk and persist a row
 *          with `ragFailed: true` plus the reason so corpus-health
 *          issues surface in analysis.
 *   - The repository write is best-effort and never fails the
 *     agent path (see `record` in `hintRetrievalRepository.ts`).
 */
import * as hintRepo from '@server/domain/hints/hintRepository.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { IHint } from '@server/db/models/Hint.js'
import { Hint } from '@server/db/models/Hint.js'
import { getHintRetriever, resolveRetrieverKind, type HintRetrieverKind } from './retrieverFactory.js'
import { resolveRetrievalMode } from './mode.js'
import { applyEfficacyRerank } from './efficacyRerank.js'
import { resolveEfficacyRerankEnabled } from '../efficacy.js'
import {
  getHintRetrievalRepository,
  type HintRetrievalAgentPhase,
  type RetrievalScoreEntry,
} from '@server/infrastructure/bi/index.js'
import { resolveEmbeddingModel, resolveEmbeddingDimensions } from './embed.js'
import type { ScoredHint, RetrievalProvenance, RetrievalResult } from './types.js'

/** Activity-log callback. The optional fourth `agent` argument
 * is the explicit agent-tag override the orchestrator's `log()` reads;
 * `fetchHintsForAgent` wraps the caller-supplied `log` so every line it
 * emits is tagged `'rag'` (hint retrieval runs inside an agent phase,
 * so the phase-derived default would mis-tag it as the calling agent).
 * A debug line's raw detail goes in `details`, which the run log keeps in
 * the server's debug file. */
type LogFn = (
  level: 'info' | 'warn' | 'error' | 'debug',
  message: string,
  details?: string,
  agent?: 'rag',
) => void

export interface FetchHintsForAgentOpts {
  runId: string
  /** Workspace owning the run — denormalized onto the retrieval row
   * so BI filters can scope by workspace without joining out. */
  workspaceId: string
  /** Application scope, if known. Denormalized onto the row to match
   * the BI filter shape used by other biModels. */
  applicationId?: string
  variantId: string
  /** Test case the agent is working on, if known. Healer derives
   * this from the script's provenance header (may be missing);
   * generator always has it. Pass `null` when unavailable. */
  testCaseId: string | null
  /** Specific script revision, if known. Generator: null (the
   * script doesn't exist yet). Healer: null in v1 (the failure
   * carries a file path but no script id; lookup deferred). */
  testScriptId: string | null
  agentPhase: HintRetrievalAgentPhase
  /** The text to embed for the RAG path. Healer: failure message +
   * selector context. Generator: step description + agent prompt. The
   * retrieval row persists this verbatim so analysis can correlate
   * query shape with retrieval quality. */
  queryText: string
  k?: number
  log?: LogFn
  /** The run's usage sink. Retrieval embeds its query text, which
   * costs money; without this the spend reached neither the run's rollup
   * nor the org's usage figure. */
  usageSink?: LlmUsageSink
}

/** How many notes an agent is shown per retrieval, when the caller does
 * not ask for a specific number.
 *
 * 25, raised from 10. Memory holds up to 100 per variant, so 10 left 90%
 * of it inert on any given call. Measured across 1,080 stored notes, a
 * note costs about 78 tokens in the prompt (median 72, p90 123), so 25
 * is roughly 1.9k tokens — against a 32,768 output ceiling and a far
 * larger input window, that is cheap for a quarter more of the memory
 * reaching the agent. */
const DEFAULT_AGENT_HINT_COUNT = 25

/** Upper bound. 50 is half the per-variant cap and still under 4k
 * tokens; beyond that the prompt weight stops buying relevance, since
 * the retriever has already ranked and the tail is what it ranked
 * lowest. A sane ceiling, not a target. */
const MAX_AGENT_HINT_COUNT = 50

/**
 * Resolve how many notes to retrieve, from `HINT_AGENT_CONTEXT_COUNT`.
 *
 * Read at call time, matching every other hint knob, so a mid-process
 * env change takes effect without a rebuild. Unset, non-integer, zero
 * or negative falls back to the default rather than being trusted; a
 * value above the ceiling clamps. Mirrors
 * `resolveAnalyzerContextHintCount`, which made the same choices for
 * the analyzer's own context block.
 */
export function resolveAgentHintCount(): number {
  const raw = process.env.HINT_AGENT_CONTEXT_COUNT?.trim()
  if (!raw) return DEFAULT_AGENT_HINT_COUNT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_AGENT_HINT_COUNT
  }
  if (parsed > MAX_AGENT_HINT_COUNT) return MAX_AGENT_HINT_COUNT
  return parsed
}

export async function fetchHintsForAgent(opts: FetchHintsForAgentOpts): Promise<RetrievalResult> {
  const k = opts.k ?? resolveAgentHintCount()
  const mode = resolveRetrievalMode()
  const retrievedAt = new Date()

  // Hint retrieval runs *inside* an agent phase (generator /
  // healer), so the phase-derived log tag would attribute these lines
  // to the calling agent. Wrap the caller's `log` once here so every
  // line `fetchHintsForAgent` emits — its own success/warn lines and
  // every downstream warn from `record` / `bumpInjectedCounts` /
  // `runRagPath` — is stamped `'rag'`. Doing it in this one place
  // means callers never have to wrap.
  const log: LogFn | undefined = opts.log
    ? (level, message, details) => opts.log!(level, message, details, 'rag')
    : undefined

  if (mode === 'topk') {
    const hints = await hintRepo.findActiveForVariant(opts.variantId, k)
    const topkIds = hints.map(h => h._id)
    await bumpInjectedCounts(topkIds, log)
    await getHintRetrievalRepository().record(
      buildRecordInput(opts, {
        topkIds,
        ragIds: [],
        ragScores: [],
        overlap: 0,
        ragSkipped: true,
        ragFailed: false,
      }),
      log,
    )
    logRetrievedHints(hints.length, opts.agentPhase, log)
    const provenance: RetrievalProvenance = {
      mode: 'topk',
      // No retrieverKind / embeddingModel / embeddingDimensions —
      // those are RAG-side concerns. topk is a straight Mongo query
      // by `confirmationCount` desc, no embedding involved.
      queryText: opts.queryText,
      retrievedAt,
      efficacyRerankEnabled: resolveEfficacyRerankEnabled(),
      kRequested: k,
      kReturned: hints.length,
    }
    return { hints, provenance }
  }

  if (mode === 'rag') {
    // Resolve embedding metadata + retriever kind alongside the
    // retrieval call so provenance reflects what *actually* fired,
    // not what env said at boot. Resolved once per call (logger
    // attached) and threaded through `runRagPath` so the factory
    // doesn't re-parse env and emit a duplicate misconfig warning.
    const retrieverKind = resolveRetrieverKind(log)
    const embeddingModel = resolveEmbeddingModel()
    const embeddingDimensions = resolveEmbeddingDimensions()
    const scored = await runRagPath(opts, k, retrieverKind, log)
    const hints = scored.map(s => s.hint)
    const ragIds = hints.map(h => h._id)
    await bumpInjectedCounts(ragIds, log)
    const ragScores: RetrievalScoreEntry[] = scored.map(s => ({
      hintId: s.hint._id,
      denseScore: s.denseScore,
      lexicalScore: s.lexicalScore ?? null,
      finalScore: s.finalScore,
      rank: s.rank,
    }))
    await getHintRetrievalRepository().record(
      buildRecordInput(opts, {
        topkIds: [],
        ragIds,
        ragScores,
        overlap: 0,
        ragSkipped: false,
        ragFailed: false,
      }),
      log,
    )
    logRetrievedHints(hints.length, opts.agentPhase, log)
    const provenance: RetrievalProvenance = {
      mode: 'rag',
      retrieverKind,
      queryText: opts.queryText,
      embeddingModel,
      embeddingDimensions,
      retrievedAt,
      efficacyRerankEnabled: resolveEfficacyRerankEnabled(),
      kRequested: k,
      kReturned: hints.length,
    }
    return { hints, provenance }
  }

  // dual: fan out both, log, inject topk. Resolve retriever kind
  // once (logger attached) and thread it through `runRagPathSafe` so
  // the factory doesn't re-parse env and emit a duplicate misconfig
  // warning on the rag-side path.
  const retrieverKind = resolveRetrieverKind(log)
  const embeddingModel = resolveEmbeddingModel()
  const embeddingDimensions = resolveEmbeddingDimensions()
  const [topkHints, ragOutcome] = await Promise.all([
    hintRepo.findActiveForVariant(opts.variantId, k),
    runRagPathSafe(opts, k, retrieverKind, log),
  ])

  const topkIds = topkHints.map(h => h._id)
  // dual mode injects the topk set into the prompt (rag runs only for
  // comparison) — so the injection counter follows topk, not rag.
  await bumpInjectedCounts(topkIds, log)
  const ragIds = ragOutcome.scored?.map(s => s.hint._id) ?? []
  const ragScores: RetrievalScoreEntry[] =
    ragOutcome.scored?.map(s => ({
      hintId: s.hint._id,
      denseScore: s.denseScore,
      lexicalScore: s.lexicalScore ?? null,
      finalScore: s.finalScore,
      rank: s.rank,
    })) ?? []

  await getHintRetrievalRepository().record(
    buildRecordInput(opts, {
      topkIds,
      ragIds,
      ragScores,
      overlap: computeOverlap(topkIds, ragIds),
      ragSkipped: false,
      ragFailed: ragOutcome.failed,
      ragFailureReason: ragOutcome.failureReason,
    }),
    log,
  )
  // dual mode injects the topk set into the prompt, so the visible
  // count reflects topk (matches `kReturned` on the provenance below).
  logRetrievedHints(topkHints.length, opts.agentPhase, log)

  // `kReturned` reflects the topk-side count because that's what
  // gets injected into the prompt in dual mode. The rag-side count
  // is captured separately on the persisted row.
  const provenance: RetrievalProvenance = {
    mode: 'dual',
    retrieverKind,
    queryText: opts.queryText,
    embeddingModel,
    embeddingDimensions,
    retrievedAt,
      efficacyRerankEnabled: resolveEfficacyRerankEnabled(),
    kRequested: k,
    kReturned: topkHints.length,
    ...(ragOutcome.failed
      ? { failed: true, failureReason: ragOutcome.failureReason }
      : {}),
  }
  return { hints: topkHints, provenance }
}

async function runRagPath(
  opts: FetchHintsForAgentOpts,
  k: number,
  kind: HintRetrieverKind,
  log: LogFn | undefined,
): Promise<ScoredHint[]> {
  const retriever = getHintRetriever({ log, kind })
  const scored = await retriever.query({
    variantId: opts.variantId,
    queryText: opts.queryText,
    k,
    // Spread-when-present: a retriever driven outside a run has no
    // sink and must behave exactly as before.
    ...(opts.usageSink ? { usageSink: opts.usageSink } : {}),
  })
  // Post-fusion efficacy re-rank. A no-op pass-through
  // unless `HINT_EFFICACY_RERANK` is on — see `applyEfficacyRerank`.
  // The retriever returns ScoredHint with `hint` populated from a
  // `lean()` query; that's the IHint shape callers expect.
  return applyEfficacyRerank(scored)
}

interface RagOutcome {
  scored?: ScoredHint[]
  failed: boolean
  failureReason?: string
}

/** Dual-mode wrapper: catches *query-time* retrieval errors so a
 * flaky API doesn't break the agent path. Construction errors from
 * `getHintRetriever` are NOT caught — those represent misconfiguration
 * (e.g., `HINT_RETRIEVER=pgvector` before the impl exists) and should
 * fail loud even in dual mode, otherwise every persisted row would
 * log `ragFailed: true` while the operator stays unaware. */
async function runRagPathSafe(
  opts: FetchHintsForAgentOpts,
  k: number,
  kind: HintRetrieverKind,
  log: LogFn | undefined,
): Promise<RagOutcome> {
  // Construct synchronously OUTSIDE the try block — a throw here is
  // a config error and propagates.
  const retriever = getHintRetriever({ log, kind })
  try {
    const scored = await retriever.query({
      variantId: opts.variantId,
      queryText: opts.queryText,
      k,
      ...(opts.usageSink ? { usageSink: opts.usageSink } : {}),
    })
    // Post-fusion efficacy re-rank. No-op unless the
    // `HINT_EFFICACY_RERANK` flag is on. Applied inside the try block
    // for symmetry with `runRagPath` — `applyEfficacyRerank` is pure
    // and cannot throw, so it doesn't widen the swallowed surface.
    return { scored: applyEfficacyRerank(scored), failed: false }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    log?.('debug', `Dual-mode RAG retrieval failed; logging empty ragIds`, String(reason))
    return { failed: true, failureReason: reason }
  }
}

/**
 * Emit exactly one concise info line per retrieval that returned at
 * least one hint, so hint retrieval is *visible* in the run's
 * Activity Log rather than only surfacing on failure. No line when 0
 * hints were retrieved — avoids noise on the common empty-corpus path.
 * The line is tagged `'rag'` via the `log` wrapper the caller already
 * stamped, so it lands under the RAG agent in the Activity Log.
 */
function logRetrievedHints(
  hintCount: number,
  agentPhase: HintRetrievalAgentPhase,
  log: LogFn | undefined,
): void {
  if (hintCount < 1) return
  log?.(
    'debug',
    `Retrieved ${hintCount} hint${hintCount === 1 ? '' : 's'} from memory, injected into the ${agentPhase} prompt`,
  )
}

/** Build the per-row record input from common opts + ranking-specific
 * fields. Centralizes the identity-field threading so each mode
 * branch only deals with what changes. */
function buildRecordInput(
  opts: FetchHintsForAgentOpts,
  rankings: {
    topkIds: string[]
    ragIds: string[]
    ragScores: RetrievalScoreEntry[]
    overlap: number
    ragSkipped: boolean
    ragFailed: boolean
    ragFailureReason?: string
  },
) {
  return {
    runId: opts.runId,
    workspaceId: opts.workspaceId,
    applicationId: opts.applicationId,
    variantId: opts.variantId,
    testCaseId: opts.testCaseId,
    testScriptId: opts.testScriptId,
    agentPhase: opts.agentPhase,
    queryText: opts.queryText,
    ...rankings,
  }
}

/** Compute the size of the set intersection between two id arrays.
 * Order-independent. Duplicates within either array don't inflate
 * the count — the rankings being compared never contain duplicates
 * in practice, but the contract is true set semantics so analysis
 * code can rely on `overlap <= min(len(a), len(b))`. */
function computeOverlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a)
  const setB = new Set(b)
  let count = 0
  for (const id of setB) if (setA.has(id)) count++
  return count
}

/** Bump `injectedCount` for every hint a retrieval handed to an agent.
 * `fetchHintsForAgent` is the single seam every
 * injected hint passes through, so this is the one place injection is
 * counted. Best-effort: a failed write logs warn and is swallowed —
 * an efficacy counter must never break the agent path, exactly like
 * the `hintRetrievals` audit-row write alongside it. No-op on empty
 * input (the repo guards that too; the early return saves a call). */
async function bumpInjectedCounts(hintIds: string[], log?: LogFn): Promise<void> {
  if (hintIds.length === 0) return
  try {
    await hintRepo.incrementInjectedCounts(hintIds)
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    log?.('debug', `Failed to bump hint injectedCount for ${hintIds.length} hint(s)`, String(reason))
  }
}

/** Hydrate hints by id in the order given. Used by the analysis path
 * to materialize persisted rankings against the live corpus. Not used
 * by the prompt-injection path (which gets full IHint objects directly
 * from the retriever). */
export async function hydrateHintsById(ids: string[]): Promise<IHint[]> {
  if (ids.length === 0) return []
  const hints = await Hint.find({ _id: { $in: ids } }).lean<IHint[]>().exec()
  const byId = new Map(hints.map(h => [h._id, h]))
  return ids.map(id => byId.get(id)).filter((h): h is IHint => h !== undefined)
}
