/**
 * Repository for the standalone `applicationCandidateTests`
 * collection.
 *
 * Owns every read and write of `ICandidateTest`. Routes, application-
 * layer orchestrators (the proposer transport), and tests go through
 * the public functions here — none of them imports the
 * `CandidateTest` model directly. Same single-module-ownership rule
 * `hintRepository.ts` follows for hints (and the project layering
 * principle codifies: "domain objects belong to one module").
 *
 * Public surface (organized by call site):
 *
 *   Read:  findById, listForApplication, listForReferenceDoc,
 *          countForApplication, countCandidatesByReferenceDoc
 *   Write (proposer):       upsertProposedCandidates
 *   Write (user-driven):    createUserCandidate, findOrCreateUserCandidate,
 *                           updateCandidate,
 *                           softDelete, hardDelete
 *   Source re-read:         clearProposedFor*, listPendingInSource,
 *                           markSeenInSource, settleSourceCheck
 *   Cascade (called when parent entities are deleted):
 *          cascadeApplicationDelete,
 *          cascadeReferenceDocDelete, cascadeIssueDelete
 *
 * Cascade semantics:
 *
 *   - Application deleted → hard-delete every candidate under the
 *     app. Its tests go too, so nothing is left pointing at them.
 *   - Reference doc (or imported issue) deleted:
 *       * unedited and unused → hard-delete (the proposer's output is
 *         throw-away once the source is gone)
 *       * edited, OR in use (a test in any variant was built from it)
 *         → orphan (`referenceDocId = null`, `wasOrphaned = true`), so
 *         the user's edit, and every test's link, survives. The UI
 *         shows a "document deleted" badge.
 *   - Source re-read (re-propose, "Suggest again", a changed issue):
 *     unedited, unused rows are cleared as before; in-use rows are kept
 *     and marked pending, and the re-read settles whether the source
 *     still contains them (`missingFromSourceAt`).
 *   - A single delete of an in-use suggestion is refused
 *     (`CandidateInUseError`); Archive is the way to retire it.
 *
 * Why in-use rows are never deleted: a test remembers its suggestion in
 * `TestCase.candidateTestId`, and coverage reads that link. Deleting the
 * suggestion left the test pointing at nothing and silently dropped it
 * from coverage.
 *
 * Workspace cascade (a workspace hard-delete) is handled generically
 * by the `getWorkspaceScopedModels()` iterator in `db/scoped.ts` —
 * `CandidateTest` is registered there, so `deleteMany({ workspaceId })`
 * runs automatically without this module knowing.
 */
import { createHash, randomUUID } from 'crypto'
import type { PipelineStage } from 'mongoose'
import {
  CandidateTest,
  type ICandidateSourceTest,
  type ICandidateTest,
  type CandidateTestIntent,
  type CandidateTestTag,
  type CandidateTestStep,
  type CandidateTestSource,
} from '@server/db/models/CandidateTest.js'
import type { CandidateEmbeddingResult } from './retrieval/embed.js'
import type { TestCasePriority } from '@server/db/models/TestPlan.js'
// Reuse the shared P0–P3 inference — no parallel candidate-specific
// mapper; TestIntent and CandidateTestIntent are the identical five values.
import { inferPriority } from '@server/domain/testCases/priority.js'
// The shape the shared semantic-dedup engine compares a corpus
// against. Type-only import from the exact module (not the barrel) so the
// candidate repo doesn't pull the whole testCases surface.
import type { ExistingCaseVector } from '@server/domain/testCases/semanticDedup.js'
// The "in use" question: does any test, in any variant, link to a
// suggestion? The test repository owns that read; this module asks it
// before every delete rather than leaving the check to each caller.
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'

// ── Input shapes ──────────────────────────────────────────────

/** Shape the proposer transport passes for each candidate it
 * produced. Embedding is tri-state to mirror the hint precedent:
 *   - object → embed succeeded; vector + model + dims + timestamp
 *     are persisted, `pendingEmbed: false`.
 *   - `null` → embed was attempted but failed (API down / rate
 *     limited). Candidate persists with `pendingEmbed: true` so a
 *     future backfill picks it up.
 *   - `undefined` (omitted) → no embedding attempted at all (e.g.
 *     migration / test paths). The Mongoose default of
 *     `pendingEmbed: false` applies on insert — the candidate
 *     persists but won't be returned by the dense retriever. */
export interface ProposedCandidateInput {
  name: string
  description: string
  intent?: CandidateTestIntent
  /** Optional explicit priority. Normally omitted — the repository fills it via
   * `inferPriority(name, intent)` on insert. Present only if a caller
   * wants to override the inferred band. */
  priority?: TestCasePriority
  preconditions?: string[]
  steps?: CandidateTestStep[]
  tags: CandidateTestTag[]
  sourceSectionTitle?: string
  /** The document part this idea belongs to. Written only when the idea
   * is new: an existing idea with the same text keeps the part it has. */
  sourcePartId?: string
  /** For an idea from a document of existing tests: the test it came
   * from. Such an idea is matched by its document and `sourcePartId`, not
   * its text (`upsertProposedCandidates`). */
  sourceTest?: ICandidateSourceTest
  embedding?: CandidateEmbeddingResult | null
}

/** What makes an idea from a document of existing tests one of its own,
 * whatever its text: its document and part. Undefined for every other
 * idea. Folded into its content hash, so two identical tests in different
 * places don't collide on the app's unique content hash. */
export function sourceTestKey(c: { referenceDocId?: string | null; sourcePartId?: string; sourceTest?: { file: string } }): string | undefined {
  return c.sourceTest ? `${c.referenceDocId ?? ''}:${c.sourcePartId ?? ''}` : undefined
}

/** Generic external-issue provenance threaded through the ONE builder so
 * the Jira ingest and the reference-doc path share it. The
 * shaper stays source-agnostic — it receives these strings, not knowledge
 * that the source is "Jira". Per-invocation: one imported issue → one
 * ingest → constant across the batch, exactly like `referenceDocId`. */
export interface IssueLinkFields {
  linkedProvider: string
  linkedConnectionId: string
  linkedExternalId: string
  linkedDisplayKey: string
  linkedIssueType: string
  linkedRevisionToken: string
  linkedIssueSummary?: string
  linkedProjectId?: string
  linkedProjectKey?: string
}

interface UpsertProposedCandidatesBase {
  workspaceId: string
  applicationId: string
  proposerVersion: string
  candidates: ProposedCandidateInput[]
}

/** Wrapper for a single proposer transport invocation —
 * `upsertProposedCandidates` takes one of these per ref-doc-extraction OR
 * per external-issue import. **Single-source union**: exactly one of
 * `referenceDocId` (doc-sourced) or `issueLink` (external-issue) is
 * supplied — v1 forbids a candidate linking to both, enforced here at
 * compile time. */
export type UpsertProposedCandidatesInput = UpsertProposedCandidatesBase &
  (
    | { referenceDocId: string; issueLink?: undefined }
    | { referenceDocId?: undefined; issueLink: IssueLinkFields }
  )

/** Result of an upsert — counts for observability + the persisted
 * candidate ids so the caller can correlate with what it sent. */
export interface UpsertProposedCandidatesResult {
  inserted: number
  /** Existing row already had this exact content (matching
   * `contentHash`) for the same app. The duplicate is silently
   * skipped — re-extraction emitting the same scenario is a no-op,
   * not an error. */
  unchangedDuplicates: number
  /** Ids of every row written (inserted) OR matched as an unchanged
   * duplicate. The outbox transport stamps `extractionStatus =
   * 'done'` on the ref-doc subdoc after this returns; the ids are
   * surfaced for future audit / log use. */
  candidateIds: string[]
  /** From a document of existing tests: the ids left as a person edited
   * them, so this write changed nothing in them. Absent when none was. */
  keptAsEdited?: string[]
}

/** Shape the Candidates UI's "+ Add manually" action passes. */
export interface NewUserCandidateInput {
  workspaceId: string
  applicationId: string
  name: string
  description: string
  intent?: CandidateTestIntent
  /** Optional explicit priority; defaults to `inferPriority(name, intent)` when
   * omitted. */
  priority?: TestCasePriority
  preconditions?: string[]
  steps?: CandidateTestStep[]
  tags?: CandidateTestTag[]
  /** Optional embedding payload; matches `ProposedCandidateInput`
   * tri-state. The "+ Add manually" flow typically passes undefined
   * (the UI doesn't compute embeddings); a future best-effort embed
   * could land here later. */
  embedding?: CandidateEmbeddingResult | null
  createdBy?: string
}

/** Updates the PATCH /candidates/:id route accepts. Every field is
 * optional; partial-update semantics. Editing any content field
 * through this path flips `userEdited` to `true` so re-extraction
 * won't clobber the user's work. Tag/active edits are metadata —
 * they don't flip the flag. */
export interface UpdateCandidateInput {
  name?: string
  description?: string
  intent?: CandidateTestIntent | null
  preconditions?: string[] | null
  steps?: CandidateTestStep[] | null
  tags?: CandidateTestTag[]
  /** A user-set priority override. Unlike tags, this flips `userEdited`
   * to `true` so re-extraction preserves the override — but it is NOT content,
   * so it does not recompute `contentHash` or invalidate the embedding.
   * Nullable: an explicit `null` clears the value back to "not
   * specified". Absence is no longer a single-cause signal — it now means
   * either the operator cleared it (with `userEdited` set) or inference
   * never ran. */
  priority?: TestCasePriority | null
  /** Restore an archived suggestion. Only `true` is accepted: archiving
   * stays the DELETE route's job. Metadata, like tags: it does not flip
   * `userEdited` or touch the fingerprint. */
  active?: true
}

// ── Hashing ──────────────────────────────────────────────────

/** Canonicalize the embed-input shape and hash it. Used by the
 * proposer to skip re-writing unchanged candidates. Stable across
 * re-extractions: the same name + description + steps emit the
 * same hash regardless of JSON object key order or whitespace runs. */
export function computeCandidateContentHash(input: {
  name: string
  description: string
  steps?: CandidateTestStep[]
  /** `sourceTestKey`, for an idea from a document of existing tests. */
  sourceKey?: string
}): string {
  // Steps are canonicalized as a sequence of pipe-delimited segments:
  // each step contributes "perform | expect1 | expect2 | ...".
  // Empty/missing values become empty strings so the format is
  // stable across optional-field variation.
  const stepsCanon = (input.steps ?? [])
    .map(s => {
      const perform = (s.perform ?? '').trim()
      const expects = (s.expect ?? []).map(e => (e.description ?? '').trim()).join('|')
      return `${perform}|${expects}`
    })
    .join('||')
  const canon = `${input.name.trim()}\n${input.description.trim()}\n${stepsCanon}${input.sourceKey ? `\n${input.sourceKey}` : ''}`
  return createHash('sha256').update(canon, 'utf8').digest('hex')
}

// ── Reads ────────────────────────────────────────────────────

export async function findById(id: string): Promise<ICandidateTest | null> {
  return CandidateTest.findById(id).lean<ICandidateTest | null>().exec()
}

/** Batch lean fetch by ids — one `$in` round-trip rather than N
 * `findById` calls. Used by the planner phase to load the
 * operator's explicit picks so they can SEED the planner as
 * authoritative test intents (it plans + live-verifies each, linking by
 * the pick's UUID). Returns rows in Mongo's emit order; callers index by
 * `_id` rather than relying on position. Empty input → empty output
 * without a round trip. */
export async function findManyByIds(ids: readonly string[]): Promise<ICandidateTest[]> {
  if (ids.length === 0) return []
  return CandidateTest.find({ _id: { $in: [...ids] } })
    .lean<ICandidateTest[]>()
    .exec()
}

/**
 * The subset of `ids` that actually belong to this application.
 *
 * `findManyByIds` above trusts its ids, which was fine while picks could only
 * reach the planner from a saved template — the template is resolved from a
 * workspace-gated route, so the ids were vouched for by the time anyone read
 * them. The Proposed tab can now send picks in the trigger body instead,
 * and a request body is not vouched for by anything. Without this, an operator
 * could name another workspace's candidate ids and have the planner seed from
 * them.
 *
 * ARCHIVED candidates are dropped too. The picker disables their checkbox, so
 * an inactive id can only arrive from a page loaded before the archive or from
 * a hand-made request — and seeding a run from a candidate someone deliberately
 * retired is wrong either way. An earlier version scoped only by workspace and
 * application, which let exactly that through.
 *
 * Returns ids rather than rows because the caller only needs to know which
 * survived; the planner does its own fetch later.
 */
export async function filterIdsInApplication(
  ids: readonly string[],
  workspaceId: string,
  applicationId: string,
): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await CandidateTest.find({
    _id: { $in: [...ids] },
    workspaceId,
    applicationId,
    active: true,
  })
    .select({ _id: 1 })
    .lean<Array<{ _id: string }>>()
    .exec()
  // Preserve the caller's order: the planner treats the pick list as priority
  // order, so returning Mongo's emit order would quietly re-rank the operator's
  // choices.
  const kept = new Set(rows.map(r => String(r._id)))
  return ids.filter(id => kept.has(id))
}

/** List candidates for an application. Defaults to active-only; pass
 * `includeInactive: true` for the Candidates UI's "Archived" filter.
 *
 * Ordered by priority P0→P3, then newest-first within a band — the
 * order the discovery prompt-builder and the Candidates UI surface.
 *
 * A MISSING priority (legacy rows in the brief pre-backfill window) must sort
 * LAST. But a plain `.sort({ priority: 1 })` would do the opposite: Mongo treats
 * an absent field as `null`, which orders BEFORE strings ascending, floating
 * un-backfilled rows to the TOP. We normalize with `$ifNull → 'P9'` (lexically
 * after 'P3') so the order is deterministic regardless of backfill state. The
 * `$match` still uses the `{applicationId, active}` index prefix; candidate
 * lists are per-app and small, so the sort on the computed key is fine. */
export async function listForApplication(
  applicationId: string,
  opts: { includeInactive?: boolean; limit?: number } = {},
): Promise<ICandidateTest[]> {
  const match: Record<string, unknown> = { applicationId }
  if (!opts.includeInactive) match.active = true
  const pipeline: PipelineStage[] = [
    { $match: match },
    { $addFields: { _prioritySort: { $ifNull: ['$priority', 'P9'] } } },
    { $sort: { _prioritySort: 1, createdAt: -1 } },
  ]
  if (opts.limit !== undefined) pipeline.push({ $limit: opts.limit })
  pipeline.push({ $project: { _prioritySort: 0 } })
  return CandidateTest.aggregate<ICandidateTest>(pipeline).exec()
}

/** List candidates for a specific reference doc within an app.
 * Used by the proposer's pre-extraction dedup check (find existing
 * hashes) and the per-doc re-propose action in 3C. */
export async function listForReferenceDoc(
  applicationId: string,
  referenceDocId: string,
): Promise<ICandidateTest[]> {
  return CandidateTest.find({ applicationId, referenceDocId })
    .lean<ICandidateTest[]>()
    .exec()
}

/** Count candidates under an application — used by the Candidates
 * tab label badge in the Application detail page. */
export async function countForApplication(
  applicationId: string,
  opts: { includeInactive?: boolean } = {},
): Promise<number> {
  const filter: Record<string, unknown> = { applicationId }
  if (!opts.includeInactive) filter.active = true
  return CandidateTest.countDocuments(filter)
}

/** How many candidates each reference doc produced, for one or many
 * applications at once. Returns `applicationId → (referenceDocId
 * → count)`.
 *
 * Takes a LIST rather than a single id because the applications-list
 * endpoint renders the reference-docs tab for every app on the page.
 * A per-app call would have added one aggregation per application to
 * a hot page-load endpoint that already runs a per-app count; grouping
 * on the compound key collapses that to a single round trip no matter
 * how many applications or documents are involved. Empty input
 * short-circuits without touching Mongo.
 *
 * Counts ACTIVE candidates by default, matching `countForApplication`
 * and — more importantly — matching what the user actually sees when
 * they follow the row's View link: the Proposed list opens on its
 * `active` filter and hides archived rows. A count that included
 * archived rows would promise more than the destination shows.
 *
 * Docs that produced nothing are simply absent from the inner map, as
 * are applications whose docs all produced nothing; callers treat a
 * missing key as zero. Rows with no `referenceDocId` (an imported
 * issue, or a user-created candidate) are excluded — they belong to no
 * document, and grouping them would emit a `null`-keyed bucket that
 * could be mistaken for one.
 *
 * Matches on `applicationId` alone, like `listForApplication` above:
 * an application belongs to exactly one workspace and the route has
 * already authorized the caller against every id it passes. */
export async function countCandidatesByReferenceDoc(
  applicationIds: readonly string[],
  opts: { includeInactive?: boolean } = {},
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>()
  if (applicationIds.length === 0) return out
  const match: Record<string, unknown> = {
    applicationId: { $in: [...applicationIds] },
    referenceDocId: { $ne: null },
  }
  if (!opts.includeInactive) match.active = true
  const rows = await CandidateTest.aggregate<{
    _id: { applicationId: string; referenceDocId: string }
    count: number
  }>([
    { $match: match },
    {
      $group: {
        _id: { applicationId: '$applicationId', referenceDocId: '$referenceDocId' },
        count: { $sum: 1 },
      },
    },
  ]).exec()
  for (const row of rows) {
    const perApp = out.get(row._id.applicationId) ?? new Map<string, number>()
    perApp.set(row._id.referenceDocId, row.count)
    out.set(row._id.applicationId, perApp)
  }
  return out
}

/** Slim projection used by the candidate-coverage compute.
 *
 * Returns every active candidate under an application — workspace-
 * scoped for tenancy defense, lean-projected to the three fields the
 * compute actually reads (`_id`, `name`, `source`). The coverage
 * compute walks this list as its denominator; richer fields (steps,
 * tags, embedding, etc.) would just be wire/memory cost.
 *
 * App-scoped, not variant-scoped — candidates have no `variantId`,
 * so the same denominator applies across every variant of an app
 * (deliberate per the coverage design). */
export async function listActiveForApp(
  workspaceId: string,
  applicationId: string,
): Promise<Array<Pick<ICandidateTest, '_id' | 'name' | 'source'>>> {
  return CandidateTest.find({ workspaceId, applicationId, active: true })
    .select({ _id: 1, name: 1, source: 1 })
    .lean<Array<Pick<ICandidateTest, '_id' | 'name' | 'source'>>>()
    .exec()
}

/** Every proposed test of an app, archived ones too, by id and name, and
 * whether it's active. Workspace-scoped. For linking an older run log line
 * to its proposed test by name, which an archive doesn't change. */
export async function listNamesForApp(
  workspaceId: string,
  applicationId: string,
): Promise<Array<Pick<ICandidateTest, '_id' | 'name' | 'active'>>> {
  return CandidateTest.find({ workspaceId, applicationId })
    .select({ _id: 1, name: 1, active: 1 })
    .lean<Array<Pick<ICandidateTest, '_id' | 'name' | 'active'>>>()
    .exec()
}

/** Slim projection for the semantic-dedup corpus.
 *
 * Returns every active candidate under an application as an
 * `ExistingCaseVector` — the shape the shared dedup engine compares a new
 * proposal batch against. App-scoped (candidates have no `variantId`),
 * workspace-scoped for tenancy defense, lean-projected to identity + the
 * stored embedding. Returns ALL active candidates rather than pre-filtering
 * on vector presence: the engine itself drops rows whose vector is missing
 * or from a stale embedding model, so that filter lives in one place. */
export async function listActiveVectorsForApp(
  workspaceId: string,
  applicationId: string,
): Promise<ExistingCaseVector[]> {
  return CandidateTest.find({ workspaceId, applicationId, active: true })
    .select({ _id: 1, name: 1, vector: 1, embeddingModel: 1, embeddingDimensions: 1 })
    .lean<ExistingCaseVector[]>()
    .exec()
}

// ── Writes (proposer) ────────────────────────────────────────

/** Persist a batch of candidates from a single proposer transport
 * invocation. Dedupes by `(applicationId, contentHash)` against the
 * UNIQUE partial index on `CandidateTest` (hardened from
 * non-unique). Two-layer dedup:
 *
 *   1. Pre-flight read: existing rows with matching hashes are
 *      excluded from the insert batch. Common case — avoids the
 *      constraint round-trip and surfaces existing ids for caller
 *      correlation.
 *   2. Unique-index recovery: under concurrent proposer runs (two
 *      different ref docs in the same app both emitting the same
 *      scenario), the precheck races. The unique index catches the
 *      losing writer's insert with E11000; `insertMany({ ordered:
 *      false })` returns the per-row failures via a
 *      `MongoBulkWriteError`; we filter the 11000 ones and count
 *      them as `unchangedDuplicates`. NON-11000 errors (validation,
 *      network) still throw to the dispatcher.
 *
 * `userEdited === true` rows are out of scope of the hash check
 * (the user's edit moved the row off the proposer's hash). The
 * proposer's re-emission of the SAME content as the original
 * (pre-edit) candidate would hash to the original hash, so the
 * dedup check naturally skips it; no separate user-edit branch
 * needed at write time. */
export async function upsertProposedCandidates(
  input: UpsertProposedCandidatesInput,
): Promise<UpsertProposedCandidatesResult> {
  // Ideas from a document of existing tests are matched by their part,
  // not their text: saved apart, then merged back into the input's order.
  if (input.referenceDocId && input.candidates.some(c => c.sourceTest && c.sourcePartId)) {
    return upsertWithExistingTests(input)
  }
  // Compute hashes for every candidate up front so the dedup check
  // is one query.
  const withHashes = input.candidates.map(c => ({
    candidate: c,
    contentHash: computeCandidateContentHash(c),
  }))

  // Find existing rows matching ANY of the proposed content hashes
  // under the same app. One round-trip for the whole batch.
  const proposedHashes = withHashes.map(w => w.contentHash)
  const existing = await CandidateTest.find({
    applicationId: input.applicationId,
    contentHash: { $in: proposedHashes },
  })
    .select({ _id: 1, contentHash: 1, userEdited: 1 })
    .lean<Array<Pick<ICandidateTest, '_id' | 'contentHash' | 'userEdited'>>>()
    .exec()
  const existingByHash = new Map(existing.map(e => [e.contentHash, e]))

  // Build the insert batch + correlate ids.
  const insertDocs: Array<Record<string, unknown>> = []
  const candidateIds: string[] = []
  let unchangedDuplicates = 0

  for (const { candidate, contentHash } of withHashes) {
    const match = existingByHash.get(contentHash)
    if (match) {
      // Existing row with the same content. Skip — re-extraction
      // emitting the same scenario is a no-op. Surface the existing
      // id back to the caller for correlation. Nothing is written, so
      // the row keeps its document part: moving it could take coverage
      // away from the part it was counted under.
      unchangedDuplicates++
      candidateIds.push(match._id)
      continue
    }
    const id = randomUUID()
    const embeddingFields = unpackEmbeddingForWrite(candidate.embedding)
    insertDocs.push({
      _id: id,
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      referenceDocId: input.referenceDocId ?? null,
      sourceSectionTitle: candidate.sourceSectionTitle,
      ...(candidate.sourcePartId ? { sourcePartId: candidate.sourcePartId } : {}),
      // External-issue provenance (spread when present; absent for the
      // doc-sourced path). Stamped at creation per "link set at creation,
      // never patched later". The builder stays ignorant of
      // "Jira" — it just carries the generic `linked*` strings.
      ...(input.issueLink ?? {}),
      name: candidate.name,
      description: candidate.description,
      intent: candidate.intent,
      // Assign priority once, here, via the shared inference; a caller
      // may override by supplying candidate.priority.
      priority: candidate.priority ?? inferPriority(candidate.name, candidate.intent),
      preconditions: candidate.preconditions,
      steps: candidate.steps,
      tags: candidate.tags,
      source: 'proposed' as CandidateTestSource,
      active: true,
      userEdited: false,
      wasOrphaned: false,
      contentHash,
      proposerVersion: input.proposerVersion,
      ...embeddingFields,
    })
    candidateIds.push(id)
  }

  let actuallyInserted = insertDocs.length
  if (insertDocs.length > 0) {
    // `insertMany` with `ordered: false` so per-row failures don't
    // roll back the others. Under contention with the unique index,
    // some rows may hit E11000 (a concurrent writer beat us); count
    // those as duplicates and surface other failures as errors.
    try {
      await CandidateTest.insertMany(insertDocs, { ordered: false })
    } catch (err) {
      const dupCount = countDuplicateKeyErrors(err)
      if (dupCount === 0) {
        // Not a dup-key error — re-throw to the dispatcher so the
        // outbox row retries (transient failure) or hits DLQ
        // (persistent validation failure).
        throw err
      }
      actuallyInserted -= dupCount
      unchangedDuplicates += dupCount
      // A duplicate-key race means a concurrent writer persisted a row with
      // one of our content hashes under ITS id — not the id we generated
      // above. `candidateIds` still holds our discarded generated id for
      // those losers, so a consumer stamping a soft FK from the returned
      // ids would point at a row that was never persisted.
      // Re-query the batch's hashes and replace each position with the
      // persisted id so the returned list is authoritative. Only on the
      // (rare) race path — the happy path never pays this read.
      const persisted = await CandidateTest.find({
        applicationId: input.applicationId,
        contentHash: { $in: proposedHashes },
      })
        .select({ _id: 1, contentHash: 1 })
        .lean<Array<Pick<ICandidateTest, '_id' | 'contentHash'>>>()
        .exec()
      const persistedIdByHash = new Map(persisted.map(p => [p.contentHash, p._id]))
      withHashes.forEach((w, i) => {
        const persistedId = persistedIdByHash.get(w.contentHash)
        if (persistedId !== undefined) candidateIds[i] = persistedId
      })
    }
  }

  return {
    inserted: actuallyInserted,
    unchangedDuplicates,
    candidateIds,
  }
}

/** How two proposed-test names compare: ignoring case and the spaces
 * around them, as the planner compares a pick to the test it planned
 * (`normalizeName` in `application/candidateTests/inferCandidateId.ts`,
 * which this layer can't import). */
function nameKey(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * A name for a proposed test made from a team's existing test that no other
 * proposed test in the app has (`taken`, compared by `nameKey`). The planner
 * links a picked proposed test to the test it plans by name, and saves
 * tests by name, so two picks with one name would become one test.
 *
 * Tried in order: the name; then the name with its file's name in brackets,
 * "Page has the correct title (roadmap.spec.ts)"; then with the block's
 * title too, when it has one that the name doesn't already say; then with a
 * number, which only two blocks of one title in one file need. Pure.
 */
export function uniqueSourceTestName(
  name: string,
  sourceTest: { file: string; title?: string },
  taken: ReadonlySet<string>,
): string {
  const free = (n: string) => !taken.has(nameKey(n))
  if (free(name)) return name
  const file = sourceTest.file.split('/').pop() || sourceTest.file
  const withFile = `${name} (${file})`
  if (free(withFile)) return withFile
  const title = sourceTest.title?.trim()
  const fuller = title && nameKey(title) !== nameKey(name) ? `${name} (${file}, ${title})` : withFile
  if (free(fuller)) return fuller
  for (let n = 2; ; n++) {
    const numbered = `${fuller} (${n})`
    if (free(numbered)) return numbered
  }
}

/**
 * Save a round of ideas where some come from a document of existing tests.
 * Each of those is matched by `(referenceDocId, sourcePartId)`: a match the
 * person edited is left as it is; any other match is updated to the new
 * reading; no match is inserted. The rest go through the usual save by
 * text. `candidateIds` keeps the input's order.
 */
async function upsertWithExistingTests(input: UpsertProposedCandidatesInput): Promise<UpsertProposedCandidatesResult> {
  const referenceDocId = input.referenceDocId!
  const keyed = input.candidates.map((c, i) => ({ c, i })).filter(x => x.c.sourceTest && x.c.sourcePartId)
  const others = input.candidates.map((c, i) => ({ c, i })).filter(x => !(x.c.sourceTest && x.c.sourcePartId))
  const ids: string[] = new Array(input.candidates.length)
  let inserted = 0
  let unchangedDuplicates = 0
  const keptAsEdited: string[] = []

  const existing = await CandidateTest.find({
    referenceDocId,
    sourcePartId: { $in: keyed.map(x => x.c.sourcePartId!) },
    'sourceTest.file': { $exists: true },
  })
    .select({ _id: 1, sourcePartId: 1, userEdited: 1 })
    .lean<Array<Pick<ICandidateTest, '_id' | 'sourcePartId' | 'userEdited'>>>()
    .exec()
  const byPart = new Map(existing.map(e => [e.sourcePartId!, e]))

  // The names already used by the app's other proposed tests. A row this
  // round rewrites is left out, so a re-read keeps its name; a row a person
  // edited keeps its name and holds it.
  const rewriting = new Set(existing.filter(e => !e.userEdited).map(e => e._id))
  const appNames = await CandidateTest.find({ applicationId: input.applicationId, active: true })
    .select({ _id: 1, name: 1 })
    .lean<Array<Pick<ICandidateTest, '_id' | 'name'>>>()
    .exec()
  const taken = new Set(appNames.filter(r => !rewriting.has(r._id)).map(r => nameKey(r.name)))

  for (const { c: proposed, i } of keyed) {
    const sourceKey = sourceTestKey({ referenceDocId, sourcePartId: proposed.sourcePartId, sourceTest: proposed.sourceTest })!
    const match = byPart.get(proposed.sourcePartId!)
    if (match) {
      ids[i] = match._id
      // A person's own edits are never overwritten by a re-read.
      if (match.userEdited) {
        unchangedDuplicates++
        keptAsEdited.push(match._id)
        continue
      }
    }
    const c = { ...proposed, name: uniqueSourceTestName(proposed.name, proposed.sourceTest!, taken) }
    taken.add(nameKey(c.name))
    const contentHash = computeCandidateContentHash({ ...c, sourceKey })
    if (match) {
      const embeddingFields = unpackEmbeddingForWrite(c.embedding)
      // A new text whose embedding failed drops the old vector, which no
      // longer matches it, as an edit does; the backfill embeds it later.
      const staleVector = !c.embedding ? { $unset: { vector: 1, embeddingModel: 1, embeddingDimensions: 1, embeddedAt: 1 } } : {}
      await CandidateTest.updateOne(
        { _id: match._id },
        {
          ...staleVector,
          $set: {
            name: c.name,
            description: c.description,
            intent: c.intent,
            priority: c.priority ?? inferPriority(c.name, c.intent),
            preconditions: c.preconditions,
            steps: c.steps,
            tags: c.tags,
            sourceTest: c.sourceTest,
            contentHash,
            proposerVersion: input.proposerVersion,
            ...embeddingFields,
            ...(!c.embedding ? { pendingEmbed: true } : {}),
          },
        },
      ).exec()
      unchangedDuplicates++
      continue
    }
    const id = randomUUID()
    try {
      await CandidateTest.create({
        _id: id,
        workspaceId: input.workspaceId,
        applicationId: input.applicationId,
        referenceDocId,
        sourcePartId: c.sourcePartId,
        sourceTest: c.sourceTest,
        ...(c.sourceSectionTitle ? { sourceSectionTitle: c.sourceSectionTitle } : {}),
        name: c.name,
        description: c.description,
        intent: c.intent,
        priority: c.priority ?? inferPriority(c.name, c.intent),
        preconditions: c.preconditions,
        steps: c.steps,
        tags: c.tags,
        source: 'proposed' as CandidateTestSource,
        active: true,
        userEdited: false,
        wasOrphaned: false,
        contentHash,
        proposerVersion: input.proposerVersion,
        ...unpackEmbeddingForWrite(c.embedding),
      })
      ids[i] = id
      inserted++
    } catch (err) {
      if (countDuplicateKeyErrors(err) === 0) throw err
      // A retried round raced this one: the row is there under its own id.
      const raced = await CandidateTest.findOne({ referenceDocId, sourcePartId: c.sourcePartId, 'sourceTest.file': { $exists: true } })
        .select({ _id: 1 }).lean<Pick<ICandidateTest, '_id'> | null>().exec()
      if (!raced) throw err
      ids[i] = raced._id
      unchangedDuplicates++
    }
  }

  if (others.length > 0) {
    const rest = await upsertProposedCandidates({ ...input, candidates: others.map(x => x.c) })
    others.forEach((x, k) => { ids[x.i] = rest.candidateIds[k]! })
    inserted += rest.inserted
    unchangedDuplicates += rest.unchangedDuplicates
  }
  return { inserted, unchangedDuplicates, candidateIds: ids, ...(keptAsEdited.length > 0 ? { keptAsEdited } : {}) }
}

/** Count the duplicate-key writes (MongoDB error code 11000) inside
 * an `insertMany({ ordered: false })` rejection. Defensive about
 * the error shape: Mongoose / mongodb driver versions vary in how
 * they wrap `BulkWriteError`; this helper checks both the
 * top-level `code` (single-error case) and the per-row
 * `writeErrors[]` (batch case). Non-numeric / non-11000 errors are
 * NOT counted — the caller treats those as failures to re-raise. */
function countDuplicateKeyErrors(err: unknown): number {
  if (!err || typeof err !== 'object') return 0
  const e = err as {
    code?: number
    writeErrors?: Array<{ code?: number; err?: { code?: number } }>
  }
  if (Array.isArray(e.writeErrors)) {
    return e.writeErrors.filter(
      w => w.code === 11000 || w.err?.code === 11000,
    ).length
  }
  if (e.code === 11000) return 1
  return 0
}

// ── Writes (user-driven) ─────────────────────────────────────

/** Persist a user-created candidate (Candidates UI "+ Add manually"
 * action). Sets `source: 'user-created'`,
 * `userEdited: true` (so re-extraction never touches it),
 * `referenceDocId: null` (untethered to any ref doc). */
export async function createUserCandidate(
  input: NewUserCandidateInput,
): Promise<ICandidateTest> {
  const contentHash = computeCandidateContentHash({
    name: input.name,
    description: input.description,
    steps: input.steps,
  })
  const embeddingFields = unpackEmbeddingForWrite(input.embedding)
  // A suggestion with the same fingerprint already in the app (archived
  // ones too) loses on the unique index; `throwAsDuplicate` names that.
  const doc = await CandidateTest.create({
    _id: randomUUID(),
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    referenceDocId: null,
    name: input.name,
    description: input.description,
    intent: input.intent,
    // Same shared inference as the proposer path; override-able.
    priority: input.priority ?? inferPriority(input.name, input.intent),
    preconditions: input.preconditions,
    steps: input.steps,
    tags: input.tags ?? [],
    source: 'user-created' as CandidateTestSource,
    active: true,
    userEdited: true,
    wasOrphaned: false,
    contentHash,
    // User-created candidates have no proposer behind them; tag the
    // version slot with a clear marker so a later analytics pass
    // doesn't conflate them with proposer-version-1 rows.
    proposerVersion: 'user-created',
    ...embeddingFields,
    createdBy: input.createdBy,
  }).catch(throwAsDuplicate)
  return doc.toObject() as ICandidateTest
}

/** The outcome of `findOrCreateUserCandidate`. `conflict` means a
 * different suggestion already owns this fingerprint, so nothing was
 * created and the caller must not link anything. */
export type FindOrCreateUserCandidateResult =
  | { outcome: 'created'; candidate: ICandidateTest }
  | { outcome: 'existing'; candidate: ICandidateTest; archived: boolean }
  | { outcome: 'conflict'; existingId: string }

/** The text a fingerprint is made of, in the form the fingerprint reads
 * it: trimmed, a missing value as empty. Two suggestions with the same
 * text produce equal values here. */
function canonicalText(input: { name: string; description: string; steps?: CandidateTestStep[] }) {
  return {
    name: input.name.trim(),
    description: input.description.trim(),
    steps: (input.steps ?? []).map(s => ({
      perform: (s.perform ?? '').trim(),
      expect: (s.expect ?? []).map(e => (e.description ?? '').trim()),
    })),
  }
}

/** Whether two suggestions have exactly the same text, field by field.
 *
 * Needed because the fingerprint is not proof on its own: it joins step
 * parts with `|` without escaping, so perform "a|b" expecting "c" hashes
 * the same as perform "a" expecting "b" and "c". Comparing the fields
 * tells those apart without changing the fingerprint or existing rows. */
function sameText(
  a: { name: string; description: string; steps?: CandidateTestStep[] },
  b: { name: string; description: string; steps?: CandidateTestStep[] },
): boolean {
  return JSON.stringify(canonicalText(a)) === JSON.stringify(canonicalText(b))
}

/** Find the suggestion with exactly this text, or create one through
 * `createUserCandidate`. Used by "Add as a suggestion" on a test.
 *
 * Identical text names one suggestion, so reusing it is not a guess. The
 * lookup is by the fingerprint the unique `(applicationId, contentHash)`
 * index enforces, then a field-by-field check of the match.
 *
 * Safe to repeat. A double click, two people at once, or a retry after a
 * crash between saving the suggestion and linking the test all end on
 * one suggestion: a second create loses on the unique index, and the
 * loser re-reads the winner and applies the same field check to it.
 *
 * An archived match is returned as archived and is not restored here;
 * restoring it would also bring back every other test linked to it. */
export async function findOrCreateUserCandidate(
  input: NewUserCandidateInput,
): Promise<FindOrCreateUserCandidateResult> {
  const contentHash = computeCandidateContentHash(input)
  const resolve = (row: ICandidateTest): FindOrCreateUserCandidateResult =>
    sameText(row, input)
      ? { outcome: 'existing', candidate: row, archived: !row.active }
      : { outcome: 'conflict', existingId: row._id }
  const findMatch = () =>
    CandidateTest.findOne({ applicationId: input.applicationId, contentHash })
      .lean<ICandidateTest | null>()
      .exec()

  const existing = await findMatch()
  if (existing) return resolve(existing)
  try {
    return { outcome: 'created', candidate: await createUserCandidate(input) }
  } catch (err) {
    if (!(err instanceof CandidateDuplicateError)) throw err
    const winner = await findMatch()
    if (!winner) throw err
    return resolve(winner)
  }
}

/** Patch a candidate. Flips `userEdited` to `true` whenever any of
 * the user-editable content fields (name / description / intent /
 * preconditions / steps) change; tag-only changes are NOT
 * considered "user-edited" (tags are metadata, not content, so
 * re-extraction can still retag without clobbering edits).
 * Recomputes `contentHash` when content fields change and clears
 * the embedding so a future re-embed (3C re-propose, or a
 * backfill) picks it up. */
export async function updateCandidate(
  id: string,
  updates: UpdateCandidateInput,
): Promise<ICandidateTest | null> {
  const existing = await CandidateTest.findById(id).lean<ICandidateTest | null>().exec()
  if (!existing) return null

  const setFields: Record<string, unknown> = { updatedAt: new Date() }
  const unsetFields: Record<string, unknown> = {}
  let contentChanged = false

  if (updates.name !== undefined && updates.name !== existing.name) {
    setFields.name = updates.name
    contentChanged = true
  }
  if (updates.description !== undefined && updates.description !== existing.description) {
    setFields.description = updates.description
    contentChanged = true
  }
  if (updates.intent !== undefined) {
    // Intent is nullable content. Clearing to `null` must `$unset`
    // the field: `$set: { intent: undefined }` is silently stripped by
    // Mongoose, leaving the old value stored (the priority path hit the
    // same trap). Either direction of change is a content change.
    if ((updates.intent ?? undefined) !== existing.intent) contentChanged = true
    if (updates.intent === null) unsetFields.intent = 1
    else setFields.intent = updates.intent
  }
  // Preconditions + steps are nullable content, same Mongoose trap
  // as intent: clearing to `null` must `$unset`, because
  // `$set: { …: undefined }` is silently stripped, leaving the old array
  // stored. An empty array (`[]`) is a real value and is `$set` as-is.
  if (updates.preconditions !== undefined) {
    if (updates.preconditions === null) {
      // Clear — only a real change when there's something to remove. An
      // already-empty candidate stays untouched: no `userEdited` flip, no
      // embedding churn (mirrors the intent/priority no-op guard).
      if (existing.preconditions && existing.preconditions.length > 0) {
        unsetFields.preconditions = 1
        contentChanged = true
      }
    } else {
      setFields.preconditions = updates.preconditions
      contentChanged = true
    }
  }
  if (updates.steps !== undefined) {
    if (updates.steps === null) {
      if (existing.steps && existing.steps.length > 0) {
        unsetFields.steps = 1
        contentChanged = true
      }
    } else {
      setFields.steps = updates.steps
      contentChanged = true
    }
  }
  if (updates.tags !== undefined) {
    setFields.tags = updates.tags
  }
  if (updates.active === true) {
    setFields.active = true
  }

  // A priority change is a user override: flip `userEdited` so
  // re-extraction preserves it, but DON'T treat it as content (no hash
  // recompute, no embedding invalidation — priority isn't part of either).
  // Priority is now clearable: an explicit `null` `$unset`s it back
  // to "not specified" (and flips `userEdited`, like any override).
  if (updates.priority !== undefined && (updates.priority ?? null) !== (existing.priority ?? null)) {
    setFields.userEdited = true
    if (updates.priority === null) unsetFields.priority = 1
    else setFields.priority = updates.priority
  }

  if (contentChanged) {
    setFields.userEdited = true
    // The person changed what the test should do, so the reason the last
    // write failed no longer describes it.
    unsetFields.writeProblem = 1
    // When steps are CLEARED they live in `unsetFields`, not
    // `setFields`, so a plain `?? existing.steps` would hash the OLD steps
    // and store a hash that disagrees with the now-empty candidate. Use the
    // effective post-write value: [] when cleared, else the new-or-existing.
    const effectiveSteps = unsetFields.steps
      ? []
      : (setFields.steps as CandidateTestStep[] | undefined) ?? existing.steps
    const sourceKey = sourceTestKey(existing)
    setFields.contentHash = computeCandidateContentHash({
      name: (setFields.name as string | undefined) ?? existing.name,
      description: (setFields.description as string | undefined) ?? existing.description,
      steps: effectiveSteps,
      ...(sourceKey ? { sourceKey } : {}),
    })
    setFields.pendingEmbed = true
    // Invalidate the embedding — stored vector no longer reflects the
    // candidate's text. `pendingEmbed: true` (above) signals re-embed
    // eligibility to a future backfill.
    Object.assign(unsetFields, {
      vector: 1,
      embeddingModel: 1,
      embeddingDimensions: 1,
      embeddedAt: 1,
    })
  }

  const update: Record<string, unknown> = { $set: setFields }
  if (Object.keys(unsetFields).length > 0) update.$unset = unsetFields

  // An edit that gives this suggestion another one's fingerprint loses
  // on the unique index and changes nothing.
  return CandidateTest.findByIdAndUpdate(id, update, { returnDocument: 'after' })
    .lean<ICandidateTest | null>()
    .exec()
    .catch(throwAsDuplicate)
}

/** Soft-delete — sets `active = false`. The candidate stays in the
 * collection (audit / future "Restore" action in 3C) but is hidden
 * from the default UI list AND excluded from retrieval. */
/** Record why a run did not save a test written from this suggestion
 * (see `ICandidateTest.writeProblem`). Replaces any earlier reason. */
export async function recordWriteProblem(
  id: string,
  problem: { reason: string; steps: string[]; runId: string },
): Promise<void> {
  await CandidateTest.updateOne(
    { _id: id },
    { $set: { writeProblem: { ...problem, at: new Date() } } },
  ).exec()
}

/** A test was written from this suggestion, so an earlier reason for not
 * writing one no longer applies. A no-op when there is none. */
export async function clearWriteProblem(id: string): Promise<void> {
  await CandidateTest.updateOne(
    { _id: id, writeProblem: { $exists: true } },
    { $unset: { writeProblem: 1 } },
  ).exec()
}

export async function softDelete(id: string): Promise<void> {
  await CandidateTest.updateOne(
    { _id: id },
    { $set: { active: false, updatedAt: new Date() } },
  )
}

/** Archive (`active = false`) the active proposed tests of some parts of
 * one document: the parts a person unticked when confirming the
 * document's requirements. Restorable like any archive. Safe to run
 * again: only active rows are touched. Returns how many were archived. */
export async function archiveProposedForParts(
  applicationId: string,
  referenceDocId: string,
  partIds: readonly string[],
): Promise<number> {
  if (partIds.length === 0) return 0
  const res = await CandidateTest.updateMany(
    { applicationId, referenceDocId, sourcePartId: { $in: [...partIds] }, active: true },
    { $set: { active: false, updatedAt: new Date() } },
  )
  return res.modifiedCount ?? 0
}

/** Thrown by `hardDelete` when a test was built from the suggestion. The
 * route turns it into a 409 with a plain explanation; Archive is the
 * way to retire an in-use suggestion, because it keeps the tests' link
 * valid. */
export class CandidateInUseError extends Error {
  constructor(public readonly candidateId: string) {
    super('Tests were built from this suggestion')
    this.name = 'CandidateInUseError'
  }
}

/** Thrown by `createUserCandidate` and `updateCandidate` when the app
 * already has a suggestion with the same fingerprint of its name,
 * description and steps (the unique `(applicationId, contentHash)`
 * index, archived suggestions included; see `sameText` for the rare
 * collision). The route turns it into a 409 with a plain explanation,
 * so a person never sees the database's duplicate-key text. */
export class CandidateDuplicateError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('A suggestion with the same fingerprint already exists in this app', options)
    this.name = 'CandidateDuplicateError'
  }
}

/** Rethrow a duplicate-key write as `CandidateDuplicateError`, and any
 * other error as it is. For the single-row writes above; the proposer's
 * bulk insert counts its duplicates instead (`countDuplicateKeyErrors`). */
function throwAsDuplicate(err: unknown): never {
  if (countDuplicateKeyErrors(err) > 0) throw new CandidateDuplicateError({ cause: err })
  throw err
}

/** Hard-delete — permanently removes the row, unless a test in any
 * variant was built from it. Deleting an in-use suggestion would leave
 * every such test pointing at nothing and silently drop it from
 * coverage, so this refuses with `CandidateInUseError` instead. */
export async function hardDelete(id: string): Promise<void> {
  const row = await CandidateTest.findById(id).select({ applicationId: 1 })
    .lean<Pick<ICandidateTest, '_id' | 'applicationId'> | null>().exec()
  if (!row) return
  const inUse = await testCaseRepo.listLinkedCandidateIds(row.applicationId, [id])
  if (inUse.has(id)) throw new CandidateInUseError(id)
  await CandidateTest.deleteOne({ _id: id })
}

// ── In-use protection ───────────────────────────────────────
//
// A suggestion that any test was built from is "in use". Every path that
// would delete suggestions in bulk goes through `deleteUnlessInUse` so the
// rule cannot be forgotten by one caller. What happens to the in-use rows
// depends on why they were being deleted:
//   - a re-read of their source keeps them and marks them pending, so the
//     re-read can check whether the source still contains them
//   - a removed source keeps them and orphans them, like edited rows

/** The source a suggestion came from: one reference document, or one
 * imported issue. Settling a source check is always scoped to one. */
export type CandidateSourceKey =
  | { applicationId: string; referenceDocId: string }
  | {
      applicationId: string
      linkedProvider: string
      linkedConnectionId: string
      linkedExternalId: string
    }

function sourceFilter(key: CandidateSourceKey): Record<string, unknown> {
  return 'referenceDocId' in key
    ? { applicationId: key.applicationId, referenceDocId: key.referenceDocId }
    : {
        applicationId: key.applicationId,
        linkedProvider: key.linkedProvider,
        linkedConnectionId: key.linkedConnectionId,
        linkedExternalId: key.linkedExternalId,
      }
}

/** Delete the rows matching `filter` that no test uses, and return the
 * ids of the ones it kept because a test does. The delete is by id, so a
 * row a test links to between the read and the delete is the only race
 * left, and it is a narrow one: the link is written when a run plans the
 * test, not by anything a user does on this screen. */
async function deleteUnlessInUse(
  applicationId: string,
  filter: Record<string, unknown>,
): Promise<{ deleted: number; keptIds: string[] }> {
  const rows = await CandidateTest.find(filter).select({ _id: 1 })
    .lean<Array<{ _id: string }>>().exec()
  if (rows.length === 0) return { deleted: 0, keptIds: [] }
  const ids = rows.map(r => r._id)
  const inUse = await testCaseRepo.listLinkedCandidateIds(applicationId, ids)
  const free = ids.filter(id => !inUse.has(id))
  const result = free.length > 0
    ? await CandidateTest.deleteMany({ _id: { $in: free } })
    : { deletedCount: 0 }
  return { deleted: result.deletedCount ?? 0, keptIds: ids.filter(id => inUse.has(id)) }
}

/** The source-check fields, cleared together when a row's source is
 * deleted outright and there is nothing left to compare against. */
const SOURCE_CHECK_UNSET = { missingFromSourceAt: '', sourceCheckPendingAt: '', seenInSourceAt: '' } as const

/** Mark kept in-use rows as waiting for their source's re-read to check
 * them. A fresh stamp replaces any left by a re-read that never settled,
 * and clears its `seenInSourceAt`, so an old match cannot count. */
async function markSourceCheckPending(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await CandidateTest.updateMany(
    { _id: { $in: ids } },
    { $set: { sourceCheckPendingAt: new Date() }, $unset: { seenInSourceAt: '' } },
  )
}

/** The suggestions of one source still waiting for its re-read to settle,
 * in the shape the shared similarity engine compares against, plus the
 * text fingerprint for the exact-match check that runs first. */
export async function listPendingInSource(
  key: CandidateSourceKey,
): Promise<Array<ExistingCaseVector & { contentHash: string }>> {
  return CandidateTest.find({ ...sourceFilter(key), sourceCheckPendingAt: { $exists: true } })
    .select({ _id: 1, name: 1, contentHash: 1, vector: 1, embeddingModel: 1, embeddingDimensions: 1 })
    .lean<Array<ExistingCaseVector & { contentHash: string }>>()
    .exec()
}

/** Record that the current re-read produced these pending suggestions
 * again. Saved straight away, so a crash before settling loses nothing. */
export async function markSeenInSource(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await CandidateTest.updateMany(
    { _id: { $in: [...ids] }, sourceCheckPendingAt: { $exists: true } },
    { $set: { seenInSourceAt: new Date() } },
  )
}

/** Finish a source's re-read. For each pending suggestion of the source:
 *   - seen again: the "no longer in the source" date is cleared
 *   - in `missingIds` and not seen: the date is set, keeping an earlier one
 *   - anything else: left exactly as it was
 * then the pending and seen stamps are removed.
 *
 * `missingIds` holds only suggestions the caller PROVED absent: a full
 * comparison on both sides found no match. A re-read that could not
 * compare (no vector, judge failed or unsure) passes them as neither, so
 * a service failure can never be reported as a missing scenario. A retry
 * that only knows what was saved passes none.
 *
 * Each step is a filtered update that is safe to repeat, so a crash
 * part-way is finished by running this again. */
export async function settleSourceCheck(
  key: CandidateSourceKey,
  missingIds: readonly string[] = [],
): Promise<void> {
  const pending = { ...sourceFilter(key), sourceCheckPendingAt: { $exists: true } }
  await CandidateTest.updateMany(
    { ...pending, seenInSourceAt: { $exists: true } },
    { $unset: { missingFromSourceAt: '' } },
  )
  if (missingIds.length > 0) {
    await CandidateTest.updateMany(
      {
        ...pending,
        _id: { $in: [...missingIds] },
        seenInSourceAt: { $exists: false },
        missingFromSourceAt: { $exists: false },
      },
      { $set: { missingFromSourceAt: new Date() } },
    )
  }
  await CandidateTest.updateMany(pending, {
    $unset: { sourceCheckPendingAt: '', seenInSourceAt: '' },
  })
}

// ── Cascade ─────────────────────────────────────────────────

/** Hard-delete every candidate under an application. Called from
 * the Application delete handler. Returns the deleted count for
 * observability. */
export async function cascadeApplicationDelete(applicationId: string): Promise<{ deleted: number }> {
  const result = await CandidateTest.deleteMany({ applicationId })
  return { deleted: result.deletedCount ?? 0 }
}

// ── Re-propose helpers ───────────────────────────────────────

/** Leaves out ideas from a document of existing tests. A re-read updates
 * each of them in place, matched by its part (`upsertWithExistingTests`),
 * so clearing them first would give every one a new id and lose its
 * history. Spread into the clearing filters below.
 *
 * Spread into the searches for suggestions too: one is made only when it is
 * picked, held to the team's test. A suggestion is only an idea to plan
 * from, so a test made from one would be linked to it without that. */
export const NOT_FROM_EXISTING_TESTS = { 'sourceTest.file': { $exists: false } } as const

/** Clear the proposer's untouched output for one (applicationId,
 * referenceDocId) before a re-read. Called from the
 * `POST /applications/:id/reference-docs/:docId/re-propose` route before
 * the proposer is re-enqueued. User-edited rows are preserved, as before.
 * Rows a test was built from are also preserved, and marked pending so
 * the re-read can check whether the document still contains them. */
export async function clearProposedForReferenceDoc(
  applicationId: string,
  referenceDocId: string,
): Promise<{ deleted: number; kept: number }> {
  const { deleted, keptIds } = await deleteUnlessInUse(applicationId, {
    applicationId,
    referenceDocId,
    source: 'proposed',
    userEdited: false,
    ...NOT_FROM_EXISTING_TESTS,
  })
  await markSourceCheckPending(keptIds)
  return { deleted, kept: keptIds.length }
}

/** Clear the proposer's untouched output from every reference doc of an
 * application. Called from the `POST /applications/:id/candidates/
 * re-propose-all` route ("Suggest again"). Same preservation as the
 * per-doc variant: edited rows stay, and rows a test uses stay pending.
 *
 * Scoped to document suggestions (`referenceDocId` set): the route only
 * re-reads documents, so clearing imported-issue suggestions here would
 * delete them with nothing to bring them back until the next issue sync. */
export async function clearProposedForApplication(
  applicationId: string,
): Promise<{ deleted: number; kept: number }> {
  const { deleted, keptIds } = await deleteUnlessInUse(applicationId, {
    applicationId,
    referenceDocId: { $ne: null },
    source: 'proposed',
    userEdited: false,
    ...NOT_FROM_EXISTING_TESTS,
  })
  await markSourceCheckPending(keptIds)
  return { deleted, kept: keptIds.length }
}

/** Permanently delete every suggestion of an application, whatever its
 * source, whether edited, and whether archived ("Delete all proposed
 * tests"). Rows a test was built from are kept exactly as they are, not
 * marked pending: nothing is about to re-read their source, and deleting
 * them would drop their tests out of coverage. Nothing remembers the
 * delete, so a later re-read of a source suggests afresh. */
export async function hardDeleteAllForApp(
  applicationId: string,
): Promise<{ deleted: number; kept: number }> {
  const { deleted, keptIds } = await deleteUnlessInUse(applicationId, { applicationId })
  return { deleted, kept: keptIds.length }
}

// ── External-issue ingest helpers ────────────────────────────

/** True when a candidate already exists for this external issue at the
 * given revision — the ingest's idempotency gate (a re-import whose
 * `revisionToken` is unchanged is a no-op). Intentionally does NOT filter
 * on `active` or `userEdited`: an operator who archived or edited the
 * import has still "proposed this revision", so re-importing the unchanged
 * revision must stay a no-op rather than resurrect what they removed.
 *
 * `after`, when given, counts only candidates saved after that time: the
 * issue's last finished import. One saved before it belongs to an older
 * import, which may have been replaced since even if its revision has come
 * back (a text fingerprint repeats when the text goes back). */
export async function hasCandidateForIssueRevision(
  applicationId: string,
  linkedProvider: string,
  linkedConnectionId: string,
  linkedExternalId: string,
  linkedRevisionToken: string,
  after?: Date,
): Promise<boolean> {
  const existing = await CandidateTest.exists({
    applicationId,
    linkedProvider,
    linkedConnectionId,
    linkedExternalId,
    linkedRevisionToken,
    ...(after ? { createdAt: { $gt: after } } : {}),
  })
  return existing !== null
}

/** Hard-delete the proposed (non-user-edited) candidates for an external
 * issue — the re-propose "supersede stale" step, mirroring
 * `clearProposedForReferenceDoc`. User edits survive untouched. Runs before
 * the fresh upsert when a newer issue revision is detected. */
export async function clearProposedForIssue(
  applicationId: string,
  linkedProvider: string,
  linkedConnectionId: string,
  linkedExternalId: string,
): Promise<{ deleted: number; kept: number; keptIds: string[] }> {
  const { deleted, keptIds } = await deleteUnlessInUse(applicationId, {
    applicationId,
    linkedProvider,
    linkedConnectionId,
    linkedExternalId,
    source: 'proposed',
    userEdited: false,
  })
  await markSourceCheckPending(keptIds)
  // The kept ids too, for a caller that can settle them without a compare:
  // an issue whose mapped content is gone has none of them.
  return { deleted, kept: keptIds.length, keptIds }
}

/** The (candidate → external issue) mapping for an app's ACTIVE linked
 * candidates — what the requirements-coverage compute groups by.
 * Projects only the candidate id + link identity/summary; the candidate's
 * coverage STATE comes from `getCandidateCoverage` (composed, not
 * re-derived).
 *
 * Scoped to a single `connectionId`: external issue ids (`10001`, `PROJ-1`)
 * are unique only WITHIN a tracker instance, so an app re-connected to a
 * new Jira instance can hold candidates whose `linkedExternalId` collides
 * with the current connection's issue ids. Filtering on `linkedConnectionId`
 * keeps a stale connection's candidates from rolling up against the current
 * connection's imported issues. */
export interface IssueLinkedCandidate {
  candidateTestId: string
  linkedExternalId: string
  linkedDisplayKey?: string
  linkedIssueSummary?: string
}
export async function listIssueLinkedCandidates(
  workspaceId: string,
  applicationId: string,
  connectionId: string,
): Promise<IssueLinkedCandidate[]> {
  const rows = await CandidateTest.find({
    workspaceId,
    applicationId,
    active: true,
    linkedConnectionId: connectionId,
    linkedExternalId: { $exists: true, $ne: null },
  })
    .select({ _id: 1, linkedExternalId: 1, linkedDisplayKey: 1, linkedIssueSummary: 1 })
    .lean<Array<{ _id: string; linkedExternalId: string; linkedDisplayKey?: string; linkedIssueSummary?: string }>>()
    .exec()
  return rows.map((r) => ({
    candidateTestId: r._id,
    linkedExternalId: r.linkedExternalId,
    linkedDisplayKey: r.linkedDisplayKey,
    linkedIssueSummary: r.linkedIssueSummary,
  }))
}

/** Show one issue's suggested tests under the issue's new display key,
 * after its repository was renamed. Every suggestion of the issue, active
 * or not, so a restored one shows the current key too. */
export async function updateLinkedDisplayKey(
  applicationId: string,
  linkedConnectionId: string,
  linkedExternalId: string,
  linkedDisplayKey: string,
): Promise<void> {
  await CandidateTest.updateMany(
    { applicationId, linkedConnectionId, linkedExternalId },
    { $set: { linkedDisplayKey } },
  ).exec()
}

// ── Document parts ──────────────────────────────────────────

/** One active idea's document part, for requirement and defect
 * coverage: the part-keyed twin of `IssueLinkedCandidate`. */
export interface PartLinkedCandidate {
  candidateTestId: string
  referenceDocId: string
  sourcePartId: string
}

/** The (idea → document part) mapping for an app's ACTIVE ideas that
 * have a part. The coverage rollup groups ideas by part with this, and
 * takes each idea's state from `getCandidateCoverage`. */
export async function listPartLinkedCandidates(
  workspaceId: string,
  applicationId: string,
): Promise<PartLinkedCandidate[]> {
  const rows = await CandidateTest.find({
    workspaceId,
    applicationId,
    active: true,
    referenceDocId: { $ne: null },
    sourcePartId: { $exists: true, $ne: null },
  })
    .select({ _id: 1, referenceDocId: 1, sourcePartId: 1 })
    .lean<Array<{ _id: string; referenceDocId: string; sourcePartId: string }>>()
    .exec()
  return rows.map(r => ({
    candidateTestId: r._id,
    referenceDocId: r.referenceDocId,
    sourcePartId: r.sourcePartId,
  }))
}

/** The parts of one document that some surviving idea still points at.
 * Called after a re-read's clear, so the ideas left are the ones that
 * clear keeps: ideas a test was built from, ideas a user edited, and
 * anything else that survived. A re-read keeps these parts even when it
 * no longer returns them; removing one would leave its ideas pointing at
 * nothing and silently drop them from coverage. Archived ideas count:
 * restoring one brings its part's coverage back. */
export async function listReferencedPartIds(
  applicationId: string,
  referenceDocId: string,
): Promise<Set<string>> {
  const ids = await CandidateTest.distinct('sourcePartId', {
    applicationId,
    referenceDocId,
    sourcePartId: { $exists: true, $ne: null },
  })
  return new Set(ids.filter((id): id is string => typeof id === 'string'))
}

/** The ideas of one document that have no part yet, with the section
 * label the boot pass groups them by. */
export async function listIdeasWithoutPart(
  applicationId: string,
  referenceDocId: string,
): Promise<Array<{ _id: string; sourceSectionTitle?: string }>> {
  return CandidateTest.find({
    applicationId,
    referenceDocId,
    sourcePartId: { $exists: false },
  })
    .select({ _id: 1, sourceSectionTitle: 1 })
    .lean<Array<{ _id: string; sourceSectionTitle?: string }>>()
    .exec()
}

/** Give ideas their part, for the boot pass. Only ideas with no part are
 * written, so a repeat run, or a read that stamped an idea in between,
 * never moves an idea from the part it already has. */
export async function assignSourcePartIds(
  assignments: ReadonlyArray<{ partId: string; candidateIds: readonly string[] }>,
): Promise<number> {
  let assigned = 0
  for (const a of assignments) {
    if (a.candidateIds.length === 0) continue
    const res = await CandidateTest.updateMany(
      { _id: { $in: [...a.candidateIds] }, sourcePartId: { $exists: false } },
      { $set: { sourcePartId: a.partId } },
    )
    assigned += res.modifiedCount ?? 0
  }
  return assigned
}

/** Apply the ref-doc cascade rule:
 *
 *   - unedited and unused → hard-delete (proposer output is
 *     throwaway once the source is gone)
 *   - edited, or in use by a test → orphan: set
 *     `referenceDocId = null`, `sourceSectionTitle = null`,
 *     `wasOrphaned = true`. The candidate persists; the UI
 *     surfaces a "originally from <deleted doc>" badge via
 *     `wasOrphaned`. */
export async function cascadeReferenceDocDelete(
  applicationId: string,
  referenceDocId: string,
  workspaceId: string,
): Promise<{ deleted: number; orphaned: number }> {
  // Delete the non-edited rows no test uses, then orphan everything left
  // under the doc: the edited rows, and the rows tests were built from.
  // Filtered by workspace as well as app, so a wrong app id from another
  // workspace changes nothing even if the route's own check is missed.
  // Safe to run again: a retry after a failure part-way deletes nothing
  // twice and orphans only what is left.
  const del = await deleteUnlessInUse(applicationId, {
    workspaceId,
    applicationId,
    referenceDocId,
    userEdited: false,
  })
  const orph = await CandidateTest.updateMany(
    { workspaceId, applicationId, referenceDocId },
    {
      $set: {
        referenceDocId: null,
        sourceSectionTitle: null,
        wasOrphaned: true,
        updatedAt: new Date(),
      },
      // The source is gone, so there is nothing left to check it against:
      // "document deleted" replaces any "no longer in the document" mark.
      // Its parts went with it, so the part link goes too.
      $unset: { ...SOURCE_CHECK_UNSET, sourcePartId: '' },
    },
  )
  return {
    deleted: del.deleted,
    orphaned: orph.modifiedCount ?? 0,
  }
}

/** Apply the cascade rule when an external issue is DELETED upstream —
 * the issue-keyed mirror of `cascadeReferenceDocDelete`:
 *
 *   - unedited and unused → hard-delete (proposer output is throwaway
 *     once the source issue is gone).
 *   - edited, or in use by a test → orphan: null the link IDENTITY fields
 *     (`linkedProvider / linkedConnectionId / linkedExternalId /
 *     linkedRevisionToken`) so the candidate no longer rolls up against the
 *     now-deleted issue's coverage, set `wasOrphaned = true`, and DELIBERATELY
 *     RETAIN `linkedDisplayKey` as a display-only breadcrumb so the UI can
 *     still say "originally from PROJ-123". The candidate itself persists —
 *     an operator's edit is never destroyed by an upstream delete.
 *
 * Scoped by the full `(applicationId, linkedProvider, linkedConnectionId,
 * linkedExternalId)` identity — `linkedExternalId` alone collides across
 * connections (same reasoning as `listIssueLinkedCandidates`). This is the
 * reusable primitive; the deletion-DETECTION pass that calls it is a
 * follow-up — the continuous sync's first cut does not reconcile
 * deletions. */
export async function cascadeIssueDelete(
  applicationId: string,
  linkedProvider: string,
  linkedConnectionId: string,
  linkedExternalId: string,
): Promise<{ deleted: number; orphaned: number }> {
  const key = { applicationId, linkedProvider, linkedConnectionId, linkedExternalId }
  // Same rule as the document cascade: rows a test was built from are
  // orphaned like edited rows instead of deleted.
  const del = await deleteUnlessInUse(applicationId, { ...key, userEdited: false })
  const orph = await CandidateTest.updateMany(
    key,
    {
      $set: {
        linkedProvider: null,
        linkedConnectionId: null,
        linkedExternalId: null,
        linkedRevisionToken: null,
        wasOrphaned: true,
        updatedAt: new Date(),
      },
      $unset: SOURCE_CHECK_UNSET,
    },
  )
  return {
    deleted: del.deleted,
    orphaned: orph.modifiedCount ?? 0,
  }
}

// ── Backfill helpers ─────────────────────────────────────────
//
// Parallel the hint repo's `setHintEmbedding` / `markHintPendingEmbed`
// (see `domain/hints/hintRepository.ts`). The candidate-side script
// at `scripts/backfillCandidateEmbeddings.ts` walks every candidate
// row with `pendingEmbed: true`, runs `embedCandidatesMany` against
// the currently-configured embedding key, and routes each result
// through these two helpers. When the embed call still fails (e.g.
// quota), the pending flag stays set and the next backfill picks
// the row up. The candidate flow inherited
// the best-effort write pattern from hints but the recurring sweeper
// piece didn't get copied along; this is the missing half.

/** Atomic update of just the embedding fields. Clears `pendingEmbed`.
 * Used by `backfillCandidateEmbeddings`. */
export async function setCandidateEmbedding(
  candidateId: string,
  embedding: CandidateEmbeddingResult,
): Promise<void> {
  await CandidateTest.updateOne(
    { _id: candidateId },
    {
      $set: {
        vector: embedding.vector,
        embeddingModel: embedding.embeddingModel,
        embeddingDimensions: embedding.embeddingDimensions,
        embeddedAt: embedding.embeddedAt,
        pendingEmbed: false,
      },
    },
  )
}

/** Re-flag a candidate as needing an embed. The backfill script calls
 * this when the per-row retry fails (network blip, quota), so the
 * next backfill pass picks it up. */
export async function markCandidatePendingEmbed(candidateId: string): Promise<void> {
  await CandidateTest.updateOne({ _id: candidateId }, { $set: { pendingEmbed: true } })
}

// ── Internal helpers ─────────────────────────────────────────

/** Translate the `embedding` tri-state from the input shapes into
 * the Mongoose field set. See `ProposedCandidateInput.embedding`
 * for the contract. */
function unpackEmbeddingForWrite(
  embedding: CandidateEmbeddingResult | null | undefined,
): Record<string, unknown> {
  if (embedding === undefined) return {}
  if (embedding === null) {
    return { pendingEmbed: true }
  }
  return {
    vector: embedding.vector,
    embeddingModel: embedding.embeddingModel,
    embeddingDimensions: embedding.embeddingDimensions,
    embeddedAt: embedding.embeddedAt,
    pendingEmbed: false,
  }
}
