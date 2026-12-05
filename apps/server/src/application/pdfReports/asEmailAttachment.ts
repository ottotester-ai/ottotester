/**
 * Render any PDF report as an `EmailAttachment` — the reusable
 * primitive for "I want THIS report attached to an email".
 *
 * The notification dispatcher's email transport calls these via the
 * per-event attachment-builder registry. Other future use cases
 * (scheduled-report digests, ad-hoc share-via-email, webhook
 * payloads carrying the report) import them directly.
 *
 * Each helper wraps the same three-step pipeline:
 *
 *   1. Call the orchestrator (`buildRunDetailReport` /
 *      `buildVariantQualityReport` / `buildDetailedTestResultsReport`)
 *      to produce the view model.
 *   2. Persist the view model via `createSnapshot` (gets back an
 *      opaque snapshot id).
 *   3. Call `renderUrlToPdf` against the snapshot's print URL.
 *
 * Returns a buffered `EmailAttachment` with a sensible
 * Content-Disposition filename. The caller owns deciding which
 * email it goes on.
 *
 * Cost note: each call launches headless Chromium and waits for
 * the print page to render — typically 2-5 seconds. Callers
 * dispatching to multiple recipients should consider caching the
 * rendered buffer by runId/variantId across recipients rather
 * than re-rendering per dispatch.
 */
import { buildRunDetailReport } from './runDetail.js'
import {
  buildDetailedTestResultsReport,
  WrongRunTypeError,
  type ArtifactResolver,
} from './detailedTestResults.js'
import { buildVariantQualityReport } from './variantQuality.js'
import {
  DETAILED_TEST_RESULTS_REPORT,
  RUN_DETAIL_REPORT,
  VARIANT_QUALITY_REPORT,
} from './types.js'
import { createSnapshot } from '@server/infrastructure/pdf/printSnapshots.js'
import { renderUrlToPdf } from '@server/infrastructure/pdf/htmlToPdf.js'
import { printSnapshotUrl } from '@server/infrastructure/pdf/printPageUrl.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import type { EmailAttachment } from '@server/infrastructure/email/transport.js'

/** Slug helper — mirrors `routes/pdfReports.ts.slugify`. Lowercase
 * alphanumeric + hyphens, collapses separator runs. */
function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'report'
  )
}

/** Build → snapshot → renderUrlToPdf, return the bytes. Internal
 * helper consumed by the three public per-report helpers below. */
async function renderSnapshotToPdf(
  workspaceId: string,
  userId: string,
  definitionId: string,
  definitionVersion: number,
  viewModel: Record<string, unknown>,
): Promise<Buffer> {
  const snapshotId = await createSnapshot({
    workspaceId,
    generatedByUserId: userId,
    definitionId,
    definitionVersion,
    viewModel,
  })
  return renderUrlToPdf({ url: printSnapshotUrl(snapshotId) })
}

/** Wraps a buffer in the standard EmailAttachment shape. */
function asPdfAttachment(content: Buffer, filename: string): EmailAttachment {
  return {
    filename,
    contentType: 'application/pdf',
    content,
  }
}

const DATE_SLICE = () => new Date().toISOString().slice(0, 10)

// ── Run-summary PDF (`run-detail` definition) ───────────────────────

export interface RenderRunDetailAttachmentOptions {
  workspaceId: string
  runId: string
  /** User the snapshot is attributed to (audit field on the snapshot
   * doc; not surfaced in the PDF body). The notification dispatcher
   * passes the recipient user id; ad-hoc callers pass the
   * triggering user. */
  generatedByUserId: string
  /** IANA zone the PDF prints its times in: the requester's zone for a
   * PDF someone asked for, UTC for the email sent when a run finishes. */
  timeZone: string
}

/** Helper return shape: the PDF attachment + the public URL of
 * the live report (the one human-readable click-through target
 * to include in any email body using this attachment). The
 * route layer threads the URL into the `ReportEmail` template;
 * the notification dispatcher ignores it (the notification body
 * already carries its own deep link). */
export interface ReportAttachmentResult {
  attachment: EmailAttachment
  /** Public frontend URL of the live in-app view of this same
   * report. NOT the print/snapshot URL the headless browser
   * navigated to to render the PDF — that's an internal URL. */
  liveReportUrl: string
}

export async function renderRunDetailReportAttachment(
  opts: RenderRunDetailAttachmentOptions,
): Promise<ReportAttachmentResult> {
  const viewModel = await buildRunDetailReport({
    workspaceId: opts.workspaceId,
    runId: opts.runId,
    timeZone: opts.timeZone,
  })
  const bytes = await renderSnapshotToPdf(
    opts.workspaceId,
    opts.generatedByUserId,
    RUN_DETAIL_REPORT.id,
    RUN_DETAIL_REPORT.version,
    viewModel as unknown as Record<string, unknown>,
  )
  const filename = `run-${slugify(viewModel.context.variantName)}-${opts.runId.slice(0, 8)}-${DATE_SLICE()}.pdf`
  return {
    attachment: asPdfAttachment(bytes, filename),
    liveReportUrl: `${frontendBaseUrl()}/workspaces/${opts.workspaceId}/runs/${opts.runId}`,
  }
}

// ── Detailed test results PDF (`detailed-test-results` definition) ──

export interface RenderDetailedTestResultsAttachmentOptions {
  workspaceId: string
  runId: string
  generatedByUserId: string
  /** Per-attachment screenshot resolver. Callers that don't need
   * screenshots (e.g. text-only attachments) can pass the
   * `NO_ATTACHMENTS_RESOLVER`. The PDF endpoint passes its
   * inline-base64 resolver. */
  artifactResolver: ArtifactResolver
  /** IANA zone the PDF prints its times in: the requester's zone for a
   * PDF someone asked for, UTC for the email sent when a run finishes. */
  timeZone: string
}

export async function renderDetailedTestResultsAttachment(
  opts: RenderDetailedTestResultsAttachmentOptions,
): Promise<ReportAttachmentResult> {
  const viewModel = await buildDetailedTestResultsReport({
    workspaceId: opts.workspaceId,
    runId: opts.runId,
    artifactResolver: opts.artifactResolver,
    timeZone: opts.timeZone,
  })
  // Replay-only gate (mirrors the inline gate in the GET route
  // handler; lifting it here ensures every consumer — email,
  // future scheduled-digest, future webhook — gets the same
  // guarantee without re-implementing it). Throws a typed error
  // the route layer maps to 422.
  if (viewModel.context.runType !== 'replay') {
    throw new WrongRunTypeError(opts.runId, viewModel.context.runType)
  }
  const bytes = await renderSnapshotToPdf(
    opts.workspaceId,
    opts.generatedByUserId,
    DETAILED_TEST_RESULTS_REPORT.id,
    DETAILED_TEST_RESULTS_REPORT.version,
    viewModel as unknown as Record<string, unknown>,
  )
  const filename = `detailed-${slugify(viewModel.context.variantName)}-${opts.runId.slice(0, 8)}-${DATE_SLICE()}.pdf`
  return {
    attachment: asPdfAttachment(bytes, filename),
    // The detailed-test-results page lives at
    // `/workspaces/:wid/runs/:rid/report` (the wrapped Playwright
    // HTML report surface) — that's the "live view" of the same
    // data the PDF captured.
    liveReportUrl: `${frontendBaseUrl()}/workspaces/${opts.workspaceId}/runs/${opts.runId}/report`,
  }
}

// ── Variant-quality PDF (`variant-quality` definition) ──────────────

export interface RenderVariantQualityAttachmentOptions {
  workspaceId: string
  variantId: string
  generatedByUserId: string
  /** Dashboard filter parameters (same shape the dashboard URL
   * carries). Optional — omitted means variant-wide / default
   * window / replay runs. */
  window?: string
  runType?: 'discovery' | 'replay' | 'all'
  suiteId?: string
  /** IANA zone the PDF prints its times in: the requester's zone for a
   * PDF someone asked for, UTC for the email sent when a run finishes. */
  timeZone: string
}

export async function renderVariantQualityAttachment(
  opts: RenderVariantQualityAttachmentOptions,
): Promise<ReportAttachmentResult> {
  const liveReportUrl = `${frontendBaseUrl()}/workspaces/${opts.workspaceId}/variants/${opts.variantId}/dashboard`
  const viewModel = await buildVariantQualityReport({
    workspaceId: opts.workspaceId,
    variantId: opts.variantId,
    ...(opts.window ? { window: opts.window } : {}),
    ...(opts.suiteId ? { suiteId: opts.suiteId } : {}),
    runType: opts.runType ?? 'replay',
    // `liveViewUrl` is the link the PDF body shows back to the
    // live dashboard — it's read by HUMANS, so it MUST be the
    // public frontend URL (`frontendBaseUrl()`), NOT the internal
    // print page's address (`printSnapshotUrl`). An earlier draft
    // used the print address here by mistake.
    liveViewUrl: liveReportUrl,
    timeZone: opts.timeZone,
  })
  const bytes = await renderSnapshotToPdf(
    opts.workspaceId,
    opts.generatedByUserId,
    VARIANT_QUALITY_REPORT.id,
    VARIANT_QUALITY_REPORT.version,
    viewModel as unknown as Record<string, unknown>,
  )
  const filename = `quality-${slugify(viewModel.context.variantName)}-${DATE_SLICE()}.pdf`
  return {
    attachment: asPdfAttachment(bytes, filename),
    liveReportUrl,
  }
}
