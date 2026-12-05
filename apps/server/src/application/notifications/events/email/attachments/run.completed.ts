/**
 * Attachment builder for `run.completed` — ships the chosen PDF
 * (summary or detailed) as an attachment on the per-run
 * notification email.
 *
 * ── Which PDF gets attached ──────────────────────────────────────
 *
 * The recipient picks via their per-user preference at
 * `NotificationPreference[run.completed].settings.pdfType`:
 *   - `'summary'` (default) — single-page run-detail report.
 *     Fast (~2s), small file.
 *   - `'detailed'` — multi-page per-test breakdown with steps +
 *     screenshots. Slower (~5-30s), larger file.
 *
 * When `pdfType` is unset OR invalid, we fall back to `'summary'`
 * (the original v1 behavior). This keeps the dispatcher
 * forward-compatible if a future setting value lands before the
 * frontend ships its UI.
 *
 * ── Caching across recipients ────────────────────────────────────
 *
 * A `run.completed` event fans out to every workspace member who
 * opted in. Without a cache, each per-recipient dispatch would
 * re-render the same PDF (Chromium launch + snapshot fetch +
 * render is the expensive part). The `runPdfCache` module wraps
 * the render call: ONE render per `(runId, pdfType)`; the rest
 * reuse the buffer for an hour.
 *
 * Mixed-preference fan-outs (some recipients want summary, some
 * detailed) get cache hits on each kind independently — the key
 * is `(runId, pdfType)`.
 *
 * ── Detailed-PDF replay gate ─────────────────────────────────────
 *
 * The detailed PDF orchestrator refuses non-replay runs (returns
 * `RunTypeIndeterminateError` or similar). If a recipient asked
 * for `'detailed'` but the run is discovery, we fall back to
 * `'summary'` rather than fail the dispatch — the user got an
 * email body explaining the run still completed.
 *
 * ── Render failure ────────────────────────────────────────────────
 *
 * Throws on render failure. The transport catches, logs, and
 * sends the email body WITHOUT the attachment. The body alone is
 * still useful (it has the count summary + a link to the run),
 * and a permanent render failure shouldn't dead-letter the row.
 */
import type { EmailAttachmentBuilder } from './index.js'
import {
  renderRunDetailReportAttachment,
  renderDetailedTestResultsAttachment,
} from '@server/application/pdfReports/asEmailAttachment.js'
import { resolveTransports } from '@server/db/models/NotificationPreference.js'
import * as prefRepo from '@server/domain/notifications/notificationPreferenceRepository.js'
import { getOrRender, type CachedPdfKind } from '@server/application/pdfReports/runPdfCache.js'
import type { EmailAttachment } from '@server/infrastructure/email/transport.js'

export const buildRunCompletedAttachments: EmailAttachmentBuilder = async (
  row,
) => {
  // The outbox row carries `workspaceId` and `runId` as sparse FK
  // columns. Both are required for this event — `notifyEvent` at
  // the orchestrator emit site always sets them; absence is a bug
  // in the emit site rather than a render-time skip case.
  if (!row.workspaceId || !row.runId) {
    throw new Error(
      `run.completed outbox row ${row._id} missing workspaceId/runId — ` +
        'cannot render PDF attachment',
    )
  }

  // Read the recipient's preference for the PDF kind. Falls back
  // to `'summary'` when unset / invalid — the safer default
  // (smaller, faster, replay-agnostic).
  const pdfKind = await resolveRequestedPdfKind(row.userId)

  // Render via the cache. The render closure is what actually
  // hits Chromium; the cache wraps it so the same (runId, kind)
  // across recipients only renders once per hour.
  const attachment = await getOrRender(
    row.runId,
    pdfKind,
    () => renderAttachmentForKind(row.workspaceId!, row.runId!, row.userId, pdfKind),
  ).then((buffer) =>
    // The cache stores the raw PDF bytes; we wrap into an
    // EmailAttachment per recipient (the filename is the same
    // for all; only the bytes are cached).
    bufferToAttachment(buffer, pdfKind, row.runId!),
  )

  return [attachment]
}

/** Read the user's `pdfType` setting for `run.completed`. Defaults
 * to `'summary'` for unset / invalid values.
 *
 * Per-dispatch DB read is intentional but bounded: one indexed
 * lookup (`{ userId }`) per emailed row. For an N-recipient
 * workspace fan-out that's N reads (~ms each). A code review
 * flagged the opportunity to pipe `settings` through the
 * outbox row at `notify()` time so the dispatcher reads zero
 * extra docs — deferred as a future optimization (would require
 * outbox-row schema change + notify-time settings capture).
 * Today's render-cache + cheap per-user lookup are good enough;
 * revisit when N gets large or metrics flag the hot path. */
async function resolveRequestedPdfKind(userId: string): Promise<CachedPdfKind> {
  const doc = await prefRepo.getForUser(userId)
  const prefs = resolveTransports(doc, 'run.completed')
  const raw = prefs.settings?.pdfType
  return raw === 'detailed' ? 'detailed' : 'summary'
}

/** Render the requested PDF kind. Catches `'detailed'` failures
 * and falls back to `'summary'` — the detailed orchestrator
 * refuses non-replay runs, and a fallback email is better than
 * no email.
 *
 * Times print in UTC. This one render goes to every recipient (the
 * cache keys on run and kind only), so there is no single reader whose
 * zone it could use, and the PDF names the zone either way. */
async function renderAttachmentForKind(
  workspaceId: string,
  runId: string,
  generatedByUserId: string,
  kind: CachedPdfKind,
): Promise<Buffer> {
  if (kind === 'detailed') {
    try {
      const result = await renderDetailedTestResultsAttachment({
        workspaceId,
        runId,
        generatedByUserId,
        // The dispatcher path runs in the background — no auth
        // headers to forward to the artifact store. The
        // attachment helper supplies the inline-base64
        // screenshot resolver via the same code path the HTTP
        // endpoint uses (see asEmailAttachment.ts).
        artifactResolver: async () => null,
        timeZone: 'UTC',
      })
      return result.attachment.content
    } catch (err) {
      console.warn(
        `[run.completed] detailed PDF render failed for run=${runId} ` +
          `(${err instanceof Error ? err.message : String(err)}) — ` +
          'falling back to summary PDF',
      )
      // Fall through to summary.
    }
  }
  const result = await renderRunDetailReportAttachment({
    workspaceId,
    runId,
    generatedByUserId,
    timeZone: 'UTC',
  })
  return result.attachment.content
}

/** Wrap the cached PDF buffer into an `EmailAttachment` shape with
 * a kind-aware filename. */
function bufferToAttachment(
  content: Buffer,
  kind: CachedPdfKind,
  runId: string,
): EmailAttachment {
  const date = new Date().toISOString().slice(0, 10)
  const prefix = kind === 'detailed' ? 'detailed' : 'run'
  return {
    filename: `${prefix}-${runId.slice(0, 8)}-${date}.pdf`,
    contentType: 'application/pdf',
    content,
  }
}
