/**
 * ExternalIssueProposalOutbox — channel binding of the generic outbox
 * primitive for the inbound issue-ingest job.
 *
 * One row per import of a single external issue into an app: the
 * trigger-agnostic seam that turns a Jira (or, later, ADO/GitHub) issue
 * into audited candidate tests. Enqueued by:
 *   - The manual "import selected issues" action on the Slice 1b browser.
 *   - A future continuous sync (epic Slice 5) — calls the identical
 *     `enqueueIssueIngest`, which is why this channel is provider- and
 *     trigger-agnostic.
 *
 * The transport re-fetches the issue via the Slice 1 client (it does NOT
 * store the description/summary — see below), assembles the binding's
 * content fields for the issue's dimension into normalized text, runs the
 * shared `proposeCandidates` LLM job, and upserts `CandidateTest` rows
 * stamped with the external identity at creation.
 *
 * **Channel-specific fields** carry the external IDENTITY, never content:
 *   - Identity is `(provider, connectionId, externalId)` — the stable
 *     per-provider id, never the `displayKey` (ADO work-item IDs are bare
 *     integers). `displayKey` IS stored, but only as the re-fetch handle.
 *   - `revisionToken` is the OBSERVED opaque change signal at enqueue
 *     time (diagnostics + the record of what triggered the enqueue). The
 *     dispatcher re-fetches to get the CURRENT revision + content, so a
 *     retry can never act on stale content.
 *
 * **Retention: done rows are KEPT (no TTL).** Unlike the proposer channel,
 * `sent`/`dead` rows are the durable population of imported issues that
 * requirements/defect coverage (Slice 3) counts as its denominator — a
 * zero-candidate import must still surface as an uncovered requirement.
 * Slice 3 de-dups the population by `externalId`.
 */
import mongoose, { Schema } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { applyOutboxBaseSchema, type OutboxRow } from '@server/domain/outbox/index.js'

/** The one transport this channel ships today — the ingest → proposer
 * job. Provider-agnostic: a Jira, ADO, or GitHub issue all flow through
 * the same transport (the provider lives in the row, not the transport). */
export const EXTERNAL_ISSUE_PROPOSAL_TRANSPORTS = ['external-issue-proposer'] as const
export type ExternalIssueProposalTransport = (typeof EXTERNAL_ISSUE_PROPOSAL_TRANSPORTS)[number]

/** External-issue ingest outbox row — channel-specific overlay on the
 * generic `OutboxRow`. */
export interface ExternalIssueProposalOutboxRow extends OutboxRow {
  transport: ExternalIssueProposalTransport
  workspaceId: string
  applicationId: string
  /** Provider slug (`jira`, ...). The dispatcher resolves the adapter via
   * `getInboundProvider(provider)` — never an app-level token. */
  provider: string
  /** The workspace `IssueTrackerConnection` the app is bound to. */
  connectionId: string
  /** Stable project id (identity/grouping; display key is separate). */
  projectId: string
  /** Stable per-provider issue identity — the dedup key, NOT the display
   * key. */
  externalId: string
  /** Display key (`PROJ-123`) — the re-fetch handle only. */
  displayKey: string
  /** Raw provider type discriminator (`type.id`) — the ingest resolves it
   * to the neutral requirement/defect via the app binding, not here. Set at
   * enqueue and replaced, when the job finishes, by the type the job read.
   * Empty for a tracker that sorts by label and gives issues no type. */
  issueType: string
  /** A handle that finds the issue after a rename (GitHub:
   * `repositoryId/number`). The import reads by it when present. */
  readHandle?: string
  /** Set from the job's read: the issue was closed as not to be built.
   * Coverage leaves it out. */
  notPlanned?: boolean
  /** The strict content fields (GitHub body sections) this import mapped
   * but the issue didn't have, when that left nothing to suggest from. The
   * import screen names them. */
  emptySectionFieldIds?: string[]
  /** The issue's label ids. Set at enqueue and replaced, when the job
   * finishes, by the labels the job read, so coverage sorts the issue by the
   * same labels its suggested tests were written from. Absent on rows from
   * before labels were kept (a type tracker never reads them). */
  issueLabelIds?: string[]
  /** How a finished (`sent`) job ended: `imported`, or `skipped` because the
   * issue as read sorted to no heading, or to both. A missing value reads as
   * imported (rows from before skips existed). A skip is a successful job,
   * not a new outbox status, so the shared outbox lifecycle is unchanged. */
  importResult?: 'imported' | 'skipped'
  /** The plain reason a skipped issue was left out, for the import screen. */
  skipReason?: string
  /** The application's `issueSourceScopeVersion` when the skip was decided.
   * A skip is only "already handled" while the version still matches: an
   * admin who changes the sorting raises it, and the issue is looked at
   * again. */
  skipScopeVersion?: number
  /** OBSERVED opaque change signal at enqueue (diagnostics). The
   * dispatcher re-fetches the current one. */
  revisionToken: string
  /** Issue summary snapshot at import. Lets the coverage
   * gap list show a story's text even when it produced zero candidates
   * (a candidate would otherwise be the only summary source). Optional/
   * additive; older rows fall back to the display key. */
  summary?: string
  /** Stable id of the user who triggered the import (out-of-run LLM spend
   * attribution) — absent on a sync-triggered enqueue. */
  triggeredByUserId?: string
  /** Attachments the ingest couldn't use, recorded at dispatch
   * so the import-status poll can tell the operator WHY a file
   * didn't contribute. `reason` is the router's internal code (the
   * frontend maps it to plain language). Absent when nothing was skipped;
   * additive, no migration. */
  attachmentSkips?: Array<{ filename: string; reason: string }>
  /** The revision the job actually imported. It can be newer than
   * `revisionToken`, because the job re-fetches the issue when it runs.
   * Set just before the job reports success; the "already imported" skip
   * reads this, never the enqueue-time token. Absent on older rows. */
  processedRevisionToken?: string
}


const ExternalIssueProposalOutboxSchema = new Schema<ExternalIssueProposalOutboxRow>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    applicationId: { type: String, required: true, index: true },
    provider: { type: String, required: true },
    connectionId: { type: String, required: true },
    projectId: { type: String, required: true },
    externalId: { type: String, required: true },
    displayKey: { type: String, required: true },
    // Not required: a label tracker's issue may have no type, and Mongoose
    // refuses an empty required string.
    issueType: { type: String, default: '' },
    issueLabelIds: { type: [String], default: undefined },
    readHandle: { type: String },
    notPlanned: { type: Boolean },
    emptySectionFieldIds: { type: [String], default: undefined },
    importResult: { type: String, enum: ['imported', 'skipped'] },
    skipReason: { type: String },
    skipScopeVersion: { type: Number },
    revisionToken: { type: String, required: true },
    summary: { type: String },
    triggeredByUserId: { type: String },
    processedRevisionToken: { type: String },
    attachmentSkips: {
      type: [
        {
          _id: false,
          filename: { type: String, required: true },
          reason: { type: String, required: true },
        },
      ],
      default: undefined,
    },
  },
  { timestamps: true },
)

// Generic outbox fields (status, attempts, retryAfter, leaseExpiresAt,
// sentAt, failureReason, payload, transport) + the dispatcher claim index.
applyOutboxBaseSchema(ExternalIssueProposalOutboxSchema)
ExternalIssueProposalOutboxSchema.path('transport').validate(
  (value: string) => (EXTERNAL_ISSUE_PROPOSAL_TRANSPORTS as readonly string[]).includes(value),
  `transport must be one of: ${EXTERNAL_ISSUE_PROPOSAL_TRANSPORTS.join(', ')}`,
)

// UNIQUE partial dedup index on the external identity for non-terminal
// rows — at most one in-flight import per issue (a raced double-enqueue
// fails with E11000; the enqueue site maps it to `already-queued`).
// Identity is (applicationId, provider, connectionId, externalId) — never
// the display key. Terminal statuses (`sent`, `dead`) are OUTSIDE the
// partial filter so a re-import (e.g. a newer issue revision) can enqueue
// fresh — and because those rows are the retained coverage population.
ExternalIssueProposalOutboxSchema.index(
  { applicationId: 1, provider: 1, connectionId: 1, externalId: 1 },
  {
    name: 'app_issue_unique_pending',
    unique: true,
    partialFilterExpression: { status: { $in: ['pending', 'inFlight'] } },
  },
)

// Non-unique lookup covering the status poll (`getLatestStatusForIssues`),
// which reads ALL statuses (`sent`/`dead` too) per externalId and so falls
// OUTSIDE the partial-unique index above. Sorted by createdAt so "the
// latest row per issue" is index-supported rather than a collection scan.
ExternalIssueProposalOutboxSchema.index({
  applicationId: 1,
  provider: 1,
  connectionId: 1,
  externalId: 1,
  createdAt: -1,
})

// The Slice 3 coverage denominator (`listImportedIssues`) matches on
// (applicationId, connectionId, status='sent', issueType $in) sorted by
// createdAt — a DIFFERENT shape (no provider/externalId equality) that the
// index above can't serve. This equality-prefix-then-$in-then-sort index
// keeps that read off a collection scan as the retained `sent` population
// grows with repeated imports/sync. The in-memory
// dedup to the latest row per externalId stays O(issues-in-project).
ExternalIssueProposalOutboxSchema.index({
  applicationId: 1,
  connectionId: 1,
  status: 1,
  issueType: 1,
  createdAt: -1,
})

// Coverage also reads every imported issue of a connection, whatever its
// type (`listAllImportedIssues`), latest first. Without an issueType
// equality the index above cannot return rows in createdAt order, and
// sent rows are kept forever, so this one serves that read.
ExternalIssueProposalOutboxSchema.index({
  applicationId: 1,
  connectionId: 1,
  status: 1,
  createdAt: -1,
})

// NOTE: deliberately NO TTL index. Unlike the proposer channel, settled
// rows are the durable imported-issue population Slice 3 counts as its
// coverage denominator; pruning them would erase uncovered-requirement
// gaps. A future cleanup may prune `dead` rows specifically.

export const ExternalIssueProposalOutbox = mongoose.model<ExternalIssueProposalOutboxRow>(
  'ExternalIssueProposalOutbox',
  ExternalIssueProposalOutboxSchema,
)
