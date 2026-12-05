import { randomUUID } from 'crypto'
import {
  Hint,
  type IHint,
  type HintSource,
  type HintCategory,
  type HintEvidenceCitation,
  type HintGeneralizabilityScope,
  type HintKind,
  type HintProposalStatus,
} from '@server/db/models/Hint.js'
import type { HintEmbeddingResult } from './retrieval/embed.js'
import type { HintPhase } from './efficacy.js'

/**
 * Repository for the standalone `hints` collection.
 *
 * Replaces the previous `Variant.lessonsLearned` embedded array. Callers should
 * use this module for all reads and writes — never touch the Hint model
 * directly from feature code.
 */

export interface NewHintInput {
  workspaceId: string
  variantId: string
  applicationId?: string
  source: HintSource
  category: HintCategory
  element?: string
  selector?: string
  pattern?: string
  antipattern?: string
  // ── Structured extraction. All nullable — callers without it
  // (pattern-matched candidates, healer-side extraction, custom
  // hints from the admin UI) omit these. Persistence copies them
  // through verbatim.
  insight?: string
  evidenceCitation?: HintEvidenceCitation
  generalizabilityScope?: HintGeneralizabilityScope
  antiPatternStructured?: string
  sourceRunId: string
  sourceTestName?: string
  // ── Operator-pinned stateful-entity hints. All
  // optional — older callers don't supply these. Operators set them
  // via the hint POST endpoint when pinning a hint they want the
  // analyzer to treat as scope-overlapping (entity + state) for the
  // evidence-attachment match.
  /** Structured entity scope ('order', 'subscription'). When set
   * alongside `state` + `hintKind`, the signal extractor uses
   * the overlapping-scope match path. */
  entity?: string
  /** Structured state scope ('paid', 'subscribed'). Paired with
   * `entity`. */
  state?: string
  /** Categorical bucket — see `HintKind`. Operator-pinned hints
   * should always carry one when they describe a stateful-data
   * concern; older custom hints omit it. */
  hintKind?: HintKind
  /** Proposal lifecycle. Defaults to 'active' at the schema level;
   * operator-pinned hints can override to start as 'proposed' if
   * they want triage UX parity with analyzer-synthesized hints. */
  proposalStatus?: HintProposalStatus
  /** Stable hash for the analyzer's exact-fingerprint match
   * path. Computed by the caller (the hints route in
   * `routes/hints.ts`) via `computeFingerprint` with a sentinel
   * \`errorText\` when the operator pins a hint with structured
   * (entity, state). Older callers and non-stateful operator
   * hints omit this field — the analyzer then falls back to
   * overlapping-scope match for them. */
  fingerprint?: string
  /** Optional: if provided, used as the _id. Otherwise a UUID is generated. */
  id?: string
  /** Optional embedding payload. Tri-state:
   *   - object → embedding fields persisted, `pendingEmbed: false`
   *   - explicit `null` → caller's best-effort embed failed; persist
   *     `pendingEmbed: true` so the backfill script picks it up
   *   - `undefined` (omitted) → no embedding fields touched (the
   *     Mongoose default of `pendingEmbed: false` applies on insert);
   *     useful for migrations / tests that don't care about retrieval */
  embedding?: HintEmbeddingResult | null
}

export interface ReinforceInput {
  lastConfirmedByRunId: string
  selector?: string
  antipattern?: string
  // Structured extraction. Reinforce overwrites these fields
  // when the candidate supplies them — a re-emission with a more
  // grounded `evidenceCitation` or a corrected `insight` should land
  // on the stored doc, not be silently dropped. Undefined means "no
  // change" (consistent with how `selector`/`antipattern` already
  // behave on the reinforce write).
  insight?: string
  evidenceCitation?: HintEvidenceCitation
  generalizabilityScope?: HintGeneralizabilityScope
  antiPatternStructured?: string
  /** Reset failureCount to 0 on confirmation. Default false. */
  resetFailureCount?: boolean
  /** Optional re-embedding result. Pass when an embed-input field
   * (`selector` / `antipattern`) actually changed; omit otherwise to
   * preserve the existing vector. Use `null` to explicitly mark the
   * hint as pending re-embed (best-effort embed failed in the caller). */
  embedding?: HintEmbeddingResult | null
}

/**
 * Find active hints for a variant, sorted by confirmationCount desc.
 */
export async function findActiveForVariant(
  variantId: string,
  maxCount?: number
): Promise<IHint[]> {
  const query = Hint.find({ variantId, active: true }).sort({ confirmationCount: -1 })
  if (maxCount !== undefined) query.limit(maxCount)
  return query.lean<IHint[]>().exec()
}

/**
 * Find every hint for a variant regardless of active flag.
 *
 * Tombstoned hints (those flagged by "Delete Agent Memory" — see
 * `deleteAllForVariant`) are excluded — the Hints page UI lists this
 * for display + edit, and showing rows the user explicitly removed
 * would be confusing. Analytics hydration uses `hydrateHintsById`
 * which DOES include tombstoned so summaries hydrate for the dead-
 * hints view; the two reads have intentionally different posture.
 */
export async function findAllForVariant(variantId: string): Promise<IHint[]> {
  return Hint.find({ variantId, deletedAt: { $exists: false } }).lean<IHint[]>().exec()
}

/** Scope + cap for the hint-efficacy analytics read.
 * Every field is optional — an empty filter reads the whole corpus
 * (capped). `workspaceIds` is the plural form an org-wide Analytics
 * filter expands to; `workspaceId` is the single-workspace narrow.
 * They are mutually exclusive in practice (see `routes/bi.ts`'s
 * `parseFilter`), but if both arrive the singular wins. */
export interface EfficacyReadFilter {
  workspaceId?: string
  workspaceIds?: string[]
  applicationId?: string
  variantId?: string
  /** Hard cap on documents returned — bounds the analytics payload. */
  limit?: number
}

/**
 * Read hints for the workspace-scoped hint-efficacy analytics surface.
 *
 * Returns BOTH active and inactive hints — the corpus rollup needs to
 * count proven-ineffective ("dead-weight") hints, and a hint that was
 * auto-deactivated for poor efficacy is exactly that. Filtering to
 * `active: true` here would hide the dead weight the report exists to
 * surface.
 *
 * Sorted by `adoptedCount` descending so the most-evidenced hints —
 * the ones whose efficacy rate actually means something — sit at the
 * top of the (capped) result. The analytics service ranks them
 * further client-side; this ordering only governs which rows survive
 * the `limit` cap.
 *
 * Pure read — no lifecycle, no writes. The one analytics reader of
 * the `Hint` collection's efficacy counters.
 */
export async function findForEfficacyReport(
  filter: EfficacyReadFilter,
): Promise<IHint[]> {
  const query: Record<string, unknown> = {
    // Exclude tombstoned hints — they were removed via "Delete Agent
    // Memory" and shouldn't count toward the running-system corpus
    // rollup. Dead-weight inactive hints (auto-deactivated for poor
    // efficacy) are NOT tombstoned and DO still count — see this
    // function's main docstring.
    deletedAt: { $exists: false },
  }
  if (filter.workspaceId) query.workspaceId = filter.workspaceId
  else if (filter.workspaceIds && filter.workspaceIds.length > 0) {
    query.workspaceId = { $in: filter.workspaceIds }
  }
  if (filter.applicationId) query.applicationId = filter.applicationId
  if (filter.variantId) query.variantId = filter.variantId
  // Project out the dense embedding `vector` (~1.5k floats per hint) —
  // the efficacy report needs only counters and a few display strings,
  // so excluding it keeps the read lightweight at corpus scale.
  const cursor = Hint.find(query).sort({ adoptedCount: -1 }).select('-vector')
  if (filter.limit !== undefined) cursor.limit(filter.limit)
  return cursor.lean<IHint[]>().exec()
}

/**
 * Insert a new hint. Caller-supplied id is honored; otherwise a UUID is used.
 * Returns the persisted document id.
 */
export async function insertHint(input: NewHintInput): Promise<string> {
  const now = new Date()
  const id = input.id || randomUUID()
  // The fingerprint is computed at the route layer (application/)
  // and passed in via `input.fingerprint` when the caller is
  // pinning an operator hint with structured scope. domain/ stays
  // pure of the signal-extraction module to
  // preserve the layering direction (domain doesn't import from
  // application/).
  await Hint.create({
    _id: id,
    workspaceId: input.workspaceId,
    variantId: input.variantId,
    applicationId: input.applicationId,
    source: input.source,
    category: input.category,
    element: input.element,
    selector: input.selector,
    pattern: input.pattern,
    antipattern: input.antipattern,
    // Structured extraction — nullable per-field passthrough.
    insight: input.insight,
    evidenceCitation: input.evidenceCitation,
    generalizabilityScope: input.generalizabilityScope,
    antiPatternStructured: input.antiPatternStructured,
    // Operator-pinned stateful fields.
    entity: input.entity,
    state: input.state,
    hintKind: input.hintKind,
    proposalStatus: input.proposalStatus,
    fingerprint: input.fingerprint,
    sourceRunId: input.sourceRunId,
    sourceTestName: input.sourceTestName,
    createdAt: now,
    confirmationCount: 1,
    lastConfirmedAt: now,
    lastConfirmedByRunId: input.sourceRunId,
    failureCount: 0,
    active: true,
    // Embedding fields. Caller passed a successful embed
    // → spread it. Caller passed null (best-effort embed failed) →
    // mark pending. Caller passed undefined → unchanged (e.g. a unit
    // test that doesn't care about retrieval).
    ...(input.embedding
      ? {
          vector: input.embedding.vector,
          embeddingModel: input.embedding.embeddingModel,
          embeddingDimensions: input.embedding.embeddingDimensions,
          embeddedAt: input.embedding.embeddedAt,
          pendingEmbed: false,
        }
      : input.embedding === null
        ? { pendingEmbed: true }
        : {}),
  })
  return id
}

/**
 * Reinforce an existing hint — increment confirmationCount, refresh timestamps,
 * optionally update mutable fields like selector/antipattern.
 */
export async function reinforceHint(
  hintId: string,
  input: ReinforceInput
): Promise<void> {
  const updates: Record<string, unknown> = {
    lastConfirmedAt: new Date(),
    lastConfirmedByRunId: input.lastConfirmedByRunId,
  }
  if (input.selector !== undefined) updates.selector = input.selector
  if (input.antipattern !== undefined) updates.antipattern = input.antipattern
  // Structured fields — overwrite when the reinforcing
  // candidate supplies them. Undefined leaves the stored value
  // untouched (consistent with the legacy field handling above).
  if (input.insight !== undefined) updates.insight = input.insight
  if (input.evidenceCitation !== undefined) updates.evidenceCitation = input.evidenceCitation
  if (input.generalizabilityScope !== undefined) updates.generalizabilityScope = input.generalizabilityScope
  if (input.antiPatternStructured !== undefined) updates.antiPatternStructured = input.antiPatternStructured
  if (input.resetFailureCount) updates.failureCount = 0
  // Re-embedding. Caller computes the new embedding when
  // an embed-input field actually changed and passes it through;
  // we just persist. Null marks the hint pending re-embed (caller's
  // best-effort attempt failed).
  if (input.embedding) {
    updates.vector = input.embedding.vector
    updates.embeddingModel = input.embedding.embeddingModel
    updates.embeddingDimensions = input.embedding.embeddingDimensions
    updates.embeddedAt = input.embedding.embeddedAt
    updates.pendingEmbed = false
  } else if (input.embedding === null) {
    updates.pendingEmbed = true
  }

  await Hint.updateOne(
    { _id: hintId },
    {
      $set: updates,
      $inc: { confirmationCount: 1 },
    }
  )
}

/**
 * Record that a test guided by this hint failed.
 */
export async function markHintFailure(hintId: string): Promise<void> {
  await Hint.updateOne(
    { _id: hintId },
    {
      $set: { lastFailedAt: new Date() },
      $inc: { failureCount: 1 },
    }
  )
}

// ── Hint-efficacy counters ────────────────────────────────────────
//
// The `Hint` schema declares `injectedCount` / `adoptedCount` /
// `effectiveCount` (and the pre-existing `failureCount`). These four
// functions are the only writers.
// Each is a bare `$inc` keyed by `_id` — the hint-efficacy loop calls
// them best-effort, so a missing hint (id that no longer resolves) is
// a silent no-op rather than an error: `updateOne` matching zero docs
// is not a failure.
//
// `incrementInjectedCounts` fires at the `fetchHintsForAgent` retrieval
// seam for every hint handed to an agent. `markHintAdopted` /
// `markHintEffective` / `markHintFailure` fire from the hint-adoption
// auditor: the LLM judges adoption, and effectiveness
// vs. failure is DERIVED — `effective` = adopted AND the heal
// verification passed, `failure` = adopted AND it still failed.
// Effectiveness is never LLM-judged.

/**
 * Increment `injectedCount` for a batch of hints in one round trip.
 *
 * Called once per retrieval at the `fetchHintsForAgent` seam — every
 * hint returned to an agent counts as one injection. Batched via
 * `updateMany` so a k=10 retrieval is a single write, not ten. Empty
 * input is a no-op.
 */
export async function incrementInjectedCounts(hintIds: string[]): Promise<void> {
  if (hintIds.length === 0) return
  await Hint.updateMany({ _id: { $in: hintIds } }, { $inc: { injectedCount: 1 } })
}

// ── Per-phase efficacy counters ───────────────────────────────────
//
// Adoption is judged separately per agent (heal: pre/post diff;
// generator: spec-vs-advice). To report adoption HONESTLY we
// split the counters by phase: the per-phase rate divides a phase's
// adoptions by that SAME phase's injections, instead of dividing
// heal-only adoptions by all-phase injections.
//
// ADOPTED / EFFECTIVE: the per-phase writers bump the all-phase total
// (`adoptedCount`/`effectiveCount`, the effective/rated classification
// basis) ALONGSIDE the per-phase field — same unit, same seam.
//
// INJECTED is the exception: `recordPhaseInjected` bumps ONLY the
// per-phase field, NOT the all-phase `injectedCount`. The two live at
// different seams and count different units — `injectedCount` is bumped
// per RETRIEVAL EVENT at `fetchHintsForAgent` (`incrementInjectedCounts`),
// while the per-phase denominator is bumped per (hint, audited test) at
// the adoption auditor. Bumping the all-phase total here too would
// double-count it.

const PHASE_FIELDS: Record<HintPhase, { injected: string; adopted: string; effective: string }> = {
  healer: {
    injected: 'injectedCountHealer',
    adopted: 'adoptedCountHealer',
    effective: 'effectiveCountHealer',
  },
  generator: {
    injected: 'injectedCountGenerator',
    adopted: 'adoptedCountGenerator',
    effective: 'effectiveCountGenerator',
  },
}

/**
 * Increment the per-phase injection DENOMINATOR for a batch of hints.
 *
 * Unlike `incrementInjectedCounts` (which fires at the raw
 * `fetchHintsForAgent` seam and counts the all-phase total per
 * retrieval event), this is called from the adoption auditor with the
 * per-(hint, audited test) DEDUPED injected set — so the denominator
 * shares the numerator's unit: adoption is judged once per audited test
 * (deduped across that test's attempts), and injection is counted the
 * same way. Empty input is a no-op.
 */
export async function recordPhaseInjected(hintIds: string[], phase: HintPhase): Promise<void> {
  if (hintIds.length === 0) return
  await Hint.updateMany({ _id: { $in: hintIds } }, { $inc: { [PHASE_FIELDS[phase].injected]: 1 } })
}

/**
 * Record that an injected hint's advice was adopted in `phase` — bumps
 * BOTH the all-phase `adoptedCount` (the rating basis) and the
 * per-phase counter. Written by the phase's adoption auditor from the
 * LLM judge's per-hint verdict.
 */
export async function recordPhaseAdoption(hintId: string, phase: HintPhase): Promise<void> {
  await Hint.updateOne(
    { _id: hintId },
    { $inc: { adoptedCount: 1, [PHASE_FIELDS[phase].adopted]: 1 } },
  )
}

/**
 * Record that an adopted hint was effective in `phase` — bumps both the
 * all-phase `effectiveCount` and the per-phase counter. DERIVED (caller
 * asserts adopted AND verification passed); never LLM-judged.
 */
export async function recordPhaseEffective(hintId: string, phase: HintPhase): Promise<void> {
  await Hint.updateOne(
    { _id: hintId },
    { $inc: { effectiveCount: 1, [PHASE_FIELDS[phase].effective]: 1 } },
  )
}

/**
 * Overwrite a hint's selector/pattern/antipattern in place when a newer
 * candidate contradicts the stored one for the same element. Resets
 * confirmationCount to 1 — the old count belonged to the old advice.
 */
export async function supersedeHint(
  hintId: string,
  input: {
    element?: string
    selector?: string
    pattern?: string
    antipattern?: string
    // Structured extraction. Supersede overwrites the advice
    // wholesale by definition; the structured fields must follow
    // (otherwise a superseded hint's `insight` would still describe
    // the OLD advice). Undefined leaves the stored value as-is —
    // legitimate when the new candidate has the older shape, in which
    // case the stale structured fields stay alongside the updated
    // legacy fields. (Mixing shapes is rare but supported.)
    insight?: string
    evidenceCitation?: HintEvidenceCitation
    generalizabilityScope?: HintGeneralizabilityScope
    antiPatternStructured?: string
    lastConfirmedByRunId: string
    /** Re-embedding for the new embed-input shape. Should always be
     * provided here — supersede mutates pattern/selector/antipattern,
     * so the existing vector is stale by definition. Null marks the
     * hint as pending re-embed (best-effort failure). */
    embedding?: HintEmbeddingResult | null
  }
): Promise<void> {
  const now = new Date()
  const updates: Record<string, unknown> = {
    lastConfirmedAt: now,
    lastConfirmedByRunId: input.lastConfirmedByRunId,
    confirmationCount: 1,
    failureCount: 0,
  }
  if (input.element !== undefined) updates.element = input.element
  if (input.selector !== undefined) updates.selector = input.selector
  if (input.pattern !== undefined) updates.pattern = input.pattern
  if (input.antipattern !== undefined) updates.antipattern = input.antipattern
  // Structured fields follow the same "$set when supplied,
  // leave-as-is when undefined" semantics as the legacy fields above.
  if (input.insight !== undefined) updates.insight = input.insight
  if (input.evidenceCitation !== undefined) updates.evidenceCitation = input.evidenceCitation
  if (input.generalizabilityScope !== undefined) updates.generalizabilityScope = input.generalizabilityScope
  if (input.antiPatternStructured !== undefined) updates.antiPatternStructured = input.antiPatternStructured
  if (input.embedding) {
    updates.vector = input.embedding.vector
    updates.embeddingModel = input.embedding.embeddingModel
    updates.embeddingDimensions = input.embedding.embeddingDimensions
    updates.embeddedAt = input.embedding.embeddedAt
    updates.pendingEmbed = false
  } else if (input.embedding === null) {
    updates.pendingEmbed = true
  }

  await Hint.updateOne({ _id: hintId }, { $set: updates })
}

/**
 * Soft-delete: flip `active` to false. Reversible. Never hard-deletes.
 *
 * **The reason is required.** This used to write the flag alone,
 * which left a note removed from memory with no record anywhere of why.
 * On one app, 45 of 145 notes were off and not one could be explained
 * without querying the database directly — including a note adopted 4
 * times out of 4 with zero failures. A note that disappears is exactly
 * the case an operator needs explained, and it was the one case that
 * explained nothing.
 *
 * Required rather than optional on purpose: an optional reason is a
 * reason that gets omitted, which is how this happened. All three
 * callers now state their own.
 */
export async function deactivateHint(hintId: string, reason: string): Promise<void> {
  await Hint.updateOne({ _id: hintId }, { $set: { active: false, deactivationReason: reason } })
}

/** The words that mark a hint as learned from the site rate-limiting a
 * run: a 429 or "too many requests". Fixed on purpose. The repair below
 * looks once at hints saved before extraction began skipping rate-limited
 * failures, so it does not follow the extraction rule's later changes. */
const RATE_LIMIT_HINT_TEXT = /\b429\b|too many requests/i

/** Sources whose hints were learned from a failure. `analyzer` is the
 * older name, which can't be split after the fact. A person's own
 * `custom` hints, and hints learned from heals, are never touched. */
const FAILURE_LEARNED_SOURCES = ['failure-analysis', 'analyzer'] as const

/** Retire hints learned from the site rate-limiting a run, once per hint.
 *
 * Looks at failure-learned hints not yet reviewed (`rateLimitReviewedAt`
 * absent) whose pattern or antipattern mentions a 429 or "too many
 * requests". An active one is turned off with `reason`, as
 * `deactivateHint` does. Every one looked at is stamped reviewed, an
 * inactive one included, so a hint a person turns back on later is never
 * turned off again: `reactivateHint` leaves the stamp alone. Tombstoned
 * hints are skipped.
 *
 * Idempotent: a second call finds nothing unreviewed. A start with
 * nothing to do makes one read and no write, the same no-work check the
 * healer-counter backfill makes at every start. */
export async function retireRateLimitHints(
  reason: string,
  now: Date = new Date(),
): Promise<{ deactivated: number; reviewed: number }> {
  const matching = {
    source: { $in: [...FAILURE_LEARNED_SOURCES] },
    rateLimitReviewedAt: { $exists: false },
    deletedAt: { $exists: false },
    $or: [{ pattern: RATE_LIMIT_HINT_TEXT }, { antipattern: RATE_LIMIT_HINT_TEXT }],
  }
  // After the first start every match is stamped, so this read is the
  // whole of every later start: it stops at the first match, and the
  // writes below run only when there is one.
  if (!(await Hint.exists(matching))) return { deactivated: 0, reviewed: 0 }
  const deactivated = await Hint.updateMany(
    { ...matching, active: true },
    { $set: { active: false, deactivationReason: reason, rateLimitReviewedAt: now } },
  )
  const alreadyOff = await Hint.updateMany(matching, { $set: { rateLimitReviewedAt: now } })
  return {
    deactivated: deactivated.modifiedCount,
    reviewed: deactivated.modifiedCount + alreadyOff.modifiedCount,
  }
}

/** Bring saved hints up to date with hint texts that changed: each hint
 * whose `pattern` is exactly one of `rewrite`'s old texts gets the new
 * text, and each hint whose `pattern` is exactly one of `retire` is
 * tombstoned the way a deleted hint is (`deletedAt` set, `active: false`,
 * and the `retireReason` every write of `active: false` states).
 *
 * For hints the pattern catalog wrote, whose saved text is the catalog's
 * own wording: when the catalog's advice turns out wrong, the saved copies
 * would keep it. Matching the exact old text leaves a hint a person edited
 * alone. A rewritten hint is marked `pendingEmbed`, so its search vector is
 * made again from the new text. Tombstoned hints are skipped.
 *
 * Idempotent: once rewritten or tombstoned, no hint matches again. A start
 * with nothing to do makes one read and no write. */
export async function rewriteHintTexts(
  rewrite: ReadonlyArray<{ from: string; to: string }>,
  retire: readonly string[],
  retireReason: string,
  now: Date = new Date(),
): Promise<{ rewritten: number; retired: number }> {
  const live = { deletedAt: { $exists: false } }
  const old = [...rewrite.map(r => r.from), ...retire]
  if (!(await Hint.exists({ ...live, pattern: { $in: old } }))) return { rewritten: 0, retired: 0 }
  let rewritten = 0
  for (const { from, to } of rewrite) {
    const r = await Hint.updateMany({ ...live, pattern: from }, { $set: { pattern: to, pendingEmbed: true } })
    rewritten += r.modifiedCount
  }
  const retired = retire.length
    ? (await Hint.updateMany({ ...live, pattern: { $in: [...retire] } }, { $set: { deletedAt: now, active: false, deactivationReason: retireReason } })).modifiedCount
    : 0
  return { rewritten, retired }
}

/** Reverse a soft-delete — flip `active` back to true.
 *
 * Clears the reason in the same write. A stale explanation
 * outliving the state it described is worse than none: it would read as
 * "this note is deleted because X" on a note that is live. */
export async function reactivateHint(hintId: string): Promise<void> {
  await Hint.updateOne(
    { _id: hintId },
    { $set: { active: true }, $unset: { deactivationReason: '' } },
  )
}

/**
 * Reverse every soft-delete for a variant at once — the "Reactivate
 * all" affordance on the Agent Memory page.
 *
 * **Why this lives here.** The route used to run its own
 * `Hint.updateMany({ active: false }, { $set: { active: true } })`,
 * which set the flag and left the reason behind. A note brought back
 * that way would have read as "removed because it was evicted at the
 * cap" while sitting live in the corpus. Two reactivation paths meant
 * two reactivation rules, and only one of them was right. There is
 * now one rule, and both paths spell it the same way.
 *
 * **Tombstones stay out.** The old route filtered on `active: false`
 * alone, so it also revived hints wiped by "Delete Agent Memory".
 * Those are invisible on the page — the list query filters
 * `deletedAt` — but retrieval filters only on `active`, so a wipe
 * followed by "Reactivate all" quietly put the deleted corpus back in
 * front of the agents with nothing on screen to say so. Excluding
 * them is a behavior change, made here because this is the query
 * that had the bug.
 *
 * Workspace-scoped like `deleteAllForVariant`, so a misrouted
 * variantId cannot reach across tenants. Returns the count revived.
 */
export async function reactivateAllForVariant(
  variantId: string,
  workspaceId: string,
): Promise<number> {
  const result = await Hint.updateMany(
    { variantId, workspaceId, active: false, deletedAt: { $exists: false } },
    { $set: { active: true }, $unset: { deactivationReason: '' } },
  )
  return result.modifiedCount ?? 0
}

/**
 * Tombstone every hint for a variant — active and inactive alike.
 * Powers the "Delete Agent Memory" affordance on the Hints page,
 * which wipes the variant's entire learned corpus from the running
 * system in one shot. Workspace-scoped so a misrouted variantId
 * can't reach across tenants. Returns the count tombstoned.
 *
 * **Tombstone, not hard-delete.** The earlier implementation
 * called `Hint.deleteMany` and claimed "nothing references hint ids
 * externally." That was wrong: `HintRetrieval` rows in the BI store
 * (`ottotester_bi`) record hint ids by value at retrieval time.
 * Hard-deleting Hint docs left those rows with dangling refs that
 * surfaced as raw UUIDs on the Agent Memory analytics page. We now
 * set `deletedAt: <now>` + `active: false` instead:
 *   - The hints stop being retrieved (`active: true` filter on every
 *     retrieval path).
 *   - The hints stop appearing on the Hints page (the list query
 *     filters `deletedAt: { $exists: false }`).
 *   - The hints still hydrate via `hydrateHintsById` so the Agent
 *     Memory analytics page can resolve summaries for the retrievals
 *     they back.
 * Re-running "Delete Agent Memory" is idempotent — the matched count
 * is identical to the prior `deleteMany` semantics for the caller's
 * "we wiped N entries" message.
 */
export async function deleteAllForVariant(
  variantId: string,
  workspaceId: string,
): Promise<number> {
  const result = await Hint.updateMany(
    { variantId, workspaceId, deletedAt: { $exists: false } },
    {
      $set: {
        deletedAt: new Date(),
        active: false,
        // Every write of `active: false` on a hint states why.
        // A wipe is the one deactivation whose cause is obvious from
        // the other fields, but "every writer except that one" is a
        // harder rule to keep than "every writer", and a hint evicted
        // at the cap and later wiped would otherwise keep an
        // explanation that is no longer the whole story.
        deactivationReason: 'Removed when Agent Memory was cleared for this variant.',
      },
    },
  )
  return result.modifiedCount ?? 0
}

/**
 * Count active hints for a variant without hauling full documents.
 * Used by the cap enforcement path to decide whether to run eviction.
 */
export async function countActiveForVariant(variantId: string): Promise<number> {
  return Hint.countDocuments({ variantId, active: true }).exec()
}

/**
 * Bulk insert (used by the one-off migration from embedded array to standalone
 * collection). Each input must already carry its final id.
 */
export async function bulkInsertHints(inputs: NewHintInput[]): Promise<number> {
  if (inputs.length === 0) return 0
  const now = new Date()
  const docs = inputs.map(input => ({
    _id: input.id || randomUUID(),
    workspaceId: input.workspaceId,
    variantId: input.variantId,
    applicationId: input.applicationId,
    source: input.source,
    category: input.category,
    element: input.element,
    selector: input.selector,
    pattern: input.pattern,
    antipattern: input.antipattern,
    // Structured extraction — same passthrough as `insertHint`.
    insight: input.insight,
    evidenceCitation: input.evidenceCitation,
    generalizabilityScope: input.generalizabilityScope,
    antiPatternStructured: input.antiPatternStructured,
    sourceRunId: input.sourceRunId,
    sourceTestName: input.sourceTestName,
    createdAt: now,
    confirmationCount: 1,
    lastConfirmedAt: now,
    lastConfirmedByRunId: input.sourceRunId,
    failureCount: 0,
    active: true,
    // Embedding fields per insertHint's logic.
    ...(input.embedding
      ? {
          vector: input.embedding.vector,
          embeddingModel: input.embedding.embeddingModel,
          embeddingDimensions: input.embedding.embeddingDimensions,
          embeddedAt: input.embedding.embeddedAt,
          pendingEmbed: false,
        }
      : input.embedding === null
        ? { pendingEmbed: true }
        : {}),
  }))
  const result = await Hint.insertMany(docs, { ordered: false })
  return result.length
}

/**
 * Find hints whose embedding is missing or stale and need backfill.
 *
 * "Pending" means either:
 *   - `pendingEmbed: true` was explicitly set (best-effort embed failed
 *     during a hint write); OR
 *   - `vector` is absent (legacy hints predating RAG, or hints whose
 *     embedding model changed and they were never re-embedded).
 *
 * Excludes inactive (soft-deleted) hints — backfilling vectors for
 * hints that won't be retrieved is wasted spend.
 *
 * Used by the backfill script.
 */
export async function findHintsPendingEmbed(
  opts: { limit?: number } = {}
): Promise<IHint[]> {
  const query = Hint.find({
    active: true,
    $or: [{ pendingEmbed: true }, { vector: { $exists: false } }, { vector: null }],
  }).sort({ createdAt: 1 })
  if (opts.limit) query.limit(opts.limit)
  return query.lean<IHint[]>().exec()
}

/** Atomic update of just the embedding fields. Clears `pendingEmbed`.
 * Used by the backfill script. */
export async function setHintEmbedding(
  hintId: string,
  embedding: HintEmbeddingResult
): Promise<void> {
  await Hint.updateOne(
    { _id: hintId },
    {
      $set: {
        vector: embedding.vector,
        embeddingModel: embedding.embeddingModel,
        embeddingDimensions: embedding.embeddingDimensions,
        embeddedAt: embedding.embeddedAt,
        pendingEmbed: false,
      },
    }
  )
}

/** Mark a hint pending re-embed. Used by the backfill script when an
 * individual embed call fails so the next pass picks it up. */
export async function markHintPendingEmbed(hintId: string): Promise<void> {
  await Hint.updateOne({ _id: hintId }, { $set: { pendingEmbed: true } })
}

// ── Operator-pinned stateful-entity hints ─────────────────────────

/** Update the structured fields on an existing hint WITHOUT
 * resetting confirmation/effectiveness counts. Distinct from
 * `supersedeHint` (which is the "new advice contradicts old"
 * path and DOES reset). Operator edits of the structured tags
 * (entity, state, hintKind, proposalStatus) are categorization,
 * not advice changes — the count history stays accurate.
 *
 * Re-computing the fingerprint when entity/state changes is the
 * route layer's responsibility (it's the only caller and lives
 * in application/, which can import the signal-extraction
 * module). Pass `fingerprint: null` here to explicitly clear
 * the field; pass undefined to leave it untouched. */
export async function updateHintStructuredFields(
  hintId: string,
  input: {
    entity?: string | null
    state?: string | null
    hintKind?: NonNullable<IHint['hintKind']> | null
    proposalStatus?: HintProposalStatus | null
    fingerprint?: string | null
  },
): Promise<void> {
  const $set: Record<string, unknown> = {}
  const $unset: Record<string, unknown> = {}
  const stash = (key: keyof typeof input, dbField: string) => {
    const v = input[key]
    if (v === undefined) return
    if (v === null) $unset[dbField] = ''
    else $set[dbField] = v
  }
  stash('entity', 'entity')
  stash('state', 'state')
  stash('hintKind', 'hintKind')
  stash('proposalStatus', 'proposalStatus')
  stash('fingerprint', 'fingerprint')

  const update: Record<string, unknown> = {}
  if (Object.keys($set).length > 0) update.$set = $set
  if (Object.keys($unset).length > 0) update.$unset = $unset
  if (Object.keys(update).length === 0) return // no-op

  await Hint.updateOne({ _id: hintId }, update)
}

// ── Analyzer feedback loop ─────────────────────────────────────────

/** Read hints relevant to Stage-1 signal extraction matching.
 * Returns active hints (for evidence-attachment) and dismissed
 * hints (for fingerprint-based suppression). Stale and proposed
 * hints are excluded; they don't affect dedup.
 *
 * **Soft-delete discipline.** `active: true` is required in the
 * filter — a hint the operator has soft-deleted via the Hint
 * Memory UI should NEITHER receive evidence attachments NOR
 * suppress new proposals. Treating `active: false` rows as
 * matchable would either hide real signals (when a stale-but-
 * dismissed hint suppresses a fresh pattern) or attach evidence
 * to hints the operator explicitly disabled. An earlier version
 * conflated the legacy `active` toggle with the new `proposalStatus`
 * lifecycle.
 *
 * Projection is tight (only fields the extractor's matching
 * logic reads) so the wire payload stays small. */
export async function findHintsForMatching(
  variantId: string,
): Promise<Array<{
  _id: string
  variantId: string
  proposalStatus?: 'active' | 'dismissed' | 'proposed' | 'stale'
  fingerprint?: string
  hintKind?: IHint['hintKind']
  entity?: string
  state?: string
}>> {
  const docs = await Hint.find(
    {
      variantId,
      active: true,
      // Schema default for proposalStatus is 'active', so legacy
      // hints without the field count as active. The query
      // explicitly includes both 'active' and 'dismissed' for
      // documents that DO carry the field.
      $or: [
        { proposalStatus: 'active' },
        { proposalStatus: 'dismissed' },
        { proposalStatus: { $exists: false } },
      ],
    },
    {
      _id: 1,
      variantId: 1,
      proposalStatus: 1,
      fingerprint: 1,
      hintKind: 1,
      entity: 1,
      state: 1,
    },
  ).lean<Array<{
    _id: string
    variantId: string
    proposalStatus?: 'active' | 'dismissed' | 'proposed' | 'stale'
    fingerprint?: string
    hintKind?: IHint['hintKind']
    entity?: string
    state?: string
  }>>()

  return docs
}

/** Append one evidence attachment to an existing hint's
 * `evidenceAttachments` array. The extractor calls this for
 * each `EvidenceAttachmentProposal` it emits.
 *
 * Idempotent on `fingerprint` — re-running the extractor on
 * the same observation window does NOT double-attach. Mongo's
 * `$addToSet`-equivalent for sub-documents is the verbose
 * `$ne` filter + `$push`; we do it that way rather than via
 * a transaction because the cost of a duplicate attachment
 * (on a re-emit) is small and a duplicate prevention guard
 * is cheap to add at this seam. */
export async function appendHintEvidence(
  hintId: string,
  attachment: {
    attachedAt: Date
    basisRunIds: string[]
    fingerprint: string
    hintKind: NonNullable<IHint['hintKind']>
    matchReason: string
  },
): Promise<{ appended: boolean }> {
  const result = await Hint.updateOne(
    {
      _id: hintId,
      // Skip when an attachment with this fingerprint is already
      // present — keeps idempotency.
      'evidenceAttachments.fingerprint': { $ne: attachment.fingerprint },
    },
    { $push: { evidenceAttachments: attachment } },
  )
  return { appended: (result.modifiedCount ?? 0) > 0 }
}
