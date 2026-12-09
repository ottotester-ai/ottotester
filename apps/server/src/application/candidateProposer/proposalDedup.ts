/**
 * Semantic dedup of a proposal batch — the ONE place both proposal
 * transports (reference-doc and imported-issue) run the shared cosine +
 * LLM-judge dedup over freshly-proposed candidates.
 *
 * Why here and not in the domain repo: this composes the LLM judge port
 * (`buildDedupAdjudicator`) and resolves a per-org model, both of which are
 * application-layer concerns — a domain repository whose write path is hash
 * persistence must not import `infrastructure/llm`. It is the proposal-stage
 * sibling of the planner's own call into `partitionBySemanticSimilarity`,
 * and it lives beside `proposalScoring.ts`, the existing module both
 * transports already share.
 *
 * The engine is the SAME one the planner uses; only the adapter differs. A
 * candidate already carries a stored vector (each transport embeds it just
 * before calling here), so `resolveVector` is a pass-through — no embed call
 * on this path. The corpus is the app's own existing candidates, so both the
 * new batch and the corpus are app-scoped (candidates have no `variantId`).
 *
 * Best-effort throughout: when the semantic layer is disabled, or the batch
 * is empty, every candidate is a survivor. The exact-hash belt in
 * `upsertProposedCandidates` still runs on the survivors — this is the
 * braces on top of it.
 */
import { cosineSimilarity } from 'ai'
import {
  partitionBySemanticSimilarity,
  resolveSemanticDedupEnabled,
  resolveSemanticDedupThreshold,
  type DedupAdjudicator,
  type SemanticDedupCounters,
} from '@server/domain/testCases/index.js'
import {
  computeCandidateContentHash,
  listActiveVectorsForApp,
  listPendingInSource,
  type CandidateSourceKey,
  type ProposedCandidateInput,
} from '@server/domain/candidateTests/index.js'
import { resolveAgentConfig } from '@server/application/agents/resolveAgentConfig.js'
import { buildDedupAdjudicator } from '@server/application/agents/dedupJudge.js'
import { resolveDedupJudgeEnabled } from '@server/db/models/AppSettings.js'
import type { IAgentModelDefaults } from '@server/db/models/AppSettings.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { CallBilling } from '@server/infrastructure/llm/index.js'

const NO_ACTIVITY: SemanticDedupCounters = { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 }

export interface DedupeProposalBatchInput {
  /** The freshly-proposed candidates, each already carrying its embedding
   * (the transport embeds just before calling this). */
  candidates: ProposedCandidateInput[]
  workspaceId: string
  applicationId: string
  /** The org's per-agent model tier, resolved by the transport — drives the
   * `dedupJudge` model the same way the planner's run does. */
  orgAgentModels?: IAgentModelDefaults
  /** The dedup judge's spend sink. The transport passes a dedicated
   * `dedupJudge` tracker's sink so proposal-time dedup spend is billed apart
   * from the proposer/refiner passes. */
  usageSink?: LlmUsageSink
  /** Who pays for the judge's calls: the proposal's organization. */
  billing: CallBilling
  /** Trace id for the judge generation (the outbox row id, or the issue
   * display key). */
  traceId: string
  /** The document or issue this batch was read from. When given, the batch
   * is first checked against the source's kept in-use suggestions (see
   * `matchPendingInSource`), and the result says which of them the source
   * still contains. Omit for a batch with no source re-read behind it. */
  source?: CandidateSourceKey
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
}

/** What the source check learned about the kept in-use suggestions. The
 * transport saves `seenIds` at once and hands `missingIds` to
 * `settleSourceCheck` when the run completes. */
export interface SourceCheckResult {
  seenIds: string[]
  /** Suggestions PROVED absent: compared in full against every fresh
   * proposal and matched by none. A suggestion the check could not fully
   * compare is in neither list, and keeps whatever mark it had. */
  missingIds: string[]
}

const NO_SOURCE_CHECK: SourceCheckResult = { seenIds: [], missingIds: [] }

export interface DedupeProposalBatchResult {
  /** The candidates to actually upsert — the batch minus semantic duplicates. */
  survivors: ProposedCandidateInput[]
  /** Indices (into the input `candidates`) of the survivors, in order. The
   * caller uses these to filter the PARALLEL grading arrays (`refined`,
   * `refinedSourceOrdinals`) so they stay index-aligned with the upsert's
   * returned `candidateIds` — the CQI ordinal contract. A no-op run returns
   * every index. */
  survivingIndices: number[]
  /** Judge activity across both checks, so the transport bills the judge
   * whenever either one escalated. */
  counters: SemanticDedupCounters
  sourceCheck: SourceCheckResult
}

/** Run the shared semantic dedup over a proposal batch and return the
 * survivors. When `source` is given, the batch is first checked against
 * that source's kept in-use suggestions; a proposal matching one is
 * dropped there (the kept suggestion already holds the scenario) and the
 * rest go through the usual app-wide dedup.
 *
 * Never throws for a dedup reason. The engine is fail-open, and a failure
 * in the wiring keeps every remaining candidate, because over-inserting
 * beats dropping a proposal. A failed source check reports nothing seen
 * and nothing missing, so it changes no marks. */
export async function dedupeProposalBatch(
  input: DedupeProposalBatchInput,
): Promise<DedupeProposalBatchResult> {
  const { candidates, workspaceId, applicationId, orgAgentModels, usageSink, billing, traceId, source, log } = input

  const semanticEnabled = resolveSemanticDedupEnabled()
  // Same judge, same config cascade as the planner. When the dedup judge is
  // disabled, the engine falls back to cosine-only auto-suppression.
  const buildJudge = (): DedupAdjudicator | undefined => {
    if (!resolveDedupJudgeEnabled()) return undefined
    const dedupJudgeConfig = resolveAgentConfig('dedupJudge', { agentConfig: undefined }, orgAgentModels)
    return buildDedupAdjudicator({
      model: dedupJudgeConfig.model,
      ...(dedupJudgeConfig.temperature !== undefined ? { temperature: dedupJudgeConfig.temperature } : {}),
      ...(usageSink ? { usageSink } : {}),
      traceId,
      billing,
      ...(log ? { log } : {}),
    })
  }

  // 1. The source check. Its matches leave the batch here; everything it
  //    did not match continues below with its original index.
  let sourceCheck = NO_SOURCE_CHECK
  let sourceCounters = NO_ACTIVITY
  let pendingIds = new Set<string>()
  let remaining = candidates.map((candidate, index) => ({ candidate, index }))
  if (source) {
    try {
      const matched = await matchPendingInSource({
        candidates,
        source,
        semanticEnabled,
        threshold: resolveSemanticDedupThreshold(),
        ...(semanticEnabled ? { adjudicate: buildJudge() } : {}),
        ...(log ? { log } : {}),
      })
      sourceCheck = { seenIds: matched.seenIds, missingIds: matched.missingIds }
      sourceCounters = matched.counters
      pendingIds = new Set(matched.pendingIds)
      remaining = remaining.filter(r => !matched.matchedIndices.has(r.index))
    } catch (err) {
      log?.('warn', `[proposalDedup] source check failed — no marks change: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const finish = (kept: typeof remaining, counters: SemanticDedupCounters): DedupeProposalBatchResult => ({
    // Nothing dropped → hand back the caller's own array, as before.
    survivors: kept.length === candidates.length ? candidates : kept.map(r => r.candidate),
    survivingIndices: kept.map(r => r.index),
    counters: addCounters(sourceCounters, counters),
    sourceCheck,
  })

  if (!semanticEnabled || remaining.length === 0) return finish(remaining, NO_ACTIVITY)

  // 2. The usual app-wide dedup. Best-effort as a whole: ANY
  //    failure — corpus read, model resolution, judge build, the partition
  //    itself — falls back to keeping every remaining candidate.
  try {
    // Corpus = the app's own existing active candidates, minus the kept
    // in-use suggestions this source check already compared against. The
    // source check's answer for those stands; asking again here could
    // contradict it (a judge saying "same" here after "different" there).
    const existingCases = (await listActiveVectorsForApp(workspaceId, applicationId))
      .filter(c => !pendingIds.has(c._id))
    const adjudicate = buildJudge()

    const { toDispatch, counters } = await partitionBySemanticSimilarity({
      newCases: remaining.map(r => r.candidate),
      existingCases,
      threshold: resolveSemanticDedupThreshold(),
      // Candidates carry a stored vector already — pass it through, no embed.
      resolveVector: c => c.embedding ?? null,
      ...(adjudicate ? { adjudicate } : {}),
      ...(log ? { log } : {}),
    })

    if (counters.escalated > 0 || counters.suppressed > 0) {
      log?.(
        'info',
        `[proposalDedup] escalated ${counters.escalated} to judge · suppressed ${counters.suppressed} · ` +
          `rescued ${counters.rescued} · judge failures ${counters.judgeFailures} ` +
          `(${remaining.length} proposed → ${toDispatch.length} kept)`,
      )
    }

    // Survivors by object identity — the engine preserves the input
    // objects and their order in `toDispatch`, so each survivor keeps its
    // original position (parallel to the upsert's `candidateIds`).
    const survivorSet = new Set<ProposedCandidateInput>(toDispatch)
    return finish(remaining.filter(r => survivorSet.has(r.candidate)), counters)
  } catch (err) {
    log?.('warn', `[proposalDedup] failed — keeping all candidates: ${err instanceof Error ? err.message : String(err)}`)
    return finish(remaining, NO_ACTIVITY)
  }
}

function addCounters(a: SemanticDedupCounters, b: SemanticDedupCounters): SemanticDedupCounters {
  return {
    escalated: a.escalated + b.escalated,
    suppressed: a.suppressed + b.suppressed,
    rescued: a.rescued + b.rescued,
    judgeFailures: a.judgeFailures + b.judgeFailures,
  }
}

/** Check a fresh batch against one source's kept in-use suggestions.
 *
 * A suggestion a test was built from is not deleted when its source is
 * read again. It is kept and marked pending, and this decides whether the
 * source still contains it. Comparing against that one source alone is
 * the point: a near-identical suggestion from another document must not
 * take the match, which is why this does not reuse the app-wide dedup.
 *
 * Matching, per fresh proposal:
 *   1. text fingerprint against the pending suggestions
 *   2. the shared engine with the judge, in fixed-set mode, so a proposal
 *      can only ever match a pending suggestion, never another proposal
 *
 * Proving absence is stricter than matching, because a wrong "missing"
 * tells the user a scenario left their document when it did not. The
 * engine only asks the judge about each proposal's NEAREST suggestion, so
 * a suggestion is proved missing only when all of these hold:
 *   - the batch is not empty (an empty run is treated as a glitch)
 *   - the run compared everything: every pending suggestion and every
 *     remaining proposal had a usable vector, and the judge never failed
 *     or answered "uncertain". One gap anywhere marks nothing missing.
 *   - every proposal scoring at or above the threshold against it was
 *     compared with it directly, and the judge answered "different"
 *     (or, with no judge configured, nothing reached the threshold)
 * Matches are recorded either way; only "missing" needs the full proof. */
export async function matchPendingInSource(input: {
  candidates: ProposedCandidateInput[]
  source: CandidateSourceKey
  semanticEnabled: boolean
  threshold: number
  adjudicate?: DedupAdjudicator
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void
}): Promise<{
  matchedIndices: Set<number>
  seenIds: string[]
  missingIds: string[]
  pendingIds: string[]
  counters: SemanticDedupCounters
}> {
  const { candidates, source, semanticEnabled, threshold, adjudicate, log } = input
  const pending = await listPendingInSource(source)
  const empty = {
    matchedIndices: new Set<number>(), seenIds: [], missingIds: [], pendingIds: [], counters: NO_ACTIVITY,
  }
  if (pending.length === 0) return empty

  const matchedIndices = new Set<number>()
  const seen = new Set<string>()

  // 1. Exact text first: deterministic and free.
  const pendingByHash = new Map(pending.map(p => [p.contentHash, p._id]))
  candidates.forEach((c, i) => {
    const id = pendingByHash.get(computeCandidateContentHash(c))
    if (id !== undefined) {
      matchedIndices.add(i)
      seen.add(id)
    }
  })

  const result = (missingIds: string[], counters: SemanticDedupCounters) => ({
    matchedIndices,
    seenIds: [...seen],
    missingIds,
    pendingIds: pending.map(p => p._id),
    counters,
  })

  // Without the semantic layer only exact text can match, which proves
  // nothing about the rest. Report what was seen; mark nothing missing.
  if (!semanticEnabled) return result([], NO_ACTIVITY)

  // 2. The shared engine over what text matching left, in fixed-set mode.
  const rest = candidates.map((c, i) => ({ c, i })).filter(r => !matchedIndices.has(r.i))
  const indexOf = new Map(rest.map(r => [r.c, r.i]))
  const { outcomes, excludedExistingIds, counters } = await partitionBySemanticSimilarity({
    newCases: rest.map(r => r.c),
    existingCases: pending,
    threshold,
    resolveVector: c => c.embedding ?? null,
    fixedCorpus: true,
    ...(adjudicate ? { adjudicate } : {}),
    ...(log ? { log } : {}),
  })
  for (const o of outcomes) {
    if ((o.decision === 'same' || o.decision === 'cosine') && o.matchedId !== undefined) {
      seen.add(o.matchedId)
      const i = indexOf.get(o.item)
      if (i !== undefined) matchedIndices.add(i)
    }
  }

  // 3. Prove absence. First, the run as a whole must have compared
  //    everything; one gap anywhere means no suggestion is marked missing,
  //    because a partial comparison is not evidence about the source.
  //    Matches found above still count.
  if (candidates.length === 0) return result([], counters)
  const incomplete =
    excludedExistingIds.length > 0 ||
    pending.some(p => !p.vector) ||
    outcomes.some(o => o.decision === 'no-vector' || o.decision === 'judge-failed' || o.decision === 'uncertain')
  if (incomplete) return result([], counters)
  //    Then, per suggestion: no proposal close enough to be it may have
  //    escaped an explicit "different" about that exact pair.
  const excluded = new Set(excludedExistingIds)
  const missingIds: string[] = []
  const outcomeOf = new Map(outcomes.map(o => [o.item, o]))
  for (const p of pending) {
    if (seen.has(p._id) || excluded.has(p._id) || !p.vector) continue
    const proved = candidates.every(c => {
      const vector = c.embedding?.vector
      if (!vector || vector.length !== p.vector!.length) return false
      if (cosineSimilarity(vector, p.vector!) < threshold) return true
      // Close enough that it could be this suggestion. Only an explicit
      // "different" from the judge, about this very pair, rules it out. A
      // proposal that matched another suggestion's exact text was never
      // put to the judge at all.
      const o = outcomeOf.get(c)
      return o !== undefined && o.matchedId === p._id && o.decision === 'different'
    })
    if (proved) missingIds.push(p._id)
  }
  return result(missingIds, counters)
}
