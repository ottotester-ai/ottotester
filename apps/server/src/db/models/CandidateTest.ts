import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
// Reuse the TestCase priority band — candidates are ordered P0→P3 the
// same way TestCases are; the inference logic is shared via testCases/priority.
import type { TypedAssertion } from '@server/db/models/mcpStep.js'
import type { TestCasePriority } from '@server/db/models/TestPlan.js'

/**
 * CandidateTest — an LLM-proposed (or user-authored) test case
 * candidate, scoped to an Application, derived from a reference doc
 * uploaded under that Application.
 *
 * Why a separate collection (not embedded on `Application`):
 *   - Mongo `$text` (BM25) requires a top-level collection — the
 *     RAG retrieval recipe we mirror from `domain/hints/retrieval/`
 *     uses RRF over cosine + `$text`, and `$text` doesn't index
 *     subdoc-array fields.
 *   - Each candidate has its own lifecycle (proposer version, user
 *     edits, cascade semantics on ref-doc delete) that reads more
 *     naturally as a first-class entity than a property of an app.
 *   - 16 MB doc-size ceiling on `Application` is a real risk with
 *     embedded — each candidate carries a 1536-float embedding
 *     (~6 KB) plus prose; multiple PRDs per app × multiple
 *     scenarios each could push the doc toward the limit.
 *   - Aligns with the precedent set by `Hint` — derived
 *     learnings get their own collection, with their own
 *     repository owning lifecycle.
 *
 * Reference docs themselves stay embedded on `Application`
 * because they're bounded (5 MB per file, 500 KB
 * extracted-text cap per app, ~5–10 docs realistically). Candidates
 * derived from them aren't bounded the same way.
 *
 * Shape mirrors the planner's `tests[]` output schema
 * (`apps/server/src/application/mcp/tools/done.planner.ts`) so
 * matched candidates are ready for planner refinement at run time
 * without a schema-conversion step. The one difference: candidate
 * `steps[].expect` uses only the `freeform` assertion kind (the
 * proposer has no DOM knowledge yet), while planner-produced steps
 * eventually carry typed assertions (`text_equals`, `url_matches`,
 * etc.). Freeform is already first-class in the planner schema, so
 * the handoff is lossless.
 */

// ── Closed enums ──────────────────────────────────────────────

/** Aligns with the planner's `tests[].intent` enum so a matched
 * candidate can pass `intent` through verbatim. Three kinds
 * (validation/error-handling were folded into negative). */
export type CandidateTestIntent =
  | 'happy-path'
  | 'negative'
  | 'edge-case'

/** User-action taxonomy. Different axis from `Hint.category` (which
 * describes Playwright artifact types — selector / timing / etc.).
 * These describe what the user is *doing* in the app. Multi-select
 * (a "create user with admin role" candidate gets both
 * `authentication` and `create`). Closed enum at v1; deliberately
 * extensible by adding values + bumping `proposerVersion` so existing
 * candidates re-tag on re-extraction. Tags are display-only at
 * retrieval — they filter the UI list but don't constrain RRF. */
export type CandidateTestTag =
  | 'authentication'
  | 'search'
  | 'create'
  | 'read'
  | 'update'
  | 'delete'
  | 'validation'
  | 'navigation'
  | 'permissions'

export const CANDIDATE_TEST_TAGS: readonly CandidateTestTag[] = [
  'authentication',
  'search',
  'create',
  'read',
  'update',
  'delete',
  'validation',
  'navigation',
  'permissions',
]

/** Provenance — distinguishes LLM-proposed candidates (from a
 * reference doc via the candidate-proposer job) from user-authored
 * additions made via the Candidates UI's "+ Add manually" action.
 * Re-extraction never overwrites `user-created` rows; it also never
 * overwrites `proposed` rows whose `userEdited` flag is true. */
export type CandidateTestSource = 'proposed' | 'user-created'

// ── Step shape ────────────────────────────────────────────────

/** Freeform assertion — matches the `kind: 'freeform'` variant in the
 * planner's typed-assertion union. The proposer can't emit typed
 * assertions (`text_equals`, `url_matches`, etc.) because it has no
 * live DOM to ground them; the planner converts these freeforms to
 * concrete typed assertions during the run. */
export interface CandidateStepExpect {
  kind: 'freeform'
  description: string
}

/** One check of a team's test, as its proposed test keeps it. `words` are
 * the expected result's own, which is how the two are matched: a person who
 * changes them makes the check theirs. */
export interface ISourceCheck {
  words: string
  /** The check in the team's code, with each name in it written out. */
  code: string
  /** The typed check that says exactly the same, when a kind does. */
  check?: TypedAssertion
  /** Whether it runs, and fails the test, every time the test does. Absent
   * where the code doesn't say, and on one read before this was kept. */
  runs?: 'always' | 'sometimes'
  /** Whether the team's code swallows its failure. Absent on one read
   * before this was kept. */
  swallowed?: boolean
}

/** The test of a team's own a proposed test was made from. */
export interface ICandidateSourceTest {
  file: string
  title?: string
  /** The round that wrote it couldn't fit all of the test's code, so it may
   * be missing checks. A later read that writes it from all of it clears
   * it. */
  codeLeftOut?: boolean
  /** The code behind its expected results. Absent on one read before this
   * was kept. */
  checks?: ISourceCheck[]
  /** The reader, asked twice, left out a check of the test's own code or
   * gave one it couldn't point at, so it may be missing checks. A later
   * read that finds them all clears it. */
  checksIncomplete?: boolean
  /** Whether the test is signed in when it runs. Absent when its code and
   * the Playwright config don't say. */
  signsIn?: boolean
}

/** One step of a proposed test. Mirrors the planner's
 * `tests[].steps[]` shape: an optional `perform` action and one or
 * more `expect` assertions. */
export interface CandidateTestStep {
  perform?: string
  expect: CandidateStepExpect[]
}

// ── Row type ──────────────────────────────────────────────────

export interface ICandidateTest extends Document<string> {
  _id: string

  workspaceId: string
  applicationId: string

  /** FK to the embedded reference-doc subdoc on `Application` that
   * produced this candidate. `null` when `source === 'user-created'`
   * OR when the source ref doc was deleted and this candidate was
   * orphaned (carried `userEdited === true` and was retained per the
   * cascade rule). Indexed for cascade-on-ref-doc-delete queries. */
  referenceDocId?: string | null

  /** Markdown heading (`### ...`) the candidate was extracted from
   * when the ref doc had heading structure. Traceability surface —
   * the Candidates UI shows "from spec.docx > Authentication" when
   * set. Absent for ref docs with no heading structure (plain `.txt`,
   * single-section `.feature`, etc.). */
  sourceSectionTitle?: string
  /** The part of the reference document this idea belongs to
   * (`IReferenceDoc.parts[].id`). Stamped when the idea is first saved
   * and never moved by a later read: an idea a re-read matches instead
   * of creating keeps its part, so coverage counted under that part
   * stays put. Legacy ideas get one from the boot pass. Absent on
   * user-created and imported-issue ideas. */
  sourcePartId?: string
  /** For an idea from a document of existing tests: the test it came
   * from, by its file and, when each test is its own idea, its title as
   * written. Shown as the idea's Source line. Also what marks this kind:
   * such an idea is matched on a re-read by its document and part, not
   * its text, so two identical tests stay two (see the unique index
   * below and `computeCandidateContentHash`). */
  sourceTest?: ICandidateSourceTest

  // ── External issue-tracker provenance ──
  /** Provider slug (`jira`, ...) when this candidate was proposed from an
   * external issue rather than a reference doc. Set at creation; the UI
   * renders issue provenance when present. v1 is single-source: a
   * candidate links to an issue OR a reference doc, not both. */
  linkedProvider?: string
  /** The workspace connection the issue came through. */
  linkedConnectionId?: string
  /** Stable per-provider issue identity — the dedup/lookup key (never the
   * display key). */
  linkedExternalId?: string
  /** Display key (`PROJ-123`) — shown in provenance, not used for
   * identity. */
  linkedDisplayKey?: string
  /** Raw provider type discriminator (`type.id`) at import. */
  linkedIssueType?: string
  /** Opaque change signal (the issue's revision) this candidate was
   * proposed against — drives idempotent re-propose (unchanged → no-op). */
  linkedRevisionToken?: string
  /** Provenance snapshot at import (diagnostics/history, NOT used for
   * matching — issue titles drift over time). */
  linkedIssueSummary?: string
  linkedProjectId?: string
  linkedProjectKey?: string

  name: string
  description: string
  intent?: CandidateTestIntent
  /** Priority band, `P0`–`P3`, reusing TestCase's `TestCasePriority`.
   * Assigned by the proposer / user-create path via the shared `inferPriority`
   * (never a schema default — an omitted value means inference didn't run, which
   * should surface, not be masked). Drives ordering in the Candidates UI and the
   * discovery prompt-builder. User edits set `userEdited`, protecting the
   * override from re-extraction. */
  priority?: TestCasePriority
  preconditions?: string[]
  steps?: CandidateTestStep[]
  tags: CandidateTestTag[]

  source: CandidateTestSource
  /** Soft-delete. `false` means the candidate is hidden from the UI
   * list (still queryable for audit / restore) and excluded from
   * retrieval. Same pattern Hint uses for deactivated learnings. */
  active: boolean
  /** Set to `true` when a user edits a `proposed` candidate. Protects
   * the edit from being clobbered by a subsequent re-extraction
   * (proposer-version bump or manual re-propose). */
  userEdited: boolean
  /** Flagged `true` when the source ref doc was deleted but this
   * candidate carried `userEdited === true` and was kept. UI surfaces
   * a "originally from <deleted doc>" badge for traceability. */
  wasOrphaned: boolean

  // ── Source check for suggestions that tests use ─────────────
  // A suggestion a test was built from is never deleted by a re-read of
  // its source; it is kept and checked against the fresh proposals
  // instead. These three dates carry that check across a crash or retry.

  /** When the latest re-read of this suggestion's source could not find
   * it any more. The screen shows "No longer in the document" (or
   * "issue"). Cleared when a later re-read finds it again. Set only after
   * a full comparison, never because a comparison could not run. */
  missingFromSourceAt?: Date
  /** Why the last run that tried to write a test from this suggestion
   * did not save one: the writer could not see some steps working in the
   * app, so a test with guessed checks was not kept. `steps` names each
   * one in the writer's words. Shown on the suggestion so the person can
   * change its steps and try again. Cleared when the suggestion is edited
   * or a later run writes a test from it. */
  writeProblem?: { reason: string; steps: string[]; runId: string; at: Date }
  /** Set when a re-read of the source starts and this in-use suggestion
   * is kept instead of deleted. Cleared when that re-read settles. */
  sourceCheckPendingAt?: Date
  /** Set during a pending re-read when a fresh proposal matched this
   * suggestion. Saved as it happens so a retry can still settle it. */
  seenInSourceAt?: Date

  /** SHA-256 of the canonical embed-input shape (name + description +
   * steps). Used by the proposer to skip re-writing unchanged
   * candidates on re-extraction and by future dedup passes within an
   * app (two reference docs proposing the same scenario). */
  contentHash: string

  /** Tag identifying the proposer version that produced this row
   * (e.g. `'propose-candidates@1'`). On bump, re-extraction targets
   * rows with a stale version; rows where `userEdited === true` are
   * skipped. */
  proposerVersion: string

  // ── Retrieval embedding (mirrors Hint) ──────────────────────
  // Vectors are computed best-effort by the proposer transport on
  // candidate write. On embedding-API failure the candidate persists
  // with `pendingEmbed: true` so a future backfill (analogous to
  // `scripts/backfillHintEmbeddings.ts`) can pick it up. The
  // retriever filters candidates by `embeddingModel` at query time
  // so a model swap is tolerated as a transient mixed-corpus state.

  vector?: number[]
  embeddingModel?: string
  embeddingDimensions?: number
  embeddedAt?: Date
  pendingEmbed?: boolean

  createdAt: Date
  updatedAt: Date
  createdBy?: string
}

// ── Schema ────────────────────────────────────────────────────

const CandidateStepSchema = new Schema<CandidateTestStep>(
  {
    perform: { type: String },
    expect: {
      type: [
        new Schema<CandidateStepExpect>(
          {
            kind: { type: String, enum: ['freeform'], required: true, default: 'freeform' },
            description: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      required: true,
      default: [],
    },
  },
  { _id: false },
)

const CandidateTestSchema = new Schema<ICandidateTest>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    applicationId: { type: String, required: true, index: true },
    referenceDocId: { type: String, default: null, index: true },
    sourceSectionTitle: { type: String },
    sourcePartId: { type: String },
    sourceTest: {
      type: new Schema({
        file: { type: String, required: true },
        title: { type: String },
        codeLeftOut: { type: Boolean },
        checks: {
          type: [new Schema({ words: { type: String, required: true }, code: { type: String, required: true }, check: { type: Schema.Types.Mixed }, runs: { type: String, enum: ['always', 'sometimes'] }, swallowed: { type: Boolean } }, { _id: false })],
          default: undefined,
        },
        checksIncomplete: { type: Boolean },
        signsIn: { type: Boolean },
      }, { _id: false }),
      default: undefined,
    },
    // External issue-tracker provenance — all additive/
    // optional, no defaults (matching sourceSectionTitle above). Set at
    // creation by the ingest via the canonical builder; never patched.
    linkedProvider: { type: String },
    linkedConnectionId: { type: String },
    linkedExternalId: { type: String },
    linkedDisplayKey: { type: String },
    linkedIssueType: { type: String },
    linkedRevisionToken: { type: String },
    linkedIssueSummary: { type: String },
    linkedProjectId: { type: String },
    linkedProjectKey: { type: String },

    name: { type: String, required: true },
    description: { type: String, required: true },
    intent: {
      type: String,
      // Three kinds (see CandidateTestIntent). Legacy rows may
      // still carry validation/error-handling; not re-validated on read.
      enum: ['happy-path', 'negative', 'edge-case'],
    },
    // Priority band, reusing TestCase's enum. NO default on purpose:
    // both write paths set it explicitly via inferPriority and the boot backfill
    // fills legacy rows, so an undefined value is a real "inference didn't run"
    // signal rather than a silently-stored fallback.
    priority: {
      type: String,
      enum: ['P0', 'P1', 'P2', 'P3'],
    },
    preconditions: { type: [String], default: undefined },
    steps: { type: [CandidateStepSchema], default: undefined },
    tags: {
      type: [String],
      enum: CANDIDATE_TEST_TAGS as unknown as string[],
      default: [],
    },

    source: {
      type: String,
      enum: ['proposed', 'user-created'],
      required: true,
    },
    active: { type: Boolean, default: true },
    userEdited: { type: Boolean, default: false },
    wasOrphaned: { type: Boolean, default: false },
    // No defaults: an absent date means "never happened", which is what
    // every existing row truthfully is.
    missingFromSourceAt: { type: Date },
    writeProblem: {
      type: new Schema({
        reason: { type: String, required: true },
        steps: { type: [String], default: [] },
        runId: { type: String, required: true },
        at: { type: Date, required: true },
      }, { _id: false }),
      required: false,
    },
    sourceCheckPendingAt: { type: Date },
    seenInSourceAt: { type: Date },

    contentHash: { type: String, required: true },
    proposerVersion: { type: String, required: true },

    // Retrieval embedding — see Hint for the rationale on each field.
    // Not indexed: in-process cosine over an `{applicationId, active}`-
    // filtered candidate set is sub-millisecond at our expected scale
    // (10-100 candidates per app), and Mongo would index float arrays
    // poorly anyway.
    vector: { type: [Number], default: undefined },
    embeddingModel: { type: String },
    embeddingDimensions: { type: Number },
    embeddedAt: { type: Date },
    pendingEmbed: { type: Boolean, default: false },

    createdBy: { type: String },
  },
  { timestamps: true },
)

// ── Indexes ────────────────────────────────────────────────

// Primary scope queries (list candidates for an app, optionally
// filtering inactive) AND the priority-ordered list. The
// trailing `priority, createdAt` keys let Mongo serve the
// `{applicationId, active}` filter + `.sort({ priority: 1, createdAt: -1 })`
// from one index; the equality prefix still covers plain scope queries, so
// this replaces (not supplements) the old `{applicationId, active}` index.
CandidateTestSchema.index({ applicationId: 1, active: 1, priority: 1, createdAt: -1 })

// Non-unique lookup for external-issue provenance.
// `linkedRevisionToken` is the last key so the ingest's revision-scoped
// idempotency query ("candidates already at this issue's revision?") is
// fully index-covered, while the 4-key prefix still serves the
// coverage join (which ignores revision). Deliberately NOT unique:
// multiple candidates per issue are expected.
CandidateTestSchema.index({
  applicationId: 1,
  linkedProvider: 1,
  linkedConnectionId: 1,
  linkedExternalId: 1,
  linkedRevisionToken: 1,
})

// UNIQUE dedup constraint: one (applicationId, contentHash) tuple
// per row. The proposer's pre-flight read-then-insert is best-effort
// dedup — concurrent proposer runs for two different ref docs in
// the same app could both emit a scenario with identical
// (name + description + steps), pass the precheck, and both insert.
// Marking the index UNIQUE forces the second insert to fail with
// E11000 / DuplicateKeyError; `upsertProposedCandidates` catches
// that via `insertMany({ ordered: false })`'s `writeErrors` array
// and counts the failures as `unchangedDuplicates`. The precheck
// stays — it avoids the constraint round-trip in the common case
// AND surfaces the existing row's _id for caller correlation.
CandidateTestSchema.index(
  { applicationId: 1, contentHash: 1 },
  { unique: true, name: 'app_contenthash_unique' },
)

// UNIQUE: one idea per test of a document of existing tests, found by its
// document and part. Partial on `sourceTest.file`, which only that kind
// has, so every other idea is untouched (a partial filter can test that a
// field exists, never that it is missing). A retried round updates its
// ideas instead of adding twins, while two identical tests in different
// places keep their own rows, since their content hashes carry the part.
CandidateTestSchema.index(
  { referenceDocId: 1, sourcePartId: 1 },
  {
    unique: true,
    partialFilterExpression: { 'sourceTest.file': { $exists: true } },
    name: 'doc_part_existing_test_unique',
  },
)

// Compound text index for the lexical leg of RRF retrieval —
// equal-weighted across name + description so a query matches
// either the test's title OR its intent description. Mirrors the
// hints text-index discipline.
//
// Materialization: production deployments commonly disable
// Mongoose's `autoIndex: true` to avoid background index builds on
// startup. `db/connection.ts` calls `syncIndexes()` per model after
// connecting to guarantee the text index materializes regardless;
// without that call, hybrid retrieval would silently fall back to
// dense-only.
CandidateTestSchema.index({
  name: 'text',
  description: 'text',
})

export const CandidateTest = mongoose.model<ICandidateTest>(
  'CandidateTest',
  CandidateTestSchema,
)
