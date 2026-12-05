/**
 * Semantic dedup — the shared cosine + LLM-judge engine.
 *
 * The braces to an exact-match belt. After an exact-key partition drops
 * byte-identical re-emits, this pass catches NEAR-duplicates phrased
 * differently: "User signs in successfully" vs an existing "Authenticated
 * user reaches dashboard" share no words but mean the same scenario.
 *
 * Mechanism mirrors the production hint dedup (`domain/hints/
 * hintUpsert.ts`): get each new item's vector, cosine-compare against the
 * existing corpus (and the new items already accepted in this same
 * batch), and at/above a threshold escalate the borderline match to an
 * injected judge — only a `same` verdict suppresses. Cosine is computed
 * inline via the `ai` package's `cosineSimilarity` — the same primitive
 * `rankByCosine` uses — rather than pulling in the full retriever
 * apparatus (no RRF, no lexical leg; dedup only needs the dense top-1).
 *
 * **Item-generic.** The engine carries no knowledge of what it is
 * deduping. The caller injects `resolveVector(item)` (the planner embeds a
 * test case; the proposer passes a candidate's already-computed vector),
 * an optional `skip(item)` predicate (the planner skips fixtures), and the
 * judge port. The only shape the engine reads off an item is its `name` +
 * `description` (for the judge input and logging), so `T` is bounded to
 * those two fields. This one implementation backs both the generation
 * (planner) and the proposal (candidate proposer) stages.
 *
 * Best-effort: if a new item has no usable vector (provider down, not yet
 * embedded), it falls through to "keep" — over-inserting beats dropping on
 * a best-effort layer. Corpus scoping is the caller's job (it passes the
 * comparison set); the same name in a different scope stays legitimate.
 *
 * Threshold + on/off are env knobs, matching the hint precedent:
 *   - TESTCASE_SEMANTIC_DEDUP_ENABLED   (default ON)
 *   - TESTCASE_SEMANTIC_DEDUP_THRESHOLD (default 0.88 cosine)
 */
import { cosineSimilarity } from 'ai'
// The two embedding-config resolvers come from this module's own domain
// sibling (which re-exports them from `infrastructure/embed`) — same-domain,
// and the value the corpus filter compares against is the SAME global config
// every embed path uses. `EmbeddingResult` (the generic vector shape both the
// planner's test cases and the proposer's candidates satisfy) is the
// infrastructure type, imported type-only.
import {
  perModelValue,
  resolveEmbeddingDimensions,
  resolveEmbeddingModel,
} from './retrieval/embed.js'
import type { EmbeddingResult } from '@server/infrastructure/embed/index.js'
import { resolveTestSimilarity } from '@server/db/models/AppSettings.js'

/**
 * The cosine threshold above which two tests are nominated as the same
 * scenario, per embedding model (ADR 0035).
 *
 * **Per model, because a threshold does not travel.** Measured on this
 * repository's own candidate corpus: 0.88 nominates 20.2% of pairs under
 * `text-embedding-3-small` and 49.0% under a same-size model three years
 * newer. Neither size nor age predicts it, so it is measured per model
 * and stored here rather than reasoned about.
 *
 * **Different numbers from the hint path, on purpose.** Test names
 * resemble one another far more than hints do, so the same corpus-share
 * sits at a different cosine. Using the hint number here would repeat,
 * across corpora, the mistake this whole arrangement exists to stop.
 *
 * **Nomination, not deletion.** Unlike hints, a pair at or above this
 * only reaches the judge, and only a `same` verdict suppresses
 * (ADR 0032). Being wrong here costs judge calls, not data.
 */
const TESTCASE_THRESHOLD_BY_MODEL: Readonly<Record<string, number>> = {
  'sentence-transformers/all-MiniLM-L6-v2': 0.863,
  'text-embedding-3-small': 0.88,
}

/** Used for a model nobody has measured. High on purpose: see
 * `perModelValue`. Exported because the tests assert the contract. */
export const UNMEASURED_TESTCASE_SEMANTIC_DEDUP_THRESHOLD = 0.95

export type DedupLogger = (level: 'info' | 'warn' | 'error', message: string) => void

/** Resolve the on/off flag from `TESTCASE_SEMANTIC_DEDUP_ENABLED`.
 * Default ON (opt-out, not opt-in) — an unset value is the production
 * default; explicit `false`/`0`/`off` disables. Mirrors the hint
 * resolver so operators learn one convention. */
export function resolveSemanticDedupEnabled(): boolean {
  const raw = process.env.TESTCASE_SEMANTIC_DEDUP_ENABLED?.trim().toLowerCase()
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** Resolve the cosine threshold. Cascade: the Global-Admin
 * `testSimilarity.duplicateThreshold` (via the AppSettings cache) wins,
 * then the `TESTCASE_SEMANTIC_DEDUP_THRESHOLD` env var, then the built-in
 * default. The same value backs BOTH seams — the run-time dedup gate and
 * the candidate-picker coverage badge — so they can't disagree.
 *
 * Falls back (not a silent clamp) on unset / non-numeric / out-of-[-1,1]
 * env values so operator misconfig stays observable. The doc tier is
 * pre-validated to [0, 1] by `resolveTestSimilarity`. */
export function resolveSemanticDedupThreshold(): number {
  const fromModel = () => perModelValue(
    TESTCASE_THRESHOLD_BY_MODEL,
    UNMEASURED_TESTCASE_SEMANTIC_DEDUP_THRESHOLD,
    'test duplicate threshold',
  )
  const fromDoc = resolveTestSimilarity().duplicateThreshold.value
  if (fromDoc !== null) return fromDoc
  const raw = process.env.TESTCASE_SEMANTIC_DEDUP_THRESHOLD?.trim()
  if (!raw) return fromModel()
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fromModel()
  if (parsed < -1 || parsed > 1) return fromModel()
  return parsed
}

/** The minimum shape of an existing test the dedup compares against —
 * its identity (for logging) + its stored embedding. `embeddingModel`
 * is load-bearing: cosine across vectors from DIFFERENT models is
 * meaningless, so the corpus is filtered to the active model before
 * scoring (a model swap that keeps the same dimensionality must not
 * cause false suppressions). */
export interface ExistingCaseVector {
  _id: string
  name: string
  vector?: number[]
  embeddingModel?: string
  embeddingDimensions?: number
}

/** The dedup judge's verdict. `same` is the ONLY value that
 * suppresses; `different` / `uncertain` both keep the case (fail-safe on
 * a coverage-destroying decision). */
export interface DedupVerdict {
  verdict: 'same' | 'different' | 'uncertain'
  reason: string
}

/** Injected adjudication port. `partitionBySemanticSimilarity`
 * stays free of any `infrastructure/` (LLM) dependency — the planner
 * builds the real judge and injects it; unit tests inject a fake. Called
 * ONLY for a new case whose top-1 match is at/above the threshold.
 * Returns `null` on any judge failure (the caller keeps the case). */
export type DedupAdjudicator = (input: {
  newCase: { name: string; description?: string }
  existingName: string
  score: number
}) => Promise<DedupVerdict | null>

/** How a suppression was decided. `cosine` = score alone (judge
 * off / not injected); `judge` = the LLM judge returned `same`. */
export type SuppressionMode = 'cosine' | 'judge'

/** One suppressed item + why it was dropped (for logging + tests + the
 * run-detail record). Generic over the item type — the
 * planner's `ShreddedTestCase`, the proposer's candidate input, etc. */
export interface SuppressedCase<T extends { name: string } = { name: string }> {
  case: T
  /** Name of the existing (or earlier-in-batch) item it matched. */
  matchName: string
  /** Cosine score of the match. */
  score: number
  /** Which mechanism decided the suppression. */
  mode: SuppressionMode
  /** The judge's reason — present only when `mode === 'judge'`. */
  rationale?: string
}

/** Outcome tallies for the run, surfaced to `RunMetrics` by the
 * caller. `escalated` counts judge calls made (top-1 ≥ threshold AND a
 * judge was injected); `suppressed` counts cases dropped (any mode);
 * `rescued` counts cases the judge kept that cosine alone would have
 * dropped; `judgeFailures` counts judge calls that errored/timed-out
 * (the case was kept). */
export interface SemanticDedupCounters {
  escalated: number
  suppressed: number
  rescued: number
  judgeFailures: number
}

/** A single persisted suppression record — the display/audit
 * shape stamped on the run (`ITestRun.semanticDedup.suppressions`). Derived
 * from a `SuppressedCase`; carries names (not the full case) since recovery
 * is deferred. */
export interface SemanticDedupSuppressionRecord {
  suppressedName: string
  matchedName: string
  score: number
  mode: SuppressionMode
  rationale?: string
}

/** The run-level dedup summary the planner returns and the orchestrator
 * stamps on the run: the counters plus the per-suppression records. */
export interface SemanticDedupRunSummary extends SemanticDedupCounters {
  suppressions: SemanticDedupSuppressionRecord[]
}

/** Map the partition result into the persisted run summary. Pure;
 * omits `rationale` on cosine-mode rows so the record stays clean. */
export function buildSemanticDedupSummary<T extends { name: string }>(
  counters: SemanticDedupCounters,
  suppressed: SuppressedCase<T>[],
): SemanticDedupRunSummary {
  return {
    ...counters,
    suppressions: suppressed.map((s) => {
      const rec: SemanticDedupSuppressionRecord = {
        suppressedName: s.case.name,
        matchedName: s.matchName,
        score: s.score,
        mode: s.mode,
      }
      // Rationale is judge-only — gate on the mode (not just presence) so a
      // cosine-mode row can never carry one, matching the documented contract.
      if (s.mode === 'judge' && s.rationale) rec.rationale = s.rationale
      return rec
    }),
  }
}

export interface SemanticPartition<T extends { name: string } = { name: string }> {
  toDispatch: T[]
  suppressed: SuppressedCase<T>[]
  /** Vectors resolved for kept items, keyed by the item object. The
   * planner threads these into the persist so create() stores the vector
   * without re-embedding. Absent for skipped items + items with no usable
   * vector (those fall to the boot backfill). Callers whose items already
   * carry a persisted vector (the proposer) can ignore this map. */
  embeddings: Map<T, EmbeddingResult>
  /** Outcome tallies. */
  counters: SemanticDedupCounters
  /** What happened to each non-skipped item, in input order. Callers that
   * need more than keep-or-drop read this: the source check uses it to
   * learn WHICH existing item a proposal matched, and whether the judge
   * actually decided. `matchedId` is set only when the nearest item was an
   * existing case (not one accepted earlier in this batch). */
  outcomes: SemanticOutcome<T>[]
  /** Ids of existing cases left out of the comparison because their
   * vector was missing, from another model, or the wrong size. Nothing
   * was compared against them, so nothing can be concluded about them. */
  excludedExistingIds: string[]
}

/** One item's result from `partitionBySemanticSimilarity`.
 *   - `no-vector`: the item had no usable vector; kept, never compared
 *   - `below`: nothing reached the threshold; kept
 *   - `same` / `different` / `uncertain`: the judge's verdict on the
 *     nearest match (`same` drops it; the others keep it)
 *   - `judge-failed`: the judge errored or timed out; kept
 *   - `cosine`: no judge configured; dropped on score alone */
export interface SemanticOutcome<T> {
  item: T
  decision: 'no-vector' | 'below' | 'same' | 'different' | 'uncertain' | 'judge-failed' | 'cosine'
  matchedId?: string
  score?: number
}

/** Partition new items into keep vs semantic-duplicate (generic).
 *
 * The caller injects how to get an item's vector (`resolveVector` — the
 * planner embeds; the proposer passes a candidate's stored vector) and an
 * optional `skip` predicate (the planner skips fixtures, which dedup by
 * role). The comparison corpus is the caller's `existingCases` PLUS the
 * new items already accepted earlier in this batch, so two paraphrases of
 * the same scenario in one batch don't both land.
 *
 * `threshold` is the caller-resolved cosine cutoff. The function does
 * not read the enable flag itself (the caller gates on
 * `resolveSemanticDedupEnabled` and passes `resolveSemanticDedupThreshold()`)
 * so it stays pure + testable. */
export async function partitionBySemanticSimilarity<T extends { name: string; description?: string }>(input: {
  newCases: T[]
  existingCases: ExistingCaseVector[]
  threshold: number
  /** How to get an item's embedding. The planner embeds via
   * `tryEmbedTestCase`; the proposer passes the candidate's already-stored
   * vector. Returns `null` when there is no usable vector → the item is
   * kept (best-effort, over-insert beats drop). */
  resolveVector: (item: T) => Promise<EmbeddingResult | null> | EmbeddingResult | null
  /** Optional pass-through predicate. An item for which this
   * returns true is dispatched without any dedup consideration — the
   * planner's fixtures, which dedup by role, not by scenario. */
  skip?: (item: T) => boolean
  /** The injected judge. When present, a top-1 match at/above
   * `threshold` ESCALATES to the judge instead of auto-suppressing; only
   * a `same` verdict suppresses. Absent → today's behavior (auto-suppress
   * at threshold, `mode: 'cosine'`). */
  adjudicate?: DedupAdjudicator
  /** Compare only against `existingCases`. By default an item kept early
   * in the batch joins the comparison set, so a later paraphrase in the
   * same batch collides with it. A caller asking "which existing item is
   * this?" needs the set held fixed, or a fresh item can win the match
   * and say nothing about the existing ones. */
  fixedCorpus?: boolean
  log?: DedupLogger
}): Promise<SemanticPartition<T>> {
  const { newCases, existingCases, threshold, resolveVector, skip, adjudicate, fixedCorpus, log } = input
  const dims = resolveEmbeddingDimensions()
  // New cases embed with the active model; only existing vectors from
  // that SAME model are cosine-comparable. Filtering by model here means
  // a model swap (even one that keeps the dimensionality) can't trigger
  // a false suppression — stale-model rows drop out of the corpus until
  // the boot backfill re-embeds them to the current model.
  const currentModel = resolveEmbeddingModel()

  // Comparison corpus: existing tests with a usable, dimension- AND
  // model-matching vector. A row missing a vector (backfill not yet run,
  // embed failed) or carrying a stale-model vector simply contributes no
  // dedup signal — safe: the new case keeps.
  const usable = (c: ExistingCaseVector): boolean =>
    Array.isArray(c.vector) && c.vector.length === dims && c.embeddingModel === currentModel
  const corpus: Array<{ id?: string; name: string; vector: number[] }> = existingCases
    .filter(usable)
    .map(c => ({ id: c._id, name: c.name, vector: c.vector! }))
  const excludedExistingIds = existingCases.filter(c => !usable(c)).map(c => c._id)

  const toDispatch: T[] = []
  const suppressed: SuppressedCase<T>[] = []
  const embeddings = new Map<T, EmbeddingResult>()
  const counters: SemanticDedupCounters = { escalated: 0, suppressed: 0, rescued: 0, judgeFailures: 0 }
  const outcomes: SemanticOutcome<T>[] = []

  // Add a KEPT item to the corpus + record its vector, so a later
  // paraphrase in the SAME batch collides with it (intra-batch dedup).
  // A fixed corpus skips that: the set stays exactly the existing cases.
  const keep = (item: T, embedded: EmbeddingResult, vec: number[], name: string): void => {
    toDispatch.push(item)
    embeddings.set(item, embedded)
    if (!fixedCorpus) corpus.push({ name, vector: vec })
  }

  for (const item of newCases) {
    // Skipped items (e.g. the planner's fixtures) pass straight through —
    // they dedup by another key, not by scenario.
    if (skip?.(item)) {
      toDispatch.push(item)
      continue
    }

    const embedded = await resolveVector(item)
    // The corpus is filtered to the active model + dims, so the NEW item's
    // vector must match too — otherwise a stale-model vector (a candidate
    // embedded before a model swap, its stored vector passed straight
    // through by the proposer's `resolveVector`) would be cosine-compared
    // cross-model, which is meaningless and can suppress the wrong item.
    // The planner embeds fresh, so its vectors are always the active model;
    // this guard only ever fires on the pass-through path. A stale-model,
    // wrong-dim, or absent vector is treated as "no usable vector" → keep
    // (best-effort); the boot backfill re-embeds it to the current model.
    if (!embedded || embedded.vector.length !== dims || embedded.embeddingModel !== currentModel) {
      toDispatch.push(item)
      outcomes.push({ item, decision: 'no-vector' })
      continue
    }

    // Top-1 cosine across the corpus.
    let best: { id?: string; name: string; score: number } | null = null
    for (const c of corpus) {
      const score = cosineSimilarity(embedded.vector, c.vector)
      if (!best || score > best.score) best = { id: c.id, name: c.name, score }
    }
    const matched = best?.id !== undefined ? { matchedId: best.id } : {}

    if (best && best.score >= threshold) {
      // At/above threshold. With a judge injected, ESCALATE
      // instead of auto-suppressing; without one, keep today's behavior
      // (auto-suppress, `mode: 'cosine'`).
      if (adjudicate) {
        counters.escalated += 1
        const verdict = await adjudicate({
          newCase: { name: item.name, description: item.description },
          existingName: best.name,
          score: best.score,
        })
        if (!verdict) {
          // Judge failed (error/timeout/malformed) → fail-open, keep.
          counters.judgeFailures += 1
          log?.('warn', `dedup judge failed for "${item.name}" (score ${best.score.toFixed(3)}) — keeping (fail-open)`)
          outcomes.push({ item, decision: 'judge-failed', score: best.score, ...matched })
          keep(item, embedded, embedded.vector, item.name)
          continue
        }
        if (verdict.verdict === 'same') {
          counters.suppressed += 1
          suppressed.push({ case: item, matchName: best.name, score: best.score, mode: 'judge', rationale: verdict.reason })
          outcomes.push({ item, decision: 'same', score: best.score, ...matched })
          log?.('info', `dedup judge SUPPRESSED "${item.name}" ↔ "${best.name}" (score ${best.score.toFixed(3)}): ${verdict.reason}`)
          continue
        }
        // 'different' / 'uncertain' → rescued (kept). This is where the
        // judge saves what cosine alone would have dropped.
        counters.rescued += 1
        log?.('info', `dedup judge RESCUED "${item.name}" ↔ "${best.name}" (score ${best.score.toFixed(3)}, ${verdict.verdict}): ${verdict.reason}`)
        outcomes.push({ item, decision: verdict.verdict, score: best.score, ...matched })
        keep(item, embedded, embedded.vector, item.name)
        continue
      }
      counters.suppressed += 1
      suppressed.push({ case: item, matchName: best.name, score: best.score, mode: 'cosine' })
      outcomes.push({ item, decision: 'cosine', score: best.score, ...matched })
      log?.(
        'info',
        `dedup-suppressed item (score=${best.score.toFixed(3)} ≥ ${threshold}): ` +
          `"${item.name}" ↔ existing "${best.name}"`,
      )
      continue
    }

    // Kept — record its vector (so the caller persists it without
    // re-embedding) and add it to the corpus so a later paraphrase in the
    // SAME batch collides with it (intra-batch dedup).
    outcomes.push({ item, decision: 'below', ...(best ? { score: best.score } : {}), ...matched })
    keep(item, embedded, embedded.vector, item.name)
  }

  return { toDispatch, suppressed, embeddings, counters, outcomes, excludedExistingIds }
}

/** Cosine-only coverage check: given an item's ALREADY-STORED
 * embedding vector, find the nearest existing test scoring ≥ `threshold`.
 *
 * Deliberately NO embed call — both candidate tests and existing tests
 * carry stored vectors, so this is pure cosine, cheap enough to run for
 * every candidate when the picker loads. (That's why it doesn't reuse
 * `partitionBySemanticSimilarity`, which embeds the new case; the tiny
 * top-1 loop here is the cosine-only sibling.) Returns null when the item
 * has no usable vector, the corpus is empty, or nothing clears the
 * threshold. The corpus is filtered to the item's OWN embedding model +
 * dimensions — cosine across different models is meaningless. */
export function topCoverageMatch(input: {
  vector: number[] | undefined
  embeddingModel: string | undefined
  embeddingDimensions: number | undefined
  existingCases: ExistingCaseVector[]
  threshold: number
}): { name: string; score: number } | null {
  const { vector, embeddingModel, embeddingDimensions, existingCases, threshold } = input
  if (!Array.isArray(vector) || vector.length === 0) return null
  const dims = embeddingDimensions ?? vector.length
  // The stored `embeddingDimensions` disagreeing with the stored vector's
  // actual width means a corrupted row or provider drift. The corpus is
  // filtered to `dims` below, so scoring would then compare vectors of
  // different lengths — and `cosineSimilarity` THROWS on that rather than
  // returning a poor score. Treat it as "no usable vector" and fail open,
  // matching the guard `rankByCosine` already carries for the same reason.
  if (vector.length !== dims) return null
  let best: { name: string; score: number } | null = null
  for (const c of existingCases) {
    if (!Array.isArray(c.vector) || c.vector.length !== dims) continue
    if (c.embeddingModel !== embeddingModel) continue
    const score = cosineSimilarity(vector, c.vector)
    if (!best || score > best.score) best = { name: c.name, score }
  }
  return best && best.score >= threshold ? best : null
}
