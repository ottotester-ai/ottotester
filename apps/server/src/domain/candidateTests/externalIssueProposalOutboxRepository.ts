/**
 * Repository for the `externalIssueProposalOutboxes` collection.
 *
 * Thin per-channel binding of the generic outbox primitive. Lives in
 * `domain/candidateTests/` because — like the candidate-proposer channel
 * beside it — the transport produces `CandidateTest` rows; colocating the
 * outbox with the entity it produces matches that precedent.
 *
 * Owns only the issue-ingest channel specifics: the bound repository (for
 * the dispatcher's claim/settle calls), a typed `enqueueExternalIssue
 * Proposal()` helper, and a `hasPendingForIssue()` defense-in-depth
 * predicate (the partial dedup index enforces the same invariant at
 * storage).
 */
import {
  ExternalIssueProposalOutbox,
  type ExternalIssueProposalOutboxRow,
  type ExternalIssueProposalTransport,
} from '@server/db/models/ExternalIssueProposalOutbox.js'
import { createOutboxRepository, type OutboxRepository } from '@server/domain/outbox/index.js'

/** The channel's single transport name — the ingest → proposer job. */
export const EXTERNAL_ISSUE_PROPOSER_TRANSPORT_NAME: ExternalIssueProposalTransport =
  'external-issue-proposer'

const repository: OutboxRepository<ExternalIssueProposalOutboxRow> =
  createOutboxRepository<ExternalIssueProposalOutboxRow>(ExternalIssueProposalOutbox)

/** The bound repository — exposed for the dispatcher boot wiring
 * (`claimOne` / `markSent` / `markFailed` / `markDead`). */
export const externalIssueProposalOutboxRepository = repository

// ── Typed enqueue ───────────────────────────────────────────

export interface EnqueueExternalIssueProposalInput {
  workspaceId: string
  applicationId: string
  provider: string
  connectionId: string
  projectId: string
  /** Stable per-provider issue identity (the dedup key) — NOT the display
   * key. */
  externalId: string
  /** Display key (`PROJ-123`) — the dispatcher's re-fetch handle. */
  displayKey: string
  /** Raw provider type discriminator (`type.id`). */
  issueType: string
  /** The issue's label ids as listed. */
  issueLabelIds?: string[]
  /** Finds the issue after a rename, when the tracker gives one. */
  readHandle?: string
  /** OBSERVED opaque change signal at enqueue (diagnostics). */
  revisionToken: string
  /** Issue summary snapshot at import (for the coverage gap list). */
  summary?: string
  triggeredByUserId?: string
}

/** Enqueue an ingest row for the external-issue-proposer transport. The
 * generic `enqueue` takes an opaque payload + transport name; this helper
 * fills both in so callers stay ignorant of the channel internals. Raced
 * double-enqueues fail the partial-unique index with E11000; the caller
 * maps that to `already-queued`. */
export async function enqueueExternalIssueProposal(
  input: EnqueueExternalIssueProposalInput,
): Promise<ExternalIssueProposalOutboxRow> {
  return repository.enqueue({
    transport: EXTERNAL_ISSUE_PROPOSER_TRANSPORT_NAME,
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    provider: input.provider,
    connectionId: input.connectionId,
    projectId: input.projectId,
    externalId: input.externalId,
    displayKey: input.displayKey,
    issueType: input.issueType,
    ...(input.issueLabelIds ? { issueLabelIds: input.issueLabelIds } : {}),
    ...(input.readHandle ? { readHandle: input.readHandle } : {}),
    revisionToken: input.revisionToken,
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.triggeredByUserId ? { triggeredByUserId: input.triggeredByUserId } : {}),
    payload: {},
  })
}

/** One issue's latest finished (`sent`) job: what it read and how it
 * ended. A skip is included; see `listLatestFinishedIssues`. */
export interface FinishedIssue {
  /** Provider slug of the tracker the issue came from (`jira`, ...). */
  provider: string
  externalId: string
  displayKey: string
  issueType: string
  /** The issue's label ids as the job read them; empty on older rows. */
  issueLabelIds: string[]
  revisionToken: string
  processedRevisionToken?: string
  summary?: string
  importResult: 'imported' | 'skipped'
  skipScopeVersion?: number
  /** The job read the issue as closed, not to be built. */
  notPlanned: boolean
  readHandle?: string
  /** The latest import found none of the mapped body sections, so there is
   * nothing to build from: the issue counts as uncovered, whatever tests
   * earlier revisions left behind. */
  emptySection?: boolean
}

/** An issue whose latest finished job imported it — the retained
 * population coverage counts. */
export type ImportedIssue = FinishedIssue

/**
 * The one rule for "this revision of this issue is already handled", used
 * by both sync's lookup and the import job's own check, so they can't
 * disagree.
 *
 * An imported revision is always handled. A skipped one is handled only
 * while the skip's `skipScopeVersion` still matches the application's
 * current `issueSourceScopeVersion`: an admin who changes the sorting
 * raises the version, so a skipped issue is looked at again, while an
 * imported one is not imported twice. The revision is the one the job
 * read (`processedRevisionToken`), or, on rows from before that was kept,
 * the one it was queued with.
 */
export function isRevisionHandled(
  row: Pick<FinishedIssue, 'importResult' | 'processedRevisionToken' | 'revisionToken' | 'skipScopeVersion'>,
  revisionToken: string,
  currentScopeVersion: number,
): boolean {
  if ((row.processedRevisionToken ?? row.revisionToken) !== revisionToken) return false
  if (row.importResult !== 'skipped') return true
  return (row.skipScopeVersion ?? 0) === currentScopeVersion
}

/**
 * The latest finished job per issue for an app+connection, skips included.
 * Sync reads this to decide what is already handled. `issueTypeIds`
 * narrows a type tracker's read to its mapped types, as before; a label
 * tracker reads every issue, because sorting by label happens afterwards.
 *
 * The latest row is picked BEFORE skips are set aside. Setting them aside
 * first would bring back an older import after the issue's label was
 * removed, and keep counting an issue that has left.
 */
export async function listLatestFinishedIssues(
  applicationId: string,
  connectionId: string,
  issueTypeIds?: string[],
): Promise<FinishedIssue[]> {
  if (issueTypeIds && issueTypeIds.length === 0) return []
  return latestSentPerIssue({
    applicationId,
    connectionId,
    ...(issueTypeIds ? { issueType: { $in: issueTypeIds } } : {}),
  })
}

/** The DISTINCT imported issues for an app+connection: latest finished job
 * per issue, then only those it imported. `issueTypeIds` narrows a type
 * tracker's read as `listLatestFinishedIssues` does; an issue that never
 * imported cleanly (only dead rows), or whose latest job skipped it, is
 * excluded. */
export async function listImportedIssues(
  applicationId: string,
  connectionId: string,
  issueTypeIds?: string[],
): Promise<ImportedIssue[]> {
  return (await listLatestFinishedIssues(applicationId, connectionId, issueTypeIds)).filter((r) => r.importResult === 'imported')
}

/** Every imported issue for an app+connection, whatever its type or labels,
 * mapped or not. Coverage reads this unfiltered and applies the sorting
 * itself, so a saved run still holds an issue that is mapped only later. */
export async function listAllImportedIssues(
  applicationId: string,
  connectionId: string,
): Promise<ImportedIssue[]> {
  return listImportedIssues(applicationId, connectionId)
}

/** The latest `sent` row per external id among the rows `filter` selects. */
async function latestSentPerIssue(filter: Record<string, unknown>): Promise<FinishedIssue[]> {
  const rows = await ExternalIssueProposalOutbox.find({ ...filter, status: 'sent' })
    .sort({ createdAt: -1 })
    .lean<Array<Omit<FinishedIssue, 'importResult' | 'issueLabelIds' | 'notPlanned'> & {
      importResult?: 'imported' | 'skipped'
      issueLabelIds?: string[]
      notPlanned?: boolean
      emptySectionFieldIds?: string[]
    }>>()
    .exec()
  const seen = new Set<string>()
  const out: FinishedIssue[] = []
  for (const r of rows) {
    if (seen.has(r.externalId)) continue
    seen.add(r.externalId)
    out.push({
      provider: r.provider,
      externalId: r.externalId,
      displayKey: r.displayKey,
      issueType: r.issueType ?? '',
      issueLabelIds: r.issueLabelIds ?? [],
      revisionToken: r.revisionToken,
      ...(r.processedRevisionToken ? { processedRevisionToken: r.processedRevisionToken } : {}),
      summary: r.summary,
      // A row from before skips existed was an import.
      importResult: r.importResult ?? 'imported',
      ...(r.skipScopeVersion !== undefined ? { skipScopeVersion: r.skipScopeVersion } : {}),
      notPlanned: r.notPlanned === true,
      ...(r.readHandle ? { readHandle: r.readHandle } : {}),
      ...(r.emptySectionFieldIds && r.emptySectionFieldIds.length > 0 ? { emptySection: true } : {}),
    })
  }
  return out
}

/** Per-issue ingest status for the import-status poll. */
export interface IssueIngestStatus {
  externalId: string
  /** `pending | inFlight | sent | dead` — sent = imported, dead = terminal
   * failure (see `failureReason`). */
  status: string
  failureReason?: string
  attempts: number
  updatedAt: Date
  /** Attachments the ingest couldn't use; `reason` is the
   * router's internal code, mapped to plain language in the UI. Absent when
   * nothing was skipped. */
  attachmentSkips?: Array<{ filename: string; reason: string }>
  /** For a finished job, whether it imported the issue or skipped it. */
  importResult?: 'imported' | 'skipped'
  /** Why a skipped issue was left out, in plain words. */
  skipReason?: string
  /** Mapped body sections the issue didn't have, when that left nothing to
   * suggest from. */
  emptySectionFieldIds?: string[]
}

/** The LATEST ingest-row status per external issue (a re-import enqueues a
 * fresh row, so we return the most-recent per `externalId`). The frontend
 * polls this after firing the import action. */
export async function getLatestStatusForIssues(
  applicationId: string,
  provider: string,
  connectionId: string,
  externalIds: string[],
): Promise<IssueIngestStatus[]> {
  if (externalIds.length === 0) return []
  const rows = await ExternalIssueProposalOutbox.find({
    applicationId,
    provider,
    connectionId,
    externalId: { $in: externalIds },
  })
    .sort({ createdAt: -1 })
    .lean<
      Array<{
        externalId: string
        status: string
        failureReason?: string
        attempts: number
        updatedAt: Date
        attachmentSkips?: Array<{ filename: string; reason: string }>
        importResult?: 'imported' | 'skipped'
        skipReason?: string
        emptySectionFieldIds?: string[]
      }>
    >()
    .exec()
  const seen = new Set<string>()
  const out: IssueIngestStatus[] = []
  for (const r of rows) {
    if (seen.has(r.externalId)) continue
    seen.add(r.externalId)
    out.push({
      externalId: r.externalId,
      status: r.status,
      failureReason: r.failureReason,
      attempts: r.attempts,
      updatedAt: r.updatedAt,
      ...(r.attachmentSkips && r.attachmentSkips.length > 0 ? { attachmentSkips: r.attachmentSkips } : {}),
      ...(r.status === 'sent' ? { importResult: r.importResult ?? 'imported' } : {}),
      ...(r.skipReason ? { skipReason: r.skipReason } : {}),
      ...(r.emptySectionFieldIds && r.emptySectionFieldIds.length > 0 ? { emptySectionFieldIds: r.emptySectionFieldIds } : {}),
    })
  }
  return out
}

/** Record the attachments an import couldn't use, on the ingest row.
 * Best-effort — the caller swallows failures so a stats write never fails
 * the import. */
export async function setIssueAttachmentSkips(
  rowId: string,
  attachmentSkips: Array<{ filename: string; reason: string }>,
): Promise<void> {
  await ExternalIssueProposalOutbox.updateOne({ _id: rowId }, { $set: { attachmentSkips } }).exec()
}

/** True when this issue's revision is already handled, by
 * `isRevisionHandled`, on its latest finished job.
 *
 * The import skips an unchanged revision, and used to know that only from
 * a suggestion carrying the revision. That misses a revision whose every
 * proposal matched a suggestion kept from before (nothing new is written)
 * or that produced none, so each sync paid to import it again. It matches
 * on the revision the job read, not the token it was queued with: a job
 * queued at one revision imports whatever is current when it runs.
 *
 * Only the LATEST finished job counts, as in sync. A tracker whose revision
 * is a fingerprint of the text (GitHub) repeats a revision when the text
 * goes back, A to B to A; an older finished A must not count then, because
 * the import of B replaced A's suggestions. */
export async function hasCompletedRevision(
  applicationId: string,
  provider: string,
  connectionId: string,
  externalId: string,
  revisionToken: string,
  currentScopeVersion: number,
): Promise<boolean> {
  const latest = await latestFinishedRow(applicationId, provider, connectionId, externalId)
  return latest !== null
    && isRevisionHandled({ ...latest, importResult: latest.importResult ?? 'imported' }, revisionToken, currentScopeVersion)
}

/** When the issue's latest finished job ended, or null when none has. A
 * suggestion saved after it, at the current revision, is from a job that
 * stopped before recording itself, and counts as that revision done. */
export async function latestFinishedImportAt(
  applicationId: string,
  provider: string,
  connectionId: string,
  externalId: string,
): Promise<Date | null> {
  const row = await latestFinishedRow(applicationId, provider, connectionId, externalId)
  // When the job finished. Not its update time: a later rename rewrites
  // every row's display key and would move that. Rows from before the
  // finish time was kept fall back to their update time.
  return row?.sentAt ?? row?.updatedAt ?? null
}

async function latestFinishedRow(applicationId: string, provider: string, connectionId: string, externalId: string) {
  return ExternalIssueProposalOutbox.findOne({ applicationId, provider, connectionId, externalId, status: 'sent' })
    .sort({ createdAt: -1 })
    .select({ importResult: 1, processedRevisionToken: 1, revisionToken: 1, skipScopeVersion: 1, sentAt: 1, updatedAt: 1 })
    .lean<Pick<FinishedIssue, 'processedRevisionToken' | 'revisionToken' | 'skipScopeVersion'> & {
      importResult?: 'imported' | 'skipped'
      sentAt?: Date
      updatedAt?: Date
    }>()
    .exec()
}

/** What a finished job read and how it ended. `notPlanned` and
 * `emptySectionFieldIds` come from the same read. */
export type ProcessedIssue =
  | {
      result: 'imported'
      revisionToken: string
      issueType: string
      issueLabelIds: string[]
      notPlanned?: boolean
      emptySectionFieldIds?: string[]
    }
  | {
      result: 'skipped'
      revisionToken: string
      issueType: string
      issueLabelIds: string[]
      notPlanned?: boolean
      /** Plain words for the import screen. */
      reason: string
      /** The application's `issueSourceScopeVersion` when the skip was
       * decided. */
      scopeVersion: number
    }

/** Record what this job read and whether it imported or skipped the issue.
 * Called just before the job reports success, so a `sent` row always says
 * what it actually did, and the revision, type and labels all come from the
 * same read: suggested tests and coverage sort the issue the same way. */
export async function recordProcessedIssue(rowId: string, p: ProcessedIssue): Promise<void> {
  const set: Record<string, unknown> = {
    processedRevisionToken: p.revisionToken,
    issueType: p.issueType,
    issueLabelIds: p.issueLabelIds,
    importResult: p.result,
    notPlanned: p.notPlanned === true,
  }
  const unset: Record<string, ''> = {}
  if (p.result === 'imported' && p.emptySectionFieldIds && p.emptySectionFieldIds.length > 0) {
    set.emptySectionFieldIds = p.emptySectionFieldIds
  } else {
    unset.emptySectionFieldIds = ''
  }
  if (p.result === 'skipped') {
    set.skipReason = p.reason
    set.skipScopeVersion = p.scopeVersion
  } else {
    unset.skipReason = ''
    unset.skipScopeVersion = ''
  }
  await ExternalIssueProposalOutbox.updateOne(
    { _id: rowId },
    { $set: set, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
  ).exec()
}

/** Show an issue under its new display key on every import row, after its
 * repository was renamed, and with its new read handle when it moved. The
 * import status and coverage read the key from these rows, and the rename
 * check reads the handle. */
export async function updateImportedIssueDisplayKey(
  applicationId: string,
  connectionId: string,
  externalId: string,
  displayKey: string,
  readHandle?: string,
): Promise<void> {
  await ExternalIssueProposalOutbox.updateMany(
    { applicationId, connectionId, externalId },
    { $set: { displayKey, ...(readHandle ? { readHandle } : {}) } },
  ).exec()
}

/** Defense-in-depth: true when a non-terminal ingest row already exists
 * for this issue identity (the partial dedup index enforces the same at
 * storage; this avoids the constraint-violation round trip in the common
 * case). */
export async function hasPendingForIssue(
  applicationId: string,
  provider: string,
  connectionId: string,
  externalId: string,
): Promise<boolean> {
  const existing = await ExternalIssueProposalOutbox.findOne({
    applicationId,
    provider,
    connectionId,
    externalId,
    status: { $in: ['pending', 'inFlight'] },
  })
    .select({ _id: 1 })
    .lean<{ _id: string } | null>()
    .exec()
  return existing !== null
}
