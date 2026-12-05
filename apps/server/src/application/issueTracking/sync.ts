/**
 * Continuous issue-sync sweep.
 *
 * The recurring poll that keeps requirement/defect coverage current without
 * anyone clicking Import. For each app whose issue-source binding has sync
 * turned ON, it lists the scoped issues incrementally — project + mapped
 * types + the binding's saved filter + `updated >= cursor`, ordered
 * OLDEST-FIRST — diffs each issue's revision token against the last-imported
 * one, and hands every NEW or CHANGED issue to `enqueueIssueIngest`, the
 * same trigger-agnostic seam manual import uses. A re-ingest of a changed
 * story preserves operator edits downstream (the existing `userEdited`
 * cascade); this sweep only decides WHAT to enqueue.
 *
 * **The sweep owns the revision diff — enqueue does not.** `enqueueIssueIngest`
 * dedups only in-flight rows, so a blind re-enqueue of an already-imported
 * issue would create a duplicate outbox row and re-fetch it from Jira. We
 * compare each listed issue's revision against its latest finished job (`isRevisionHandled`) and skip
 * the unchanged ones here, up front.
 *
 * **Cursor + at-least-once.** The high-water mark advances to a page's max
 * `updated` only AFTER every issue on that page is enqueued. A mid-page
 * failure leaves the cursor unmoved, so the page re-polls next run and its
 * already-enqueued issues replay harmlessly (enqueue + candidate-revision
 * idempotency). Forward, oldest-first paging means a large baseline
 * checkpoints page-by-page and resumes on the next sweep — never one
 * unbounded fetch (a per-sweep page cap bounds each binding's work).
 *
 * **Isolation + single-flight.** One binding's tracker error is caught and
 * counted; it never aborts the other bindings. Overlap is impossible — the
 * scheduler's run-lease guarantees a sweep can't run while a prior one is
 * still going (the job is `code-owned-schedule`, one instance at a time).
 *
 * **Every binding ends one of three ways.** `succeeded` (every page
 * read, or the page cap reached with progress saved) clears the card's
 * failure line. `failed` records one fixed reason the card turns into a
 * plain message; raw error text never leaves the server log. `canceled`
 * (the server is shutting down) writes nothing: pages already finished keep
 * their saved position and an earlier failure line stays.
 *
 * **Edits during a sweep.** The sweep notes the app's scope version when it
 * reaches a binding and passes it on every write. An admin who edits the
 * scope, or removes the binding, raises the version, so this sweep's later
 * writes are refused and the next sweep reads the new scope.
 *
 * NOTE: this first cut handles NEW + CHANGED issues only.
 * A changed issue that transitioned to a done/closed status flows through as
 * a normal change (re-ingested, edits preserved). Detecting DELETED or
 * out-of-scope issues (and the lifecycle coverage reflection) is a focused
 * follow-up — it needs a reconcile-against-Jira pass and a new per-issue
 * lifecycle signal. The reusable orphan primitive it
 * will call already exists (`cascadeIssueDelete`).
 */
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import type { IssueSyncErrorKey } from '@server/domain/applications/applicationRepository.js'
import * as issueTrackersRepo from '@server/domain/issueTrackers/index.js'
import {
  listLatestFinishedIssues,
  isRevisionHandled,
  hasPendingForIssue,
} from '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js'
import { enqueueIssueIngest } from '@server/application/externalIssueProposer/index.js'
import { getInboundProvider, getProviderDescriptor } from '@server/infrastructure/issueTracking/index.js'
import { InvalidCursorError, SignInUnavailableError } from '@server/infrastructure/issueTracking/inbound.js'
import { updateImportedIssueDisplayKey } from '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js'
import { updateLinkedDisplayKey } from '@server/domain/candidateTests/index.js'
import { readSetting, type SettingNames } from '@server/infrastructure/llm/supplierSettings.js'
import { listIssues, listUnionIssueTypes, classifyExternalIssue, mappedClassifierIds, currentDisplayKeys } from './binding.js'

/** Aggregate sweep telemetry — surfaced verbatim on the scheduled-job run's
 * `metrics` so an operator can see what a sweep did. */
export interface IssueSyncSweepResult {
  bindingsProcessed: number
  bindingsFailed: number
  pagesFetched: number
  issuesSeen: number
  issuesEnqueued: number
  issuesSkipped: number
}

/** The sync settings, now and before. They were named for Jira when it was
 * the only tracker; the old names keep working and warn once. */
export const ISSUE_SYNC_PAGE_SIZE_NAMES: SettingNames = {
  canonical: 'ISSUE_SYNC_PAGE_SIZE',
  legacy: ['JIRA_SYNC_PAGE_SIZE'],
}
export const MAX_ISSUE_SYNC_PAGES_NAMES: SettingNames = {
  canonical: 'MAX_ISSUE_SYNC_PAGES_PER_SWEEP',
  legacy: ['MAX_JIRA_SYNC_PAGES_PER_SWEEP'],
}

/** Issues per page. Bounded 1..100 (Jira's own page ceiling). */
/** How far GitHub's clock and ours may disagree. The saved sync time
 * stops this far before a listing began. */
const LISTING_CLOCK_SKEW_MS = 60_000

function resolvePageSize(): number {
  const raw = Number(readSetting(ISSUE_SYNC_PAGE_SIZE_NAMES))
  if (!Number.isFinite(raw) || raw < 1) return 50
  return Math.min(Math.floor(raw), 100)
}

/** Max pages ONE binding may fetch in a single sweep. Bounds each sweep's
 * work; a binding that hits the cap resumes forward next sweep (the cursor
 * advanced page-by-page). */
function resolveMaxPagesPerBinding(): number {
  const raw = Number(readSetting(MAX_ISSUE_SYNC_PAGES_NAMES))
  if (!Number.isFinite(raw) || raw < 1) return 20
  return Math.floor(raw)
}

type SweepLog = (level: 'info' | 'warn' | 'error', msg: string) => void

type Counts = { pages: number; seen: number; enqueued: number; skipped: number }

/** How one binding's sync ended, with what it did on the way. */
type PerBinding = Counts & (
  | { status: 'succeeded' }
  | { status: 'failed'; messageKey: IssueSyncErrorKey; subject?: string; retryAt?: Date; detail: string }
  | { status: 'cancelled' }
)

/** Turn a thrown error into the fixed reason the card shows. The tracker's
 * adapter decides what its own errors mean; a "not found" while listing is
 * not a missing issue, so it reads as `other`. Without an adapter rule,
 * everything is `other`. */
function syncErrorKey(provider: string, err: unknown): { key: IssueSyncErrorKey; subject?: string; retryAt?: Date } {
  // A sign-in source with nothing to sign in with reads the same for every
  // tracker, before any adapter is asked.
  if (err instanceof SignInUnavailableError) {
    return { key: 'app_not_installed', ...(err.subject ? { subject: err.subject } : {}) }
  }
  const c = getInboundProvider(provider)?.classifyError?.(err)
  const subject = c?.subject ? { subject: c.subject } : {}
  switch (c?.kind) {
    case 'sign_in_rejected':
    case 'unreachable':
    case 'bad_filter':
      return { key: c.kind }
    case 'not_installed':
      return { key: 'app_not_installed', ...subject }
    case 'project_not_visible':
      return { key: 'project_not_visible', ...subject }
    case 'rate_limited':
      return { key: 'rate_limited', ...(c.retryAt ? { retryAt: c.retryAt } : {}) }
    case 'too_many_at_once':
      return { key: 'too_many_at_once' }
    default:
      return { key: 'other' }
  }
}

/** Sync one binding: page its scoped issues oldest-first, enqueue new/changed,
 * advance the cursor per fully-enqueued page. Never throws: a failure becomes
 * a `failed` result with a fixed reason, and the cursor stays where the last
 * fully-enqueued page left it, so that page re-polls next run
 * (at-least-once). */
async function syncOneBinding(
  app: applicationRepo.SyncEnabledIssueSourceApp,
  pageSize: number,
  maxPages: number,
  log: SweepLog,
  abortSignal?: AbortSignal,
): Promise<PerBinding> {
  const counts: Counts = { pages: 0, seen: 0, enqueued: 0, skipped: 0 }
  // Noted once, before any read, and passed on every write: an edit after
  // this point makes those writes no-ops.
  const scopeVersion = app.issueSourceScopeVersion ?? 0
  const binding = app.issueSource
  try {
    const connection = await issueTrackersRepo.findOneByIdInWorkspace(binding.connectionId, app.workspaceId)
    if (!connection) {
      return { ...counts, status: 'failed', messageKey: 'connection_removed', detail: 'issue-tracker connection missing' }
    }
    try {
      return await walkBinding(app, scopeVersion, counts, pageSize, maxPages, log, abortSignal,
        getProviderDescriptor(connection.provider)?.durableCursor === true, connection.provider,
        (getProviderDescriptor(connection.provider)?.cursorLagSeconds ?? 0) * 1000)
    } catch (err) {
      // A server shutdown can surface as an error from a read in flight; it
      // is still a cancellation, not a failure to show on the card.
      if (abortSignal?.aborted) return { ...counts, status: 'cancelled' }
      const { key, subject, retryAt } = syncErrorKey(connection.provider, err)
      return {
        ...counts,
        status: 'failed',
        messageKey: key,
        ...(subject ? { subject } : {}),
        ...(retryAt ? { retryAt } : {}),
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  } catch (err) {
    // The connection lookup itself failed (a database blip).
    if (abortSignal?.aborted) return { ...counts, status: 'cancelled' }
    return { ...counts, status: 'failed', messageKey: 'other', detail: err instanceof Error ? err.message : String(err) }
  }
}

/** The page walk for one binding. Updates `counts` in place so a caller that
 * catches a failure still reports the pages that finished. */
async function walkBinding(
  app: applicationRepo.SyncEnabledIssueSourceApp,
  scopeVersion: number,
  counts: Counts,
  pageSize: number,
  maxPages: number,
  log: SweepLog,
  abortSignal?: AbortSignal,
  /** The tracker's bookmark lasts between sweeps: resume from it. */
  durableCursor = false,
  /** The tracker, so its adapter can say what an error means. */
  provider = '',
  /** How far behind recent edits the tracker's listing can be. */
  lagMs = 0,
): Promise<PerBinding> {
  const binding = app.issueSource
  // A type tracker narrows its listing to the mapped types. A label tracker
  // can't: an issue that lost its label must still be seen and re-sorted, so
  // it lists every issue in the bound projects and sorts each one here.
  const byLabel = binding.classificationScheme === 'label'
  const mapped = mappedClassifierIds(binding)
  const typeFilter = byLabel ? undefined : mapped
  // No projects or nothing mapped → nothing to sync. Skip rather than list
  // every issue in the projects — mirrors the browse route's empty-page guard.
  if (binding.projectKeys.length === 0 || mapped.length === 0) {
    return { ...counts, status: 'succeeded' }
  }

  // Each issue's latest finished job, skips included — the diff
  // denominator. Not present ⇒ NEW; handled by `isRevisionHandled` ⇒ skip.
  const finished = await listLatestFinishedIssues(app._id, binding.connectionId, typeFilter)
  const latestByExternalId = new Map(finished.map((i) => [i.externalId, i]))

  // A listing a previous sweep left part-way carries on from its bookmark,
  // with the start time it began from, so pages it already read (empty ones
  // included) aren't read again.
  const resume = durableCursor && binding.syncBookmark ? binding.syncBookmark : undefined
  let sinceDate = resume ? resume.since : binding.lastSyncedAt
  let since = sinceDate ? new Date(sinceDate).toISOString() : undefined
  const cursorFloor = binding.lastSyncedAt ? new Date(binding.lastSyncedAt).getTime() : undefined

  let cursor: string | undefined = resume?.cursor
  /** When this listing began, carried across sweeps on the bookmark. A
   * tracker that lists several projects side by side finishes some before
   * others; an issue added to a finished one while the rest are read is
   * older than the newest issue read, so the saved time must not pass the
   * listing's start, or the next listing would begin after that issue. */
  let listingStartedAt = resume?.startedAt ? new Date(resume.startedAt).getTime() : Date.now()
  let watermark = cursorFloor
  /** The earliest change time of an issue whose import is still running,
   * when this sweep saw a newer revision of it. The position isn't moved
   * past it. */
  let holdBelow: number | undefined
  /** The earliest time the listing says it may have passed an issue over. */
  let recheckBelow: number | undefined

  for (let p = 0; p < maxPages; p++) {
    if (abortSignal?.aborted) return { ...counts, status: 'cancelled' }
    const listOpts = {
      projectKeys: binding.projectKeys,
      issueTypeIds: typeFilter,
      limit: pageSize,
      updatedSince: since,
      order: 'updatedAsc' as const,
      rawFilter: binding.scopeFilter,
    }
    let page: Awaited<ReturnType<typeof listIssues>>
    try {
      page = await listIssues(binding.connectionId, app.workspaceId, { ...listOpts, cursor })
    } catch (err) {
      // A saved bookmark the tracker no longer accepts: drop it and start
      // this listing again from the saved time, rather than fail every sweep.
      if (!(err instanceof InvalidCursorError) || p > 0 || !resume) throw err
      await applicationRepo.saveIssueSourceSyncBookmark(app._id, scopeVersion, null)
      cursor = undefined
      listingStartedAt = Date.now()
      sinceDate = binding.lastSyncedAt
      since = sinceDate ? new Date(sinceDate).toISOString() : undefined
      page = await listIssues(binding.connectionId, app.workspaceId, { ...listOpts, updatedSince: since })
    }
    // Checked again after the read: a shutdown that arrived while the page
    // was loading stops here, before anything from that page is queued.
    if (abortSignal?.aborted) return { ...counts, status: 'cancelled' }
    if (page === null) {
      // Connection deleted after the check above. A later sweep re-reads it.
      return { ...counts, status: 'failed', messageKey: 'connection_removed', detail: 'issue-tracker connection missing' }
    }
    counts.pages++
    // A page can be empty and still have more behind it (GitHub drops pull
    // requests, and a page of only pull requests comes back empty). Empty
    // pages take the same path as full ones, so the bookmark is saved, or
    // cleared on the last page; only a missing bookmark ends the listing.

    // Enqueue new/changed; skip unchanged. Serial so a mid-page enqueue
    // failure stops BEFORE the cursor advances for this page.
    let pageMaxUpdated: number | undefined
    for (const issue of page.issues) {
      counts.seen++
      const ts = Date.parse(issue.updatedAt)
      if (!Number.isNaN(ts)) {
        pageMaxUpdated = pageMaxUpdated === undefined ? ts : Math.max(pageMaxUpdated, ts)
      }
      const latest = latestByExternalId.get(issue.externalId)
      if (latest && isRevisionHandled(latest, issue.revisionToken, scopeVersion)) {
        // Unchanged, but shown under a new key (a renamed repository), or
        // read from a new place (moved to another bound repository): keep
        // the stored key and read handle current without running the
        // suggestion step. The in-memory copy too, which the rename check
        // after the listing reads.
        const moved = Boolean(issue.readHandle && issue.readHandle !== latest.readHandle)
        if (latest.displayKey !== issue.displayKey || moved) {
          await renameIssueKey(app._id, binding.connectionId, issue.externalId, issue.displayKey, moved ? issue.readHandle : undefined)
          latest.displayKey = issue.displayKey
          if (moved) latest.readHandle = issue.readHandle
        }
        counts.skipped++
        continue
      }
      // A label tracker's issue that sorts nowhere is queued only if it was
      // imported before, so its import records that it left coverage. One
      // never imported has nothing to record.
      if (byLabel && classifyExternalIssue(issue, binding) === 'none' && latest?.importResult !== 'imported') {
        // Unless its first import is still running: that job may have read
        // the issue before this change and save the old labels. Hold the
        // position here so the next sweep reads the issue again once it ends.
        if (await hasPendingForIssue(app._id, issue.provider, binding.connectionId, issue.externalId)) {
          holdBelow = holdBelow === undefined ? ts : Math.min(holdBelow, ts)
        }
        counts.skipped++
        continue
      }
      const outcome = await enqueueIssueIngest({
        workspaceId: app.workspaceId,
        applicationId: app._id,
        provider: issue.provider,
        connectionId: binding.connectionId,
        projectId: issue.projectId,
        externalId: issue.externalId,
        displayKey: issue.displayKey,
        issueType: issue.type.id,
        issueLabelIds: (issue.labels ?? []).map((l) => l.id),
        ...(issue.readHandle ? { readHandle: issue.readHandle } : {}),
        revisionToken: issue.revisionToken,
        summary: issue.summary || undefined,
      })
      if (outcome.kind === 'enqueue-failed') {
        // A real failure (not the idempotent already-queued/enqueued): throw so
        // the cursor doesn't advance past this page — it re-polls next run.
        throw new Error(`enqueue failed for ${issue.displayKey}: ${outcome.reason ?? 'unknown'}`)
      }
      // Already queued: the job running now may have read an older revision
      // of the issue. Hold the position so this revision is seen again once
      // that job ends, rather than lost behind the cursor.
      if (outcome.kind === 'already-queued') {
        holdBelow = holdBelow === undefined ? ts : Math.min(holdBelow, ts)
      }
      counts.enqueued++
    }

    // The listing may have passed an issue over at this time: put the saved
    // position before it, even if an earlier page moved it past, so the
    // next listing reads from there. The bookmark is kept; this listing
    // carries on as it was.
    if (page.recheckFrom) {
      const at = Date.parse(page.recheckFrom)
      if (!Number.isNaN(at)) {
        recheckBelow = recheckBelow === undefined ? at : Math.min(recheckBelow, at)
        await applicationRepo.lowerIssueSourceSyncCursor(app._id, new Date(at - 1), scopeVersion)
      }
    }

    // Whole page enqueued → advance the high-water mark to its max `updated`.
    // (Advancing past a page of unchanged issues is correct too — we've
    // confirmed everything up to here is processed.)
    if (pageMaxUpdated !== undefined) {
      watermark = watermark === undefined ? pageMaxUpdated : Math.max(watermark, pageMaxUpdated)
      // Never past an issue held above: the position stops just before it.
      let position = holdBelow !== undefined && !Number.isNaN(holdBelow) ? Math.min(watermark, holdBelow - 1) : watermark
      if (recheckBelow !== undefined) position = Math.min(position, recheckBelow - 1)
      if (durableCursor) position = Math.min(position, listingStartedAt - Math.max(LISTING_CLOCK_SKEW_MS, lagMs))
      await applicationRepo.advanceIssueSourceSyncCursor(app._id, new Date(position), scopeVersion)
    }

    cursor = page.nextCursor
    if (durableCursor) {
      // After every page, empty ones too. Not while the position is held at
      // an issue still being imported: resuming past it would skip it, so the
      // next sweep starts again from the held position instead.
      await applicationRepo.saveIssueSourceSyncBookmark(
        app._id,
        scopeVersion,
        cursor && holdBelow === undefined
          ? { cursor, since: sinceDate ? new Date(sinceDate) : null, startedAt: new Date(listingStartedAt) }
          : null,
      )
    }
    if (!cursor) break // last page
  }

  if (counts.pages >= maxPages && cursor) {
    // A normal backlog, not a failure: progress is saved and the next sweep
    // carries on from it.
    log('info', `app ${app._id}: hit the ${maxPages}-page cap this sweep — resuming from the cursor next run`)
  }
  // A shutdown that arrived during the last page's work is still a cancel:
  // reporting success would clear an earlier failure line nothing has fixed.
  if (abortSignal?.aborted) return { ...counts, status: 'cancelled' }
  await renameMovedIssues(app, finished, log, provider)
  if (abortSignal?.aborted) return { ...counts, status: 'cancelled' }
  if (byLabel) {
    await checkMappedLabels(app, scopeVersion, log, abortSignal, provider)
    // A shutdown during the label check is a cancel too.
    if (abortSignal?.aborted) return { ...counts, status: 'cancelled' }
  }
  return { ...counts, status: 'succeeded' }
}

/** Show an unchanged issue under its new key, on its import rows and on its
 * suggested tests. Nothing is re-imported: the text didn't change. */
async function renameIssueKey(applicationId: string, connectionId: string, externalId: string, displayKey: string, readHandle?: string) {
  await updateImportedIssueDisplayKey(applicationId, connectionId, externalId, displayKey, readHandle)
  await updateLinkedDisplayKey(applicationId, connectionId, externalId, displayKey)
}

/** Show issues under their new key when their project was renamed. The
 * listing reads by update time, so an issue that didn't change since the
 * rename never comes back through it. Best effort, like the label check:
 * a failure is logged and the sync still succeeds, except a rate limit,
 * which ends the sync as paused. */
async function renameMovedIssues(
  app: applicationRepo.SyncEnabledIssueSourceApp,
  finished: Array<{ externalId: string; displayKey: string; readHandle?: string }>,
  log: SweepLog,
  provider = '',
): Promise<void> {
  const binding = app.issueSource
  try {
    const refs = finished.map((f) => ({ externalId: f.externalId, displayKey: f.displayKey, ...(f.readHandle ? { readHandle: f.readHandle } : {}) }))
    for (const r of await currentDisplayKeys(binding.connectionId, app.workspaceId, refs, binding.projectKeys)) {
      await renameIssueKey(app._id, binding.connectionId, r.externalId, r.displayKey)
    }
  } catch (err) {
    if (getInboundProvider(provider)?.classifyError?.(err)?.kind === 'rate_limited') throw err
    log('warn', `app ${app._id}: couldn't check for renamed projects: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** After a label binding syncs, note which mapped labels no bound project
 * has any more, and refresh the names of the ones it still has, so a label
 * renamed in the tracker shows its new name. Best-effort: a failed check
 * leaves the last result in place and never fails the sync. */
async function checkMappedLabels(
  app: applicationRepo.SyncEnabledIssueSourceApp,
  scopeVersion: number,
  log: SweepLog,
  abortSignal?: AbortSignal,
  provider = '',
): Promise<void> {
  const binding = app.issueSource
  try {
    const labels = await listUnionIssueTypes(binding.connectionId, app.workspaceId, binding.projectKeys)
    // Nothing is written once a shutdown has begun.
    if (!labels || abortSignal?.aborted) return
    const mapped = mappedClassifierIds(binding)
    const byId = new Map(labels.map((l) => [l.id, l.name]))
    const labelNames: Record<string, string> = { ...(binding.labelNames ?? {}) }
    for (const id of mapped) {
      const name = byId.get(id)
      if (name !== undefined) labelNames[id] = name
    }
    const missing = mapped.filter((id) => !byId.has(id))
    await applicationRepo.recordIssueSourceLabelCheck(app._id, scopeVersion, missing, labelNames)
  } catch (err) {
    // A rate limit is not a label problem: it ends the sync as paused, so
    // the next sweep waits for the reset time instead of reading at once.
    if (getInboundProvider(provider)?.classifyError?.(err)?.kind === 'rate_limited') throw err
    log('warn', `app ${app._id}: couldn't check the mapped labels: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Run one continuous-sync sweep across every sync-enabled binding. Returns
 * aggregate telemetry for the job run. A single binding's failure is caught
 * and counted (`bindingsFailed`), never fatal to the rest.
 */
export async function runIssueSyncSweep(
  log: SweepLog,
  opts: { abortSignal?: AbortSignal } = {},
): Promise<IssueSyncSweepResult> {
  const pageSize = resolvePageSize()
  const maxPages = resolveMaxPagesPerBinding()
  const apps = await applicationRepo.listAppsWithSyncEnabledIssueSource()

  const result: IssueSyncSweepResult = {
    bindingsProcessed: 0,
    bindingsFailed: 0,
    pagesFetched: 0,
    issuesSeen: 0,
    issuesEnqueued: 0,
    issuesSkipped: 0,
  }

  for (const app of apps) {
    if (opts.abortSignal?.aborted) {
      log('warn', 'sync sweep aborted before finishing all bindings')
      break
    }
    // The tracker asked to be left alone until then (a rate limit). The
    // card already says so; nothing is read or written.
    const notBefore = app.issueSource.retryNotBefore ? new Date(app.issueSource.retryNotBefore) : null
    if (notBefore && notBefore.getTime() > Date.now()) {
      log('info', `app ${app._id}: paused until ${notBefore.toISOString()} at the tracker's request`)
      continue
    }
    const b = await syncOneBinding(app, pageSize, maxPages, log, opts.abortSignal)
    result.pagesFetched += b.pages
    result.issuesSeen += b.seen
    result.issuesEnqueued += b.enqueued
    result.issuesSkipped += b.skipped
    if (b.status === 'cancelled') {
      log('warn', `sync canceled for app ${app._id}`)
      continue
    }
    if (b.status === 'succeeded') result.bindingsProcessed++
    else {
      result.bindingsFailed++
      log('error', `sync failed for app ${app._id} (${b.messageKey}): ${b.detail}`)
    }
    try {
      const scopeVersion = app.issueSourceScopeVersion ?? 0
      if (b.status === 'succeeded') await applicationRepo.recordIssueSourceSyncResult(app._id, scopeVersion, null)
      else if (b.retryAt) await applicationRepo.recordIssueSourceSyncResult(app._id, scopeVersion, b.messageKey, b.subject, b.retryAt)
      else if (b.subject) await applicationRepo.recordIssueSourceSyncResult(app._id, scopeVersion, b.messageKey, b.subject)
      else await applicationRepo.recordIssueSourceSyncResult(app._id, scopeVersion, b.messageKey)
    } catch (err) {
      // The sync's outcome is already counted. A failed write leaves the
      // card as it was; the next sweep writes again.
      log('error', `sync result write failed for app ${app._id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  log(
    'info',
    `sync sweep: ${result.bindingsProcessed} bindings, ${result.issuesEnqueued} enqueued, ` +
      `${result.issuesSkipped} unchanged, ${result.bindingsFailed} failed`,
  )
  return result
}
