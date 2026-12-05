import { Hint, type IHint, type HintSource } from '@server/db/models/Hint.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as hintRepo from './hintRepository.js'
import {
  findMatch,
  isContradiction,
  evictionScore,
  type HintCandidate,
} from './hintMatchers.js'
import { validateHint, sanitizeHintCandidate } from './hintSpec.js'
import {
  tryEmbedHint,
  resolveEmbeddingDimensions,
  type HintEmbedInput,
  type HintEmbeddingResult,
  perModelValue,
} from './retrieval/embed.js'
import { rankByCosine } from './retrieval/rank.js'

/**
 * Policy layer for persisted hint writes.
 *
 * Every generator/analyzer/etc. write goes through `upsertHints`.
 * This is the ONLY place that decides reinforce-vs-supersede-vs-insert
 * and the ONLY place that enforces the per-variant cap. Feature code
 * should never call `hintRepository.insertHint` directly — always
 * go through `upsertHints` so dedup and cap rules stay uniform.
 *
 * Data access goes through `hintRepository`; pure match/score logic
 * comes from `hintMatchers`. No Mongoose imports, no cross-layer leaks.
 */

/**
 * Default hard ceiling on active hints per variant — env-tunable
 * (raised from an earlier 30 to give the curated hint corpus
 * room to accumulate for enterprise-scale variants; eviction, retrieval
 * cosine sweep, and grace-window behavior are unchanged).
 *
 * Internal call sites (`enforceCap`, `purgeInactiveHints`) call
 * {@link resolveMaxHintsPerVariant} at call time so the env can be
 * flipped without a rebuild — matches the resolver convention shared
 * with semantic-dedup / efficacy-rerank / analyzer-context.
 */
export const DEFAULT_MAX_HINTS_PER_VARIANT = 100

/** Sanity upper bound on the per-variant store cap. The retriever's
 * cosine sweep stays cheap well into the low thousands, but values
 * above this make eviction slow on big batches and crowd retrieval
 * with stale hints. A typo like `MAX_HINTS_PER_VARIANT=1000000`
 * shouldn't be quietly honored. Same fallback policy as
 * {@link resolveSemanticDedupThreshold}: out-of-range → default. */
const MAX_HINTS_PER_VARIANT_UPPER_BOUND = 1000

/**
 * Resolve the per-variant hint cap from `MAX_HINTS_PER_VARIANT`. Default
 * {@link DEFAULT_MAX_HINTS_PER_VARIANT}. Falls back to the default on
 * unset / non-integer / non-positive / out-of-range values (above
 * `MAX_HINTS_PER_VARIANT_UPPER_BOUND`). Read at call time so the env
 * can be flipped without a rebuild — same shape as the other hint
 * resolvers.
 */
export function resolveMaxHintsPerVariant(): number {
  const raw = process.env.MAX_HINTS_PER_VARIANT?.trim()
  if (!raw) return DEFAULT_MAX_HINTS_PER_VARIANT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_MAX_HINTS_PER_VARIANT
  }
  if (parsed > MAX_HINTS_PER_VARIANT_UPPER_BOUND) return DEFAULT_MAX_HINTS_PER_VARIANT
  return parsed
}

/**
 * Module-load-resolved snapshot of the per-variant hint cap, kept for
 * backward compatibility with `import { MAX_HINTS_PER_VARIANT } from ...`
 * (cleanup script, retriever doc comments, existing tests). Reflects
 * the env value at process startup. Runtime call sites
 * (`enforceCap`, `purgeInactiveHints`) call
 * {@link resolveMaxHintsPerVariant} directly so a mid-process env flip
 * still takes effect; the cleanup script's dry-run arithmetic also
 * calls the resolver, leaving this const purely for compatibility with
 * code that historically read the constant by name.
 */
export const MAX_HINTS_PER_VARIANT: number = resolveMaxHintsPerVariant()

/**
 * Hints written by the last N runs for a variant are grace-protected
 * during eviction. Grace is a *preference*, not a guarantee — see
 * `enforceCap` for the hard-ceiling semantics (interpretation "b" from
 * the design discussion).
 */
export const GRACE_RUN_COUNT = 3

/**
 * Cosine-similarity threshold above which a candidate is considered a
 * paraphrase of an existing variant hint and silently dropped. See
 * {@link resolveSemanticDedupThreshold} for the env knob.
 *
 * 0.88 was chosen as a conservative-confident default on the cosine
 * [-1, 1] scale: "near-duplicate phrasing of the same insight," not
 * "merely topically related." We compare directly against cosine
 * (not against the hybrid RRF score the retriever produces for runtime
 * retrieval) so the threshold has a stable, interpretable meaning
 * independent of RRF tuning, lexical-corpus drift, or fusion weights.
 */
/**
 * The cosine threshold at or above which a new hint is treated as a
 * duplicate of an existing one, per embedding model (ADR 0035).
 *
 * **Per model, because a threshold does not travel.** These are not
 * interchangeable numbers. Measured on this repository's own hint
 * corpus, 0.88 flags 2.2% of believed-distinct hints under
 * `text-embedding-3-small` and 39.8% under `nomic-embed-text`. Using one
 * model's number with another model's vectors is how a large slice of a
 * corpus gets thrown away.
 *
 * **And this path deletes without asking.** Unlike test-case dedup,
 * which escalates a borderline pair to a judge (ADR 0032), a hint at or
 * above this threshold is dropped where it stands, recorded only as an
 * info line. That is why the number has to follow the model rather than
 * being documented and remembered.
 */
const SEMANTIC_DEDUP_THRESHOLD_BY_MODEL: Readonly<Record<string, number>> = {
  'sentence-transformers/all-MiniLM-L6-v2': 0.882,
  'text-embedding-3-small': 0.88,
}

/** Used for a model nobody has measured. High on purpose: see
 * `perModelValue`. Exported because the tests assert the contract. */
export const UNMEASURED_SEMANTIC_DEDUP_THRESHOLD = 0.95

/**
 * Resolve the semantic-dedup kill switch at call time from
 * `HINT_SEMANTIC_DEDUP_ENABLED`. Default ON.
 *
 * Truthy values: `1`, `true`, `yes`, `on` (case-insensitive,
 * whitespace-trimmed). Anything else — including the literal `false` /
 * `0` / `off` — disables the layer entirely; on a disabled run,
 * `upsertHints` behaves byte-for-byte as it would without this layer.
 *
 * Read at call time (not cached at module load) so flipping the flag
 * via the dashboard / SSM / an env-only redeploy takes effect without
 * a rebuild — same contract as the other hint-related resolvers
 * (`resolveEfficacyRerankEnabled`, `resolveRetrievalMode`).
 */
export function resolveSemanticDedupEnabled(): boolean {
  const raw = process.env.HINT_SEMANTIC_DEDUP_ENABLED?.trim().toLowerCase()
  // Default ON — opt-out, not opt-in. An unset value is the production
  // default; explicit `false` / `0` / `off` turns the layer off.
  if (raw === undefined || raw === '') return true
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/**
 * Resolve the cosine-similarity threshold from
 * `HINT_SEMANTIC_DEDUP_THRESHOLD`. Default
 * the value measured for whichever embedding model is configured.
 *
 * Falls back to the default on unset / non-numeric / out-of-range
 * values. Cosine on unit-normalized vectors lives in [-1, 1]; an env
 * value outside that range can't be a meaningful threshold (2 would
 * never fire; -2 would fire on everything), so we treat it as a typo
 * and fall back to the default rather than honoring it. The fallback —
 * not a silent clamp — keeps operator misconfig observable: the layer
 * keeps working at its documented default instead of changing behavior
 * in a subtle way the operator didn't ask for.
 */
export function resolveSemanticDedupThreshold(): number {
  const fromModel = () => perModelValue(
    SEMANTIC_DEDUP_THRESHOLD_BY_MODEL,
    UNMEASURED_SEMANTIC_DEDUP_THRESHOLD,
    'hint duplicate threshold',
  )
  const raw = process.env.HINT_SEMANTIC_DEDUP_THRESHOLD?.trim()
  if (!raw) return fromModel()
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fromModel()
  if (parsed < -1 || parsed > 1) return fromModel()
  return parsed
}

export type UpsertLogger = (level: 'info' | 'warn' | 'error', message: string) => void

export interface UpsertHintsInput {
  workspaceId: string
  variantId: string
  runId: string
  source: HintSource
  sourceTestName?: string
  applicationId?: string
  candidates: HintCandidate[]
  log?: UpsertLogger
  /** The run's usage sink.
   *
   * Every hint written here is embedded, and every embed costs money. There
   * was once no way to pass a sink down to `tryEmbedHint`, so all of
   * that spend was invisible: it reached neither the run's rollup nor the
   * org's usage figure. Optional, matching every other sink parameter in
   * the codebase, but an in-run caller that omits it is under-reporting. */
  usageSink?: LlmUsageSink
}

export interface UpsertResult {
  inserted: number
  reinforced: number
  superseded: number
  /**
   * Candidates that matched a hint authored within the grace window
   * (see `GRACE_RUN_COUNT`) and were skipped on this pass. Inserts
   * (no existing match) are never held back; only reinforce/supersede
   * branches respect the grace rule. The check is keyed off
   * `match.sourceRunId ∈ recentRunIds`, so it protects freshly
   * authored hints from being re-touched within their grace window
   * — including the current run, which is always in that set. It does
   * NOT enforce a global "one reinforcement per hint per run"
   * invariant for older hints; an out-of-grace hint can still be
   * reinforced multiple times within a single run if multiple
   * candidates match it. Per-run dedup for older hints is a separate
   * follow-up.
   */
  gracedOut: number
  evicted: number
  /** Hints that failed an error-severity rule in hintSpec and were not persisted. */
  validationRejected: number
  /**
   * Candidates silently dropped by the write-time semantic-dedup layer
   * because their embedding was within
   * `HINT_SEMANTIC_DEDUP_THRESHOLD` cosine of an existing variant hint.
   * The matching existing hint is NOT touched — no confirmationCount
   * bump, no lastConfirmedAt refresh, no re-embed. Distinct from
   * `validationRejected` (which is policy-driven hint-spec failure) and
   * from `reinforced`/`superseded` (which mutate the existing hint).
   * See the in-loop "semantic dedup" block below for the rationale.
   */
  semanticDropped: number
}

/**
 * Upsert a batch of candidate learnings for one variant in one run.
 *
 * Decision order for each candidate:
 *   1. Sanitize + validate. Invalid → `validationRejected`.
 *   2. Semantic dedup (gated on
 *      `HINT_SEMANTIC_DEDUP_ENABLED`, default ON). Cosine-similarity
 *      check against existing variant hints; on hit above threshold the
 *      candidate is silently dropped (no insert, no reinforce — the
 *      matching hint is untouched). Counts to `semanticDropped`.
 *   3. Exact-match dedup (`findMatch`):
 *        - No match → insert new hint.
 *        - Match, contradiction → supersede (overwrite selector/pattern,
 *          reset confirmationCount).
 *        - Match, no contradiction → reinforce (increment
 *          confirmationCount). Grace-window matches are held back
 *          (`gracedOut`).
 *
 * After all candidates are processed, enforce the per-variant cap by
 * soft-deleting lowest-scoring hints (preferring non-grace victims).
 *
 * Batch consistency: candidates that match each other within the same
 * batch are collapsed on the fly — the in-memory `existing` array is
 * updated after each insert so subsequent candidates see the new entry
 * for BOTH the semantic and the exact-match check.
 */
export async function upsertHints(
  input: UpsertHintsInput
): Promise<UpsertResult> {
  // Built once and handed to every embed below. Spread-when-present
  // so a caller with no sink passes `{}` and the embed behaves exactly as it
  // did before, rather than receiving an explicit undefined.
  const embedOpts = input.usageSink ? { usageSink: input.usageSink } : {}
  const result: UpsertResult = {
    inserted: 0,
    reinforced: 0,
    superseded: 0,
    gracedOut: 0,
    evicted: 0,
    validationRejected: 0,
    semanticDropped: 0,
  }

  if (!input.candidates || input.candidates.length === 0) return result

  // Resolve the semantic-dedup knobs once per upsert call so the env
  // can't flip mid-batch and yield half-deduped output. Both helpers
  // read `process.env` directly so a test can still override the flag
  // between calls.
  const semanticDedupEnabled = resolveSemanticDedupEnabled()
  const semanticDedupThreshold = resolveSemanticDedupThreshold()
  const embeddingDimensions = resolveEmbeddingDimensions()

  // Snapshot of current state — we'll mutate this array in-memory as we
  // go so within-batch collisions collapse correctly.
  const existing: IHint[] = await hintRepo.findAllForVariant(input.variantId)

  // Grace-run set: hints authored by a recent run are protected from
  // mid-run reinforcement/supersession on this pass. Reused below
  // by `enforceCap` for eviction partitioning — single fetch, two uses.
  const recentRunIds = await getRecentRunIds(input.variantId, GRACE_RUN_COUNT)

  for (const rawCandidate of input.candidates) {
    // Sanitize before validation: strip hardcoded data values from
    // selectors so the hint can be saved in generic form. Returns a
    // new object — does not mutate the input. Patterns + sanitize +
    // validate all live in hintSpec.ts (single source of truth).
    const candidate = sanitizeHintCandidate(rawCandidate)

    // Reject vague/unactionable hints up front. Rules live in hintSpec.ts
    // and the same constraints are shown to agents via their prompt tools,
    // so this is defense-in-depth against LLM drift, not a surprise.
    const validation = validateHint(candidate)
    if (!validation.valid) {
      result.validationRejected++
      if (input.log) {
        const ruleList = validation.errors.map(r => r.id).join(', ')
        const preview = (candidate.pattern || candidate.element || candidate.selector || '').slice(0, 60)
        input.log('warn', `Rejected hint (${ruleList}): ${candidate.category} — ${preview}`)
      }
      continue
    }
    for (const w of validation.warnings) {
      if (input.log) {
        const preview = (candidate.pattern || candidate.element || candidate.selector || '').slice(0, 60)
        input.log('warn', `Hint warning (${w.id}): ${candidate.category} — ${preview}`)
      }
    }

    // ── Write-time semantic dedup ─────────────────────────────────────
    //
    // Compute the candidate's embedding once and reuse it for both the
    // similarity check (here) AND the insert path (below) when dedup
    // misses. This is the only embed call per candidate on the insert
    // path — re-embedding inside the insert branch would double the
    // round-trip and the auditor-visible spend.
    //
    // Implementation note: we run a direct in-memory cosine sweep via
    // the same `rankByCosine` primitive `MongoHintRetriever` uses for
    // its dense ranking, rather than calling the hybrid retriever's
    // `.query()`. The runtime retriever's `finalScore` is the RRF
    // fusion `Σ 1/(60 + rank)` — for hybrid that score is on a
    // wildly different scale (~0.03 for a top-1 dual-list hit) and
    // is not directly comparable to a cosine threshold. The dense
    // primitive IS cosine, the same number RRF would fuse, so we
    // call it directly to preserve the single-source-of-truth
    // similarity signal without entangling threshold semantics with
    // RRF tuning. The `existing` array is already in memory (loaded
    // above), carries `vector` for both pre-existing AND just-
    // inserted hints (see `synthesizeHint` below), and caps at ~30
    // entries (`MAX_HINTS_PER_VARIANT`) — so the cosine pass is
    // sub-millisecond. No extra DB round trip per candidate.
    //
    // Silent-drop rationale: the existing hint's lifecycle is governed
    // by the downstream efficacy loop via real
    // adoption + heal-success telemetry. Bumping `confirmationCount`
    // or refreshing `lastConfirmedAt` on a semantic-similarity hit
    // would resurface the noisy "analyzer extracted this N times"
    // signal the efficacy work was built to replace. Write-time
    // dedup's purpose is to PREVENT store pollution, not to enrich an
    // existing entry. Drop fires BEFORE the grace-window check — grace
    // protects existing hints from mid-run reinforcement, and silent
    // drop never reinforces, so the two policies don't interact.
    let candidateEmbedding: HintEmbeddingResult | null | undefined
    if (semanticDedupEnabled) {
      // Best-effort embed; on failure (provider down, etc.) we fall
      // through to exact-match — better to over-insert than to fail
      // the hint write because the dedup layer couldn't reach the
      // embedding API.
      candidateEmbedding = await tryEmbedHint(candidate as HintEmbedInput, input.log, embedOpts)
      if (candidateEmbedding) {
        // `rankByCosine` filters candidates by dimension match (defense
        // against model-mismatch / corrupted vectors), so the dedup
        // signal naturally respects model swaps the same way runtime
        // retrieval does. `k=1` is all we need — we only care whether
        // the top match clears the threshold.
        const top = rankByCosine(
          candidateEmbedding.vector,
          existing,
          1,
          embeddingDimensions,
        )
        const topScore = top[0]?.denseScore ?? -1
        if (top[0] && topScore >= semanticDedupThreshold) {
          result.semanticDropped++
          if (input.log) {
            const preview = (candidate.pattern || candidate.element || candidate.selector || '').slice(0, 60)
            const matchPreview = (top[0].hint.pattern || top[0].hint.element || top[0].hint.selector || '').slice(0, 60)
            input.log(
              'info',
              `Semantic-dropped hint (cosine=${topScore.toFixed(3)} ≥ ${semanticDedupThreshold}, match=${top[0].hint._id}): ` +
                `${candidate.category} — ${preview} ↔ ${matchPreview}`,
            )
          }
          continue
        }
      }
    }

    const match = findMatch(existing, candidate)

    // Grace hold-back: if the matched hint was authored by a run
    // in the grace window, skip whatever update would have happened
    // (reinforce or supersede) on this pass. Inserts (no match) bypass
    // this check — there's no existing hint to be in the grace window.
    // Holding back keeps freshly authored hints from being re-touched
    // mid-run, now that mid-run extraction can fire multiple
    // times within a single run.
    if (match && recentRunIds.has(match.sourceRunId)) {
      result.gracedOut++
      if (input.log) {
        const preview = (candidate.pattern || candidate.element || candidate.selector || '').slice(0, 60)
        input.log('info', `Grace-skipped update (recent run ${match.sourceRunId}): ${candidate.category} — ${preview}`)
      }
      continue
    }

    if (!match) {
      // Insert: fresh hint, always embed (best-effort). The reuse rule
      // keeps the at-most-one-embed-per-candidate invariant:
      //   - dedup ran, embed succeeded → reuse the successful result.
      //   - dedup ran, embed failed (null) → reuse the null. We do NOT
      //     re-attempt here; persist `pendingEmbed: true` and let the
      //     backfill script pick it up. Re-attempting would mean two
      //     failed provider round trips per candidate when the embed
      //     API is down, multiplied by every candidate in the batch.
      //   - dedup did not run (knob off → `candidateEmbedding` is still
      //     `undefined`) → compute the embedding now, as if the
      //     dedup layer did not exist.
      // The `!== undefined` discriminator distinguishes "dedup-time
      // null result" from "dedup never ran" without an extra flag.
      const embedding =
        candidateEmbedding !== undefined
          ? candidateEmbedding
          : await tryEmbedHint(candidate as HintEmbedInput, input.log, embedOpts)
      const id = await hintRepo.insertHint({
        workspaceId: input.workspaceId,
        variantId: input.variantId,
        applicationId: input.applicationId,
        source: input.source,
        category: candidate.category,
        element: candidate.element,
        selector: candidate.selector,
        pattern: candidate.pattern,
        antipattern: candidate.antipattern,
        // Structured extraction — pass-through; candidates
        // without it (pattern-matched, heal-side LLM emissions
        // without the structured shape, custom hints from the admin
        // UI) leave these undefined and the persistence layer treats
        // them as absent.
        insight: candidate.insight,
        evidenceCitation: candidate.evidenceCitation,
        generalizabilityScope: candidate.generalizabilityScope,
        antiPatternStructured: candidate.antiPatternStructured,
        sourceRunId: input.runId,
        sourceTestName: input.sourceTestName,
        embedding,
      })
      // Reflect the insert in the in-memory snapshot so later candidates
      // in the same batch can match against it.
      existing.push(synthesizeHint(id, input, candidate, embedding))
      result.inserted++
      continue
    }

    if (isContradiction(match, candidate)) {
      // Supersede: existing pattern/selector/antipattern get overwritten
      // → vector is stale by definition, always re-embed. Build embed
      // input from the merged post-supersede state so the vector
      // reflects the final document.
      const merged: HintEmbedInput = {
        category: match.category,
        element: candidate.element ?? match.element,
        pattern: candidate.pattern ?? match.pattern,
        selector: candidate.selector ?? match.selector,
        antipattern: candidate.antipattern ?? match.antipattern,
      }
      const embedding = await tryEmbedHint(merged, input.log, embedOpts)
      await hintRepo.supersedeHint(match._id, {
        selector: candidate.selector,
        pattern: candidate.pattern,
        antipattern: candidate.antipattern,
        // Structured fields — overwrite alongside the legacy
        // fields so the stored hint stays internally consistent (a
        // superseded hint's `insight` would otherwise describe the
        // OLD advice). Undefined values leave the stored field as-is
        // (covers the heal-side / pattern-matched cases that don't
        // emit the structured shape).
        insight: candidate.insight,
        evidenceCitation: candidate.evidenceCitation,
        generalizabilityScope: candidate.generalizabilityScope,
        antiPatternStructured: candidate.antiPatternStructured,
        lastConfirmedByRunId: input.runId,
        embedding,
      })
      // Update in-memory copy so further within-batch matches see new state.
      match.selector = candidate.selector
      if (candidate.pattern !== undefined) match.pattern = candidate.pattern
      if (candidate.antipattern !== undefined) match.antipattern = candidate.antipattern
      if (candidate.insight !== undefined) match.insight = candidate.insight
      if (candidate.evidenceCitation !== undefined) match.evidenceCitation = candidate.evidenceCitation
      if (candidate.generalizabilityScope !== undefined) match.generalizabilityScope = candidate.generalizabilityScope
      if (candidate.antiPatternStructured !== undefined) match.antiPatternStructured = candidate.antiPatternStructured
      match.confirmationCount = 1
      match.failureCount = 0
      applyEmbeddingToMatch(match, embedding)
      result.superseded++
      continue
    }

    // Reinforce: re-embed only when an embed-input field actually
    // changes. Pure metadata/confirmation reinforcements skip the API
    // call entirely. Embed-input fields a reinforce can mutate are
    // `selector` and `antipattern` (`reinforceHint`'s contract).
    const selectorChanged =
      candidate.selector !== undefined && candidate.selector !== match.selector
    const antipatternChanged =
      candidate.antipattern !== undefined && candidate.antipattern !== match.antipattern
    let reinforceEmbedding: HintEmbeddingResult | null | undefined = undefined
    if (selectorChanged || antipatternChanged) {
      const merged: HintEmbedInput = {
        category: match.category,
        element: match.element,
        pattern: match.pattern,
        selector: candidate.selector ?? match.selector,
        antipattern: candidate.antipattern ?? match.antipattern,
      }
      reinforceEmbedding = await tryEmbedHint(merged, input.log, embedOpts)
    }

    await hintRepo.reinforceHint(match._id, {
      lastConfirmedByRunId: input.runId,
      selector: candidate.selector,
      antipattern: candidate.antipattern,
      // Structured fields — overwrite when the reinforcing
      // candidate supplies them so a re-emission with a tighter
      // `evidenceCitation` or corrected `insight` lands. Undefined
      // leaves the stored value untouched (consistent with the
      // legacy field handling above; covers heal-side / pattern-
      // matched cases that don't emit the structured shape).
      insight: candidate.insight,
      evidenceCitation: candidate.evidenceCitation,
      generalizabilityScope: candidate.generalizabilityScope,
      antiPatternStructured: candidate.antiPatternStructured,
      resetFailureCount: true,
      embedding: reinforceEmbedding,
    })
    match.confirmationCount = (match.confirmationCount || 0) + 1
    match.failureCount = 0
    if (candidate.selector !== undefined) match.selector = candidate.selector
    if (candidate.antipattern !== undefined) match.antipattern = candidate.antipattern
    if (candidate.insight !== undefined) match.insight = candidate.insight
    if (candidate.evidenceCitation !== undefined) match.evidenceCitation = candidate.evidenceCitation
    if (candidate.generalizabilityScope !== undefined) match.generalizabilityScope = candidate.generalizabilityScope
    if (candidate.antiPatternStructured !== undefined) match.antiPatternStructured = candidate.antiPatternStructured
    if (reinforceEmbedding !== undefined) applyEmbeddingToMatch(match, reinforceEmbedding)
    result.reinforced++
  }

  // Reuse the grace-run set captured before the candidate loop — same
  // semantic, no need for a second TestRun query.
  result.evicted = await enforceCap(input.variantId, recentRunIds, input.log)
  await purgeInactiveHints(input.variantId, input.log)

  return result
}

/**
 * Enforce the hard ceiling on active hints for a variant.
 *
 * Semantics: the cap is a HARD upper bound. When exceeded, evict enough
 * hints to bring the count back to MAX_HINTS_PER_VARIANT. Prefer to
 * keep grace-protected (from recent runs) hints, but if the only way
 * to satisfy the cap is to evict some of them, do so.
 *
 * Eviction order: all non-grace ascending by score, then grace ascending
 * by score. Within each partition, tiebreak by oldest `lastConfirmedAt`.
 *
 * "Score" here is `evictionScore` — the
 * confirmation/recency `computeScore` optionally scaled by the hint's
 * efficacy multiplier when `HINT_EFFICACY_RERANK` is on. Flag off (the
 * default) → `evictionScore` is exactly `computeScore`, so eviction
 * order is plain `computeScore` order. Flag on → a proven-
 * ineffective hint sinks below a merely-old one and is evicted first.
 *
 * Parameterized on `recentRunIds` so the cleanup script can pass an
 * empty set (treat everything as non-grace) without duplicating the
 * logic. Exported for that reason.
 */
export async function enforceCap(
  variantId: string,
  recentRunIds: Set<string>,
  log?: UpsertLogger
): Promise<number> {
  // Resolve at call time so a mid-process env flip
  // (`MAX_HINTS_PER_VARIANT=...`) takes effect without a rebuild —
  // matches the resolver-at-call-time pattern shared with the other
  // hint knobs (semantic dedup, efficacy rerank, analyzer context).
  const cap = resolveMaxHintsPerVariant()
  const count = await hintRepo.countActiveForVariant(variantId)
  if (count <= cap) return 0

  const overage = count - cap
  const all = await hintRepo.findAllForVariant(variantId)
  const active = all.filter(l => l.active !== false)

  // Sort ascending by score, then by oldest lastConfirmedAt first.
  const sorted = [...active].sort((a, b) => {
    const scoreDiff = evictionScore(a) - evictionScore(b)
    if (scoreDiff !== 0) return scoreDiff
    const aTime = a.lastConfirmedAt ? new Date(a.lastConfirmedAt).getTime() : 0
    const bTime = b.lastConfirmedAt ? new Date(b.lastConfirmedAt).getTime() : 0
    return aTime - bTime
  })

  const nonGrace = sorted.filter(l => !recentRunIds.has(l.sourceRunId))
  const grace = sorted.filter(l => recentRunIds.has(l.sourceRunId))
  const victims = [...nonGrace, ...grace].slice(0, overage)

  // `entries()` for the rank rather than `indexOf`: the rank is just the
  // loop position, and searching the list for the element it is already
  // holding is both quadratic over the overage and dependent on object
  // identity. The score is computed once per victim for the same reason.
  for (const [rank, victim] of victims.entries()) {
    const wasGrace = recentRunIds.has(victim.sourceRunId)
    const score = evictionScore(victim)
    // Same facts the log line below carries, persisted on the note
    // itself. The run log is not kept per note, so a note
    // evicted months ago has no explanation anywhere else.
    await hintRepo.deactivateHint(
      victim._id,
      `Removed to make room at the ${cap}-note limit. It scored ` +
        `${score.toFixed(2)}, among the lowest of the notes on file. ` +
        (wasGrace
          ? 'It came from a recent run, so it went only after the older notes. '
          : 'It had not been confirmed recently. ') +
        `Note ${rank + 1} of ${overage} removed.`,
    )
    if (log) {
      const tag = wasGrace ? 'grace' : 'aged'
      const desc = victim.element || (victim.pattern || '').slice(0, 40) || victim._id
      log('info',
        `Evicted hint (${tag}, score=${score}, ${victim.source}/${victim.category}): ${desc}`
      )
    }
  }

  return victims.length
}

/**
 * Hard-delete inactive hints beyond MAX_HINTS_PER_VARIANT.
 * Evicts lowest-scoring, oldest-first. Prevents unbounded growth
 * of deactivated rules.
 */
async function purgeInactiveHints(
  variantId: string,
  log?: UpsertLogger
): Promise<number> {
  // Same resolver-at-call-time pattern as `enforceCap` above — both
  // arms of the bound (the inactive-count threshold and the slice
  // length) must use the same value or a mid-process env flip would
  // produce inconsistent purge arithmetic.
  const cap = resolveMaxHintsPerVariant()
  const all = await hintRepo.findAllForVariant(variantId)
  const inactive = all.filter(l => l.active === false)
  if (inactive.length <= cap) return 0

  const sorted = [...inactive].sort((a, b) => {
    const scoreDiff = evictionScore(a) - evictionScore(b)
    if (scoreDiff !== 0) return scoreDiff
    const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0
    const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0
    return aTime - bTime
  })
  const victims = sorted.slice(0, inactive.length - cap)
  for (const v of victims) {
    await Hint.findByIdAndDelete(v._id)
  }
  if (victims.length > 0) {
    log?.('info', `Purged ${victims.length} inactive hint(s) beyond cap`)
  }
  return victims.length
}

/**
 * Fetch the last N run IDs for a variant. Used by `upsertHints` to
 * compute the grace set. One query per upsert call, returns a Set for
 * O(1) membership checks during eviction partitioning.
 */
async function getRecentRunIds(variantId: string, count: number): Promise<Set<string>> {
  const ids = await runRepo.findRecentRunIdsForVariant(variantId, count)
  return new Set(ids)
}

/**
 * Build a minimal in-memory hint record after an insert so the batch
 * loop can match subsequent candidates against it. Not a real Mongoose
 * document — just enough fields for `matchKey` and scoring to work.
 */
function synthesizeHint(
  id: string,
  input: UpsertHintsInput,
  candidate: HintCandidate,
  embedding: HintEmbeddingResult | null
): IHint {
  const now = new Date()
  return {
    _id: id,
    variantId: input.variantId,
    applicationId: input.applicationId,
    source: input.source,
    category: candidate.category,
    element: candidate.element,
    selector: candidate.selector,
    pattern: candidate.pattern,
    antipattern: candidate.antipattern,
    sourceRunId: input.runId,
    sourceTestName: input.sourceTestName,
    createdAt: now,
    confirmationCount: 1,
    lastConfirmedAt: now,
    lastConfirmedByRunId: input.runId,
    failureCount: 0,
    active: true,
    ...(embedding
      ? {
          vector: embedding.vector,
          embeddingModel: embedding.embeddingModel,
          embeddingDimensions: embedding.embeddingDimensions,
          embeddedAt: embedding.embeddedAt,
          pendingEmbed: false,
        }
      : { pendingEmbed: true }),
  } as IHint
}

/** Mirror an embedding update onto the in-memory match snapshot so
 * within-batch deduplication sees consistent state. */
function applyEmbeddingToMatch(
  match: IHint,
  embedding: HintEmbeddingResult | null
): void {
  if (embedding) {
    match.vector = embedding.vector
    match.embeddingModel = embedding.embeddingModel
    match.embeddingDimensions = embedding.embeddingDimensions
    match.embeddedAt = embedding.embeddedAt
    match.pendingEmbed = false
  } else {
    match.pendingEmbed = true
  }
}
