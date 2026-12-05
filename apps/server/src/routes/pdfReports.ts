/**
 * PDF report endpoints.
 *
 * Each endpoint maps to one report definition. It authenticates the
 * caller using the same permission as the live view, orchestrates the
 * view model server-side, stores it as a `PrintSnapshot` (opaque id,
 * short TTL), constructs the print URL, renders via headless
 * Chromium, and returns the PDF buffer.
 *
 * The headless browser fetches its data only from
 * `GET /api/print/snapshot/:id` (the snapshot id is the cap) — no
 * other API calls, no session needed in the headless context. The
 * print route is presentation-only and renders the view model as-is.
 *
 * Mounted at `/api/reports` by `index.ts`.
 */
import { Router, type NextFunction, type Request, type Response } from 'express'
import {
  requireSession,
  requireWorkspaceMember,
  requireWorkspacePermission,
  resolveRunWorkspace,
  resolveVariantWorkspace,
} from '@server/infrastructure/auth/middleware.js'
import { buildVariantQualityReport } from '@server/application/pdfReports/variantQuality.js'
import {
  buildRunDetailReport,
  RunNotFoundError,
} from '@server/application/pdfReports/runDetail.js'
import {
  buildDetailedTestResultsReport,
  WrongRunTypeError,
  type ArtifactResolver,
} from '@server/application/pdfReports/detailedTestResults.js'
import { RunTypeIndeterminateError } from '@server/application/testReporting/detailedRun.js'
import {
  VARIANT_QUALITY_REPORT,
  RUN_DETAIL_REPORT,
  DETAILED_TEST_RESULTS_REPORT,
} from '@server/application/pdfReports/types.js'
import { createSnapshot } from '@server/infrastructure/pdf/printSnapshots.js'
import { renderUrlToPdf } from '@server/infrastructure/pdf/htmlToPdf.js'
import { printSnapshotUrl } from '@server/infrastructure/pdf/printPageUrl.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { getRunArtifactStore } from '@server/infrastructure/runArtifacts/index.js'
import { attachmentRelPath } from '@server/infrastructure/runArtifacts/attachmentPath.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import {
  renderRunDetailReportAttachment,
  renderDetailedTestResultsAttachment,
  renderVariantQualityAttachment,
  type ReportAttachmentResult,
} from '@server/application/pdfReports/asEmailAttachment.js'
import { canSend, sendEmail } from '@server/infrastructure/email/transport.js'
import { renderEmail } from '@server/infrastructure/email/render.js'
import { findUsersByIds } from '@server/infrastructure/auth/userRepository.js'
import { ReportEmail } from '@server/application/pdfReports/email/ReportEmail.js'
import * as React from 'react'

const router = Router()

/** What the detailed report says when it is asked for on a run that
 * isn't a Replay run. The Save as PDF and Email buttons show this word
 * for word, cut to one line of 320px, so it says the reason in a few
 * words and uses the screens' name for the kind. API callers read the
 * refusal from `code` and `runType`, which don't change. */
const REPLAY_ONLY_DETAILED_REPORT_MESSAGE = 'Only Replay runs have a detailed report.'

/** The zone a requested PDF prints its times in. The download and
 * "Email me" buttons send `?tz=` with the zone the reader's screens use
 * (their profile zone, else their browser's), so the PDF agrees with the
 * screen it came from. A value the runtime doesn't recognize as an IANA
 * zone, or none at all, prints in UTC, which is what every PDF printed
 * before the buttons sent one. The value only picks how times are
 * written; it never reaches a query or a file path. */
function reportTimeZone(req: Request): string {
  const raw = typeof req.query.tz === 'string' ? req.query.tz.trim() : ''
  if (!raw || raw.length > 64) return 'UTC'
  try {
    // Throws a RangeError for a zone name the runtime doesn't know.
    new Intl.DateTimeFormat('en-US', { timeZone: raw })
    return raw
  } catch {
    return 'UTC'
  }
}

/** Slug-ify for the suggested filename. Lowercase, alphanumeric +
 * hyphens; collapses runs of separators. */
function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'report'
}

// ── Variant quality report ──────────────────────────────────────────

// GET /api/reports/variant/:variantId/pdf
//   ?window=30d        — same shape the dashboard accepts
//   &runType=replay    — defaults to 'replay' (the dashboard's default)
//   &suite=<suiteId>   — optional; narrows the report to one suite
router.get(
  '/variant/:variantId/pdf',
  requireSession,
  resolveVariantWorkspace,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  async (req, res) => {
    try {
      const variantId = req.params.variantId as string
      const workspaceId = req.workspaceId as string
      const userId = req.user?.id as string

      const window =
        typeof req.query.window === 'string' ? req.query.window.trim() : undefined
      const suiteId =
        typeof req.query.suite === 'string' && req.query.suite.trim().length > 0
          ? req.query.suite.trim()
          : undefined
      const runTypeRaw = req.query.runType
      const runType: 'discovery' | 'replay' | 'all' =
        runTypeRaw === 'discovery' || runTypeRaw === 'all' ? runTypeRaw : 'replay'

      // liveViewUrl uses the PUBLIC frontend URL, not the print page's
      // address (`printSnapshotUrl`), which is internal and often
      // differs in prod. Customers clicking the link inside the PDF need
      // the public URL. See `frontendBaseUrl()` for the resolver shared
      // with auth/notification email outbound paths.
      const liveViewUrl = `${frontendBaseUrl()}/workspaces/${workspaceId}/variants/${variantId}/dashboard`

      // 1. Assemble the view model server-side — the single source of
      //    truth for this report's data layer.
      const viewModel = await buildVariantQualityReport({
        workspaceId,
        variantId,
        ...(window ? { window } : {}),
        ...(suiteId ? { suiteId } : {}),
        runType,
        liveViewUrl,
        timeZone: reportTimeZone(req),
      })

      // 2. Persist the view model as a short-lived snapshot — the id
      //    is the only cap the public snapshot endpoint authorizes on.
      const snapshotId = await createSnapshot({
        workspaceId,
        generatedByUserId: userId,
        definitionId: VARIANT_QUALITY_REPORT.id,
        definitionVersion: VARIANT_QUALITY_REPORT.version,
        viewModel: viewModel as unknown as Record<string, unknown>,
      })

      // 3. Render the print route to PDF. The headless browser fetches
      //    the snapshot by id and renders it — no session needed.
      const pdf = await renderUrlToPdf({ url: printSnapshotUrl(snapshotId) })

      const filename = `quality-${slugify(viewModel.context.variantName)}-${
        new Date().toISOString().slice(0, 10)
      }.pdf`
      res.setHeader('Content-Type', 'application/pdf')
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.setHeader('Content-Length', String(pdf.length))
      res.send(pdf)
    } catch (err) {
      // Chromium crash, navigation timeout, snapshot-write failure
      // all land here. Surface the message — the Download button
      // renders it inline so the user knows what failed.
      res.status(500).json({
        error: 'Failed to generate PDF report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── Run-detail report ───────────────────────────────────────────────

// GET /api/reports/run/:runId/pdf — same architecture as the variant
// report above (auth → orchestrate → snapshot → render → return PDF).
// The orchestrator owns the data layer; the print route renders only
// from the snapshot.
router.get(
  '/run/:runId/pdf',
  requireSession,
  resolveRunWorkspace,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  async (req, res) => {
    try {
      const runId = req.params.runId as string
      const workspaceId = req.workspaceId as string
      const userId = req.user?.id as string

      const viewModel = await buildRunDetailReport({
        workspaceId,
        runId,
        timeZone: reportTimeZone(req),
      })

      const snapshotId = await createSnapshot({
        workspaceId,
        generatedByUserId: userId,
        definitionId: RUN_DETAIL_REPORT.id,
        definitionVersion: RUN_DETAIL_REPORT.version,
        viewModel: viewModel as unknown as Record<string, unknown>,
      })

      const pdf = await renderUrlToPdf({ url: printSnapshotUrl(snapshotId) })

      const filename = `run-${slugify(viewModel.context.variantName)}-${runId.slice(
        0,
        8,
      )}-${new Date().toISOString().slice(0, 10)}.pdf`
      res.setHeader('Content-Type', 'application/pdf')
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.setHeader('Content-Length', String(pdf.length))
      res.send(pdf)
    } catch (err) {
      if (err instanceof RunNotFoundError) {
        res
          .status(404)
          .json({ error: 'Run not found', code: err.code, runId: err.runId })
        return
      }
      res.status(500).json({
        error: 'Failed to generate PDF report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── Detailed test results report ────────────────────────────────────

/**
 * Maximum number of failure screenshots embedded inline as base64
 * data URLs — first dimension of the snapshot-size guard.
 *
 * 50 keeps a "many small screenshots" run bounded; an "average"
 * screenshot is ~80–200KB so 50 × 200KB ≈ 10MB raw, ~13MB after
 * base64 expansion — under Mongo's 16MB doc ceiling with margin.
 */
const MAX_INLINE_SCREENSHOTS_COUNT = 50

/**
 * Cumulative-bytes cap on embedded screenshots — second dimension
 * of the snapshot-size guard. Catches the "a few unusually large
 * screenshots" case that the count cap alone misses.
 *
 * 8MB raw → ~11MB after base64 expansion, leaves headroom for the
 * structural view-model payload (test names, errors, etc.) inside
 * Mongo's 16MB doc ceiling.
 */
const MAX_INLINE_SCREENSHOTS_BYTES = 8 * 1024 * 1024

/**
 * Failures beyond either cap still appear in the PDF body — they
 * just render without an inline image. The per-test "View in
 * detailed report" deep-link gives the reader a one-click path to
 * the live screenshot. v1 trade-off: bounded snapshot size >
 * visual completeness on pathological runs.
 */

/** Collect a readable stream into a Buffer. Used by the inline-
 * base64 resolver to read a screenshot from the artifact store
 * fully into memory before encoding. */
async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks)
}

// GET /api/reports/run/:runId/detailed/pdf
//
// Detailed-test-results PDF — every test in the run, grouped by
// spec file, with first-failure screenshots embedded as base64
// data URLs (capped at 50 to stay under the snapshot doc limit).
// Replay-only: returns 422 for discovery runs (those are
// authoring-stage artifacts, not regression breakage to triage).
router.get(
  '/run/:runId/detailed/pdf',
  requireSession,
  resolveRunWorkspace,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  async (req, res) => {
    try {
      const runId = req.params.runId as string
      const workspaceId = req.workspaceId as string
      const userId = req.user?.id as string

      // Defense-in-depth runType guard. The frontend will hide the
      // download button for discovery runs, but the endpoint
      // enforces the gate independently so a direct curl (or a
      // race against a discovery run that converts mid-flight)
      // can't sneak through.
      const runForGuard = await runRepo.findRunForArtifactsLookup(runId)
      if (!runForGuard) {
        return res.status(404).json({
          error: 'Run not found',
          code: 'RUN_NOT_FOUND',
          runId,
        })
      }
      if (runForGuard.workspaceId !== workspaceId) {
        // Belt-and-braces: the middleware already verified
        // workspace membership; this catches the rare case where
        // the run was moved between workspaces between the two
        // lookups.
        return res.status(404).json({
          error: 'Run not found',
          code: 'RUN_NOT_FOUND',
          runId,
        })
      }

      // Build the inline-base64 screenshot resolver. Captures the
      // RunArtifactRef + store + cap counter in closure. The
      // orchestrator calls this once per failure-with-screenshot;
      // counting happens here so the cap is enforced regardless
      // of the orchestrator's iteration order.
      const ref = {
        orgId: req.workspace?.orgId as string,
        workspaceId: runForGuard.workspaceId,
        applicationId: runForGuard.applicationId,
        variantId: runForGuard.variantId,
        runId,
      }
      const store = getRunArtifactStore()
      // Two-dimensional cap (count + cumulative bytes). Either
      // dimension hitting its ceiling decides "skip this and
      // every subsequent screenshot". Closure-captured so the
      // cap is enforced regardless of orchestrator iteration
      // order.
      let embeddedCount = 0
      let embeddedBytes = 0
      const inlineResolver: ArtifactResolver = async (att) => {
        if (embeddedCount >= MAX_INLINE_SCREENSHOTS_COUNT) return null
        if (embeddedBytes >= MAX_INLINE_SCREENSHOTS_BYTES) return null
        const rel = attachmentRelPath(runId, att.path)
        if (!rel) return null
        const stat = await store.head(ref, rel)
        if (!stat.exists) return null
        // Byte-budget check uses `head().size` BEFORE reading so
        // a large image we'd refuse anyway doesn't burn a stream
        // read. `stat.size` is theoretically optional per the
        // RunArtifactStore interface; if missing, conservatively
        // skip rather than read-then-discover-too-big.
        if (
          typeof stat.size !== 'number' ||
          embeddedBytes + stat.size > MAX_INLINE_SCREENSHOTS_BYTES
        ) {
          return null
        }
        try {
          const stream = await store.openReadStream(ref, rel)
          const buf = await streamToBuffer(stream)
          embeddedCount++
          embeddedBytes += buf.length
          return `data:${att.contentType};base64,${buf.toString('base64')}`
        } catch {
          // A read failure on one screenshot shouldn't kill the
          // whole PDF — log and skip; the test card renders
          // without the inline image, deep-link still works.
          return null
        }
      }

      const viewModel = await buildDetailedTestResultsReport({
        workspaceId,
        runId,
        artifactResolver: inlineResolver,
        timeZone: reportTimeZone(req),
      })

      // Replay-only gate. The viewModel carries the runType (the
      // testReporting query resolved it from the canonical
      // source) so we check after the build — cheap, and avoids
      // a third runType lookup.
      if (viewModel.context.runType !== 'replay') {
        return res.status(422).json({
          error: 'Report not available for this run type',
          code: 'RUN_TYPE_UNSUPPORTED',
          message: REPLAY_ONLY_DETAILED_REPORT_MESSAGE,
          runId,
          runType: viewModel.context.runType,
        })
      }

      const snapshotId = await createSnapshot({
        workspaceId,
        generatedByUserId: userId,
        definitionId: DETAILED_TEST_RESULTS_REPORT.id,
        definitionVersion: DETAILED_TEST_RESULTS_REPORT.version,
        viewModel: viewModel as unknown as Record<string, unknown>,
      })

      const pdf = await renderUrlToPdf({ url: printSnapshotUrl(snapshotId) })

      const filename = `detailed-${slugify(viewModel.context.variantName)}-${runId.slice(
        0,
        8,
      )}-${new Date().toISOString().slice(0, 10)}.pdf`
      res.setHeader('Content-Type', 'application/pdf')
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.setHeader('Content-Length', String(pdf.length))
      res.send(pdf)
    } catch (err) {
      if (err instanceof RunNotFoundError) {
        res
          .status(404)
          .json({ error: 'Run not found', code: err.code, runId: err.runId })
        return
      }
      if (err instanceof RunTypeIndeterminateError) {
        // The query couldn't classify the run (no summary doc, no
        // execution rows). Treat as "report not available for this
        // run" — same 422 the explicit discovery gate uses, with a
        // distinct code so the frontend can render a clearer
        // message if it ever wants to.
        return res.status(422).json({
          error: 'Run type could not be determined',
          code: err.code,
          message:
            'This run produced no test executions and no summary ' +
            "record, so we can't classify it. The original report " +
            'iframe is your best view of what happened.',
          runId: err.runId,
        })
      }
      res.status(500).json({
        error: 'Failed to generate detailed PDF report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// ── Per-report ad-hoc email (#XXX) ─────────────────────────────────
//
// Three POST endpoints mirror the GET PDF endpoints above. Each
// accepts the same auth + scope checks as its GET counterpart,
// builds the same PDF, and ships it to the requesting user's email
// SYNCHRONOUSLY (no outbox queue — the user is staring at the button
// waiting for a toast; a 500 / SES error needs to surface inline,
// not get retried silently in the background).
//
// Recipient is always the requesting user. Multi-recipient ("CC a
// teammate") is a clear v2 follow-up; v1 keeps the surface tiny.
//
// Body shape: empty / ignored. The endpoint identity is the report
// kind (variant-quality, run-detail, detailed-test-results) + the
// id segment; no per-request configuration needed.

/** Look up the requesting user's email. Returns `null` when the
 * user exists but has no email on file — a configuration anomaly
 * Better Auth doesn't normally produce, so the route surfaces it
 * as 412 (precondition failed) so the UI can render a meaningful
 * message instead of a generic 500. */
async function lookupRequesterEmail(userId: string): Promise<string | null> {
  const users = await findUsersByIds([userId])
  const user = users.get(userId)
  return user?.email ?? null
}

/** Send a per-report PDF + live-link email to one recipient via
 * the shared `ReportEmail` React Email template.
 *
 * Error mapping the route handler relies on:
 *   - SES dispatch failure → wrapped in `EmailDispatchError`
 *     (handler maps to 502 — upstream transport problem).
 *   - React Email render failure → bubbles up as-is (handler
 *     maps to 500 — internal generation problem). React Email's
 *     `render()` runs INSIDE this function (not earlier in the
 *     PDF-build path), so this is where it would surface;
 *     leaving it unwrapped is intentional so the generic 500
 *     branch catches it.
 *
 * The body carries:
 *   - A "View live report" CTA linking back into the app at
 *     `result.liveReportUrl` (always current data).
 *   - The PDF attached via SES multipart/mixed.
 *   - The shared in-tribe footer with a "Manage notifications"
 *     link.
 */
async function sendReportPdfEmail(opts: {
  to: string
  reportLabel: string
  result: ReportAttachmentResult
}): Promise<void> {
  const subject = `Your ${opts.reportLabel}`
  const { html, text } = await renderEmail(
    React.createElement(ReportEmail, {
      reportLabel: opts.reportLabel,
      pdfFilename: opts.result.attachment.filename,
      liveReportUrl: opts.result.liveReportUrl,
    }),
  )
  try {
    await sendEmail({
      to: opts.to,
      subject,
      html,
      text,
      eventType: 'report',
      attachments: [opts.result.attachment],
    })
  } catch (err) {
    throw new EmailDispatchError(err instanceof Error ? err.message : String(err))
  }
}

/** Thrown when SES rejects the send. Wraps the underlying message so
 * the route handler can map to a 502 — distinct from a 500 the generic
 * catch raises for render/build failures. */
class EmailDispatchError extends Error {
  readonly code = 'EMAIL_DISPATCH_FAILED'
  constructor(message: string) {
    super(message)
    this.name = 'EmailDispatchError'
  }
}

/** Refuse an Email PDF request when this installation cannot send
 * email, before any PDF is built. Without it the PDF is rendered and
 * then dropped where mail is off, and the user is told it was sent. The
 * screens hide the button in that case; this is the layer under them. */
function requireEmailOn(_req: Request, res: Response, next: NextFunction): void {
  if (canSend()) return next()
  res.status(409).json({
    error: "This installation can't send email. Download the PDF instead.",
    code: 'EMAIL_OFF',
  })
}

// POST /api/reports/variant/:variantId/pdf/email
router.post(
  '/variant/:variantId/pdf/email',
  requireSession,
  resolveVariantWorkspace,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  requireEmailOn,
  async (req, res) => {
    try {
      const variantId = req.params.variantId as string
      const workspaceId = req.workspaceId as string
      const userId = req.user?.id as string
      const window =
        typeof req.query.window === 'string' ? req.query.window.trim() : undefined
      const suiteId =
        typeof req.query.suite === 'string' && req.query.suite.trim().length > 0
          ? req.query.suite.trim()
          : undefined
      const runTypeRaw = req.query.runType
      const runType: 'discovery' | 'replay' | 'all' =
        runTypeRaw === 'discovery' || runTypeRaw === 'all' ? runTypeRaw : 'replay'

      const email = await lookupRequesterEmail(userId)
      if (!email) {
        return res.status(412).json({
          error: 'No email on file for your account; cannot send report.',
          code: 'NO_RECIPIENT_EMAIL',
        })
      }

      const result = await renderVariantQualityAttachment({
        workspaceId,
        variantId,
        generatedByUserId: userId,
        ...(window ? { window } : {}),
        ...(suiteId ? { suiteId } : {}),
        runType,
        timeZone: reportTimeZone(req),
      })
      await sendReportPdfEmail({
        to: email,
        reportLabel: 'OttoTester quality report',
        result,
      })
      res.json({ ok: true, sentTo: email })
    } catch (err) {
      if (err instanceof EmailDispatchError) {
        return res.status(502).json({
          error: 'Failed to deliver email',
          code: err.code,
          message: err.message,
        })
      }
      const message = err instanceof Error ? err.message : String(err)
      res.status(500).json({
        error: 'Failed to generate PDF report',
        message,
      })
    }
  },
)

// POST /api/reports/run/:runId/pdf/email — run-summary PDF
router.post(
  '/run/:runId/pdf/email',
  requireSession,
  resolveRunWorkspace,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  requireEmailOn,
  async (req, res) => {
    try {
      const runId = req.params.runId as string
      const workspaceId = req.workspaceId as string
      const userId = req.user?.id as string

      const email = await lookupRequesterEmail(userId)
      if (!email) {
        return res.status(412).json({
          error: 'No email on file for your account; cannot send report.',
          code: 'NO_RECIPIENT_EMAIL',
        })
      }

      const result = await renderRunDetailReportAttachment({
        workspaceId,
        runId,
        generatedByUserId: userId,
        timeZone: reportTimeZone(req),
      })
      await sendReportPdfEmail({
        to: email,
        reportLabel: 'OttoTester run report',
        result,
      })
      res.json({ ok: true, sentTo: email })
    } catch (err) {
      if (err instanceof RunNotFoundError) {
        return res
          .status(404)
          .json({ error: 'Run not found', code: err.code, runId: err.runId })
      }
      if (err instanceof EmailDispatchError) {
        return res.status(502).json({
          error: 'Failed to deliver email',
          code: err.code,
          message: err.message,
        })
      }
      const message = err instanceof Error ? err.message : String(err)
      res.status(500).json({
        error: 'Failed to generate PDF report',
        message,
      })
    }
  },
)

// POST /api/reports/run/:runId/detailed/pdf/email — detailed PDF
router.post(
  '/run/:runId/detailed/pdf/email',
  requireSession,
  resolveRunWorkspace,
  requireWorkspaceMember,
  requireWorkspacePermission('testRuns.read'),
  requireEmailOn,
  async (req, res) => {
    try {
      const runId = req.params.runId as string
      const workspaceId = req.workspaceId as string
      const userId = req.user?.id as string

      const email = await lookupRequesterEmail(userId)
      if (!email) {
        return res.status(412).json({
          error: 'No email on file for your account; cannot send report.',
          code: 'NO_RECIPIENT_EMAIL',
        })
      }

      // Mirror the GET detailed endpoint's runType guard — refuse
      // for discovery runs. Looking up the run cheaply via runRepo
      // is faster than building the full view model just to discover
      // it's the wrong run type.
      const runForGuard = await runRepo.findRunForArtifactsLookup(runId)
      if (!runForGuard || runForGuard.workspaceId !== workspaceId) {
        return res.status(404).json({
          error: 'Run not found',
          code: 'RUN_NOT_FOUND',
          runId,
        })
      }

      // Same inline-base64 attachment resolver shape the GET
      // endpoint uses — capped at 50 screenshots × 8MB total to
      // stay under Mongo's 16MB snapshot doc ceiling.
      const ref = {
        orgId: req.workspace?.orgId as string,
        workspaceId: runForGuard.workspaceId,
        applicationId: runForGuard.applicationId,
        variantId: runForGuard.variantId,
        runId,
      }
      const store = getRunArtifactStore()
      let embeddedCount = 0
      let embeddedBytes = 0
      const inlineResolver: ArtifactResolver = async (att) => {
        if (embeddedCount >= MAX_INLINE_SCREENSHOTS_COUNT) return null
        if (embeddedBytes >= MAX_INLINE_SCREENSHOTS_BYTES) return null
        const rel = attachmentRelPath(runId, att.path)
        if (!rel) return null
        const stat = await store.head(ref, rel)
        if (!stat.exists) return null
        if (
          typeof stat.size !== 'number' ||
          embeddedBytes + stat.size > MAX_INLINE_SCREENSHOTS_BYTES
        ) {
          return null
        }
        try {
          const stream = await store.openReadStream(ref, rel)
          const buf = await streamToBuffer(stream)
          embeddedCount++
          embeddedBytes += buf.length
          return `data:${att.contentType};base64,${buf.toString('base64')}`
        } catch {
          return null
        }
      }

      const result = await renderDetailedTestResultsAttachment({
        workspaceId,
        runId,
        generatedByUserId: userId,
        artifactResolver: inlineResolver,
        timeZone: reportTimeZone(req),
      })
      await sendReportPdfEmail({
        to: email,
        reportLabel: 'OttoTester detailed test results',
        result,
      })
      res.json({ ok: true, sentTo: email })
    } catch (err) {
      if (err instanceof RunNotFoundError) {
        return res
          .status(404)
          .json({ error: 'Run not found', code: err.code, runId: err.runId })
      }
      if (err instanceof WrongRunTypeError) {
        // Replay-only gate, raised by the attachment helper. Mirrors
        // the GET endpoint's 422 so the UI surfaces the same message.
        return res.status(422).json({
          error: 'Report not available for this run type',
          code: err.code,
          message: REPLAY_ONLY_DETAILED_REPORT_MESSAGE,
          runId: err.runId,
          runType: err.actual,
        })
      }
      if (err instanceof RunTypeIndeterminateError) {
        return res.status(422).json({
          error: 'Run type could not be determined',
          code: err.code,
          runId: err.runId,
        })
      }
      if (err instanceof EmailDispatchError) {
        return res.status(502).json({
          error: 'Failed to deliver email',
          code: err.code,
          message: err.message,
        })
      }
      const message = err instanceof Error ? err.message : String(err)
      res.status(500).json({
        error: 'Failed to generate PDF report',
        message,
      })
    }
  },
)

export default router
