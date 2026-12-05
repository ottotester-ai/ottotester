import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

/**
 * Hint — a learning captured from planner, generator, healer, or analyzer agents.
 *
 * Standalone collection linked to Variant by `variantId`. Previously lived as an
 * embedded array (`Variant.lessonsLearned`) but that caused whole-document
 * validation failures and write amplification. Each hint is its own
 * record with its own identity, provenance, and lifecycle — it belongs in its
 * own collection.
 */

/** What taught the lesson.
 *
 * This used to mix two questions. `generator` named who decided (the
 * generator agent), `healer` named what taught it (a heal, decided by
 * the analyzer), so the field could answer neither reliably. Now that
 * the analyzer is the only writer, "who" is a constant and the field
 * records the artifact.
 *
 * Three legacy values are still readable. Only `healer` is remapped by
 * the boot backfill, to `heal-analysis`, because the analyzer did decide
 * those and the rename is true.
 *
 * `analyzer` stays: a row written by that path cannot be split into
 * failure or generated-script after the fact, and a migration that
 * guesses is worse than one that admits the gap.
 *
 * `generator` stays, and the distinction is load-bearing. It means the
 * generator filed the note itself with nothing judging it. That is NOT
 * the same as `generated-script`, which means the analyzer read a
 * finished script and decided. Mapping one onto the other would erase
 * the only way to tell judged notes from unjudged ones. */
export type HintSource =
  | 'generated-script'
  | 'failure-analysis'
  | 'heal-analysis'
  /** A person typed it on the Agent Memory screen. */
  | 'custom'
  /** Legacy. */
  | 'generator'
  | 'healer'
  | 'analyzer'
/** What a lesson is about.
 *
 * `structure` was removed and `syntax` added. `structure` had
 * no definition, so it became the bucket for anything that did not fit
 * the others, and it filled with generic Playwright advice like "wrap
 * each step in test.step()" that teaches nothing about the app under
 * test. `syntax` exists because the pattern catalog's most reliable
 * rules — how `browser_run_code_unsafe` handles statements, for example — were
 * being remapped onto `structure` and were indistinguishable from that
 * advice. Notes stored under `structure` before this keep the value;
 * nothing writes it now. */
export type HintCategory =
  | 'selector'
  | 'assertion'
  | 'timing'
  | 'interaction'
  | 'navigation'
  | 'syntax'
  /** Legacy. Written by older code; no producer emits it. */
  | 'structure'

/** Proposal lifecycle for the analyzer feedback loop.
 *
 *   - 'active'    — read by the planner. Default for all hints predating
 *                   the loop (back-compat) and for the operator-pinned + healer-
 *                   /generator-authored hints that always shipped active.
 *   - 'proposed'  — analyzer-synthesized; awaiting operator approval.
 *                   NOT read by the planner. Visible in the Hint Memory
 *                   UI for triage.
 *   - 'dismissed' — operator rejected. Suppresses future re-proposals of
 *                   the same fingerprint (see `fingerprint`). NOT read
 *                   by the planner.
 *   - 'stale'     — decay job flipped an unused active hint to stale.
 *                   NOT read by the planner; operator decides to
 *                   reactivate or dismiss. See the decay job in the
 *                   nightly maintenance sweep (lands with 5F.2). */
export type HintProposalStatus = 'active' | 'proposed' | 'dismissed' | 'stale'

/** Categorical bucket the 5F signal extractor assigns when it
 * synthesizes a hint from observed runs. Stage 2 (LLM synthesis,
 * lands with 5F.2) refines the choice; Stage 1 emits the
 * conservative initial classification.
 *
 * Six values, chosen to cover the universe of stateful-test-data
 * pathologies the design doc enumerates:
 *
 *   - 'state-precondition'            — test needs state X established before its
 *                                       happy-path action runs (account exists, cart
 *                                       has items, etc.).
 *   - 'fresh-data-needed'             — test consumes a unique value (email, code,
 *                                       username) and must use a fresh one each run.
 *   - 'pool-exhaustion'               — a pool's `available` count dropped below
 *                                       its low watermark; refill needed.
 *   - 'pool-quarantine-trend'         — a pool is accumulating quarantined rows
 *                                       beyond a tolerable ratio; the app may have
 *                                       a bug that's eating values.
 *   - 'negative-test-expected-conflict' — a negative test is being misclassified
 *                                       as a precondition-consumed failure; the
 *                                       healer's fast-path is firing wrongly.
 *   - 'app-bug-suspected'             — pattern doesn't fit the above and looks
 *                                       like a real defect in the system under
 *                                       test. Catch-all; flagged for human review. */
export type HintKind =
  | 'state-precondition'
  | 'fresh-data-needed'
  | 'pool-exhaustion'
  | 'pool-quarantine-trend'
  | 'negative-test-expected-conflict'
  | 'app-bug-suspected'

/** Side-channel evidence the analyzer attaches to an EXISTING
 * (operator-pinned) hint when a new signal matches its scope.
 * Stored as a sub-doc array on the target hint instead of
 * creating a competing proposal, so the operator sees enriched
 * evidence on the hint they already approved rather than a
 * parallel triage item. */
export interface IHintEvidenceAttachment {
  /** When the analyzer attached this evidence. */
  attachedAt: Date
  /** The runs whose failures contributed the signal. Stored as
   * ids so the UI can deep-link to the run-detail page. */
  basisRunIds: string[]
  /** Stage-1-computed fingerprint of the signal. Lets the
   * extractor cheaply detect "already attached this evidence —
   * skip" on subsequent runs.  */
  fingerprint: string
  /** The signal's `hintKind` classification — captured so the
   * operator can see what the analyzer thought the signal was. */
  hintKind: HintKind
  /** Free-text reason from Stage 1 ("matched by overlapping
   * scope" vs "matched by exact fingerprint"). */
  matchReason: string
}

/** Scope at which a hint is intended to apply. Set by the
 * analyzer's structured extraction; older hints (description-only)
 * carry `undefined`. Retrieval doesn't filter on this yet — capture
 * + persist now, surface in retrieval ranking later. */
export type HintGeneralizabilityScope =
  | 'this-test'
  | 'this-page'
  | 'this-application'
  | 'framework-wide'

/** Evidence the hint was extracted FROM. At least one field
 * must be set when present. Optional fields let the analyzer cite the
 * most-specific grounding it has (a frame number on a screenshot, a
 * line in the test source, an index in the trace's action list); the
 * `freeform` escape hatch covers cases where none of the typed slots
 * fit. Older hints carry `undefined`. */
export interface HintEvidenceCitation {
  failureIndex?: number
  line?: number
  screenshotFrame?: number
  traceEventIndex?: number
  freeform?: string
}

export interface IHint extends Document<string> {
  _id: string

  workspaceId: string

  /** Foreign key to Variant._id */
  variantId: string

  /** Denormalized for cross-variant queries; optional to keep migration simple */
  applicationId?: string

  source: HintSource
  category: HintCategory

  element?: string
  selector?: string
  pattern?: string
  antipattern?: string

  // ── Structured extraction fields ─────────────────────────────────
  // Set by the analyzer's tightened extraction discipline. ALL fields
  // here are nullable so older hints (with `description`-only shape
  // — `pattern` carries the loose description) keep working unchanged
  // in retrieval, the formatter, the Hint Memory UI, and the text
  // index (which continues to read `pattern`/`antipattern`/etc.).
  //
  // For new hints, the persistence layer derives `pattern` from
  // `insight` + `antiPatternStructured` so legacy readers see the
  // same shape they always did, while the structured fields carry the
  // richer signal for future retrieval/UI work.

  /** Actionable advice — the analyzer's primary "what to do" emission.
   * Replaces the old loose `description` blob. Nullable for back-compat
   * with older hints. */
  insight?: string
  /** Citation pointing at the failure / line / screenshot / trace step
   * the hint was extracted from. Groundedness signal — lets a reviewer
   * audit whether the hint actually maps to real evidence. */
  evidenceCitation?: HintEvidenceCitation
  /** Scope at which the hint applies. Captured today; retrieval doesn't
   * filter on this yet. */
  generalizabilityScope?: HintGeneralizabilityScope
  /** Structured antipattern — the pattern the hint warns AGAINST. The
   * loose `antipattern` field stays for back-compat with retrieval's
   * text index + the formatter; this field carries the same content
   * for new structured hints in a form a future UI can render
   * separately. Required-when-applicable: when the hint is about
   * avoiding a pattern, the analyzer's extraction-tool schema requires
   * this field. */
  antiPatternStructured?: string

  /** Run that first produced this hint — required */
  sourceRunId: string
  sourceTestName?: string

  createdAt: Date

  /** Lifecycle — how often has this hint been seen again in later runs */
  confirmationCount: number
  lastConfirmedAt: Date
  lastConfirmedByRunId?: string

  /** Failure tracking — how often a test guided by this hint subsequently failed */
  failureCount: number
  lastFailedAt?: Date

  /** Effectiveness tracking — how often this rule is injected, adopted, and effective.
   * These are ALL-PHASE totals and remain the basis for the
   * effective/rated classification. */
  injectedCount: number
  adoptedCount: number
  effectiveCount: number

  /** Per-phase split of the effectiveness counters. Adoption is
   * judged by a different auditor for each agent — the healer (pre/post
   * diff) and the generator (spec-vs-advice). Reporting adoption
   * HONESTLY needs per-phase numerator AND denominator: a hint injected
   * 38× during generation but adopted only during heals must not show a
   * depressed rate from dividing heal adoptions by all-phase injections.
   * So `adoptionRate(healer) = adoptedCountHealer / injectedCountHealer`.
   * The heal counters are written by the heal adoption auditor; the
   * generator counters by the generator adoption auditor.
   * Additive; absent (not 0) on older rows so the boot backfill can
   * `$exists`-gate, and `$inc` treats a missing field as 0. Read with
   * `?? 0`. The flat totals above stay the rating basis. */
  injectedCountHealer?: number
  injectedCountGenerator?: number
  adoptedCountHealer?: number
  adoptedCountGenerator?: number
  effectiveCountHealer?: number
  effectiveCountGenerator?: number

  /** If auto-deactivated, the reason (e.g. "1/15 effective (7%) — threshold 10%") */
  deactivationReason?: string

  /** When the startup repair that retires hints learned from a site
   * rate-limiting a run looked at this hint (`retireRateLimitHints`).
   * Field presence is the repair's "done" mark: reactivation leaves it
   * alone, so a hint a person turned back on is never turned off again.
   * Absent on every other hint. */
  rateLimitReviewedAt?: Date

  /** Soft-delete: false means do not inject into prompts. Predates
   * `proposalStatus`; kept for back-compat with the Hint Memory UI's
   * existing toggle. The planner's "use this hint?" decision is
   * `active === true && proposalStatus === 'active'`. */
  active: boolean

  /** Tombstone marker for the "Delete Agent Memory" action.
   * Set to the deletion time + flipped `active: false` instead of
   * hard-deleting the document, so analytics — which reads
   * HintRetrieval rows in `ottotester_bi` that reference Hint ids by
   * value — can still hydrate summary/category for hints the user
   * removed from the corpus. Without this, dangling HintRetrieval
   * rows surface as raw UUIDs on the Agent Memory analytics page.
   *
   * Filter discipline:
   *   - Retrieval (planner / RAG): already filters `active: true` so
   *     tombstoned hints are naturally excluded.
   *   - Hints page list + corpus-wide efficacy rollup: filter
   *     `deletedAt: { $exists: false }` so tombstoned aren't shown.
   *   - Analytics hydration (`hydrateHintsById`): NO filter so
   *     summaries survive for the analytics dead-hints + per-hint
   *     effectiveness views.
   *
   * Field-presence semantics (mirrors `Workspace.deletedAt` and
   * `TestSuite.archivedAt`): active rows have NO `deletedAt`;
   * tombstoned rows have a Date. Sparse index keeps the active
   * majority out of the index. */
  deletedAt?: Date

  // ── Analyzer feedback loop ────────────────────────────────────────
  // Additive — every field is optional or has a default that matches
  // legacy behavior. Older hints keep working: they read as
  // proposalStatus='active' (default), no fingerprint, no hintKind,
  // empty evidenceAttachments. Indexed where the signal extractor
  // queries by them.

  /** Where this hint sits in the proposal-approval lifecycle. Defaults
   * to 'active' so legacy hints (everything that existed before this
   * slice) preserve their behavior — the planner reads them
   * unchanged. New analyzer-synthesized hints (from Stage 2, lands
   * with 5F.2) are created with status='proposed' and require operator
   * approval to flip to 'active'. See `HintProposalStatus`. */
  proposalStatus?: HintProposalStatus

  /** Stable hash identifying the underlying pattern this hint
   * represents — computed from `(variantId, entity, state,
   * failureType, normalizedError, targetAction)`. Used by the
   * Stage 1 extractor for deduplication (a fingerprint already
   * present on an active or dismissed hint suppresses re-proposal).
   *
   * Pre-5F hints carry `undefined` — the extractor falls back to
   * the looser overlapping-scope match for them. New analyzer hints
   * always carry one; operator-pinned hints get one assigned at
   * creation by the persistence layer once the hint Memory UI is
   * extended (5F.3).
   *
   * Indexed for the extractor's "do we already have a hint for
   * this fingerprint?" lookup. */
  fingerprint?: string

  /** Categorical bucket — see `HintKind`. Analyzer hints always
   * carry one; pre-5F hints don't. */
  hintKind?: HintKind

  /** Entity component of the structured scope ('order',
   * 'subscription', etc.). Populated by Stage 2's LLM synthesis
   * for analyzer hints (5F.2) and by the Hint Memory UI when
   * operators pin or edit a hint (5F.3). Pre-5F hints carry
   * `undefined`; the extractor's overlapping-scope match
   * requires both `entity` and `state` to be present, so legacy
   * hints only match by exact fingerprint. */
  entity?: string

  /** State component of the structured scope ('paid',
   * 'subscribed'). Same provenance as `entity`. */
  state?: string

  /** The runs whose failures contributed evidence to the signal that
   * produced this hint. Empty / undefined for non-analyzer hints. */
  basisRunIds?: string[]

  /** Side-channel evidence that the analyzer has accumulated on this
   * hint AFTER its creation — used when the extractor finds a new
   * signal whose scope matches an existing operator hint. Instead of
   * proposing a duplicate, the extractor appends here. Empty array
   * for new hints; absent for pre-5F hints (which behave identically
   * to an empty array at read time).
   *
   * Why an array on the hint document rather than a side collection:
   * keeps the operator's read path single-query; the access pattern
   * is always "fetch hint + its evidence together," never "fetch all
   * evidence cross-hint." If volume per hint grows past ~50 entries
   * (unlikely — operators dismiss-or-promote long before that), we'd
   * normalize then. */
  evidenceAttachments?: IHintEvidenceAttachment[]

  /** Optional hard deadline for the decay lifecycle. When set, the
   * decay job flips status to 'stale' on this date regardless of
   * `lastConfirmedAt`. Used by operators who know the hint is
   * tied to a temporary app condition (a beta feature toggle, a
   * pending fix). Pre-5F hints carry no expiry. */
  expiresAt?: Date

  // ── Retrieval embedding ───────────────────────────────────────────────
  // Vectors are computed best-effort inside `upsertHints` whenever an
  // embed-input field (`pattern` / `antipattern` / `element` / `selector`
  // / `category`) is created or changed. On embedding-API failure the
  // hint persists with `pendingEmbed: true` so the backfill script can
  // pick it up later — hint authoring never blocks on a flaky API.
  // The retriever filters candidates by `embeddingModel` at query time
  // so a model swap is tolerated as a transient mixed-corpus state.

  /** Dense embedding of the hint's embed-input shape. Length matches
   * `embeddingDimensions`. Absent on freshly-created hints whose embed
   * call failed (see `pendingEmbed`) and on pre-RAG hints awaiting
   * backfill. */
  vector?: number[]

  /** Embedding model id that produced `vector` (e.g.
   * `'text-embedding-3-small'`). Stored per-hint so the retriever can
   * skip vectors from a different model after an env-level model swap. */
  embeddingModel?: string

  /** Vector length declared by the model at embed time. Stored to
   * guard against length drift if the same model id were ever invoked
   * with different `dimensions` settings (Matryoshka truncation, etc.). */
  embeddingDimensions?: number

  /** When `vector` was last computed. Used for observability and to
   * order backfill candidates by stalest-first if needed. */
  embeddedAt?: Date

  /** True when an embedding was attempted but failed (API down, rate
   * limit, etc.) and the hint is queued for backfill. False/absent
   * means either the embedding is current or the hint predates RAG. */
  pendingEmbed?: boolean
}

const HintSchema = new Schema<IHint>({
  _id: { type: String, required: true },
  workspaceId: WORKSPACE_ID_FIELD,
  variantId: { type: String, required: true, index: true },
  applicationId: { type: String, index: true },
  source: {
    type: String,
    // What taught the lesson, not who wrote it. The analyzer
    // is the only writer now, so "who" is a constant and carries no
    // information. `generator`, `healer` and `analyzer` are legacy: the
    // first two are remapped by the boot backfill, and `analyzer` stays
    // because a row written by it cannot be split into failure or
    // generated-script after the fact.
    enum: [
      'generated-script', 'failure-analysis', 'heal-analysis', 'custom',
      'generator', 'healer', 'analyzer',
    ],
    required: true,
  },
  category: {
    type: String,
    // `structure` stays readable for older rows; the
    // emission vocabulary in `_shared/schemas.ts` no longer offers it.
    enum: ['selector', 'assertion', 'timing', 'interaction', 'navigation', 'syntax', 'structure'],
    required: true,
  },
  element: String,
  selector: String,
  pattern: String,
  antipattern: String,
  // Structured extraction. All nullable for back-compat — older
  // hints carry none of these. The text index still keys off the
  // unstructured `pattern`/`antipattern`/etc., so adding these fields
  // doesn't change retrieval today.
  insight: String,
  // Mongoose: subdocument schema with no required fields, since the
  // shape rule "at least one field present" is enforced at the zod
  // validation layer (analyzerDoneTool.inputSchema), not at the Mongo
  // schema. The `_id: false` keeps Mongoose from minting a subdoc id
  // we'd never use.
  evidenceCitation: {
    type: new Schema(
      {
        failureIndex: Number,
        line: Number,
        screenshotFrame: Number,
        traceEventIndex: Number,
        freeform: String,
      },
      { _id: false },
    ),
    default: undefined,
  },
  generalizabilityScope: {
    type: String,
    enum: ['this-test', 'this-page', 'this-application', 'framework-wide'],
  },
  antiPatternStructured: String,
  sourceRunId: { type: String, required: true },
  sourceTestName: String,
  createdAt: { type: Date, default: Date.now },
  confirmationCount: { type: Number, default: 1 },
  lastConfirmedAt: { type: Date, default: Date.now },
  lastConfirmedByRunId: String,
  failureCount: { type: Number, default: 0 },
  lastFailedAt: Date,
  injectedCount: { type: Number, default: 0 },
  adoptedCount: { type: Number, default: 0 },
  effectiveCount: { type: Number, default: 0 },
  // Per-phase splits — additive. `default: undefined` (absent,
  // not 0) so the boot backfill can `$exists`-gate; `$inc` treats a
  // missing field as 0. See IHint JSDoc.
  injectedCountHealer: { type: Number, default: undefined },
  injectedCountGenerator: { type: Number, default: undefined },
  adoptedCountHealer: { type: Number, default: undefined },
  adoptedCountGenerator: { type: Number, default: undefined },
  effectiveCountHealer: { type: Number, default: undefined },
  effectiveCountGenerator: { type: Number, default: undefined },
  deactivationReason: String,
  // No default: presence marks a hint the rate-limit repair has reviewed.
  rateLimitReviewedAt: { type: Date },
  active: { type: Boolean, default: true },
  // No `default` — field-presence semantics. Sparse index keeps the
  // active majority out of the index. See `deletedAt` JSDoc above for
  // the "Delete Agent Memory" tombstone protocol.
  deletedAt: { type: Date, index: true, sparse: true },

  // ── Analyzer feedback loop ────────────────────────────────────────
  // Additive. Older hints carry the field defaults (proposalStatus
  // defaults to 'active' so legacy planner behavior is unchanged).
  proposalStatus: {
    type: String,
    enum: ['active', 'proposed', 'dismissed', 'stale'],
    default: 'active',
    index: true, // planner reads {active: true, proposalStatus: 'active'}
  },
  fingerprint: {
    type: String,
    index: true, // extractor's primary dedup key
    // Sparse: pre-5F hints carry no fingerprint, so the index skips
    // them rather than carrying 1000s of null entries.
    sparse: true,
  },
  hintKind: {
    type: String,
    enum: [
      'state-precondition',
      'fresh-data-needed',
      'pool-exhaustion',
      'pool-quarantine-trend',
      'negative-test-expected-conflict',
      'app-bug-suspected',
    ],
  },
  // entity/state are the structured scope axes the analyzer's
  // overlapping-scope match keys on. Populated by Stage 2 (5F.2)
  // for analyzer hints; populated by the hint Memory UI (5F.3)
  // for operator-pinned hints. Pre-5F hints carry undefined, so
  // only exact-fingerprint matching applies to them.
  entity: { type: String },
  state: { type: String },
  basisRunIds: { type: [String], default: undefined },
  evidenceAttachments: {
    type: [
      new Schema<IHintEvidenceAttachment>(
        {
          attachedAt: { type: Date, required: true },
          basisRunIds: { type: [String], required: true },
          fingerprint: { type: String, required: true },
          hintKind: {
            type: String,
            enum: [
              'state-precondition',
              'fresh-data-needed',
              'pool-exhaustion',
              'pool-quarantine-trend',
              'negative-test-expected-conflict',
              'app-bug-suspected',
            ],
            required: true,
          },
          matchReason: { type: String, required: true },
        },
        { _id: false },
      ),
    ],
    default: undefined,
  },
  expiresAt: { type: Date },

  // Retrieval embedding — see IHint above for semantics.
  // `vector` is intentionally not indexed: in-process cosine over a
  // `{variantId, active}`-filtered candidate set is sub-millisecond at
  // our scale, and Mongo would index float arrays poorly anyway.
  vector: { type: [Number], default: undefined },
  embeddingModel: String,
  embeddingDimensions: Number,
  embeddedAt: Date,
  pendingEmbed: { type: Boolean, default: false },
})

// Compound text index for hybrid retrieval. Equal-weighted
// across the five embed-input fields so dense and lexical search
// see the same content.
//
// Materialization: Mongoose's default `autoIndex: true` creates the
// index on first connect — but production deployments commonly
// disable `autoIndex` to avoid background index builds on startup.
// To guarantee the index materializes regardless of that setting,
// `connectDB` calls `Hint.syncIndexes()` explicitly after connecting
// (`db/connection.ts`). Without that call, hybrid retrieval would
// silently fall back to dense-only with a warn per query on every
// hint fetch.
HintSchema.index({
  element: 'text',
  selector: 'text',
  pattern: 'text',
  antipattern: 'text',
  category: 'text',
})

export const Hint = mongoose.model<IHint>('Hint', HintSchema)
