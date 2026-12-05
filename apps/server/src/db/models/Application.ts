import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { TEST_INTENTS, type TestIntent } from '@server/db/models/TestPlan.js'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

// Note: `categories`, `headedMode`, `captureScreenshots` were removed
// from this schema. Existing dev-environment docs
// may still have these fields persisted; Mongoose strict mode (default)
// silently strips them on read, so no migration is required for
// correctness. The Agent Prompt (`aiInstructions`) is now the sole
// user-authored steering channel.
//
// `templates: IRunTemplate[]` (the embedded generation-template array)
// was removed. Generation templates
// are now first-class `RunTemplate` documents with `kind: 'generation'`
// in the `runtemplates` collection. The deprecated `PipelinePhase`,
// `RunMode`, `ResumePhase`, and `LogLevel` type aliases were defined
// here solely to support `IRunTemplate` — they now live in
// `db/models/RunTemplate.ts`. Import them from there if needed.

export type IssueTrackingProvider = 'bitbucket' | 'github' | 'gitlab' | 'jira'

export interface IIssueTracking {
  provider: IssueTrackingProvider
  token: string
  repo: string       // e.g. "owner/repo"
  username?: string   // resolved on connect
}

/** Slack event types the app default subscribes to. Stored as the
 * literal event vocabulary so the dispatcher and the variant override
 * layer can match without a translation table. Customer-facing labels
 * read as plain English ("On failure", "On completion"); the wire
 * values stay in the dot-notation Slack convention. */
export type AppSlackEventSubscription =
  | 'run.completed'
  | 'run.failed'
  | 'run.errored'
  | 'run.cancelled'

export const APP_SLACK_EVENT_SUBSCRIPTIONS: readonly AppSlackEventSubscription[] = [
  'run.completed',
  'run.failed',
  'run.errored',
  'run.cancelled',
] as const

/** Per-app GitHub binding. The workspace owns the
 * connection (the GitHub App installation); each app picks WHICH repo
 * inside that install it maps to.
 *
 * - `repoIdentifier` — `"owner/repo"` slug chosen from the workspace's
 *   GitHub App's accessible repos. Stored as the canonical provider
 *   identifier (same shape `TriggerRule.repoIdentifier` uses) so the
 *   webhook receiver's match path doesn't need a translation step.
 *
 * Two previously-supported fields were removed:
 *   - `defaultBranch` was leftover from the push / pull_request era;
 *     once deployment_status became the only TriggerRule event
 *     type, the branch field on a rule had no role.
 *   - `postCheckRunOnFailureDefault` is now the system default
 *     (always on for failures); the per-Replay-template flag in the
 *     template editor still overrides it. No app-level knob is
 *     surfaced.
 *
 * No data migration: when this change ships, the deletion is a pure
 * additive-field removal — Mongoose's strict mode silently strips any
 * legacy values on the next write. The fields were never load-bearing
 * for live customer behavior (the App-level default fed only the
 * Replay-template editor's initial value), so no customer-visible
 * regression results from dropping them. */
export interface IAppGitHubBinding {
  repoIdentifier?: string
}

/** Per-app Slack binding. The workspace owns the OAuth
 * install; each app picks the default channel within that install and
 * the default event-subscription set. Variant-level overrides
 * layer on top of these at dispatch time. */
export interface IAppSlackBinding {
  defaultChannelId?: string
  defaultEventSubscriptions?: AppSlackEventSubscription[]
}

/** How a provider distinguishes a requirement from a defect — copied from
 * the Slice 1a provider descriptor's `classificationScheme` at bind time.
 * Jira uses `issueType`; a future label-based provider (GitHub/Linear) uses
 * `label` and adds its own fields to the binding below without reshaping
 * the Jira ones. */
export type IssueSourceClassificationScheme = 'issueType' | 'label'

/** Per-app inbound issue-tracker binding. The app selects
 * a workspace `IssueTrackerConnection` (by id) and one or more of its
 * projects, then maps the provider's issue types to Otto's neutral
 * requirement/defect and picks which content fields feed the Proposer.
 * Credentials NEVER live here — only the selection, exactly like
 * `github: { repoIdentifier }` is a selection within the workspace install.
 * Absent on apps that haven't bound yet (schema `default: undefined`). */
/** The fixed reasons an automatic issue sync can fail. Each picks one plain
 * message on the issue-source card.
 *   - `connection_removed`: the workspace connection was deleted.
 *   - `sign_in_rejected`: the tracker refused the stored sign-in.
 *   - `unreachable`: the tracker didn't answer, or answered with a server error.
 *   - `bad_filter`: the saved scope filter can't be used as written.
 *   - `app_not_installed`: the app install the tracker signs in through is
 *     gone (GitHub's App was uninstalled).
 *   - `project_not_visible`: the sign-in can no longer see a bound project.
 *   - `rate_limited`: the tracker asked to be called later. Shown as a
 *     pause, not a failure, with the time sync starts again.
 *   - `other`: anything else. */
export const ISSUE_SYNC_ERROR_KEYS = [
  'connection_removed',
  'sign_in_rejected',
  'unreachable',
  'bad_filter',
  'app_not_installed',
  'project_not_visible',
  'rate_limited',
  'too_many_at_once',
  'other',
] as const
export type IssueSyncErrorKey = (typeof ISSUE_SYNC_ERROR_KEYS)[number]

export interface IssueSourceSyncError {
  at: Date
  messageKey: IssueSyncErrorKey
  /** The one name the message shows, when it names one: the account an
   * install was on, or the project that can't be seen. Chosen by the
   * tracker's adapter, never copied from error text. */
  subject?: string
  /** For `rate_limited`: when sync starts again. */
  retryAt?: Date
}

export interface IAppIssueSourceBinding {
  /** The workspace `IssueTrackerConnection` this app pulls from. */
  connectionId: string
  /** One or more project keys within that connection (union semantics —
   * a mapped type need only exist in at least one of these). */
  projectKeys: string[]
  /** Which classification shape the fields below use — copied from the
   * provider descriptor at bind time so ingest/coverage never re-derive
   * it. */
  classificationScheme: IssueSourceClassificationScheme
  /** `issueType` scheme (Jira): the provider issue-type IDs that mean
   * "requirement" / "defect". Disjoint (enforced at the schema AND the
   * route). Stored as stable IDs so an admin renaming a type in Jira
   * doesn't lose the mapping. */
  requirementIssueTypeIds?: string[]
  defectIssueTypeIds?: string[]
  /** Cached `id → name` for the mapped types so the UI can label them
   * without a round-trip; a later rename shows as drift, not a silent
   * loss. */
  issueTypeNames?: Record<string, string>
  /** `label` scheme (GitHub, GitLab): the label ids that mean "requirement"
   * / "defect". Stored by id, like issue types, so a rename in the tracker
   * doesn't lose the mapping. They must not overlap, and at least one side
   * names a label. The sorting rule is `classifyIssue`. */
  requirementLabelIds?: string[]
  defectLabelIds?: string[]
  /** Cached `id → name` for the mapped labels, for display. Refreshed by
   * each sync, so a rename in the tracker shows its new name. */
  labelNames?: Record<string, string>
  /** Mapped label ids that no bound project has any more, found when the
   * binding is saved and after each sync. The card warns about them. */
  missingLabelIds?: string[]
  /** Cached `key → name` for bound projects whose key is a bare id (a
   * GitHub repository's numeric id), so screens show `owner/repo`. Set on
   * each save from discovery. A project with a readable key has no entry. */
  projectNames?: Record<string, string>
  /** Where an unfinished listing stopped, for a tracker whose bookmark
   * lasts between sweeps (`durableCursor`): the bookmark and the time the
   * listing started from, and when it began (`startedAt`), which the saved
   * sync time never passes while it runs. Saved after every page, empty
   * ones included; cleared when the listing ends or the scope changes.
   * Server-managed. */
  syncBookmark?: { cursor: string; since?: Date | null; startedAt?: Date | null } | null
  /** The tracker asked to be called no sooner than this (a rate limit).
   * Sweeps skip the binding until then. Cleared by a sync that succeeds.
   * Server-managed. */
  retryNotBefore?: Date | null
  /** Per-dimension content fields (field IDs from `listProjectFields`) the
   * Proposer reads to write tests — default Summary + Description; a story
   * might add Acceptance Criteria, a defect Steps-to-Reproduce. */
  requirementContentFields?: string[]
  defectContentFields?: string[]
  /** The last successful import high-water mark — the max issue `updated`
   * the continuous sync has processed. The sync's forward cursor;
   * absent/null ⇒ the next sweep does a full baseline listing. */
  lastSyncedAt?: Date | null
  /** Whether the continuous sync polls this binding automatically.
   * Defaults OFF — automatic sync changes behavior, so the operator turns
   * it on. When off, nothing already imported changes; the sweep skips it. */
  syncEnabled?: boolean
  /** Optional scope filter AND-ed into the project + type scope —
   * the raw provider query fragment (Jira: a JQL clause, no ORDER BY) that
   * decides WHICH issues are in play. Governs the browser, manual import,
   * and the sync from one place. Absent ⇒ every mapped type in the bound
   * projects (today's behavior). Built by the visual condition builder
   * (frontend PR), stored here as the single scope representation. Written
   * in the tracker's filter language (its descriptor's `filterLanguage`);
   * named for its job, not for Jira's language, so another tracker can use
   * it. Renamed from `filterJql` by the `renameIssueSourceFilter` startup
   * step. */
  scopeFilter?: string
  /** Why the last automatic sync of this binding failed, or absent/null when
   * it last succeeded. `messageKey` picks one fixed plain message on
   * the card; raw error text is never stored, because it can carry
   * addresses, sign-in details or issue content. Cleared only by a sync
   * that succeeds, never by an edit. */
  lastSyncError?: IssueSourceSyncError | null
  /** Cached `accountId → displayName` for people referenced in `scopeFilter`,
   * so a saved assignee/reporter filter shows "Jane Doe"
   * without a lookup, surviving the type-ahead going away. Mirrors
   * `issueTypeNames`. Covers both assignee and reporter (named generically). */
  userDisplayNames?: Record<string, string>
}

/** Reference document attached to an Application. User-uploaded
 * files (.txt / .md / .docx / .pdf / .feature)
 * whose extracted text gets threaded into the planner's user prompt as
 * a `## REFERENCE DOCUMENTS` section — between the scanned app-context
 * block and the user's typed Agent Prompt. Docs live at the Application
 * level (not Template / Variant) so a single upload covers every variant
 * + every template under the same app.
 * PDF support covers machine-readable PDFs only; OCR for
 * scanned / image-only PDFs is a deferred follow-up.
 *
 * Storage shape is inline-on-app (extracted text only; original binary
 * isn't retained). Bounded by per-file and per-app caps validated at the
 * route layer. Schema is intentionally "maximal" — `contentHash` enables
 * a future dedup-detection feature, `originalSizeBytes` separates the
 * upload-time file size from the post-extraction text length, and
 * `extractorVersion` lets a future re-extraction (mammoth bump, etc.)
 * know what to compare against. Costs are tiny now and avoid a schema
 * migration later. */
/** Status of the candidate-proposer job for a reference doc.
 * Surfaced in the UI as a per-doc indicator + drives
 * the boot-time backfill (re-enqueue any doc not in `done` /
 * `failed`).
 *
 * - `undefined` — the doc was uploaded before the proposer existed (no
 *   proposer has touched it). Backfill enqueues these on boot.
 * - `pending` — outbox row exists; proposer hasn't claimed it yet.
 * - `extracting` — proposer is currently running (outbox row is
 *   `inFlight`).
 * - `done` — proposer ran; candidates written to
 *   `applicationCandidateTests`. Re-extraction is a deliberate user
 *   action via the Candidates UI (Slice 3C).
 * - `retrying` — a read failed and another try is already queued, at
 *   `extractionRetryAt`. Nothing for the user to do yet.
 * - `failed` — no more tries are coming: the last one failed, or the
 *   failure is one a retry can't fix. The UI offers a manual re-read. */
export type ReferenceDocExtractionStatus =
  | 'pending'
  | 'extracting'
  | 'retrying'
  | 'done'
  | 'failed'

/** Why a read failed, in the few kinds the screen words for the user.
 * The first four come from the model call (see `classifyModelFailure`);
 * the rest are the proposer's own. `out-of-credits` and the last four
 * name why the AI account refused to spend, by its reason code. The raw
 * error is kept separately, in `extractionFailureReason`, for the server
 * side only. */
export const EXTRACTION_FAILURE_KINDS = [
  'no-response',
  'busy',
  'connection',
  'other',
  'out-of-credits',
  'parts-not-matched',
  'text-changed',
  'unverified',
  'unpaid',
  'spending-limit',
  'account-refused',
] as const
export type ExtractionFailureKind = (typeof EXTRACTION_FAILURE_KINDS)[number]

/** What a reference document counts as. `requirements` (a spec, user
 * stories, acceptance criteria): each part is something the app must do.
 * `defects` (a bug list, QA findings): each part is a bug that must not
 * come back. `reference` (a guide, a manual, an existing test plan): it
 * only produces test ideas. The same three words are the option labels
 * the user sees, so there is no second vocabulary to map. */
export const DOCUMENT_KINDS = ['requirements', 'defects', 'reference'] as const
export type DocumentKind = (typeof DOCUMENT_KINDS)[number]

/** Longest suggestion reason we keep. The proposer is asked for one
 * short line; anything longer is cut, never rejected, so a wordy model
 * can't fail a read over a note. */
export const SUGGESTED_KIND_REASON_MAX = 160

/** One part of a reference document: a requirement of a Requirements
 * document, a defect of a Defects document. Saved for every document
 * whatever its kind, so changing the kind later needs no re-read.
 *
 * The id is what proposed tests point at (`CandidateTest.sourcePartId`),
 * and it survives a re-read: a part is matched to its saved copy by
 * `sourceKey` when it has one, else by normalized title
 * (`normalizePartTitle`), and keeps the saved id. */
export interface IReferenceDocPart {
  id: string
  title: string
  /** Set when a re-read no longer returned this part but kept it because
   * a test idea still points at it (one a test was built from, one a
   * user edited, or any other that survived the re-read). The screen shows "No
   * longer in the document". Cleared when a later read returns it again.
   * Absent on every part a read returned. */
  missingFromSourceAt?: Date
  /** Where the part came from: the document's own structure (requirement
   * IDs, headings, Gherkin scenarios), or the model's split of a document
   * with none. Absent on parts saved before this was recorded. */
  origin?: PartOrigin
  /** What identified the part in the document's structure (`id:REQ-12`,
   * a heading path). Parts are no longer found by structure, so only parts
   * saved before then carry one; it still matches them to a new read. */
  sourceKey?: string
  /** The document's own words this part rests on: the shortest passage
   * stating it, at most `PART_QUOTE_MAX` characters, checked to appear in
   * the text when it was found. Shown beside the part so a person can
   * judge it. Absent on parts saved before quotes existed; such a part
   * cannot be confirmed. */
  quote?: string
  /** A person unticked this part when confirming the document's parts: it
   * is not a requirement (or defect). It gets no tests and never counts.
   * Kept, not deleted, so a later review shows it unticked. */
  excluded?: boolean
  /** On a document of existing tests: the test this part is, by its file
   * and, when each test is its own part, its place among the file's tests
   * (`block`, from 0) and its title as written. */
  sourceTest?: IReferenceDocPartTest
  /** On a document of existing tests: why this test couldn't be turned
   * into a proposed test, in plain words. Set by the reader when the file
   * is read, or by the proposer when it reads the test. A part with a
   * reason gets no proposed test and is listed with it. */
  unreadReason?: string
  /** Who couldn't read it. `reader`: the file itself can't be read, so no
   * read tries again. `proposer`: the model couldn't turn it into a
   * proposed test, so the next read tries again and clears the reason
   * when it does. */
  unreadBy?: 'reader' | 'proposer'
  /** The import it couldn't be read for, when that is why: one the zip
   * doesn't hold, so reading the same files again can't help. */
  missingImport?: string
  /** On a document of existing tests: some of this test's code was left
   * out of the round that wrote its proposed test, because the round was
   * too long. */
  codeLeftOut?: boolean
}

/** Which existing test a part is. See `IReferenceDocPart.sourceTest`. */
export interface IReferenceDocPartTest {
  file: string
  block?: number
  title?: string
  /** Set on both halves of a test that runs both signed in and signed out,
   * which a read split into two parts: true on the part it was, false on
   * the one it added (`addSplitPart`). Each half's proposed test is the
   * test as it runs in that state. Absent: not split. */
  signedIn?: boolean
}

/** What a reference document holds, when it isn't an ordinary document.
 * `existing-tests`: a team's Playwright suite, read from a zip, whose
 * every test becomes one proposed test. Kept apart from `DocumentKind`,
 * which says what a document counts as: this says what it is. */
export const DOCUMENT_CONTENTS = ['existing-tests'] as const
export type DocumentContents = (typeof DOCUMENT_CONTENTS)[number]

/** On a document of existing tests, what one proposed test is made from:
 * each `test()` block, or each test file. Chosen when it is added. */
export const PROPOSE_PER = ['block', 'file'] as const
export type ProposePer = (typeof PROPOSE_PER)[number]

/** Longest reason kept for a test that couldn't be read. */
export const UNREAD_REASON_MAX = 300

/** The per-app caps on reference documents, enforced where a document is
 * saved. 500 KB of text in all, the planner's token budget; 25 MB of
 * uploaded files in all, the cap a person sees. Beside the schema rather
 * than in the repository, which route tests mock whole. */
export const REFERENCE_DOC_TEXT_TOTAL_CAP = 500 * 1024
export const REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP = 25 * 1024 * 1024

/** What a document counts toward the 25 MB of uploaded files: its file's
 * size, or nothing for a document of existing tests, whose zip is held to
 * the import's own zip limits instead. The one rule the repository's
 * capped saves apply, and the screen's footer mirrors. */
export function countedOriginalBytes(doc: { originalSizeBytes: number; contents?: string }): number {
  return doc.contents ? 0 : doc.originalSizeBytes
}

/** Longest quote kept for a part. A prefix of a passage is still found in
 * the text, so cutting a long one keeps it checkable. */
export const PART_QUOTE_MAX = 300

/** Where a document part came from. See `IReferenceDocPart.origin`. */
export const PART_ORIGINS = ['document', 'model'] as const
export type PartOrigin = (typeof PART_ORIGINS)[number]

/** Longest part title we keep. Titles are short labels; anything longer
 * is cut, never rejected, so a wordy model can't fail a read. */
export const PART_TITLE_MAX = 200

/** The form two part titles are compared in: trimmed, inner whitespace
 * collapsed, lower case. "Search  Options" and "search options" name the
 * same part. Lives beside the schema (not in the repository) because the
 * proposer transport and the boot pass both need it, and route tests mock
 * the repository module whole.
 *
 * Cuts to `PART_TITLE_MAX` first, the way a title is cut when saved, so a
 * long title and its saved form compare equal. */
export function normalizePartTitle(title: string): string {
  return title.trim().slice(0, PART_TITLE_MAX).trim().replace(/\s+/g, ' ').toLowerCase()
}

/** A read in rounds, checkpointed between job runs. A document's tests
 * are written a few parts at a time; each run of the read job does one
 * round and records how far it got here, so the next run (or a retry, or
 * "Read the rest") carries on instead of starting over.
 *
 * Tied to the text it was started on: when `contentHash` no longer
 * matches the document's, the read starts again from the first part. */
export interface IReferenceDocReadProgress {
  /** The document's `contentHash` when this read began. */
  contentHash: string
  /** The parts being read, in order: ids of `parts` entries. Fixed for
   * the whole read. Empty while the parts are still being found. */
  partIds: string[]
  /** How many of `partIds` already have their round done. */
  partsDone: number
  /** Parts per round from here on. Halved when a round's reply came back
   * empty or cut off. */
  roundSize: number
  /** Kept tests every finished round has proved absent from the document.
   * Only these are marked "No longer in the document" when the last round
   * ends; a test any round matched or could not compare is left alone.
   * Absent until the first round finishes. */
  missingIds?: string[]
  /** From the first round, written to the document when the read ends. */
  backgroundContext?: string
  suggestedKind?: DocumentKind
  suggestedKindReason?: string
  /** Summed over rounds; absent when no kind filter was in force. */
  skippedByKindCount?: number
}

export interface IReferenceDoc {
  /** Opaque UUID per upload. Different from `filename` so two docs
   * with the same filename are both addressable (no silent replace). */
  id: string
  /** User-visible filename as uploaded (sanitized at the route layer
   * — path components stripped, control chars removed, length-capped). */
  filename: string
  /** Extracted text — Markdown for `.docx`, flat UTF-8 for `.pdf`
   * (no heading/list/table inference), raw content for `.txt` /
   * `.md` / `.feature`. This is what flows into the planner prompt
   * AND into the candidate proposer for candidate-test
   * extraction. */
  text: string
  /** MIME type observed on upload. Validated against the extension at
   * the route layer; persisted for audit / debugging. */
  mimeType: string
  /** Length of `text` in bytes (UTF-8). Used for the per-app
   * total-extracted-text cap; surfaced in the UI list. */
  sizeBytes: number
  /** Original uploaded file size in bytes — distinct from `sizeBytes`
   * (which is the post-extraction text length). Useful when a 5MB
   * .docx extracts to 20KB of text and someone later asks "why is
   * this only 20KB". Same intent for PDFs — a 5MB scanned-but-
   * machine-readable PDF can extract to a few KB of text. */
  originalSizeBytes: number
  /** SHA-256 of the extracted text. Reserved for a future dedup-
   * detection feature (warn on re-uploading the same content with a
   * different filename). Not used today; computed once at upload so
   * the field is always populated for new docs. */
  contentHash: string
  /** Tag identifying which extractor produced `text`. Lets a future
   * re-extraction know "this was extracted by mammoth v1.x" (or
   * "unpdf v1.x", or "passthrough v1") without inferring from the
   * doc's age. Format: `<lib>@<version>` (e.g. `mammoth@1.x`,
   * `unpdf@1.x`, `passthrough@1`). */
  extractorVersion: string
  /** ISO 8601 timestamp. */
  uploadedAt: Date
  /** User id of whoever uploaded — sourced from the request's auth
   * context. Used for the UI's "uploaded by X" line and audit. */
  uploadedBy: string

  /** Provenance discriminator. `'user'` — uploaded via the UI by a
   * workspace member (the only path today). `'system'` — reserved
   * for a future surface that ships canonical reference docs
   * platform-wide (e.g. a built-in glossary the proposer can draw on
   * regardless of customer uploads). Every consumer that lists,
   * renders, edits, or deletes these docs must branch on this enum
   * — system docs are user-undeletable, user-uneditable, and a
   * system-side regen does idempotent upsert by `id`. Locking the
   * contract here (one enum field with a default) so consumers
   * don't infer-from-`uploadedBy`-prefix, which is fragile across
   * surfaces. Defaults to `'user'` at the schema layer so pre-3A
   * documents already in the database read as user-owned without a
   * data migration. */
  source: 'user' | 'system'

  // ── Candidate-proposer extraction state ────

  /** Status of the LLM-driven candidate-test extraction job. See
   * `ReferenceDocExtractionStatus` above for the state machine. */
  extractionStatus?: ReferenceDocExtractionStatus
  /** Short prose summary (≤ 500 chars) of cross-cutting content in
   * the doc that is NOT itself a testable scenario — domain
   * glossary, business rules, error-code conventions. Produced as
   * the second track of the proposer's output (candidates being
   * track one). The planner reads it on every run for the parent
   * Application as static context. Absent on pre-3A docs and on
   * docs whose proposer extracted no background-shaped content. */
  backgroundContext?: string
  /** Proposer version that produced this doc's
   * `backgroundContext` / triggered the candidate inserts.
   * Composite of two axes (see `application/candidateProposer/
   * proposerPrompt.ts` header):
   *
   *   - PROGRAM dimension — `PROPOSER_VERSION` constant; bumped
   *     when `proposeCandidates.ts`'s output schema / processing
   *     changes.
   *   - PROMPT dimension — active `proposer.system` PromptVersion
   *     id; bumped when an operator publishes a new version via
   *     the admin UI.
   *
   * Format: `propose-candidates@1+prompt:<versionId>` when a
   * prompt row exists in Mongo, or the bare `propose-candidates@1`
   * on the fallback path (Mongo unreachable / not yet seeded) and
   * for legacy candidates predating per-prompt-version stamping.
   * A future re-extraction job targets docs where either axis
   * lags. Absent on pre-3A docs and on docs whose proposer never
   * ran. */
  proposerVersion?: string
  /** ISO 8601 timestamp of the last successful proposer run.
   * Surfaced in the UI as "candidates extracted X ago". Absent on
   * pre-3A docs and docs whose proposer never ran. */
  extractedAt?: Date
  /** When `extractionStatus === 'failed'`, the human-readable
   * reason from the outbox transport (typically the LLM error or
   * "exhausted retries"). Capped at the same 500 chars the outbox
   * caps its own `failureReason` at. */
  extractionFailureReason?: string
  /** Why the last read failed, as a kind the screen words. Set with
   * `retrying` and `failed`; cleared on every other status. Absent on
   * failures saved before it existed, which the screen shows with a
   * general line rather than the raw reason. */
  extractionFailureKind?: ExtractionFailureKind
  /** When the next try starts. Set only while `retrying`. */
  extractionRetryAt?: Date
  /** How many tries were made, set when a read ends `failed`. */
  extractionTries?: number
  /** Where a read in rounds has got to. Present from the start of a read
   * until it finishes; kept when a read fails, so "Read the rest" carries
   * on. See `IReferenceDocReadProgress`. */
  readProgress?: IReferenceDocReadProgress

  // ── Link-sourced reference docs ───────────────────────

  /** How this doc entered the app. `'upload'` — the operator sent a
   * file through the upload route (the only path before links, and
   * the schema default so every older row reads as an upload
   * without a migration). `'link'` — the operator pasted a URL and
   * OttoTester read the page/file once and saved its text. Consumers
   * that render provenance, the Refresh action, or the stale-
   * suggestions nudge branch on this field. */
  origin?: 'upload' | 'link'
  /** For `origin === 'link'`: the operator's *original* pasted URL,
   * normalized (host + trailing slash) for identity comparison. This
   * is what the row displays and what Refresh re-fetches from — NOT
   * the post-redirect URL, so a temporary redirect can never become
   * the sticky source. Absent on uploads. */
  sourceUrl?: string
  /** For `origin === 'link'`: when the saved copy was last read from
   * the link (initial add or the most recent successful Refresh).
   * Surfaced as "Saved <date>" on the document's Link row. Absent on uploads. */
  fetchedAt?: Date
  /** For `origin === 'link'`: set when a Refresh replaced the saved
   * text with different content, so the doc's existing candidate
   * suggestions no longer match what the page says. Drives the
   * "Content changed — re-propose to update suggestions" nudge.
   * Cleared automatically the next time the proposer completes for
   * this doc (see `markReferenceDocExtracted`). */
  suggestionsStale?: boolean
  /** Why `suggestionsStale` was raised. `content` — a link
   * Refresh replaced the saved text; `settings` — the application's
   * allowed kinds of test changed. One value, most recent wins: the
   * nudge offers the same single action either way (read it again), so
   * a second stored reason would change nothing the user can do, while
   * a fixed priority would sometimes name a cause that is no longer the
   * interesting one. Cleared with the flag by
   * `markReferenceDocExtracted`. */
  staleReason?: 'content' | 'settings'
  /** How many suggestions the last read discarded because their kind
   * was not among the application's allowed ones. Persisted
   * beside the rest of the per-read metadata rather than logged only,
   * so "why did this document give me three?" has an answer that
   * outlives the log buffer. Absent when nothing was discarded or when
   * no filter was in force. */
  skippedByKindCount?: number

  /** Which kinds of test the proposer may suggest from THIS document or
   * link. Absent means the product default, every kind
   * (`DEFAULT_PROPOSER_INTENTS`) — the choice moved off the application
   * onto each source, so one can be narrowed to the happy path while the
   * rest suggest every kind. Values are `TestIntent`; an empty array is never stored
   * (the route refuses it). Resolved at the proposer transport as
   * `doc.proposerIntents ?? DEFAULT_PROPOSER_INTENTS`. */
  proposerIntents?: TestIntent[]

  // ── What the document counts as ────────────────────────────────
  // Two sources, kept apart so the screen can say who decided. Read the
  // result only through `effectiveDocumentKind` in the application
  // repository: the user's choice wins, then the suggestion, then
  // `reference`.

  /** The user's choice. Absent until they click an option, including
   * clicking the option that was already suggested (that click confirms
   * it). */
  kind?: DocumentKind
  /** What the proposer suggested on its last successful read. Absent on
   * documents read before the field existed, on documents not read yet,
   * and when the read returned no usable suggestion. Replaced (or
   * removed) by every successful read. */
  suggestedKind?: DocumentKind
  /** The proposer's one-line reason for `suggestedKind`, at most
   * `SUGGESTED_KIND_REASON_MAX` characters. Only ever present beside a
   * suggestion; a suggestion can come without one. */
  suggestedKindReason?: string

  /** The document's parts, each a requirement or defect when the
   * document counts as one (see `IReferenceDocPart`). Absent on a
   * document saved before parts existed until the boot pass
   * (`backfillDocumentParts`) builds them from its test ideas' section
   * labels. An empty list means the document was read and has none. */
  parts?: IReferenceDocPart[]
  /** The `contentHash` of the text `parts` were worked out from. While it
   * equals `contentHash`, a read reuses the saved parts and cannot add,
   * drop or rename any. Absent on parts saved before this existed, which
   * makes their next read rebuild them once. */
  partsContentHash?: string
  /** When a person confirmed this document's parts. Only a confirmed
   * document's parts count toward coverage. Cleared when a new split of
   * the text is saved, which asks for a new review. */
  partsConfirmedAt?: Date

  // ── A document of existing tests ──────────────────────────────

  /** What the document holds, when it isn't an ordinary document. Absent
   * on every ordinary document. See `DOCUMENT_CONTENTS`. Its saved files
   * are in `ReferenceDocFile`; its `text` is the list of tests found and
   * its `parts` are those tests. */
  contents?: DocumentContents
  /** For `contents === 'existing-tests'`: what one proposed test is made
   * from. */
  proposePer?: ProposePer
  /** For `contents === 'existing-tests'`: the folder at the zip's top that
   * its saved paths leave out, which an import may still write. Absent
   * when there was none, and on a document read before it was kept. */
  topFolder?: string
  /** For `contents === 'existing-tests'`: an import a test reaches may have
   * been read wrongly, so some checks may be missing. Set by the reader. */
  importsUnsure?: boolean
}

export interface IApplication extends Document<string> {
  _id: string
  workspaceId: string
  name: string
  description?: string
  icon?: string
  aiInstructions?: string
  /** Canonical, editable application summary — describes WHAT features
   * the app exposes. Auto-promoted by variant scans (see
   * `autoPromoteAppContextToApplication`) but ONLY when this field is
   * currently empty; manual edits always win. The per-scan
   * `IScanResult.applicationSummary` on each variant remains the audit
   * trail of what the scanner saw at a given URL/time. Threaded into
   * the planner's system prompt only — the other agents over-anchor
   * on "test every feature listed". */
  applicationSummary?: string
  /** Canonical, editable application-domain label (e.g. "trademark
   * clearance search"). Auto-promoted from variant scans only when
   * empty here; manual edits win. Threaded into every agent's
   * application-context block at run time. */
  applicationDomain?: string
  /** Canonical, editable 200-500 char usage-context prose: stakeholders,
   * real-world intent, risk/impact, default test posture. Auto-promoted
   * from variant scans only when empty here; manual edits win. Threaded
   * into every agent's application-context block at run time. Stays
   * domain-level and abstract — never prescribes specific test modes. */
  applicationUsageContext?: string
  /** User-uploaded reference documents.
   * Inline array; optional so apps without any uploads omit the field.
   * Capped at ~500KB total `sizeBytes` per app via the route-layer
   * guard; well under Mongo's 16MB doc limit even with maxed templates
   * + scanned context fields. */
  referenceDocs?: IReferenceDoc[]
  /** The token and repo an app used to open failed-test issues with,
   * before those issues went through the workspace's GitHub Issues
   * connection. Read only by the startup step that moves it onto that
   * connection; remove once that step has run everywhere.
   *
   * Never leaves the server: the path is `select: false`, so no read
   * returns it unless it asks for `+issueTracking` by name, and the
   * schema's JSON rule drops it from any document that still has it. */
  issueTracking?: IIssueTracking
  /** The GitHub repository a failed test opens its issue in, as GitHub's
   * numeric repository id (the same key the issue source uses). The
   * current name is looked up from the id when an issue opens, so a
   * renamed repository keeps working. Separate from `issueSource`: an app
   * that imports from Jira, or imports nothing, can still pick one. */
  failedTestRepositoryId?: string
  /** Per-app GitHub binding. Absent on apps that haven't picked
   * a repo yet — the UI renders the empty-state shape per the mockup.
   * The workspace's GitHub App installation is the source of truth for
   * WHICH repos are eligible; this field carries the app's selection
   * within that install. */
  github?: IAppGitHubBinding
  /** Per-app Slack binding. Absent on apps that haven't picked
   * a channel yet — the UI renders the empty-state shape per the
   * mockup. The workspace's Slack install is the source of truth for
   * WHICH channels are eligible. */
  slack?: IAppSlackBinding
  /** Per-app inbound issue-tracker binding. Absent until
   * the app is bound to a workspace connection + projects. The workspace
   * `IssueTrackerConnection` is the source of truth for credentials; this
   * field carries only the app's selection within it. Separate from — and
   * NOT a reshape of — the outbound `issueTracking` field above. */
  issueSource?: IAppIssueSourceBinding
  /** Goes up by one on every save or removal of `issueSource`. A
   * sync sweep notes it when it starts and writes its position and result
   * only while it still matches, so a sweep that began before an edit can't
   * write over the new scope. Kept on the application, not the binding, so
   * removing and re-adding a binding never resets it. Missing reads as 0. */
  issueSourceScopeVersion?: number
  createdAt: Date
  updatedAt: Date
}

const IssueTrackingSchema = new Schema<IIssueTracking>({
  provider: { type: String, enum: ['bitbucket', 'github', 'gitlab', 'jira'], required: true },
  token: { type: String, required: true },
  repo: { type: String, required: true },
  username: String,
}, { _id: false })

// Per-app GitHub binding. All fields
// optional — an app can have a GitHub binding subdoc with no
// repoIdentifier picked yet without failing the schema validator.
// Validation that the chosen repoIdentifier actually appears in the
// workspace's GitHub installation lives at the route layer, not the
// schema — the schema can't see across collections.
const AppGitHubBindingSchema = new Schema<IAppGitHubBinding>({
  repoIdentifier: String,
}, { _id: false })

// Per-app Slack binding. `defaultEventSubscriptions` is
// enum-validated against the same canonical event vocabulary the
// dispatcher matches on; the empty array is a valid steady state
// (a customer who picked the channel but turned off every event
// subscribes to nothing — silent by default, not the same as the
// field being absent which means "use the schema default").
const AppSlackBindingSchema = new Schema<IAppSlackBinding>({
  defaultChannelId: String,
  defaultEventSubscriptions: {
    type: [String],
    enum: APP_SLACK_EVENT_SUBSCRIPTIONS as unknown as string[],
  },
}, { _id: false })

// Per-app inbound issue-tracker binding. All-optional
// except `connectionId` + `classificationScheme` so a partially-built
// binding round-trips. Cross-collection checks (connection exists, every
// projectKey accessible, mapped types exist under union semantics) live at
// the route layer — the schema can't see the workspace connection.
const AppIssueSourceBindingSchema = new Schema<IAppIssueSourceBinding>({
  connectionId: { type: String, required: true },
  projectKeys: { type: [String], default: [] },
  classificationScheme: { type: String, enum: ['issueType', 'label'], required: true },
  requirementIssueTypeIds: { type: [String], default: undefined },
  defectIssueTypeIds: { type: [String], default: undefined },
  issueTypeNames: { type: Schema.Types.Mixed },
  requirementLabelIds: { type: [String], default: undefined },
  defectLabelIds: { type: [String], default: undefined },
  labelNames: { type: Schema.Types.Mixed },
  missingLabelIds: { type: [String], default: undefined },
  projectNames: { type: Schema.Types.Mixed },
  syncBookmark: {
    type: new Schema({
      cursor: { type: String, required: true },
      since: { type: Date, default: null },
      startedAt: { type: Date, default: null },
    }, { _id: false }),
    default: undefined,
  },
  retryNotBefore: { type: Date, default: undefined },
  requirementContentFields: { type: [String], default: undefined },
  defectContentFields: { type: [String], default: undefined },
  lastSyncedAt: { type: Date, default: null },
  // Continuous sync — additive, no migration. Absent syncEnabled reads
  // as false (opt-in); absent scopeFilter = today's all-mapped-types scope.
  syncEnabled: { type: Boolean, default: false },
  scopeFilter: { type: String, default: undefined },
  lastSyncError: {
    type: new Schema<IssueSourceSyncError>({
      at: { type: Date, required: true },
      messageKey: { type: String, enum: ISSUE_SYNC_ERROR_KEYS as unknown as string[], required: true },
      subject: { type: String },
      retryAt: { type: Date },
    }, { _id: false }),
    default: undefined,
  },
  // Cached accountId→displayName for people in scopeFilter.
  userDisplayNames: { type: Schema.Types.Mixed },
}, { _id: false })

// Disjoint requirement/defect type sets — a type
// can't be both, since the ingest and the coverage denominators assume
// a single classification per issue. Defense-in-depth: this fires on
// `.save()`; the PATCH route (which writes via findOneAndUpdate) enforces
// the same rule directly, because update-validators can't reliably read a
// sibling path.
AppIssueSourceBindingSchema.path('defectIssueTypeIds').validate(function (
  this: IAppIssueSourceBinding,
): boolean {
  const reqs = this.requirementIssueTypeIds ?? []
  const defs = this.defectIssueTypeIds ?? []
  if (reqs.length === 0 || defs.length === 0) return true
  const reqSet = new Set(reqs)
  return !defs.some((id) => reqSet.has(id))
}, 'requirement and defect issue types must be disjoint')

// The same rule for labels. A label on both sides would make `classifyIssue`
// skip every issue carrying it as a conflict, so it is refused at save too,
// beneath the route's own check.
AppIssueSourceBindingSchema.path('defectLabelIds').validate(function (
  this: IAppIssueSourceBinding,
): boolean {
  const reqs = new Set(this.requirementLabelIds ?? [])
  return !(this.defectLabelIds ?? []).some((id) => reqs.has(id))
}, 'requirement and defect labels must be disjoint')

const ReferenceDocSchema = new Schema<IReferenceDoc>({
  id: { type: String, required: true },
  filename: { type: String, required: true },
  text: { type: String, required: true },
  mimeType: { type: String, required: true },
  sizeBytes: { type: Number, required: true },
  originalSizeBytes: { type: Number, required: true },
  contentHash: { type: String, required: true },
  extractorVersion: { type: String, required: true },
  uploadedAt: { type: Date, required: true, default: () => new Date() },
  uploadedBy: { type: String, required: true },
  // Provenance discriminator with a `'user'` default so pre-3A docs
  // (which lack the field on disk) read as user-owned without any
  // data migration. Mongoose returns the schema default when the
  // field is absent on the stored doc, so consumers see `source ===
  // 'user'` for legacy rows the moment this code deploys.
  source: { type: String, enum: ['user', 'system'], required: true, default: 'user' },
  // Candidate-proposer extraction state. All
  // nullable because older reference docs
  // pre-date the proposer; the boot-time backfill enqueues a
  // proposer job for any doc without `extractionStatus === 'done'`,
  // which fills these in retroactively.
  extractionStatus: {
    type: String,
    enum: ['pending', 'extracting', 'retrying', 'done', 'failed'],
  },
  backgroundContext: String,
  proposerVersion: String,
  extractedAt: Date,
  extractionFailureReason: String,
  extractionFailureKind: { type: String, enum: EXTRACTION_FAILURE_KINDS },
  extractionRetryAt: Date,
  extractionTries: Number,
  readProgress: {
    type: new Schema<IReferenceDocReadProgress>({
      contentHash: { type: String, required: true },
      partIds: { type: [String], default: [] },
      partsDone: { type: Number, required: true },
      roundSize: { type: Number, required: true },
      missingIds: { type: [String], default: undefined },
      backgroundContext: String,
      suggestedKind: { type: String, enum: DOCUMENT_KINDS },
      suggestedKindReason: String,
      skippedByKindCount: Number,
    }, { _id: false }),
    default: undefined,
  },
  // Link-sourced reference docs. All additive-optional so
  // every older upload row reads back unchanged with no data
  // migration. `origin` defaults to `'upload'` so a legacy row (which
  // lacks the field on disk) resolves as an upload the moment this
  // code deploys — matching how `source` defaults to `'user'` above.
  origin: { type: String, enum: ['upload', 'link'], default: 'upload' },
  sourceUrl: String,
  fetchedAt: Date,
  suggestionsStale: Boolean,
  staleReason: { type: String, enum: ['content', 'settings'] },
  skippedByKindCount: Number,
  // Per-document allowed kinds. Absent means the product
  // default (`DEFAULT_PROPOSER_INTENTS`, every kind). `default: undefined` (not `[]`) for the same
  // reason the app-level field had it: an empty array would travel to the
  // proposer as "a filter is in force"; the route refuses one anyway.
  proposerIntents: { type: [String], enum: TEST_INTENTS, default: undefined },
  // What the document counts as. Additive and optional with no default:
  // a document saved before these fields existed reads back with none of
  // them, which `effectiveDocumentKind` resolves to `reference` with no
  // note. A schema default would instead claim the user chose it.
  kind: { type: String, enum: DOCUMENT_KINDS },
  suggestedKind: { type: String, enum: DOCUMENT_KINDS },
  suggestedKindReason: { type: String, maxlength: SUGGESTED_KIND_REASON_MAX },
  // `default: undefined` (not `[]`): the boot pass tells "never had parts"
  // from "read, and has none" by whether the field exists at all.
  parts: {
    type: [new Schema<IReferenceDocPart>({
      id: { type: String, required: true },
      title: { type: String, required: true, maxlength: PART_TITLE_MAX },
      missingFromSourceAt: { type: Date },
      origin: { type: String, enum: PART_ORIGINS },
      sourceKey: { type: String },
      quote: { type: String, maxlength: PART_QUOTE_MAX },
      excluded: { type: Boolean },
      sourceTest: {
        type: new Schema<IReferenceDocPartTest>({
          file: { type: String, required: true },
          block: { type: Number },
          title: { type: String, maxlength: PART_TITLE_MAX },
          signedIn: { type: Boolean },
        }, { _id: false }),
        default: undefined,
      },
      unreadReason: { type: String, maxlength: UNREAD_REASON_MAX },
      unreadBy: { type: String, enum: ['reader', 'proposer'] },
      missingImport: { type: String, maxlength: PART_TITLE_MAX },
      codeLeftOut: { type: Boolean },
    }, { _id: false })],
    default: undefined,
  },
  partsContentHash: { type: String },
  partsConfirmedAt: { type: Date },
  // A document of existing tests. Additive and optional: every ordinary
  // document reads back without them.
  contents: { type: String, enum: DOCUMENT_CONTENTS },
  proposePer: { type: String, enum: PROPOSE_PER },
  topFolder: { type: String },
  importsUnsure: { type: Boolean },
}, { _id: false })

const ApplicationSchema = new Schema<IApplication>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  name: { type: String, required: true },
  description: String,
  icon: String,
  aiInstructions: String,
  applicationSummary: String,
  applicationDomain: String,
  applicationUsageContext: String,
  referenceDocs: [ReferenceDocSchema],
  // A saved credential. `select: false` keeps it out of every read, lean
  // ones included, unless the read names it (`+issueTracking`); only the
  // startup step that moves it does. The JSON rule below is the second
  // layer, for a document that never went through a read.
  issueTracking: { type: IssueTrackingSchema, select: false },
  failedTestRepositoryId: { type: String, default: undefined },
  github: { type: AppGitHubBindingSchema, default: undefined },
  slack: { type: AppSlackBindingSchema, default: undefined },
  issueSource: { type: AppIssueSourceBindingSchema, default: undefined },
  issueSourceScopeVersion: { type: Number, default: undefined },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, {
  // Every route that sends an app sends it through JSON, so this drops
  // the saved issue token from all of them, including routes added later.
  // A lean read never reaches this rule, which is why the path is also
  // `select: false` above.
  toJSON: {
    transform: (_doc, ret: Record<string, unknown>) => {
      delete ret.issueTracking
      return ret
    },
  },
})

export const Application = mongoose.model<IApplication>('Application', ApplicationSchema)
